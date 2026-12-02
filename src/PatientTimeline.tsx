import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { VariantDetail } from "./genomics";
import { CANCER_TERMS } from "./fhir";

/*
 * Patient timeline: a compact overview strip (real time scale) on top and a
 * date-ordered list of events grouped by month below. It consumes display
 * data only (TimelineEvent) and never issues FHIR queries.
 */

const BLOOD_PRESSURE_SYSTOLIC = "Blood pressure · Systolic";
const BLOOD_PRESSURE_DIASTOLIC = "Blood pressure · Diastolic";
const DAY_MS = 86_400_000;

export type TimelineEventType =
  | "Condition"
  | "MedicationRequest"
  | "MedicationAdministration"
  | "Procedure"
  | "Observation"
  | "DiagnosticReport"
  | "ImagingStudy"
  | "Appointment"
  | "AdverseEvent";

export type TimelineEvidenceType =
  | "imaging"
  | "pathology"
  | "genomics"
  | "laboratory"
  | "other";

export type TimelineMeasurement = {
  series: string;
  value: number;
  display: string;
};

export type TimelineResultDetail = {
  label: string;
  value: string;
  date?: string;
  evidenceType?: TimelineEvidenceType;
  interpretation?: string;
  /** Recorded variant components when the result is a variant Observation. */
  variant?: VariantDetail;
};

export type TimelineEventDetails = {
  kind:
    | "diagnosis"
    | "report"
    | "procedure"
    | "discussion"
    | "observation"
    | "observations"
    | "vitals";
  date?: string;
  status?: string;
  codings?: Array<{ code?: string; system?: string; display?: string }>;
  reportKind?: "radiology" | "pathology" | "other";
  reportText?: string;
  procedureName?: string;
  /** Names of Procedures that explicitly reference this report (Procedure.report). */
  procedureNames?: string[];
  /** ImagingStudies the report explicitly references (DiagnosticReport.imagingStudy). */
  imagingStudies?: Array<{ label: string; date?: string }>;
  /** Key images the report links (DiagnosticReport.media[].link). */
  media?: Array<{ reference: string; comment?: string }>;
  results?: TimelineResultDetail[];
  description?: string;
  compositionTitle?: string;
  compositionStatus?: string;
  /** Vital-sign measurements of an observation group, one entry per date. */
  vitals?: Array<{ date?: string; measurements: TimelineMeasurement[] }>;
  /** Reason for discussion recorded in the meeting's MTB report, if any. */
  reason?: string;
  evaluationNote?: string;
};

export type TimelineEvent = {
  id: string;
  type: TimelineEventType;
  start?: string;
  end?: string;
  label: string;
  icon: string;
  evidenceType?: TimelineEvidenceType;
  groupId?: string;
  measurements?: TimelineMeasurement[];
  /** Observation/DiagnosticReport.category as recorded (e.g. "Exam", "Radiology"). */
  categoryLabel?: string;
  /** Recorded as current (active Condition / active MedicationRequest). */
  activeToday?: boolean;
  /** Recorded code(s): Condition.code, Observation.code, medicationCodeableConcept. */
  codings?: Array<{ code?: string; system?: string; display?: string }>;
  /** AdverseEvent facts as recorded; suspects are labels of referenced resources. */
  adverse?: { seriousness?: string; outcome?: string; suspects: string[] };
  /** Procedure whose recorded category places it in the Treatment lane. */
  treatment?: boolean;
  /** Procedure.partOf as event ids, e.g. a cycle pointing to its regimen. */
  partOf?: string[];
  details?: TimelineEventDetails;
};

type DateParts = {
  year: number;
  month: number;
  day: number;
  timestamp: number;
};

type Category =
  | "disease"
  | "therapy"
  | "adverse"
  | "evidence"
  | "meeting"
  | "observation";

type ItemIcon = Category | TimelineEvidenceType | "vitals";

/** One row in the list and one mark in the overview strip. */
type TimelineItem = {
  key: string;
  category: Category;
  tag: string;
  icon: ItemIcon;
  title: string;
  subtitle?: string;
  meta?: string;
  start?: DateParts;
  end?: DateParts;
  popup?: TimelineEvent;
  /** Also listed under "Active conditions and medication". */
  activeToday?: boolean;
};

const CATEGORY_ROWS: Array<{ id: Category; label: string }> = [
  { id: "disease", label: "Diagnosis" },
  { id: "therapy", label: "Treatment" },
  { id: "adverse", label: "Adverse events" },
  { id: "evidence", label: "Reports" },
  { id: "meeting", label: "Meetings" },
  { id: "observation", label: "Observations" },
];

/** Shown by default; observations are opt-in through the filter. */
const DEFAULT_CATEGORIES: Category[] = ["disease", "therapy", "evidence", "meeting"];

/** Listed in the clinical record whatever the timeline filter shows. */
const ALWAYS_LISTED: Category[] = ["adverse", "observation"];

const VITAL_SERIES_ORDER = [
  BLOOD_PRESSURE_SYSTOLIC,
  BLOOD_PRESSURE_DIASTOLIC,
  "Heart rate",
  "Oxygen saturation",
  "Temperature",
  "Respiratory rate",
  "BMI",
  "Weight",
  "Height",
];

function parseDate(value?: string): DateParts | undefined {
  if (!value) return undefined;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = dateOnly
    ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
    : new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return {
    year: date.getFullYear(),
    month: date.getMonth(),
    day: date.getDate(),
    timestamp: date.getTime(),
  };
}

function formatMonth(year: number, month: number): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    year: "numeric",
  }).format(new Date(year, month, 1));
}

function formatLongMonth(year: number, month: number): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "long",
    year: "numeric",
  }).format(new Date(year, month, 1));
}

function formatDay(date: DateParts): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
  }).format(new Date(date.timestamp));
}

function formatShortDate(date: DateParts): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(date.timestamp));
}

