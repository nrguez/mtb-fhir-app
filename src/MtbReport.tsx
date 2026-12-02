import { useEffect, useState, type ReactNode } from "react";
import { getFhirCacheValue, invalidateFhirCache, setFhirCacheValue } from "./fhir";
import {
  APP_CODES,
  type Coding,
  type Composition,
  type Concept,
  FHIR_JSON,
  fetchCompletedAgendaPatients,
  getParticipants,
  hasCoding,
  isFinal,
  isForAppointment,
  MTB_REPORT_TYPE,
  newReportComposition,
  REASON_SECTION,
  REASON_TITLE,
  type Participant,
  type Reference,
  type ReportAppointment,
  reportSearchUrl,
  requestError,
  saveComposition,
  type Section,
  escapeHtml,
  textToXhtml,
  xhtml,
  xhtmlToText,
} from "./reportStore";
import { buildVariantSummary, readVariant, type VariantDetail } from "./genomics";
import { advanceAppointmentStatus } from "./Meetings";
import {
  conceptLabel,
  createPatientQueries,
  fetchFhirPage,
  formatDate,
  getAge,
  getLatestActiveCancerDiagnosis,
} from "./PatientDetail";

/*
 * Molecular tumor board report (B6–B8), docked in the right half of the
 * meeting workspace. One Composition per patient and meeting:
 * `subject` → Patient, `event.detail` → Appointment, author = the meeting
 * coordinator. No Encounter is created.
 *
 * Generated sections (from recorded data only): Patient, Meeting
 * participants, Relevant gene variants (most recent sample on or before
 * the meeting date). Free-text sections typed by the user: Treatments
 * considered and Evidence considered (shown as "Discussion points") and
 * Conclusion. Any other recorded section is kept unchanged on save.
 *
 * Save: POST (first time) / PUT with status `preliminary`. Finish: PUT
 * with status `final`. Saving a final report again gives `amended`.
 * After Finish, when every agenda patient has a final report for this
 * Appointment, the Appointment is set to `fulfilled`.
 */

type Json = Record<string, unknown>;

type ReportPatient = {
  resourceType?: string;
  id?: string;
  name?: Array<{ family?: string; given?: string[]; text?: string }>;
  identifier?: Array<{ value?: string }>;
  gender?: string;
  birthDate?: string;
};

type ReportCondition = { resourceType?: string; id?: string; code?: unknown; [key: string]: unknown };

type ReportVariant = VariantDetail & { observationId?: string };

type VariantSnapshot = {
  sample?: { date?: string; type: string; reference?: string };
  variants: ReportVariant[];
};

const PATIENT_SECTION: Coding = { system: APP_CODES, code: "mtb-report-patient", display: "Patient" };
const PARTICIPANTS_SECTION: Coding = {
  system: APP_CODES,
  code: "mtb-report-participants",
  display: "Meeting participants",
};
const VARIANTS_SECTION: Coding = {
  system: APP_CODES,
  code: "mtb-report-variants",
  display: "Relevant gene variants",
};

type FreeTextKey = "reason" | "treatments" | "evidence" | "conclusion";

/** Free-text sections. Recorded sections are matched by code, else by their exact title. */
const FREE_TEXT: Array<{ key: FreeTextKey; title: string; coding: Coding; titles: RegExp }> = [
  {
    key: "reason",
    title: REASON_TITLE,
    coding: REASON_SECTION,
    titles: /^reason for discussion$/i,
  },
  {
    key: "treatments",
    title: "Treatments considered",
    coding: { system: APP_CODES, code: "mtb-report-treatments-considered", display: "Treatments considered" },
    titles: /^treatments considered$/i,
  },
  {
    key: "evidence",
    title: "Evidence considered",
    coding: { system: APP_CODES, code: "mtb-report-evidence-considered", display: "Evidence considered" },
    titles: /^evidence considered$/i,
  },
  {
    key: "conclusion",
    title: "Conclusion",
    coding: { system: "http://loinc.org", code: "51848-0", display: "Evaluation note" },
    titles: /^conclusion$/i,
  },
];

const EMPTY_TEXT: Record<FreeTextKey, string> = { reason: "", treatments: "", evidence: "", conclusion: "" };

function findFreeTextIndex(sections: Section[], key: FreeTextKey): number {
  const definition = FREE_TEXT.find((item) => item.key === key)!;
  const byCode = sections.findIndex((section) => hasCoding(section.code, definition.coding));
  if (byCode >= 0) return byCode;
  return sections.findIndex((section) => definition.titles.test(section.title?.trim() ?? ""));
}

function patientName(patient: ReportPatient): string {
  const name = patient.name?.[0];
  return (
    name?.text ||
    [...(name?.given ?? []), name?.family].filter(Boolean).join(" ") ||
    "Unknown patient"
  );
}

function readFreeText(composition: Composition | null): Record<FreeTextKey, string> {
  const sections = composition?.section ?? [];
  const values = { ...EMPTY_TEXT };
  for (const { key } of FREE_TEXT) {
    const section = sections[findFreeTextIndex(sections, key)];
    // Sections saved empty carry a placeholder narrative with status "empty".
    values[key] = section && section.text?.status !== "empty" ? xhtmlToText(section.text?.div) : "";
  }
  return values;
}

type PatientFacts = Array<[label: string, value: string]>;

function patientFacts(
  patient: ReportPatient,
  diagnosis: ReportCondition | undefined,
  meetingDate?: string,
  forRecord = false,
): PatientFacts {
  return [
    ["Name", patientName(patient)],
    ["MRN", patient.identifier?.find((item) => item.value)?.value ?? "Not recorded"],
    ["Sex", patient.gender ?? "Not recorded"],
    ["Date of birth", (forRecord ? patient.birthDate : formatDate(patient.birthDate)) ?? "Not recorded"],
    ["Age at meeting", getAge(patient.birthDate, meetingDate)],
    ["Primary diagnosis", (diagnosis && conceptLabel(diagnosis.code)) ?? "Not recorded"],
  ];
}

/** ISO-style date and time for stored narrative, independent of the browser locale. */
function recordDateTime(value?: string): string {
  return value ? value.replace("T", " ").slice(0, 16) : "date not recorded";
}

/** Meeting date without time, in the browser locale (e.g. "Sep 4, 2025"). */
function meetingDay(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
}

function formatVaf(vaf?: number): string {
  return vaf === undefined ? "—" : `${Math.round(vaf * 1000) / 10}%`;
}

async function fetchAllPages(url: string, resourceType: string, signal: AbortSignal): Promise<Json[]> {
  const resources: Json[] = [];
  let next: string | null = url;
  while (next) {
    const page: { resources: Json[]; next: string | null } = await fetchFhirPage<Json>(next, resourceType, signal);
    resources.push(...page.resources);
    next = page.next;
  }
  return resources;
}

function observationDate(observation: Json): string | undefined {
  const period = observation.effectivePeriod as { start?: string } | undefined;
  return (
    (observation.effectiveDateTime as string | undefined) ??
    period?.start ??
    (observation.issued as string | undefined)
  );
}

/**
 * Variants of the most recent sample collected on or before the meeting
 * date, grouped the same way as the patient's variant panel.
 */
function buildVariantSnapshot(observations: Json[], specimens: Json[], meetingDate?: string): VariantSnapshot {
  const summary = buildVariantSummary(observations, specimens);
  const cutoff = meetingDate?.slice(0, 10);
  const eligible = summary.samples.filter(
    (sample) => sample.date && (!cutoff || sample.date.slice(0, 10) <= cutoff),
  );
  const sample = eligible.at(-1);
  if (!sample) return { variants: [] };
  const variants: ReportVariant[] = [];
  for (const observation of observations) {
    const specimenRef = (observation.specimen as Reference | undefined)?.reference;
    const key = specimenRef ?? `unspecified:${observationDate(observation) ?? "undated"}`;
    if (key !== sample.key) continue;
    const variant = readVariant(observation);
    if (variant) {
      variants.push({ ...variant, observationId: typeof observation.id === "string" ? observation.id : undefined });
    }
  }
  variants.sort(
    (left, right) =>
      (right.classRank ?? 0) - (left.classRank ?? 0) || left.label.localeCompare(right.label),
  );
  return {
    sample: {
      date: sample.date,
      type: sample.type,
      reference: sample.key.startsWith("Specimen/") ? sample.key : undefined,
    },
    variants,
  };
}