function formatEventDate(value?: string): string {
  if (!value) return "Date not recorded";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T00:00:00`)
    : new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    ...(value.includes("T") ? { hour: "numeric", minute: "2-digit" } : {}),
  }).format(date);
}

function vitalSeriesLabel(series: string): string {
  return series;
}

function byNewest(left: TimelineEvent, right: TimelineEvent): number {
  return (right.start ?? "").localeCompare(left.start ?? "");
}

function monthTitle(events: TimelineEvent[]): string {
  const date = parseDate(events[0]?.start);
  return date ? formatMonth(date.year, date.month) : "";
}

/* ------------------------------ Icons ------------------------------ */

function ItemIconSvg({ icon }: { icon: ItemIcon }) {
  const common = {
    className: `tl-icon tl-icon--${icon}`,
    viewBox: "0 0 20 20",
    "aria-hidden": true,
  } as const;
  switch (icon) {
    case "disease":
      return (
        <svg {...common}>
          <path d="M10 2.5 17.5 10 10 17.5 2.5 10z" />
        </svg>
      );
    case "therapy":
      return (
        <svg {...common}>
          <rect x="2.5" y="7" width="15" height="6" rx="3" />
          <path d="M10 7v6" />
        </svg>
      );
    case "adverse":
      return (
        <svg {...common}>
          <path d="M10 2.5 18 17H2z" />
          <path d="M10 8v4M10 14.2v.3" />
        </svg>
      );
    case "meeting":
      return (
        <svg {...common}>
          <circle cx="7" cy="7.5" r="2.5" />
          <circle cx="13.5" cy="7.5" r="2.5" />
          <path d="M2.5 16c.6-2.6 2.3-4 4.5-4s3.9 1.4 4.5 4M10.5 13c.8-.7 1.8-1 3-1 2.2 0 3.9 1.4 4.5 4" />
        </svg>
      );
    case "vitals":
      return (
        <svg {...common}>
          <path d="M2.5 10.5h3.5l2-4.5 3 9 2-4.5h4.5" />
        </svg>
      );
    case "imaging":
      return (
        <svg {...common}>
          <rect x="2.5" y="3" width="15" height="14" rx="2" />
          <circle cx="7" cy="7" r="1.5" />
          <path d="m4 15 4-4 2.5 2 2.5-3 3 5" />
        </svg>
      );
    case "pathology":
      return (
        <svg {...common}>
          <circle cx="10" cy="10" r="7" />
          <circle cx="8" cy="9" r="2" />
          <circle cx="13" cy="12" r="1" />
        </svg>
      );
    case "genomics":
      return (
        <svg {...common}>
          <path d="M5 3c10 3 10 11 0 14M15 3C5 6 5 14 15 17M6 5h8M5 10h10M6 15h8" />
        </svg>
      );
    case "laboratory":
      return (
        <svg {...common}>
          <path d="M7 2.5h6M8 2.5v5l-4.5 8a1.5 1.5 0 0 0 1.3 2.2h10.4a1.5 1.5 0 0 0 1.3-2.2L12 7.5v-5M6 13h8" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <path d="M5 2.5h7l4 4v11H5z" />
          <path d="M12 2.5v4h4M7.5 10h6M7.5 13h6" />
        </svg>
      );
  }
}

/* --------------------------- Popup content --------------------------- */

function latestMeasurements(
  events: TimelineEvent[],
): Map<string, { measurement: TimelineMeasurement; timestamp: number }> {
  const latest = new Map<
    string,
    { measurement: TimelineMeasurement; timestamp: number }
  >();
  for (const event of events) {
    const date = parseDate(event.start);
    if (!date) continue;
    for (const measurement of event.measurements ?? []) {
      const previous = latest.get(measurement.series);
      if (!previous || date.timestamp > previous.timestamp) {
        latest.set(measurement.series, { measurement, timestamp: date.timestamp });
      }
    }
  }
  return latest;
}

function compactMeasurementText(
  latest: Map<string, { measurement: TimelineMeasurement; timestamp: number }>,
): string[] {
  const systolic = latest.get(BLOOD_PRESSURE_SYSTOLIC)?.measurement;
  const diastolic = latest.get(BLOOD_PRESSURE_DIASTOLIC)?.measurement;
  const entries: string[] = [];
  if (systolic && diastolic) {
    const systolicMatch = /^(-?\d+(?:\.\d+)?)\s*(.*)$/.exec(systolic.display);
    const diastolicMatch = /^(-?\d+(?:\.\d+)?)\s*(.*)$/.exec(diastolic.display);
    const unit =
      systolicMatch?.[2] && systolicMatch[2] === diastolicMatch?.[2]
        ? ` ${systolicMatch[2]}`
        : "";
    entries.push(
      systolicMatch && diastolicMatch
        ? `BP ${systolicMatch[1]}/${diastolicMatch[1]}${unit}`
        : `BP ${systolic.display}/${diastolic.display}`,
    );
  }
  const labels: Array<[string, string, boolean]> = [
    ["Heart rate", "HR", true],
    ["Oxygen saturation", "SpO2", false],
    ["Temperature", "Temp", false],
    ["Respiratory rate", "RR", true],
    ["BMI", "BMI", false],
    ["Weight", "Weight", false],
    ["Height", "Height", false],
  ];
  for (const [series, label, hidePerMinute] of labels) {
    const measurement = latest.get(series)?.measurement;
    if (!measurement) continue;
    const value = hidePerMinute
      ? measurement.display.replace(/\s*\/min$/, "")
      : measurement.display;
    entries.push(`${label} ${value}`);
  }
  return entries;
}

function vitalRank(series: string): number {
  const rank = VITAL_SERIES_ORDER.indexOf(series);
  return rank < 0 ? VITAL_SERIES_ORDER.length : rank;
}

/** One observation as popup lines: vital measurements, else its recorded result. */
function observationResults(event: TimelineEvent): TimelineResultDetail[] {
  if (event.measurements?.length) {
    return [...event.measurements]
      .sort((left, right) => vitalRank(left.series) - vitalRank(right.series))
      .map((measurement) => ({
        label: vitalSeriesLabel(measurement.series),
        value: measurement.display,
        date: event.start,
      }));
  }
  if (event.details?.results?.length) {
    return event.details.results.map((result) => ({
      ...result,
      date: result.date ?? event.start,
    }));
  }
  return [{ label: event.label, value: "Not recorded", date: event.start }];
}

/** Popup content for a month's group of observations of one category. */
function observationGroupEvent(
  groupLabel: string,
  kind: TimelineEvidenceType,
  group: TimelineEvent[],
): TimelineEvent {
  const ordered = [...group].sort(byNewest);
  return {
    id: `observations/${groupLabel}/${ordered[0]?.id ?? "group"}`,
    type: "Observation",
    start: ordered[0]?.start,
    label: `${groupLabel} · ${monthTitle(ordered)}`,
    icon: "observation",
    evidenceType: kind,
    details: {
      kind: "observations",
      vitals: vitalsByDate(ordered),
      // Other recorded values, newest first.
      results: ordered
        .filter((event) => !event.measurements?.length)
        .flatMap(observationResults)
        .sort(
          (left, right) =>
            (right.date ?? "").localeCompare(left.date ?? "") ||
            vitalRank(left.label) - vitalRank(right.label),
        ),
    },
  };
}

/** Vital measurements grouped by measurement day, newest first. */
function vitalsByDate(
  events: TimelineEvent[],
): Array<{ date?: string; measurements: TimelineMeasurement[] }> {
  const byDay = new Map<string, { date?: string; measurements: TimelineMeasurement[] }>();
  for (const event of events) {
    if (!event.measurements?.length) continue;
    const day = event.start?.slice(0, 10) ?? "undated";
    const entry = byDay.get(day) ?? { date: event.start, measurements: [] };
    for (const measurement of event.measurements) {
      if (!entry.measurements.some((item) => item.series === measurement.series)) {
        entry.measurements.push(measurement);
      }
    }
    byDay.set(day, entry);
  }
  return [...byDay.values()].sort((left, right) => (right.date ?? "").localeCompare(left.date ?? ""));
}

type VitalIcon = "height" | "weight" | "bmi" | "heart" | "pressure" | "temperature" | "oxygen" | "respiration";

/** Body size, temperature and oxygen first; then breathing and circulation. */
const VITAL_ROWS: Array<Array<{ series: string; label: string; icon: VitalIcon }>> = [
  [
    { series: "Height", label: "Height", icon: "height" },
    { series: "Weight", label: "Weight", icon: "weight" },
    { series: "BMI", label: "BMI", icon: "bmi" },
    { series: "Temperature", label: "Temperature", icon: "temperature" },
    { series: "Oxygen saturation", label: "Oxygen saturation", icon: "oxygen" },
  ],
  [
    { series: "Respiratory rate", label: "Respiratory rate", icon: "respiration" },
    { series: "Heart rate", label: "Heart rate", icon: "heart" },
    { series: BLOOD_PRESSURE_SYSTOLIC, label: "Systolic BP", icon: "pressure" },
    { series: BLOOD_PRESSURE_DIASTOLIC, label: "Diastolic BP", icon: "pressure" },
  ],
];

function VitalIconSvg({ icon }: { icon: VitalIcon }) {
  const paths: Record<VitalIcon, ReactNode> = {
    height: <path d="M12 3v18M8 7l4-4 4 4M8 17l4 4 4-4" />,
    weight: (
      <>
        <rect x="4" y="5" width="16" height="15" rx="3" />
        <path d="M9 10a3 3 0 0 1 6 0M12 10l1.5-2" />
      </>
    ),
    bmi: (
      <>
        <circle cx="12" cy="5" r="2" />
        <path d="M8 21v-6l-2-1 1-5h10l1 5-2 1v6" />
      </>
    ),
    heart: <path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z" />,
    pressure: (
      <>
        <circle cx="12" cy="13" r="7" />
        <path d="M12 13l3-3M12 3v3" />
      </>
    ),
    temperature: (
      <>
        <path d="M10 14V5a2 2 0 0 1 4 0v9a4 4 0 1 1-4 0Z" />
        <path d="M12 9v7" />
      </>
    ),
    oxygen: <path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11Z" />,
    respiration: <path d="M4 9h10a3 3 0 1 0-3-3M4 13h14a3 3 0 1 1-3 3M4 17h6" />,
  };
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {paths[icon]}
    </svg>
  );
}

/** Splits "38.7 °C" into value and unit for a larger value display. */
function splitMeasurement(display: string): { value: string; unit: string } {
  const match = /^(-?[\d.,]+)\s*(.*)$/.exec(display);
  return match ? { value: match[1]!, unit: match[2]! } : { value: display, unit: "" };
}

function VitalsPanel({ vitals }: { vitals: NonNullable<TimelineEventDetails["vitals"]> }) {
  return (
    <div className="tl-vitals">
      {vitals.map((reading) => {
        const bySeries = new Map(reading.measurements.map((item) => [item.series, item]));
        const rows = VITAL_ROWS.filter((row) => row.some((cell) => bySeries.has(cell.series)));
        return (
          <section key={reading.date ?? "undated"} className="tl-vitals-reading">
            <h5>{reading.date ? formatEventDate(reading.date) : "Date not recorded"}</h5>
            <div className="tl-vitals-grid">
              {rows.map((row) => row.map((cell, index) => {
                const measurement = bySeries.get(cell.series);
                const parts = measurement ? splitMeasurement(measurement.display) : null;
                return (
                  <div
                    key={cell.series}
                    // Each row starts on a new grid line.
                    style={index === 0 ? { gridColumnStart: 1 } : undefined}
                    className={`tl-vital tl-vital--${cell.icon}${measurement ? "" : " is-missing"}`}
                  >
                    <span className="tl-vital-icon">
                      <VitalIconSvg icon={cell.icon} />
                    </span>
                    <span className="tl-vital-label">{cell.label}</span>
                    {parts ? (
                      <span className="tl-vital-value">
                        {parts.value}
                        {parts.unit && <small> {parts.unit}</small>}
                      </span>
                    ) : (
                      <span className="tl-vital-value tl-vital-value--missing">Not recorded</span>
                    )}
                  </div>
                );
              }))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function ResultList({
  results,
  emptyText,
  showDates = false,
}: {
  results?: TimelineResultDetail[];
  emptyText: string;
  showDates?: boolean;
}) {
  if (!results?.length) return <p>{emptyText}</p>;
  return (
    <ul className="timeline-detail-results">
      {results.map((result, index) => (
        <li key={`${result.label}-${index}`}>
          <strong>{result.label}</strong>
          <span>{result.value}</span>
          {showDates && result.date && (
            <small>{formatEventDate(result.date)}</small>
          )}
          {result.interpretation && (
            <small>Interpretation: {result.interpretation}</small>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Variant results of a report as a table: one row per recorded variant. */
function VariantResultTable({ results }: { results: TimelineResultDetail[] }) {
  return (
    <div className="vp-table-frame">
      <table className="vp-table tl-detail-variants">
        <thead>
          <tr>
            <th scope="col">Gene</th>
            <th scope="col">Protein change</th>
            <th scope="col">Consequence</th>
            <th scope="col">Classification</th>
            <th scope="col" className="is-numeric">VAF</th>
          </tr>
        </thead>
        <tbody>
          {[...results]
            .sort(
              (left, right) =>
                (right.variant?.classRank ?? 0) - (left.variant?.classRank ?? 0) ||
                (left.variant?.label ?? "").localeCompare(right.variant?.label ?? ""),
            )
            .map((result, index) => {
            const variant = result.variant!;
            return (
              <tr key={`${variant.label}-${index}`}>
                <th scope="row">{variant.gene ?? variant.label}</th>
                <td>{variant.protein ?? "—"}</td>
                <td>{variant.consequence ?? "—"}</td>
                <td>
                  {variant.classification ? (
                    <span
                      className={`vp-class-badge${(variant.classRank ?? 0) >= 4 ? " is-strong" : ""}`}
                    >
                      {variant.classification}
                    </span>
                  ) : (
                    "Not recorded"
                  )}
                </td>
                <td className="is-numeric">
                  {variant.vaf === undefined
                    ? "—"
                    : `${Math.round(variant.vaf * 1000) / 10}%`}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Detail of an opened item, shown in the right column next to the list
 * (master–detail) instead of a floating popup.
 */
function TimelineEventDetail({
  event,
  tag,
  onClose,
  closeLabel,
  renderMedia,
}: {
  event: TimelineEvent;
  tag?: string;
  onClose: () => void;
  /** When set, the close button is a labelled "back" button instead of ×. */
  closeLabel?: string;
  renderMedia?: (media: NonNullable<TimelineEventDetails["media"]>) => ReactNode;
}) {
  const details = event.details;
  return (
    <section className="tl-card tl-detail" aria-labelledby="timeline-detail-title">
      <header className="tl-detail-header">
        <div>
          {tag && <span className="tl-detail-kicker">{tag}</span>}
          <h3 id="timeline-detail-title">{event.label}</h3>
        </div>
        {closeLabel ? (
          <button type="button" className="tl-aside-return" onClick={onClose}>
            <span aria-hidden="true">←</span> {closeLabel}
          </button>
        ) : (
          <button
            className="tl-detail-close"
            type="button"
            onClick={onClose}
            aria-label="Close details"
          >
            ×
          </button>
        )}
      </header>
      {!details && <p>Details not recorded.</p>}
      {details?.kind === "diagnosis" && (
        <>
          <dl className="timeline-detail-facts">
            <div>
              <dt>Onset date</dt>
              <dd>{formatEventDate(details.date)}</dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>{details.status ?? "Not recorded"}</dd>
            </div>
          </dl>
          <section>
            <h4>Code and system</h4>
            {details.codings?.length ? (
              <ul className="timeline-detail-code-list">
                {details.codings.map((coding, index) => (
                  <li key={`${coding.system ?? ""}-${coding.code ?? ""}-${index}`}>
                    <strong>{coding.display ?? coding.code ?? "Code not recorded"}</strong>
                    <span>{coding.code ?? "Code not recorded"}</span>
                    <small>{coding.system ?? "System not recorded"}</small>
                  </li>
                ))}
              </ul>
            ) : (
              <p>Code and system not recorded.</p>
            )}
          </section>
        </>
      )}
      {details?.kind === "report" && (
        <>
          <section>
            <h4>Report text and interpretation</h4>
            <p>{details.reportText ?? "Report text not recorded."}</p>
          </section>
          {details.media?.length && renderMedia ? (
            <section>
              <h4>Images</h4>
              {renderMedia(details.media)}
            </section>
          ) : null}
          <dl className="timeline-detail-facts">
            <div>
              <dt>Date</dt>
              <dd>{formatEventDate(details.date)}</dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>{details.status ?? "Not recorded"}</dd>
            </div>
            {details.procedureNames?.length ? (
              <div>
                <dt>Related procedure</dt>
                <dd>{details.procedureNames.join(", ")}</dd>
              </div>
            ) : null}
          </dl>
          {details.imagingStudies && details.imagingStudies.length > 0 && (
            <section>
              <h4>Imaging study</h4>
              <ul className="timeline-detail-results">
                {details.imagingStudies.map((study, index) => (
                  <li key={`${study.label}-${index}`}>
                    <strong>
                      <ItemIconSvg icon="imaging" /> {study.label}
                    </strong>
                    <small>{formatEventDate(study.date)}</small>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {details.results?.some((result) => result.variant) && (
            <section>
              <h4>Gene variants</h4>
              <VariantResultTable
                results={details.results.filter((result) => result.variant)}
              />
            </section>
          )}
          {details.results?.some((result) => !result.variant) && (
            <section>
              <h4>Related observations</h4>
              <ul className="timeline-detail-results timeline-detail-results--compact">
                {details.results.filter((result) => !result.variant).map((result, index) => (
                  <li key={`${result.label}-${index}`}>
                    <strong>{result.label}</strong>
                    <span>{result.value}</span>
                    {result.interpretation ? (
                      <em
                        className={`tl-interp tl-interp--${
                          /^normal$/i.test(result.interpretation.trim()) ? "normal" : "flag"
                        }`}
                        title="Interpretation as recorded"
                      >
                        {result.interpretation}
                      </em>
                    ) : (
                      <i aria-hidden="true" />
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
      {details?.kind === "procedure" && (
        <>
          <dl className="timeline-detail-facts">
            <div>
              <dt>Date</dt>
              <dd>{formatEventDate(details.date)}</dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>{details.status ?? "Not recorded"}</dd>
            </div>
          </dl>
          <section>
            <h4>Linked results</h4>
            <ResultList
              results={details.results}
              emptyText="No linked observations recorded."
            />
          </section>
        </>
      )}
      {details?.kind === "discussion" && (
        <>
          <dl className="timeline-detail-facts">
            <div>
              <dt>Date</dt>
              <dd>{formatEventDate(details.date)}</dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>{details.status ?? "Not recorded"}</dd>
            </div>
          </dl>
          <section>
            <h4>Description</h4>
            <p>{details.description ?? "Not recorded."}</p>
          </section>
          <section>
            <h4>Associated Composition</h4>
            {details.compositionTitle ? (
              <>
                <p>
                  {details.compositionTitle}
                  {details.compositionStatus
                    ? ` · ${details.compositionStatus}`
                    : ""}
                </p>
                <h4>Evaluation note</h4>
                <p>{details.evaluationNote ?? "Evaluation note not recorded."}</p>
              </>
            ) : (
              <p>No linked Composition recorded.</p>
            )}
          </section>
        </>
      )}
      {details?.vitals?.length ? (
        <section>
          <h4>Vital signs</h4>
          <VitalsPanel vitals={details.vitals} />
        </section>
      ) : null}
      {(details?.kind === "observation" ||
        details?.kind === "observations") &&
        (details.results?.length || !details.vitals?.length) && (
        <section>
          <h4>Recorded values</h4>
          <ResultList
            results={details.results}
            emptyText="No observation values recorded."
            showDates
          />
        </section>
      )}
      {details?.kind === "vitals" && (
        <section>
          <h4>Readings</h4>
          <ResultList
            results={details.results}
            emptyText="No vital values recorded."
            showDates
          />
        </section>
      )}
    </section>
  );
}

/* ---------------------------- Item building ---------------------------- */

function categoryOf(event: TimelineEvent): Category | undefined {
  switch (event.type) {
    case "Condition":
      return "disease";
    case "MedicationRequest":
    case "MedicationAdministration":
      return "therapy";
    case "Appointment":
      return "meeting";
    case "AdverseEvent":
      return "adverse";
    case "Procedure":
      // Treatment procedures (by recorded category) join the Treatment lane;
      // other procedures are shown inside the report that references them.
      return event.treatment ? "therapy" : undefined;
    case "DiagnosticReport":
      // Only reports form the Reports lane; procedures and imaging studies
      // appear inside the report popup when the report references them.
      return "evidence";
    case "Observation":
      // Observations linked to a report/procedure are shown inside its popup.
      // Genetic variants stay on the Observations row too, so every sequenced
      // sample is visible on the timeline.
      return event.groupId && event.evidenceType !== "genomics"
        ? undefined
        : "observation";
    default:
      return undefined;
  }
}

const CODE_SYSTEM_NAMES: Record<string, string> = {
  "http://snomed.info/sct": "SNOMED CT",
  "http://loinc.org": "LOINC",
  "http://www.nlm.nih.gov/research/umls/rxnorm": "RxNorm",
  "http://hl7.org/fhir/sid/icd-10": "ICD-10",
  "http://hl7.org/fhir/sid/icd-10-cm": "ICD-10-CM",
  "http://hl7.org/fhir/sid/icd-o-3": "ICD-O-3",
  "http://www.whocc.no/atc": "ATC",
  "https://www.ebmt.org/ebmt/documents/list-chemotherapy-drugs-agents-and-regimens-v24":
    "EBMT",
};

/** "code (system)" for every recorded coding, e.g. "38341003 (SNOMED CT)". */
function codeText(codings?: TimelineEvent["codings"]): string | undefined {
  const parts = (codings ?? [])
    .filter((coding) => coding.code)
    .map((coding) => {
      const system = coding.system
        ? (CODE_SYSTEM_NAMES[coding.system] ?? coding.system)
        : "system not recorded";
      return `${coding.code} (${system})`;
    });
  return parts.length ? parts.join(", ") : undefined;
}

function joinMeta(...parts: Array<string | undefined>): string | undefined {
  return parts.filter(Boolean).join(" · ") || undefined;
}

/** Repeated administrations of one medication form a first-to-last span. */
function therapyItems(events: TimelineEvent[]): TimelineItem[] {
  const byMedication = new Map<string, TimelineEvent[]>();
  for (const event of events) {
    if (event.type !== "MedicationAdministration") continue;
    const key = event.label.trim().toLocaleLowerCase();
    byMedication.set(key, [...(byMedication.get(key) ?? []), event]);
  }

  const items: TimelineItem[] = [];
  for (const group of byMedication.values()) {
    const ordered = group
      .map((event) => ({ event, date: parseDate(event.start) }))
      .sort((left, right) =>
        (left.date?.timestamp ?? 0) - (right.date?.timestamp ?? 0),
      );
    const first = ordered[0];
    const last = ordered[ordered.length - 1];
    if (!first) continue;
    const name = first.event.label;
    if (group.length > 1) {
      items.push({
        key: `therapy/${name}/${first.event.id}`,
        category: "therapy",
        tag: "Treatment",
        icon: "therapy",
        title: name,
        meta: joinMeta(
          codeText(first.event.codings),
          first.date && last?.date
            ? `${group.length} cycles · ${formatShortDate(first.date)} – ${formatShortDate(last.date)}`
            : `${group.length} cycles`,
        ),
        start: first.date,
        end: last?.date,
      });
    } else {
      items.push({
        key: first.event.id,
        category: "therapy",
        tag: "Treatment",
        icon: "therapy",
        title: name,
        meta: joinMeta(codeText(first.event.codings), "Single administration"),
        start: first.date,
      });
    }
  }

  // Treatment procedures: a parent (e.g. a regimen) is one span; procedures
  // whose partOf points to a shown parent are counted inside it.
  const procedures = events.filter(
    (event) => event.type === "Procedure" && event.treatment,
  );
  const procedureIds = new Set(procedures.map((event) => event.id));
  for (const procedure of procedures) {
    if (procedure.partOf?.some((id) => procedureIds.has(id))) continue;
    const children = procedures
      .filter((event) => event.partOf?.includes(procedure.id))
      .map((event) => parseDate(event.start))
      .filter((date): date is DateParts => Boolean(date))
      .sort((left, right) => left.timestamp - right.timestamp);
    const start = parseDate(procedure.start) ?? children[0];
    const end = parseDate(procedure.end) ?? children.at(-1);
    const span =
      start && end && end.timestamp !== start.timestamp
        ? `${formatShortDate(start)} – ${formatShortDate(end)}`
        : undefined;
    items.push({
      key: procedure.id,
      category: "therapy",
      tag: "Treatment",
      icon: "therapy",
      title: procedure.label,
      meta: joinMeta(
        codeText(procedure.codings),
        children.length ? `${children.length} cycles` : undefined,
        span,
      ),
      start,
      end,
    });
  }

  for (const event of events) {
    if (event.type !== "MedicationRequest") continue;
    items.push({
      key: event.id,
      category: "therapy",
      tag: "Treatment",
      icon: "therapy",
      title: event.label,
      meta: joinMeta(codeText(event.codings), "Medication request"),
      start: parseDate(event.start),
      activeToday: event.activeToday,
    });
  }
  return items;
}

function evidenceItem(event: TimelineEvent): TimelineItem {
  const kind = event.evidenceType ?? "other";
  const resultCount = event.details?.results?.length ?? 0;
  // A report is shown by its recorded DiagnosticReport.category (e.g.
  // "Radiology"); the report name follows in the grey line.
  const title = event.categoryLabel ?? event.label;
  const results = resultCount
    ? `${resultCount} result${resultCount === 1 ? "" : "s"}`
    : undefined;
  return {
    key: event.id,
    category: "evidence",
    tag: "Report",
    icon: kind,
    title,
    meta: joinMeta(title !== event.label ? event.label : undefined, results),
    start: parseDate(event.start),
    popup: event.details ? event : undefined,
  };
}

/** Longest group summary before it is cut with "…". */
const OBSERVATION_SUMMARY_MAX = 90;

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** Short "name value" text for one non-vital observation. */
function observationShortValue(event: TimelineEvent): string {
  const result = event.details?.results?.[0];
  if (!result) return event.label;
  const parts = result.value.split(" · ");
  // Variants: show the allele frequency rather than "Present".
  const value = parts.find((part) => part.startsWith("VAF")) ?? parts[0];
  return value && value !== "Not recorded" ? `${result.label}: ${value}` : result.label;
}

/**
 * Standalone observations, grouped per month by their recorded
 * Observation.category. Every group reads the same way:
 * "Category (count): name value · name value…".
 */
function observationItems(events: TimelineEvent[]): TimelineItem[] {
  const months = new Map<string, TimelineEvent[]>();
  for (const event of events) {
    const date = parseDate(event.start);
    const key = date ? `${date.year}-${date.month}` : "undated";
    months.set(key, [...(months.get(key) ?? []), event]);
  }

  const items: TimelineItem[] = [];
  for (const [monthKey, monthEvents] of months) {
    const groups = new Map<
      string,
      { label: string; kind: TimelineEvidenceType; events: TimelineEvent[] }
    >();
    for (const event of monthEvents) {
      // Genetic variants (category GE) keep their Genomics group.
      const label =
        event.evidenceType === "genomics"
          ? "Genomics"
          : event.categoryLabel ?? "No category recorded";
      const key = label.toLowerCase();
      const kind: TimelineEvidenceType =
        event.evidenceType === "genomics"
          ? "genomics"
          : /laborator/.test(key)
            ? "laboratory"
            : /imaging/.test(key)
              ? "imaging"
              : "other";
      const group = groups.get(key) ?? { label, kind, events: [] };
      group.events.push(event);
      groups.set(key, group);
    }

    // Same stacking every month: categories alphabetically (Exam, Genomics,
    // Laboratory, Vital Signs…), "No category recorded" last.
    const sortedGroups = [...groups.entries()].sort(([leftKey], [rightKey]) => {
      const leftMissing = leftKey === "no category recorded";
      const rightMissing = rightKey === "no category recorded";
      if (leftMissing !== rightMissing) return leftMissing ? 1 : -1;
      return leftKey.localeCompare(rightKey);
    });
    // Monthly summaries share the month's first observation date, so their
    // vertical order never depends on which category was recorded first.
    const monthStart = parseDate([...monthEvents].sort(byNewest).at(-1)?.start);
    for (const [key, group] of sortedGroups) {
      const ordered = [...group.events].sort(byNewest);
      const vitals = ordered.filter((event) => event.measurements?.length);
      const values = [
        ...compactMeasurementText(latestMeasurements(vitals)),
        ...ordered
          .filter((event) => !event.measurements?.length)
          .map(observationShortValue),
      ];
      items.push({
        key: `observations/${monthKey}/${key}`,
        category: "observation",
        tag: "Observations",
        icon: vitals.length ? "vitals" : group.kind,
        title: truncate(
          `${group.label} (${group.events.length})${values.length ? `: ${values.join(" · ")}` : ""}`,
          OBSERVATION_SUMMARY_MAX,
        ),
        start: monthStart,
        // A single observation is shown inline with its code; only groups open a popup.
        ...(group.events.length === 1
          ? { meta: codeText(group.events[0]!.codings) }
          : { popup: observationGroupEvent(group.label, group.kind, group.events) }),
      });
    }
  }
  return items;
}

function buildItems(
  events: TimelineEvent[],
  includeObservations: boolean,
): TimelineItem[] {
  const items: TimelineItem[] = [...therapyItems(events)];
  const observations: TimelineEvent[] = [];
  for (const event of events) {
    const category = categoryOf(event);
    if (category === "disease") {
      items.push({
        key: event.id,
        category,
        tag: "Diagnosis",
        icon: "disease",
        title: event.label,
        // A single Condition needs no popup: its code and status are shown inline.
        meta: joinMeta(codeText(event.codings), event.details?.status),
        start: parseDate(event.start),
        end: parseDate(event.end),
        activeToday: event.activeToday,
      });
    } else if (category === "evidence") {
      items.push(evidenceItem(event));
    } else if (category === "adverse") {
      // A single resource: recorded code, seriousness, outcome and the
      // suspect entities it references, shown inline without a popup.
      items.push({
        key: event.id,
        category,
        tag: "Adverse event",
        icon: "adverse",
        title: event.label,
        meta: joinMeta(
          codeText(event.codings),
          event.adverse?.seriousness,
          event.adverse?.outcome,
          event.adverse?.suspects.length
            ? `Suspected: ${event.adverse.suspects.join(", ")}`
            : undefined,
        ),
        start: parseDate(event.start),
      });
    } else if (category === "meeting") {
      items.push({
        key: event.id,
        category,
        tag: "MTB meeting",
        icon: "meeting",
        // The patient's reason for discussion; the meeting title when none is recorded.
        title: event.details?.reason || event.label,
        meta: event.details?.compositionStatus
          ? `Report ${event.details.compositionStatus}`
          : undefined,
        start: parseDate(event.start),
        popup: event,
      });
    } else if (category === "observation") {
      observations.push(event);
    }
  }
  if (includeObservations) items.push(...observationItems(observations));
  return items.sort(
    (left, right) =>
      (left.start?.timestamp ?? Number.POSITIVE_INFINITY) -
        (right.start?.timestamp ?? Number.POSITIVE_INFINITY) ||
      CATEGORY_ROWS.findIndex((row) => row.id === left.category) -
        CATEGORY_ROWS.findIndex((row) => row.id === right.category),
  );
}

/* ---------------------------- Overview strip ---------------------------- */

type Scale = {
  start: number;
  end: number;
  /** Every dated point (events, today, diagnosis); gaps between them may be compressed. */
  anchors: number[];
};

/** The most recent two years of shown time fill the visible width; older history scrolls left. */
const VISIBLE_SPAN_MS = 730 * DAY_MS;
const TICK_SPACING = 110;
/** Empty stretches longer than this are compressed into a break. */
const GAP_THRESHOLD_MS = 365 * DAY_MS;
/** Real time kept visible on each side of a break. */
const GAP_CONTEXT_MS = 60 * DAY_MS;
const BREAK_WIDTH = 72;
const MONTH_MS = 30.44 * DAY_MS;

type TimeBreak = { x: number; width: number; label: string };

type TimeMap = {
  width: number;
  toX: (timestamp: number) => number;
  ticks: Array<{ timestamp: number; label: string; x: number }>;
  breaks: TimeBreak[];
};

function gapLabel(ms: number): string {
  const years = ms / (365.25 * DAY_MS);
  if (years >= 1.5) return `${Math.round(years)} yrs`;
  return `${Math.round(ms / MONTH_MS)} mo`;
}

/**
 * Piecewise time scale: real time is linear, and every empty stretch over a
 * year becomes a fixed-width break, so long histories stay compact.
 */
function buildTimeMap(scale: Scale, visibleWidth: number): TimeMap {
  const anchors = [...new Set([scale.start, ...scale.anchors, scale.end])].sort(
    (left, right) => left - right,
  );
  const shown: Array<{ from: number; to: number }> = [];
  const gaps: Array<{ ms: number }> = [];
  let segmentStart = anchors[0]!;
  for (let index = 1; index < anchors.length; index += 1) {
    const previous = anchors[index - 1]!;
    const current = anchors[index]!;
    if (current - previous > GAP_THRESHOLD_MS) {
      shown.push({ from: segmentStart, to: previous + GAP_CONTEXT_MS });
      gaps.push({ ms: current - previous });
      segmentStart = current - GAP_CONTEXT_MS;
    }
  }
  shown.push({ from: segmentStart, to: anchors[anchors.length - 1]! });

  const realTotal = shown.reduce((total, segment) => total + (segment.to - segment.from), 0);
  const breaksWidth = gaps.length * BREAK_WIDTH;
  const rate =
    realTotal <= VISIBLE_SPAN_MS
      ? Math.max(visibleWidth - breaksWidth, visibleWidth * 0.5) / Math.max(realTotal, DAY_MS)
      : visibleWidth / VISIBLE_SPAN_MS;

  const segmentX: number[] = [];
  const breaks: TimeBreak[] = [];
  let cursor = 0;
  shown.forEach((segment, index) => {
    segmentX.push(cursor);
    cursor += (segment.to - segment.from) * rate;
    const gap = gaps[index];
    if (gap) {
      breaks.push({ x: cursor, width: BREAK_WIDTH, label: gapLabel(gap.ms) });
      cursor += BREAK_WIDTH;
    }
  });
  const width = Math.round(cursor);

  const toX = (timestamp: number) => {
    for (let index = 0; index < shown.length; index += 1) {
      const segment = shown[index]!;
      if (timestamp < segment.from) {
        // Inside the break before this segment.
        return index === 0 ? 0 : breaks[index - 1]!.x + BREAK_WIDTH / 2;
      }
      if (timestamp <= segment.to) {
        return segmentX[index]! + (timestamp - segment.from) * rate;
      }
    }
    return width;
  };

  // Month ticks only on shown time, spaced for the current zoom.
  const step =
    [1, 2, 3, 6, 12, 24, 60].find(
      (candidate) => candidate * MONTH_MS * rate >= TICK_SPACING,
    ) ?? 120;
  const ticks: TimeMap["ticks"] = [];
  const first = new Date(anchors[0]!);
  const cursorDate = new Date(first.getFullYear(), first.getMonth() + 1, 1);
  let lastTickX = Number.NEGATIVE_INFINITY;
  while (cursorDate.getTime() <= scale.end) {
    const timestamp = cursorDate.getTime();
    const aligned =
      step >= 12
        ? cursorDate.getMonth() === 0 && cursorDate.getFullYear() % (step / 12) === 0
        : cursorDate.getMonth() % step === 0;
    const visible = shown.some(
      (segment) => timestamp >= segment.from && timestamp <= segment.to,
    );
    if (aligned && visible) {
      const x = toX(timestamp);
      const nearBreak = breaks.some(
        (item) => x > item.x - 40 && x < item.x + item.width + 40,
      );
      if (x - lastTickX >= TICK_SPACING * 0.6 && !nearBreak) {
        ticks.push({
          timestamp,
          x,
          label:
            step >= 12
              ? String(cursorDate.getFullYear())
              : formatMonth(cursorDate.getFullYear(), cursorDate.getMonth()),
        });
        lastTickX = x;
      }
    }
    cursorDate.setMonth(cursorDate.getMonth() + 1);
  }

  return { width, toX, ticks, breaks };
}

/** Stacks overlapping therapy spans into tracks (in pixels). */
function therapyTracks(
  items: TimelineItem[],
  toX: (timestamp: number) => number,
): Map<string, number> {
  const tracks: number[] = [];
  const assigned = new Map<string, number>();
  for (const item of items) {
    if (!item.start) continue;
    const start = toX(item.start.timestamp);
    const end = item.end ? toX(item.end.timestamp) : start;
    let track = tracks.findIndex((trackEnd) => trackEnd + 6 < start);
    if (track < 0) {
      track = tracks.length;
      tracks.push(end);
    } else {
      tracks[track] = end;
    }
    assigned.set(item.key, track);
  }
  return assigned;
}

function useTimeMap(scale: Scale, labelColumn: number) {
  const frameRef = useRef<HTMLDivElement>(null);
  const [frameWidth, setFrameWidth] = useState(900);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setFrameWidth(Math.floor(entry.contentRect.width));
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  const visibleWidth = Math.max(320, frameWidth - labelColumn - 16);
  const map = useMemo(() => buildTimeMap(scale, visibleWidth), [scale, visibleWidth]);

  // Open at the most recent end (today); earlier history is to the left.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (frame) frame.scrollLeft = frame.scrollWidth;
  }, [map.width]);

  return { frameRef, map };
}

/** Break markers drawn in every track; the axis variant carries the label. */
function TimeBreaks({ breaks, labelled = false }: { breaks: TimeBreak[]; labelled?: boolean }) {
  return (
    <>
      {breaks.map((item) => (
        <span
          className={`tl-break${labelled ? " is-labelled" : ""}`}
          key={item.x}
          style={{ left: item.x, width: item.width }}
          title={labelled ? `${item.label} without recorded events` : undefined}
        >
          {labelled && <span>… {item.label} …</span>}
        </span>
      ))}
    </>
  );
}

function OverviewStrip({
  items,
  scale,
  todayTimestamp,
  diagnosisTimestamp,
  rows,
  onFocus,
}: {
  items: TimelineItem[];
  scale: Scale;
  todayTimestamp: number;
  diagnosisTimestamp?: number;
  rows: Array<{ id: Category; label: string }>;
  onFocus: (item: TimelineItem) => void;
}) {
  const { frameRef, map } = useTimeMap(scale, 118);
  const trackWidth = map.width;
  const ticks = map.ticks;
  const therapy = items.filter((item) => item.category === "therapy");
  const tracks = therapyTracks(therapy, map.toX);
  const trackCount = Math.max(1, ...[...tracks.values()].map((track) => track + 1));

  return (
    <div className="tl-overview" ref={frameRef} aria-label="Timeline overview">
      <div className="tl-overview-axis">
        <span className="tl-overview-label" />
        <div className="tl-overview-track" style={{ width: trackWidth }}>
          <TimeBreaks breaks={map.breaks} labelled />
          {ticks.map((tick) => (
            <span
              className="tl-tick"
              key={tick.timestamp}
              style={{ left: tick.x }}
            >
              {tick.label}
            </span>
          ))}
        </div>
      </div>
      {rows.map((row) => {
        const rowItems = items.filter((item) => item.category === row.id && item.start);
        return (
          <div className={`tl-overview-row tl-overview-row--${row.id}`} key={row.id}>
            <span className="tl-overview-label">
              <ItemIconSvg icon={row.id} />
              {row.label}
            </span>
            <div
              className="tl-overview-track"
              style={{
                width: trackWidth,
                ...(row.id === "therapy"
                  ? { height: Math.max(22, 8 + trackCount * 10) }
                  : {}),
              }}
            >
              <TimeBreaks breaks={map.breaks} />
              {ticks.map((tick) => (
                <span
                  className="tl-gridline"
                  key={tick.timestamp}
                  style={{ left: tick.x }}
                />
              ))}
              {rowItems.map((item) => {
                const left = map.toX(item.start!.timestamp);
                const title = `${item.title} · ${formatShortDate(item.start!)}`;
                if (row.id === "therapy" && item.end) {
                  const width = Math.max(4, map.toX(item.end.timestamp) - left);
                  return (
                    <button
                      type="button"
                      className="tl-mark tl-mark--bar"
                      key={item.key}
                      title={`${item.title} · ${item.meta ?? ""}`}
                      aria-label={`${item.title}, ${item.meta ?? ""}`}
                      style={{
                        left,
                        width,
                        top: 5 + (tracks.get(item.key) ?? 0) * 10,
                      }}
                      onClick={() => onFocus(item)}
                    />
                  );
                }
                return (
                  <button
                    type="button"
                    className={`tl-mark tl-mark--${row.id === "disease" ? "diamond" : "dot"}`}
                    key={item.key}
                    title={title}
                    aria-label={title}
                    style={{
                      left,
                      ...(row.id === "therapy"
                        ? { top: 4 + (tracks.get(item.key) ?? 0) * 10 }
                        : {}),
                    }}
                    onClick={() => onFocus(item)}
                  />
                );
              })}
              <span
                className="tl-today-line"
                style={{ left: map.toX(todayTimestamp) }}
                aria-hidden="true"
              />
            </div>
          </div>
        );
      })}
      <div className="tl-overview-legend">
        <span className="tl-overview-label" />
        <div
          className="tl-overview-track tl-overview-track--legend"
          style={{ width: trackWidth }}
        >
          <span
            className="tl-today-label"
            style={{ left: map.toX(todayTimestamp) }}
          >
            Today
          </span>
        </div>
      </div>
    </div>
  );
}

/* ----------------------------- Expanded story ----------------------------- */

const STORY_LABEL_COLUMN = 132;
const STORY_ROW_HEIGHT = 26;
const STORY_LABEL_MAX = 280;
/** Marker or icon, gaps, padding and border around the label text. */
const STORY_LABEL_CHROME = 48;
const STORY_GAP = 8;

let measureContext: CanvasRenderingContext2D | null | undefined;

/** Rendered width of a label, so items can be packed without overlapping. */
function labelWidth(text: string): number {
  if (measureContext === undefined) {
    measureContext = document.createElement("canvas").getContext("2d");
  }
  if (!measureContext) return text.length * 6.4;
  // Measure in the font the page actually renders.
  measureContext.font = `500 11px ${getComputedStyle(document.body).fontFamily}`;
  return measureContext.measureText(text).width;
}

type PlacedItem = {
  item: TimelineItem;
  /** Exact date position. */
  x: number;
  /** End of a treatment span, when there is one. */
  barEnd?: number;
  labelLeft: number;
  labelWidth: number;
  /** Label sits inside the treatment bar. */
  labelInside: boolean;
  row: number;
};

/** Greedy packing: each item goes to the first sub-row where it fits. */
function layoutLane(
  items: TimelineItem[],
  toX: (timestamp: number) => number,
  trackWidth: number,
): { placed: PlacedItem[]; rows: number } {
  const rowEnds: number[] = [];
  const placed: PlacedItem[] = [];
  const ordered = [...items]
    .filter((item) => item.start)
    .sort((left, right) => left.start!.timestamp - right.start!.timestamp);

  for (const item of ordered) {
    const x = toX(item.start!.timestamp);
    const barEnd =
      item.category === "therapy" && item.end ? toX(item.end.timestamp) : undefined;
    const width = Math.min(
      STORY_LABEL_MAX,
      Math.ceil(labelWidth(item.title)) + STORY_LABEL_CHROME,
    );
    const labelInside = barEnd !== undefined && barEnd - x >= width;
    let labelLeft = labelInside
      ? x
      : barEnd !== undefined
        ? barEnd + 4
        : x - 7;
    if (labelLeft + width > trackWidth) labelLeft = Math.max(0, trackWidth - width);
    const left = Math.min(x, labelLeft);
    const right = Math.max(barEnd ?? x, labelLeft + width);
    let row = rowEnds.findIndex((end) => end + STORY_GAP <= left);
    if (row < 0) {
      row = rowEnds.length;
      rowEnds.push(right);
    } else {
      rowEnds[row] = right;
    }
    placed.push({ item, x, barEnd, labelLeft, labelWidth: width, labelInside, row });
  }
  return { placed, rows: Math.max(1, rowEnds.length) };
}

function StoryView({
  items,
  scale,
  todayTimestamp,
  diagnosisTimestamp,
  rows,
  onOpen,
}: {
  items: TimelineItem[];
  scale: Scale;
  todayTimestamp: number;
  diagnosisTimestamp?: number;
  rows: Array<{ id: Category; label: string }>;
  onOpen: (item: TimelineItem) => void;
}) {
  const { frameRef, map } = useTimeMap(scale, STORY_LABEL_COLUMN);
  const trackWidth = map.width;
  const toX = map.toX;
  const ticks = map.ticks;
  const lanes = rows.map((row) => ({
    ...row,
    ...layoutLane(
      items.filter((item) => item.category === row.id),
      toX,
      trackWidth,
    ),
  }));

  const guides = (
    <>
      <TimeBreaks breaks={map.breaks} />
      {ticks.map((tick) => (
        <span
          className="tl-gridline"
          key={tick.timestamp}
          style={{ left: toX(tick.timestamp) }}
        />
      ))}
      <span
        className="tl-today-line"
        style={{ left: toX(todayTimestamp) }}
        aria-hidden="true"
      />
    </>
  );

  return (
    <div className="tl-story" ref={frameRef} aria-label="Patient story">
      <div className="tl-story-axis">
        <span className="tl-story-label" />
        <div className="tl-story-track" style={{ width: trackWidth }}>
          <TimeBreaks breaks={map.breaks} labelled />
          {ticks.map((tick) => (
            <span
              className="tl-tick"
              key={tick.timestamp}
              style={{ left: toX(tick.timestamp) }}
            >
              {tick.label}
            </span>
          ))}
          <span className="tl-today-label" style={{ left: toX(todayTimestamp) }}>
            Today
          </span>
        </div>
      </div>

      {lanes.map((lane) => (
        <div className={`tl-story-lane tl-story-lane--${lane.id}`} key={lane.id}>
          <span className="tl-story-label">
            <ItemIconSvg icon={lane.id} />
            <span>
              {lane.label}
              <small>{lane.placed.length}</small>
            </span>
          </span>
          <div
            className="tl-story-track"
            style={{
              width: trackWidth,
              height: lane.rows * STORY_ROW_HEIGHT + 10,
            }}
          >
            {guides}
            {lane.placed.length === 0 && (
              <span className="tl-story-empty">None recorded</span>
            )}
            {lane.placed.map((placed) => {
              const { item } = placed;
              const top = 5 + placed.row * STORY_ROW_HEIGHT;
              const title = [
                item.title,
                item.start ? formatShortDate(item.start) : undefined,
                item.meta,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <div key={item.key}>
                  {placed.barEnd !== undefined && (
                    <span
                      className="tl-story-bar"
                      style={{
                        left: placed.x,
                        width: Math.max(6, placed.barEnd - placed.x),
                        top,
                      }}
                      aria-hidden="true"
                    />
                  )}
                  <button
                    type="button"
                    className={`tl-story-item${placed.labelInside ? " is-inside" : ""}${placed.barEnd !== undefined ? " is-span" : ""}`}
                    style={{
                      left: placed.labelLeft,
                      maxWidth: placed.labelWidth,
                      top,
                    }}
                    title={title}
                    aria-label={title}
                    onClick={() => onOpen(item)}
                  >
                    {placed.barEnd === undefined && (
                      <i
                        className={`tl-story-marker${item.category === "disease" ? " is-diamond" : ""}`}
                        aria-hidden="true"
                      />
                    )}
                    {item.category === "evidence" || item.category === "observation" ? (
                      <ItemIconSvg icon={item.icon} />
                    ) : null}
                    <span>{item.title}</span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------- Timeline ------------------------------- */

function FilterMenu({
  selected,
  counts,
  onToggle,
}: {
  selected: Set<Category>;
  counts: Map<Category, number>;
  onToggle: (category: Category) => void;
}) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const closeOnOutside = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", closeOnOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("mousedown", closeOnOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  return (
    <div className="tl-filter" ref={menuRef}>
      <button
        type="button"
        className={`tl-toggle${open ? " is-on" : ""}`}
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((current) => !current)}
      >
        <svg className="tl-icon" viewBox="0 0 20 20" aria-hidden="true">
          <path d="M3 4.5h14l-5.5 6.5v5l-3 1.5v-6.5z" />
        </svg>
        Filter
        <span className="tl-filter-count">
          {selected.size}/{CATEGORY_ROWS.length}
        </span>
      </button>
      {open && (
        <div className="tl-filter-menu" role="group" aria-label="Event types">
          {CATEGORY_ROWS.map((row) => (
            <label className={`tl-filter-option tl-filter-option--${row.id}`} key={row.id}>
              <input
                type="checkbox"
                checked={selected.has(row.id)}
                onChange={() => onToggle(row.id)}
              />
              <ItemIconSvg icon={row.id} />
              <span>{row.label}</span>
              <small>{counts.get(row.id) ?? 0}</small>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

export function PatientTimeline({
  events,
  diagnosisDate,
  aside,
  asideReturnLabel,
  renderMeetingDetail,
  isAsideMeeting,
  renderMedia,
}: {
  events: TimelineEvent[];
  diagnosisDate?: string;
  /** Rendered next to the event list (right half), e.g. the variants panel. */
  aside?: ReactNode;
  /** When set, an opened detail shows a button with this label that returns to the aside. */
  asideReturnLabel?: string;
  /** Renders an opened MTB meeting (e.g. its report) instead of the default detail. */
  renderMeetingDetail?: (event: TimelineEvent, close: () => void, closeLabel?: string) => ReactNode;
  /** True when the meeting is the one already shown in the aside: opening it just returns to the aside. */
  isAsideMeeting?: (event: TimelineEvent) => boolean;
  /** Renders a report's linked images (the caller loads them). */
  renderMedia?: (media: NonNullable<TimelineEventDetails["media"]>) => ReactNode;
}) {
  // Opens expanded (readable story); users can minimize to the compact strip.
  const [expanded, setExpanded] = useState(true);
  const [selected, setSelected] = useState<Set<Category>>(
    () => new Set(DEFAULT_CATEGORIES),
  );
  // The opened item is shown in the right column (master–detail).
  const [openItem, setOpenItem] = useState<TimelineItem | null>(null);
  const selectedEvent = openItem?.popup ?? null;
  const closeDetail = () => setOpenItem(null);
  const openDetail = (item: TimelineItem) => {
    if (item.popup?.type === "Appointment" && isAsideMeeting?.(item.popup)) {
      setOpenItem(null);
      document.getElementById("timeline-detail")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }
    setOpenItem(item);
  };
  // Bring the detail into view when it opens (e.g. from the timeline above).
  useEffect(() => {
    if (!openItem) return;
    document
      .getElementById("timeline-detail")
      ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [openItem?.key]);
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const today = useMemo(() => new Date(), []);

  useEffect(() => {
    if (!selectedEvent) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeDetail();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [selectedEvent]);

  useEffect(() => {
    if (!highlighted) return;
    const timer = window.setTimeout(() => setHighlighted(null), 1800);
    return () => window.clearTimeout(timer);
  }, [highlighted]);

  const allItems = useMemo(() => buildItems(events, true), [events]);
  const counts = useMemo(() => {
    const result = new Map<Category, number>();
    for (const item of allItems) {
      result.set(item.category, (result.get(item.category) ?? 0) + 1);
    }
    return result;
  }, [allItems]);
  const items = allItems.filter((item) => selected.has(item.category));
  const rows = CATEGORY_ROWS.filter((row) => selected.has(row.id));
  const diagnosis = parseDate(diagnosisDate);

  // The time scale covers every event (not only the filtered ones), so
  // toggling filters does not shift positions.
  const scale = useMemo<Scale | undefined>(() => {
    const stamps = allItems.flatMap((item) =>
      [item.start?.timestamp, item.end?.timestamp].filter(
        (value): value is number => value !== undefined,
      ),
    );
    if (!stamps.length) return undefined;
    stamps.push(today.getTime());
    if (diagnosis) stamps.push(diagnosis.timestamp);
    const min = Math.min(...stamps);
    const max = Math.max(...stamps);
    // Margin relative to the visible two-year window, not the whole history.
    const padding = Math.max(Math.min(max - min, 730 * DAY_MS) * 0.02, 15 * DAY_MS);
    return { start: min - padding, end: max + padding, anchors: stamps };
  }, [allItems, today, diagnosis?.timestamp]);

  // The list reads newest first; undated items stay at the end.
  const categoryRank = (item: TimelineItem) =>
    CATEGORY_ROWS.findIndex((row) => row.id === item.category);
  // Adverse events and observations are always listed, even when hidden in the timeline.
  // Genomics observations are left out: the variants panel shows them.
  const listItems = allItems.filter(
    (item) =>
      (selected.has(item.category) || ALWAYS_LISTED.includes(item.category)) &&
      !(item.category === "observation" && item.icon === "genomics"),
  ).sort(
    (left, right) =>
      (right.start?.timestamp ?? Number.NEGATIVE_INFINITY) -
        (left.start?.timestamp ?? Number.NEGATIVE_INFINITY) ||
      categoryRank(left) - categoryRank(right),
  );
  // Today's status as recorded on the resources, whatever the filter.
  const activeItems = allItems
    .filter((item) => item.activeToday)
    .sort(
      (left, right) =>
        categoryRank(left) - categoryRank(right) ||
        (right.start?.timestamp ?? 0) - (left.start?.timestamp ?? 0),
    );

  // Month groups for the list.
  const months: Array<{ key: string; label: string; items: TimelineItem[] }> = [];
  for (const item of listItems) {
    const key = item.start ? `${item.start.year}-${item.start.month}` : "undated";
    const label = item.start
      ? formatLongMonth(item.start.year, item.start.month)
      : "Date not recorded";
    const current = months[months.length - 1];
    if (current?.key === key) current.items.push(item);
    else months.push({ key, label, items: [item] });
  }
  const rowContent = (item: TimelineItem, dateText: string, meta = item.meta) => (
    <>
      <time>{dateText}</time>
      <span className={`tl-tag tl-tag--${item.category}`}>
        <ItemIconSvg icon={item.icon} />
        {item.tag}
      </span>
      <span className="tl-title">
        {item.title}
        {item.subtitle && <small>{item.subtitle}</small>}
        {meta && <span className="tl-meta">{meta}</span>}
      </span>
    </>
  );

  const focusItem = (item: TimelineItem) => {
    setHighlighted(item.key);
    rowRefs.current
      .get(item.key)
      ?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const toggleCategory = (category: Category) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(category)) next.delete(category);
      else next.add(category);
      return next;
    });

  return (
    <div className="tl tl-layout">
      <section className="tl-card tl-card--overview" aria-label="Patient timeline">
        <div className="tl-card-heading">
          <div>
            <h2>Patient timeline</h2>
          </div>
          <div className="tl-card-actions">
            <button
              type="button"
              className={`tl-toggle${expanded ? " is-on" : ""}`}
              aria-pressed={expanded}
              onClick={() => setExpanded((current) => !current)}
            >
              <svg className="tl-icon" viewBox="0 0 20 20" aria-hidden="true">
                {expanded ? (
                  <path d="M8 3v5H3M12 17v-5h5M8 8 3 3M12 12l5 5" />
                ) : (
                  <path d="M3 8V3h5M17 12v5h-5M3 3l5 5M17 17l-5-5" />
                )}
              </svg>
              {expanded ? "Minimize" : "Expand"}
            </button>
            <FilterMenu
              selected={selected}
              counts={counts}
              onToggle={toggleCategory}
            />
          </div>
        </div>
        {scale && rows.length > 0 && expanded ? (
          <StoryView
            items={items}
            scale={scale}
            todayTimestamp={today.getTime()}
            diagnosisTimestamp={diagnosis?.timestamp}
            rows={rows}
            onOpen={(item) =>
              item.popup ? openDetail(item) : focusItem(item)
            }
          />
        ) : scale && rows.length > 0 ? (
          <OverviewStrip
            items={items}
            scale={scale}
            todayTimestamp={today.getTime()}
            diagnosisTimestamp={diagnosis?.timestamp}
            rows={rows}
            onFocus={focusItem}
          />
        ) : (
          <p className="tl-empty">
            {scale
              ? "No event types selected. Use Filter to choose what to show."
              : "No dated events recorded for this patient."}
          </p>
        )}
      </section>

      <section className="tl-card tl-card--list" aria-label="Clinical record by date">
        <div className="tl-card-heading">
          <div>
            <h2>Clinical record</h2>
            <p>
              {listItems.length} entr{listItems.length === 1 ? "y" : "ies"}
            </p>
          </div>
        </div>
        <div className="tl-active" aria-label="Active conditions and medication">
          <h3>Active today</h3>
          {activeItems.length ? (
            <div className="tl-active-columns">
              {[
                { title: "Conditions", items: activeItems.filter((item) => item.category !== "therapy") },
                { title: "Medication", items: activeItems.filter((item) => item.category === "therapy") },
              ].map((group) => (
                <section key={group.title} className="tl-active-group">
                  <h4>{group.title}</h4>
                  {group.items.length ? (
                    <ul>
                      {[...group.items]
                        // The cancer diagnosis leads the conditions.
                        .sort((left, right) => Number(CANCER_TERMS.test(right.title)) - Number(CANCER_TERMS.test(left.title)))
                        .map((item) => {
                          const cancer = item.category === "disease" && CANCER_TERMS.test(item.title);
                          // Conditions show their recorded status; medication its recorded detail.
                          const metaParts = item.meta?.split(" · ") ?? [];
                          const detail = item.category === "disease" ? metaParts.at(-1) : item.meta;
                          const since = item.start ? `since ${formatShortDate(item.start)}` : undefined;
                          return (
                            <li key={item.key} className={`tl-active-item tl-active-item--${item.category}${cancer ? " is-cancer" : ""}`}>
                              <button
                                type="button"
                                onClick={() => (item.popup ? openDetail(item) : focusItem(item))}
                                aria-haspopup={item.popup ? "dialog" : undefined}
                              >
                                <span className="tl-active-dot" aria-hidden="true" />
                                <span className="tl-active-text">
                                  <strong>{item.title}</strong>
                                  <small>{[detail, since].filter(Boolean).join(" · ")}</small>
                                </span>
                              </button>
                            </li>
                          );
                        })}
                    </ul>
                  ) : (
                    <p className="tl-empty">None recorded.</p>
                  )}
                </section>
              ))}
            </div>
          ) : (
            <p className="tl-empty">No active conditions or medication recorded.</p>
          )}
        </div>
        {months.length ? (
          <ol className="tl-list">
            {months.map((month) => (
              <li className="tl-month" key={month.key}>
                <h3>{month.label}</h3>
                <ul>
                  {month.items.map((item) => {
                    const content = rowContent(
                      item,
                      item.start ? formatDay(item.start) : "—",
                    );
                    return (
                      <li
                        key={item.key}
                        ref={(node) => {
                          if (node) rowRefs.current.set(item.key, node);
                          else rowRefs.current.delete(item.key);
                        }}
                        className={`tl-row tl-row--${item.category}${highlighted === item.key ? " is-highlighted" : ""}${openItem?.key === item.key ? " is-open" : ""}`}
                      >
                        {item.popup ? (
                          <button
                            type="button"
                            className="tl-row-main"
                            onClick={() => openDetail(item)}
                            aria-expanded={openItem?.key === item.key}
                            aria-controls="timeline-detail"
                          >
                            {content}
                          </button>
                        ) : (
                          <div className="tl-row-main">{content}</div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </li>
            ))}
          </ol>
        ) : (
          <p className="tl-empty">No entries for the selected types.</p>
        )}
      </section>

      {(selectedEvent || aside) && (
        <div
          id="timeline-detail"
          className={`tl-aside${selectedEvent ? " is-detail" : ""}`}
        >
          {selectedEvent && selectedEvent.type === "Appointment" && renderMeetingDetail ? (
            <div key={openItem!.key}>
              {renderMeetingDetail(selectedEvent, closeDetail, aside ? asideReturnLabel : undefined)}
            </div>
          ) : selectedEvent && (
            <TimelineEventDetail
              key={openItem!.key}
              event={selectedEvent}
              tag={openItem!.tag}
              onClose={closeDetail}
              closeLabel={aside ? asideReturnLabel : undefined}
              renderMedia={renderMedia}
            />
          )}
          {/* Kept mounted while a detail is open so its state (e.g. a draft being edited) survives. */}
          {aside && <div hidden={Boolean(selectedEvent)}>{aside}</div>}
        </div>
      )}
    </div>
  );
}