function buildGeneratedSections(
  facts: PatientFacts,
  diagnosis: ReportCondition | undefined,
  appointment: ReportAppointment,
  participants: Participant[],
  snapshot: VariantSnapshot,
): Array<[Coding, Section]> {
  const patient: Section = {
    title: "Patient",
    code: { coding: [PATIENT_SECTION] },
    text: {
      status: "generated",
      div: xhtml(
        `<ul>${facts
          .map(([label, value]) => `<li>${escapeHtml(label)}: ${escapeHtml(value)}</li>`)
          .join("")}</ul>`,
      ),
    },
    ...(diagnosis?.id
      ? { entry: [{ reference: `Condition/${diagnosis.id}`, display: conceptLabel(diagnosis.code) }] }
      : {}),
  };

  const participantSection: Section = {
    title: "Meeting participants",
    code: { coding: [PARTICIPANTS_SECTION] },
    text: {
      status: "generated",
      div: xhtml(
        `<p>${escapeHtml(appointment.description || "MTB meeting")}, ${escapeHtml(
          recordDateTime(appointment.start),
        )}</p><ul>${participants
          .map(
            (participant) =>
              `<li>${escapeHtml(participant.name)}${
                participant.role ? ` (${escapeHtml(participant.role)})` : ""
              }</li>`,
          )
          .join("")}</ul>`,
      ),
    },
    ...(participants.some((participant) => participant.reference)
      ? {
          entry: participants
            .filter((participant) => participant.reference)
            .map((participant) => ({ reference: participant.reference, display: participant.name })),
        }
      : {}),
  };

  const { sample, variants } = snapshot;
  const variantSection: Section = {
    title: "Relevant gene variants",
    code: { coding: [VARIANTS_SECTION] },
    text: {
      status: "generated",
      div: sample
        ? xhtml(
            `<p>Sample: ${escapeHtml(sample.type)}, collected ${escapeHtml(
              sample.date?.slice(0, 10) ?? "date not recorded",
            )}</p><table><tr><th>Gene</th><th>Protein change</th><th>Consequence</th><th>Classification</th><th>VAF</th></tr>${variants
              .map(
                (variant) =>
                  `<tr><td>${escapeHtml(variant.gene ?? variant.label)}</td><td>${escapeHtml(
                    variant.protein ?? "—",
                  )}</td><td>${escapeHtml(variant.consequence ?? "—")}</td><td>${escapeHtml(
                    variant.classification ?? "Not recorded",
                  )}</td><td>${formatVaf(variant.vaf)}</td></tr>`,
              )
              .join("")}</table>`,
          )
        : xhtml("<p>No variant results recorded on or before the meeting date.</p>"),
    },
    ...(variants.some((variant) => variant.observationId) || sample?.reference
      ? {
          entry: [
            ...(sample?.reference ? [{ reference: sample.reference, display: sample.type }] : []),
            ...variants
              .filter((variant) => variant.observationId)
              .map((variant) => ({ reference: `Observation/${variant.observationId}`, display: variant.label })),
          ],
        }
      : {}),
  };

  return [
    [PATIENT_SECTION, patient],
    [PARTICIPANTS_SECTION, participantSection],
    [VARIANTS_SECTION, variantSection],
  ];
}

/**
 * Replaces the generated sections in place (or inserts them at the top),
 * writes changed free-text sections, and keeps every other recorded section.
 */
function mergeSections(
  current: Section[],
  generated: Array<[Coding, Section]>,
  text: Record<FreeTextKey, string>,
  saved: Record<FreeTextKey, string>,
): Section[] {
  const sections = [...current];
  generated.forEach(([coding, section], position) => {
    const index = sections.findIndex((item) => hasCoding(item.code, coding));
    if (index >= 0) sections[index] = section;
    else sections.splice(position, 0, section);
  });
  for (const definition of FREE_TEXT) {
    const value = text[definition.key];
    const index = findFreeTextIndex(sections, definition.key);
    const narrative = value.trim()
      ? { status: "additional", div: textToXhtml(value) }
      : { status: "empty", div: xhtml("<p>Not recorded.</p>") };
    if (index >= 0) {
      if (value !== saved[definition.key]) sections[index] = { ...sections[index], text: narrative };
    } else if (value.trim()) {
      const section = { title: definition.title, code: { coding: [definition.coding] }, text: narrative };
      // The reason for discussion leads the report; the other texts follow the generated sections.
      if (definition.key === "reason") sections.unshift(section);
      else sections.push(section);
    }
  }
  return sections;
}

const STATUS_LABELS: Record<string, string> = {
  preliminary: "Draft",
  final: "Final",
  amended: "Amended",
};

function PenIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M11.3 2.2a1.5 1.5 0 0 1 2.1 2.1l-7.8 7.8-3 .9.9-3z M10.2 3.3l2.5 2.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function FreeTextBlock({
  label,
  value,
  editing,
  onChange,
  placeholder,
  id,
  showLabel = true,
}: {
  label: string;
  showLabel?: boolean;
  value: string;
  editing: boolean;
  onChange: (value: string) => void;
  placeholder: string;
  id: string;
}) {
  return (
    <div className="mtb-report-text">
      <h4 className={showLabel ? undefined : "visually-hidden"}>
        {editing ? <label htmlFor={id}>{label}</label> : label}
      </h4>
      {editing ? (
        <textarea
          id={id}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          rows={5}
        />
      ) : (
        <p className={value.trim() ? undefined : "mtb-report-muted"}>{value.trim() || "Not recorded"}</p>
      )}
    </div>
  );
}

export function MtbReportPanel({
  appointment,
  patientId,
  agendaPatientIds,
  onAgendaChanged,
  variantsView,
  readOnly = false,
  onClose,
  closeLabel,
}: {
  appointment: ReportAppointment;
  patientId: string;
  agendaPatientIds?: string[];
  /** Called after a report is finished, so the agenda can refresh its completion marks. */
  onAgendaChanged?: () => void;
  /** The patient's variant card (chart and table), shown as the report's gene variant section. */
  variantsView?: ReactNode;
  /** Shows the recorded report of a meeting without editing (e.g. a meeting opened from the timeline). */
  readOnly?: boolean;
  /** Read-only view: closes it; shown as a labelled back button when closeLabel is set, else ×. */
  onClose?: () => void;
  closeLabel?: string;
}) {
  const agendaIds = agendaPatientIds ?? [];
  const appointmentId = appointment.id ?? "";
  const participants = getParticipants(appointment);
  const coordinator = participants.find((participant) => participant.coordinator);

  const [composition, setComposition] = useState<Composition | null>(null);
  const [reportLoading, setReportLoading] = useState(true);
  const [reportError, setReportError] = useState("");
  const [patient, setPatient] = useState<ReportPatient | null>(null);
  const [diagnosis, setDiagnosis] = useState<ReportCondition | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<VariantSnapshot | null>(null);
  const [contextError, setContextError] = useState("");

  const [editing, setEditing] = useState(false);
  const [text, setText] = useState<Record<FreeTextKey, string>>(EMPTY_TEXT);
  const [busy, setBusy] = useState<"" | "save" | "finish">("");
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const savedText = readFreeText(composition);
  const status = composition?.status;
  const dirty = FREE_TEXT.some(({ key }) => text[key] !== savedText[key]);

  // The report for this patient and meeting (one patient-filtered search).
  useEffect(() => {
    const controller = new AbortController();
    setReportLoading(true);
    void fetch(reportSearchUrl([patientId]), { headers: FHIR_JSON, signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw await requestError(response, "MTB report search");
        const bundle = (await response.json()) as { entry?: Array<{ resource?: Composition }> };
        const match = (bundle.entry ?? [])
          .map((entry) => entry.resource)
          .find(
            (resource): resource is Composition =>
              resource?.resourceType === "Composition" && isForAppointment(resource, appointmentId),
          );
        if (controller.signal.aborted) return;
        setComposition(match ?? null);
        setText(readFreeText(match ?? null));
      })
      .catch((searchError: unknown) => {
        if (!controller.signal.aborted) {
          setReportError(searchError instanceof Error ? searchError.message : "MTB report search failed.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setReportLoading(false);
      });
    return () => controller.abort();
  }, [patientId, appointmentId]);

  // Patient, primary diagnosis and variant results (patient-filtered, cached searches).
  useEffect(() => {
    // Only needed to write the generated sections when saving.
    if (readOnly) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        const queries = createPatientQueries(patientId);
        const patientUrl = `/fhir/Patient/${encodeURIComponent(patientId)}`;
        let resource = getFhirCacheValue<ReportPatient>(patientUrl);
        if (!resource) {
          const response = await fetch(patientUrl, { headers: FHIR_JSON, signal: controller.signal });
          if (!response.ok) throw new Error(`Patient could not be loaded (HTTP ${response.status}).`);
          resource = (await response.json()) as ReportPatient;
          setFhirCacheValue(patientUrl, resource);
        }
        const [conditions, observations, specimens] = await Promise.all([
          fetchFhirPage<Json>(queries.Condition!, "Condition", controller.signal),
          fetchAllPages(queries.VariantObservation!, "Observation", controller.signal),
          fetchAllPages(queries.Specimen!, "Specimen", controller.signal),
        ]);
        if (controller.signal.aborted) return;
        setPatient(resource);
        setDiagnosis(
          getLatestActiveCancerDiagnosis(conditions.resources as never[]) as ReportCondition | undefined,
        );
        setSnapshot(buildVariantSnapshot(observations, specimens, appointment.start));
      } catch (loadError) {
        if (!controller.signal.aborted) {
          setContextError(loadError instanceof Error ? loadError.message : "Patient data could not be loaded.");
        }
      }
    };
    void load();
    return () => controller.abort();
  }, [patientId, appointment.start, readOnly]);

  const ready = Boolean(patient && snapshot && !reportLoading && !reportError);

  function startEditing() {
    setMessage("");
    setError("");
    setText(savedText);
    setEditing(true);
  }

  function cancelEditing() {
    if (busy) return;
    if (dirty && !window.confirm("Discard the unsaved changes to this MTB report?")) return;
    setText(savedText);
    setConfirmFinish(false);
    setError("");
    setEditing(false);
  }

  async function save(finish: boolean) {
    if (!patient || !snapshot) return;
    if (!coordinator?.reference) {
      setError("The meeting has no coordinator recorded; the report needs an author.");
      return;
    }
    if (finish && !text.conclusion.trim()) {
      setError("Type a conclusion before finishing the report.");
      return;
    }
    setBusy(finish ? "finish" : "save");
    setError("");
    setMessage("");
    try {
      const nextStatus = finish ? "final" : isFinal(status) ? "amended" : "preliminary";
      const generated = buildGeneratedSections(
        patientFacts(patient, diagnosis, appointment.start, true),
        diagnosis,
        appointment,
        participants,
        snapshot,
      );
      const base: Composition =
        composition ??
        newReportComposition(appointment, { id: patientId, name: patientName(patient) }, {
          reference: coordinator.reference,
          display: coordinator.name,
        });
      const saved = await saveComposition({
        ...base,
        status: nextStatus,
        date: new Date().toISOString(),
        section: mergeSections(base.section ?? [], generated, text, savedText),
      });
      setComposition(saved);
      setText(readFreeText(saved));
      invalidateFhirCache(createPatientQueries(patientId).Composition!);
      setConfirmFinish(false);
      setEditing(false);
      let note = finish
        ? "Report finished (final)."
        : nextStatus === "amended"
          ? "Changes saved (amended)."
          : "Draft saved.";
      if (finish) {
        try {
          const completed = await fetchCompletedAgendaPatients(appointmentId, agendaIds);
          onAgendaChanged?.();
          if (agendaIds.length && agendaIds.every((id) => completed.has(id))) {
            const changed = await advanceAppointmentStatus(appointmentId, "fulfilled");
            if (changed) note += " Every agenda patient has a final report; the meeting is now done.";
          } else {
            // The first finished report puts a scheduled meeting in progress.
            const changed = await advanceAppointmentStatus(appointmentId, "arrived");
            if (changed) note += " The meeting is now in progress.";
          }
        } catch (fulfilError) {
          setError(
            `Report saved, but the meeting status was not updated: ${
              fulfilError instanceof Error ? fulfilError.message : "unknown error"
            }`,
          );
        }
      }
      setMessage(note);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "The MTB report could not be saved.");
    } finally {
      setBusy("");
    }
  }

  const statusLabel = reportLoading ? "…" : status ? STATUS_LABELS[status] ?? status : "Not started";
  const setField = (key: FreeTextKey) => (value: string) =>
    setText((current) => ({ ...current, [key]: value }));

  return (
    <aside className="mtb-report-panel" aria-labelledby="mtb-report-title">
      <header className="mtb-report-header">
        <div>
          <h2 id="mtb-report-title">
            MTB report
            <span className="mtb-report-meeting">
              {" · "}
              {appointment.description || "Untitled meeting"}
              {appointment.start && (
                <>
                  {" · "}
                  <span className="mtb-report-meeting-date">{meetingDay(appointment.start)}</span>
                </>
              )}
            </span>
          </h2>
        </div>
        <span className={`mtb-report-status is-${status ?? "new"}`}>{statusLabel}</span>
        {!readOnly && !editing && (
          <button
            type="button"
            className="mtb-report-icon-button"
            onClick={startEditing}
            disabled={!ready}
            aria-label="Edit report"
            title="Edit report"
          >
            <PenIcon />
          </button>
        )}
        {readOnly && onClose &&
          (closeLabel ? (
            <button type="button" className="tl-aside-return" onClick={onClose}>
              <span aria-hidden="true">←</span> {closeLabel}
            </button>
          ) : (
            <button type="button" className="tl-detail-close" onClick={onClose} aria-label="Close report">
              ×
            </button>
          ))}
      </header>

      <div className="mtb-report-body">
        {reportError && <p className="mtb-report-error" role="alert">{reportError}</p>}
        {contextError && <p className="mtb-report-error" role="alert">{contextError}</p>}

        {/* Meeting, participants and patient details are shown in the workspace
            header; they are still written to the Composition on save. */}
        {readOnly && !reportLoading && !reportError && !composition ? (
          <p className="mtb-report-muted mtb-report-none">No MTB report recorded for this meeting.</p>
        ) : (
        <>
        <section className="mtb-report-block" aria-labelledby="mtb-report-reason">
          <h3 id="mtb-report-reason">{REASON_TITLE}</h3>
          <FreeTextBlock
            id="mtb-report-reason-input"
            label={REASON_TITLE}
            showLabel={false}
            value={text.reason}
            editing={editing}
            onChange={setField("reason")}
            placeholder="Why this patient is discussed at this meeting"
          />
        </section>

        {variantsView ? (
          <div className="mtb-report-block mtb-report-variants">{variantsView}</div>
        ) : (
          <section className="mtb-report-block" aria-labelledby="mtb-report-variants">
            <h3 id="mtb-report-variants">Relevant gene variants</h3>
            {!snapshot ? (
              <p className="mtb-report-muted">Loading variant results…</p>
            ) : !snapshot.sample ? (
              <p className="mtb-report-muted">No variant results recorded on or before the meeting date.</p>
            ) : (
              <>
                <p className="mtb-report-sample">
                  {formatDate(snapshot.sample.date)} · {snapshot.sample.type} · most recent sample before the meeting
                </p>
                <div className="vp-table-frame">
                  <table className="vp-table">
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
                      {snapshot.variants.map((variant, index) => (
                        <tr key={`${variant.label}-${index}`}>
                          <th scope="row">{variant.gene ?? variant.label}</th>
                          <td>{variant.protein ?? "—"}</td>
                          <td>{variant.consequence ?? "—"}</td>
                          <td>
                            {variant.classification ? (
                              <span className={`vp-class-badge${(variant.classRank ?? 0) >= 4 ? " is-strong" : ""}`}>
                                {variant.classification}
                              </span>
                            ) : (
                              "Not recorded"
                            )}
                          </td>
                          <td className="is-numeric">{formatVaf(variant.vaf)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        )}

        <section className="mtb-report-block" aria-labelledby="mtb-report-discussion">
          <h3 id="mtb-report-discussion">Discussion points</h3>
          <FreeTextBlock
            id="mtb-report-treatments"
            label="Treatments considered"
            value={text.treatments}
            editing={editing}
            onChange={setField("treatments")}
            placeholder="Treatment options discussed by the board"
          />
          <FreeTextBlock
            id="mtb-report-evidence"
            label="Evidence considered"
            value={text.evidence}
            editing={editing}
            onChange={setField("evidence")}
            placeholder="Evidence reviewed, e.g. publications by PMID"
          />
        </section>

        <section className="mtb-report-block" aria-labelledby="mtb-report-conclusion">
          <h3 id="mtb-report-conclusion">Conclusion</h3>
          <FreeTextBlock
            id="mtb-report-conclusion-input"
            label="Conclusion"
            showLabel={false}
            value={text.conclusion}
            editing={editing}
            onChange={setField("conclusion")}
            placeholder="Board conclusion for this patient, as agreed in the meeting"
          />
        </section>
        </>
        )}
      </div>

      {!readOnly && (
      <footer className="mtb-report-footer">
        <div className="mtb-report-feedback" aria-live="polite">
          {error && <p className="mtb-report-error" role="alert">{error}</p>}
          {!error && message && <p className="mtb-report-message">{message}</p>}
          {!error && !message && (
            <p className="mtb-report-muted">
              {composition?.date ? `Last saved ${formatDate(composition.date)}` : "Not saved yet"}
              {!isFinal(status) && " · requires clinician approval before finishing"}
            </p>
          )}
        </div>
        {editing &&
          (confirmFinish ? (
            <div className="mtb-report-confirm">
              <span>Mark as final? Later edits are saved as amended.</span>
              <button
                type="button"
                className="secondary-button"
                onClick={() => setConfirmFinish(false)}
                disabled={Boolean(busy)}
              >
                Back
              </button>
              <button
                type="button"
                className="primary-button"
                onClick={() => void save(true)}
                disabled={Boolean(busy)}
              >
                {busy === "finish" ? "Finishing…" : "Finish report"}
              </button>
            </div>
          ) : (
            <div className="mtb-report-actions">
              <button type="button" className="secondary-button" onClick={cancelEditing} disabled={Boolean(busy)}>
                Cancel
              </button>
              <button
                type="button"
                className="secondary-button"
                onClick={() => void save(false)}
                disabled={Boolean(busy)}
              >
                {busy === "save" ? "Saving…" : isFinal(status) ? "Save amendment" : "Save draft"}
              </button>
              {!isFinal(status) && (
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => {
                    setError("");
                    if (!text.conclusion.trim()) setError("Type a conclusion before finishing the report.");
                    else setConfirmFinish(true);
                  }}
                  disabled={Boolean(busy)}
                >
                  Finish
                </button>
              )}
            </div>
          ))}
      </footer>
      )}
    </aside>
  );
}
