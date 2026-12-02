import { useEffect, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { useCurrentUser } from "./currentUser";
import { DateTimePicker } from "./DateTimePicker";
import { CANCER_TERMS, getProxyPageUrl } from "./fhir";
import { type Composition, fetchAgendaReports, readReason, saveAgendaReasons } from "./reportStore";

type Reference = {
  reference?: string;
  display?: string;
};

type Identifier = {
  system?: string;
  value?: string;
};

type Participant = {
  type?: Array<{
    coding?: Array<{ system?: string; code?: string; display?: string }>;
    text?: string;
  }>;
  actor?: Reference;
  status?: string;
};

type Appointment = {
  resourceType: "Appointment";
  id?: string;
  meta?: {
    lastUpdated?: string;
    security?: Array<{ system?: string; code?: string }>;
    tag?: Array<{ system?: string; code?: string }>;
    [key: string]: unknown;
  };
  identifier?: Identifier[];
  status: "booked" | "arrived" | "fulfilled" | string;
  description?: string;
  start?: string;
  end?: string;
  participant?: Participant[];
  supportingInformation?: Reference[];
  [key: string]: unknown;
};

type Patient = {
  resourceType: "Patient";
  id?: string;
  name?: Array<{ given?: string[]; family?: string; text?: string }>;
};

type Practitioner = {
  resourceType: "Practitioner";
  id?: string;
  name?: Array<{ given?: string[]; family?: string; text?: string }>;
};

type Bundle<T> = {
  resourceType?: string;
  entry?: Array<{ resource?: T }>;
  link?: Array<{ relation?: string; url?: string }>;
};

type ResourcePage<T> = {
  resources: T[];
  next: string | null;
};

type PatientSelection = {
  id: string;
  name: string;
};

type CachedMeetingPage = {
  expiresAt: number;
  resources: Appointment[];
  next: string | null;
};

const meetingPageCache = new Map<string, CachedMeetingPage>();
const meetingDetailCache = new Map<
  string,
  { expiresAt: number; appointment: Appointment }
>();
const fhirHeaders = { Accept: "application/fhir+json" };
const meetingIdentifierSystem = "urn:mtb-lymphoma:identifiers";
const coordinatorCodeSystem = "urn:mtb-lymphoma:codes";
const coordinatorCode = "meeting-coordinator";

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

async function getRequestError(
  response: Response,
  action: string,
): Promise<Error> {
  let detail = "";
  try {
    const outcome = (await response.json()) as {
      issue?: Array<{ diagnostics?: string; details?: { text?: string } }>;
    };
    detail =
      outcome.issue
        ?.map((issue) => issue.diagnostics ?? issue.details?.text)
        .filter((message): message is string => Boolean(message))
        .join(" ") ?? "";
    detail = detail.replace(/ in tenant "[^"]+"/g, "");
  } catch {
    detail = "";
  }
  return new Error(
    `${action} failed (HTTP ${response.status})${detail ? `: ${detail}` : "."}`,
  );
}

async function fetchResourcePage<T>(
  url: string,
  resourceType: string,
  signal?: AbortSignal,
): Promise<ResourcePage<T>> {
  const response = await window.fetch(url, {
    headers: fhirHeaders,
    signal,
  });
  if (!response.ok) {
    throw await getRequestError(response, `${resourceType} search`);
  }
  const bundle = (await response.json()) as Bundle<T>;
  if (bundle.resourceType !== "Bundle") {
    throw new Error(
      `The FHIR server returned an invalid ${resourceType} search Bundle.`,
    );
  }
  const nextLink = bundle.link?.find((item) => item.relation === "next")?.url;
  return {
    resources:
      bundle.entry?.flatMap((entry) =>
        entry.resource ? [entry.resource] : [],
      ) ?? [],
    next: nextLink
      ? getProxyPageUrl(nextLink, url, resourceType)
      : null,
  };
}

function appointmentSearchUrl(status: string): string {
  const params = new URLSearchParams({
    status,
    _sort: "-_lastUpdated",
    _count: "20",
  });
  return `/fhir/Appointment?${params}`;
}

function invalidateMeetingPageCache(): void {
  meetingPageCache.clear();
  meetingDetailCache.clear();
}

function isCoordinatorParticipant(participant: Participant): boolean {
  return Boolean(
    participant.type?.some(
      (type) =>
        type.text?.toLowerCase().includes("coordinator") ||
        type.coding?.some(
          (coding) =>
            (coding.system === coordinatorCodeSystem &&
              coding.code === coordinatorCode) ||
            coding.code === "768734005",
        ),
    ),
  );
}

function getActorName(participant: Participant): string {
  return participant.actor?.display ?? participant.actor?.reference ?? "Unknown";
}

function getCoordinator(appointment: Appointment): Participant | undefined {
  return appointment.participant?.find(isCoordinatorParticipant);
}

function getAppointmentIdentifier(appointment: Appointment): string {
  return (
    appointment.identifier?.find(
      (item) => item.system === meetingIdentifierSystem,
    )?.value ??
    appointment.identifier?.find((item) => item.value)?.value ??
    "Not recorded"
  );
}

function getPatientName(patient: Patient): string {
  const name = patient.name?.[0];
  if (!name) return "Unknown patient";
  if (name.text) return name.text;
  return [...(name.given ?? []), name.family].filter(Boolean).join(" ") ||
    "Unknown patient";
}

function getPractitionerName(practitioner: Practitioner): string {
  const name = practitioner.name?.[0];
  if (!name) return "Unknown practitioner";
  if (name.text) return name.text;
  return [...(name.given ?? []), name.family].filter(Boolean).join(" ") ||
    "Unknown practitioner";
}

export function formatAppointmentDate(value?: string): string {
  if (!value) return "Not recorded";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function getReferenceId(reference?: string): string | null {
  if (!reference) return null;
  const match = /(?:^|\/)Patient\/([^/]+)$/.exec(reference);
  return match?.[1] ?? null;
}

function getParticipantReference(participant: Participant): string | undefined {
  return participant.actor?.reference;
}

function uniqueByReference<T extends { actor?: Reference }>(
  participants: T[],
): T[] {
  const seen = new Set<string>();
  return participants.filter((participant) => {
    const reference = participant.actor?.reference;
    if (!reference || seen.has(reference)) return false;
    seen.add(reference);
    return true;
  });
}

function MeetingSection({
  status,
  title,
  refreshKey,
  onEdit,
  onOpen,
}: {
  status: "booked" | "arrived" | "fulfilled";
  title: string;
  refreshKey: number;
  onEdit: (appointment: Appointment) => void;
  onOpen: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const cached = meetingPageCache.get(status);
    if (cached && cached.expiresAt > Date.now()) {
      setAppointments(cached.resources);
      setNext(cached.next);
      setError("");
      setLoading(false);
      return () => controller.abort();
    }

    setLoading(true);
    setError("");
    const url = appointmentSearchUrl(status);
    void fetchResourcePage<Appointment>(url, "Appointment", controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return;
        setAppointments(page.resources);
        setNext(page.next);
        meetingPageCache.set(status, {
          expiresAt: Date.now() + 60_000,
          resources: page.resources,
          next: page.next,
        });
      })
      .catch((requestError: unknown) => {
        if (controller.signal.aborted) return;
        setAppointments([]);
        setNext(null);
        setError(
          getErrorMessage(
            requestError,
            `The ${title.toLowerCase()} meetings could not be loaded.`,
          ),
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [status, title, refreshKey]);

  async function loadMore(): Promise<void> {
    if (!next || loadingMore) return;
    setLoadingMore(true);
    setError("");
    try {
      const page = await fetchResourcePage<Appointment>(
        next,
        "Appointment",
      );
      setAppointments((previous) => {
        const merged = [...previous, ...page.resources];
        meetingPageCache.set(status, {
          expiresAt: Date.now() + 60_000,
          resources: merged,
          next: page.next,
        });
        return merged;
      });
      setNext(page.next);
    } catch (requestError) {
      setError(
        getErrorMessage(
          requestError,
          `The next ${title.toLowerCase()} page could not be loaded.`,
        ),
      );
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <section className="meeting-section" aria-labelledby={`meeting-${status}-title`}>
      <div className="meeting-section-heading">
        <div>
          <h2 id={`meeting-${status}-title`}>{title}</h2>
          <span className={`meeting-count meeting-count--${status}`}>
            {appointments.length}
          </span>
        </div>
      </div>

      {error && <p className="meeting-error" role="alert">{error}</p>}
      {loading ? (
        <p className="meeting-empty" role="status">Loading {title.toLowerCase()}…</p>
      ) : error && appointments.length === 0 ? null : appointments.length === 0 ? (
        <p className="meeting-empty">No {title.toLowerCase()} meetings.</p>
      ) : (
        <div className="meeting-table-scroll">
          <table className="meeting-table">
            <colgroup>
              <col className="meeting-col-title" />
              <col className="meeting-col-date" />
              <col className="meeting-col-status" />
              <col className="meeting-col-coordinator" />
              <col className="meeting-col-people" />
              <col className="meeting-col-people" />
              <col className="meeting-col-actions" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">Meeting</th>
                <th scope="col">Date and time</th>
                <th scope="col">Status</th>
                <th scope="col">Coordinator</th>
                <th scope="col">Participants</th>
                <th scope="col">Patients</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {appointments.map((appointment, index) => {
                const id = appointment.id;
                const coordinator = getCoordinator(appointment);
                const people =
                  appointment.participant?.filter(
                    (participant) =>
                      !isCoordinatorParticipant(participant) &&
                      !getReferenceId(participant.actor?.reference),
                  ) ?? [];
                const patients =
                  appointment.participant?.filter((participant) =>
                    getReferenceId(participant.actor?.reference),
                  ) ?? [];
                const patientNamesByReference = new Map<string, string>();
                for (const participant of patients) {
                  const reference = participant.actor?.reference;
                  if (reference) {
                    patientNamesByReference.set(reference, getActorName(participant));
                  }
                }
                for (const reference of appointment.supportingInformation ?? []) {
                  const id = getReferenceId(reference.reference);
                  if (id && reference.reference) {
                    patientNamesByReference.set(
                      reference.reference,
                      reference.display ?? `Patient ${id}`,
                    );
                  }
                }
                const patientNames = [...patientNamesByReference.values()];
                return (
                  <tr key={id ?? `${status}-${index}`}>
                    <td>
                      {id ? (
                        <a
                          className="meeting-title-link"
                          href={`/meetings/${encodeURIComponent(id)}`}
                          onClick={onOpen}
                        >
                          <strong>{appointment.description || "Untitled meeting"}</strong>
                        </a>
                      ) : (
                        <>
                          <strong>{appointment.description || "Untitled meeting"}</strong>
                        </>
                      )}
                    </td>
                    <td>{formatAppointmentDate(appointment.start)}</td>
                    <td>
                      <span className={`meeting-status meeting-status--${status}`}>
                        {status === "booked"
                          ? "Scheduled"
                          : status === "arrived"
                            ? "In progress"
                            : "Done"}
                      </span>
                    </td>
                    <td>{coordinator ? getActorName(coordinator) : "Not recorded"}</td>
                    <td>
                      {people.length ? (
                        <ul className="meeting-name-list">
                          {people.map((participant, position) => (
                            <li key={participant.actor?.reference ?? position}>{getActorName(participant)}</li>
                          ))}
                        </ul>
                      ) : (
                        "Not recorded"
                      )}
                    </td>
                    <td>
                      {patientNames.length ? (
                        <ul className="meeting-name-list">
                          {patientNames.map((name, position) => (
                            <li key={position}>{name}</li>
                          ))}
                        </ul>
                      ) : (
                        "Not recorded"
                      )}
                    </td>
                    <td>
                      <div className="meeting-row-actions">
                        <button
                          type="button"
                          className="text-button"
                          // A done meeting is closed: its record is no longer edited.
                          disabled={status === "fulfilled"}
                          title={status === "fulfilled" ? "Done meetings cannot be edited" : undefined}
                          onClick={() => onEdit(appointment)}
                        >
                          Edit
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {next && !loading && (
        <button
          className="secondary-button meeting-load-more"
          type="button"
          disabled={loadingMore}
          onClick={() => void loadMore()}
        >
          {loadingMore ? "Loading…" : "Load more"}
        </button>
      )}
    </section>
  );
}

type PickerItem = {
  id: string;
  name: string;
};

type PickerPage = { items: PickerItem[]; next: string | null };

type Condition = {
  code?: {
    coding?: Array<{ system?: string; code?: string; display?: string }>;
    text?: string;
  };
  subject?: Reference;
};

type PractitionerRole = {
  active?: boolean;
  practitioner?: Reference;
  code?: Array<{ text?: string; coding?: Array<{ display?: string }> }>;
};

/** Clinical statuses the app treats as an active diagnosis. */
const ACTIVE_CONDITION_STATUSES = "active,recurrence,relapse";

type DiagnosisOption = { token: string; label: string };
type RoleDirectory = { labels: string[]; byPractitioner: Map<string, string[]> };

let diagnosisOptionsCache: { expiresAt: number; options: DiagnosisOption[] } | undefined;
let roleDirectoryCache: { expiresAt: number; directory: RoleDirectory } | undefined;

function getTypedReferenceId(reference: string | undefined, type: string): string | null {
  if (!reference) return null;
  const match = new RegExp(`(?:^|/)${type}/([^/]+)$`).exec(reference);
  return match?.[1] ?? null;
}

async function fetchAllPages<T>(
  url: string,
  resourceType: string,
  signal?: AbortSignal,
): Promise<T[]> {
  const all: T[] = [];
  let pageUrl: string | null = url;
  while (pageUrl) {
    const page: ResourcePage<T> = await fetchResourcePage<T>(pageUrl, resourceType, signal);
    all.push(...page.resources);
    pageUrl = page.next;
  }
  return all;
}

/** The distinct active cancer diagnoses recorded on the server, for the filter. */
async function loadDiagnosisOptions(signal?: AbortSignal): Promise<DiagnosisOption[]> {
  if (diagnosisOptionsCache && diagnosisOptionsCache.expiresAt > Date.now()) {
    return diagnosisOptionsCache.options;
  }
  const conditions = await fetchAllPages<Condition>(
    `/fhir/Condition?${new URLSearchParams({
      "clinical-status": ACTIVE_CONDITION_STATUSES,
      _elements: "code",
      _count: "100",
    })}`,
    "Condition",
    signal,
  );
  const options = new Map<string, string>();
  for (const condition of conditions) {
    const coding = condition.code?.coding?.find((item) => item.system && item.code);
    const label = condition.code?.text ?? coding?.display;
    if (!coding || !label || !CANCER_TERMS.test(label)) continue;
    const token = `${coding.system}|${coding.code}`;
    if (!options.has(token)) options.set(token, label);
  }
  const sorted = [...options]
    .map(([token, label]) => ({ token, label }))
    .sort((left, right) => left.label.localeCompare(right.label));
  diagnosisOptionsCache = { expiresAt: Date.now() + 60_000, options: sorted };
  return sorted;
}

/** Every PractitionerRole: its role texts (filter options) and the roles per practitioner. */
async function loadRoleDirectory(signal?: AbortSignal): Promise<RoleDirectory> {
  if (roleDirectoryCache && roleDirectoryCache.expiresAt > Date.now()) {
    return roleDirectoryCache.directory;
  }
  const roles = await fetchAllPages<PractitionerRole>(
    `/fhir/PractitionerRole?${new URLSearchParams({
      _elements: "active,practitioner,code",
      _count: "100",
    })}`,
    "PractitionerRole",
    signal,
  );
  const labels = new Set<string>();
  const byPractitioner = new Map<string, string[]>();
  for (const role of roles) {
    if (role.active === false) continue;
    const practitionerId = getTypedReferenceId(role.practitioner?.reference, "Practitioner");
    for (const code of role.code ?? []) {
      const label = code.text ?? code.coding?.find((coding) => coding.display)?.display;
      if (!label) continue;
      labels.add(label);
      if (practitionerId) {
        const current = byPractitioner.get(practitionerId) ?? [];
        if (!current.includes(label)) byPractitioner.set(practitionerId, [...current, label]);
      }
    }
  }
  const directory = {
    labels: [...labels].sort((left, right) => left.localeCompare(right)),
    byPractitioner,
  };
  roleDirectoryCache = { expiresAt: Date.now() + 60_000, directory };
  return directory;
}

/**
 * Active cancer diagnoses per patient id ("" when none is recorded), from one
 * Condition search for the given patients.
 */
async function fetchActiveDiagnoses(ids: string[], signal?: AbortSignal): Promise<Map<string, string>> {
  const conditions = await fetchAllPages<Condition>(
    `/fhir/Condition?${new URLSearchParams({
      subject: ids.map((id) => `Patient/${id}`).join(","),
      "clinical-status": ACTIVE_CONDITION_STATUSES,
      _elements: "code,subject",
      _count: "100",
    })}`,
    "Condition",
    signal,
  );
  const diagnoses = new Map(ids.map((id) => [id, ""]));
  for (const condition of conditions) {
    const id = getReferenceId(condition.subject?.reference);
    const label = condition.code?.text ?? condition.code?.coding?.find((c) => c.display)?.display;
    if (!id || !label || !CANCER_TERMS.test(label)) continue;
    const existing = diagnoses.get(id);
    if (!existing?.split("; ").includes(label)) diagnoses.set(id, existing ? `${existing}; ${label}` : label);
  }
  return diagnoses;
}

/** Rows a picker loads at first and adds each time the table is scrolled to its end. */
const PICKER_STEP = 10;

type PickerSearch = {
  results: PickerItem[];
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string;
  showMore: () => Promise<void>;
};

/**
 * Debounced, paged server search for a picker. Pages are read only until
 * enough rows are buffered to show; a new `searchKey` restarts the search.
 * `load(null)` returns the first page, `load(next)` the following ones.
 */
function usePickerSearch(
  active: boolean,
  searchKey: string,
  load: (pageUrl: string | null, signal?: AbortSignal) => Promise<PickerPage>,
  noun: string,
): PickerSearch {
  // `next` is undefined before the first page, null after the last one.
  const [buffer, setBuffer] = useState<{ items: PickerItem[]; next: string | null | undefined }>({
    items: [],
    next: undefined,
  });
  const [limit, setLimit] = useState(PICKER_STEP);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");

  async function fillTo(
    target: number,
    start: { items: PickerItem[]; next: string | null | undefined },
    signal?: AbortSignal,
  ) {
    let { items, next } = start;
    while (items.length < target && next !== null) {
      const page = await load(next ?? null, signal);
      const seen = new Set(items.map((item) => item.id));
      items = [...items, ...page.items.filter((item) => !seen.has(item.id))];
      next = page.next;
    }
    return { items, next };
  }

  useEffect(() => {
    const controller = new AbortController();
    setBuffer({ items: [], next: undefined });
    setLimit(PICKER_STEP);
    setError("");
    if (!active) {
      setLoading(false);
      return () => controller.abort();
    }
    setLoading(true);
    const timeout = window.setTimeout(() => {
      void fillTo(PICKER_STEP, { items: [], next: undefined }, controller.signal)
        .then((filled) => {
          if (!controller.signal.aborted) setBuffer(filled);
        })
        .catch((requestError: unknown) => {
          if (controller.signal.aborted) return;
          setError(getErrorMessage(requestError, `The ${noun} search could not be completed.`));
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, 300);
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [active, searchKey]);

  async function showMore(): Promise<void> {
    if (loadingMore) return;
    const target = limit + PICKER_STEP;
    setLoadingMore(true);
    setError("");
    try {
      setBuffer(await fillTo(target, buffer));
      setLimit(target);
    } catch (requestError) {
      setError(getErrorMessage(requestError, `More ${noun}s could not be loaded.`));
    } finally {
      setLoadingMore(false);
    }
  }

  return {
    results: buffer.items.slice(0, limit),
    hasMore: buffer.items.length > limit || (buffer.next !== null && buffer.next !== undefined),
    loading,
    loadingMore,
    error,
    showMore,
  };
}

type PickerColumn = {
  header: string;
  render: (item: PickerItem, selected: boolean) => ReactNode;
};

/**
 * Shared look of the patient and participant pickers: name search and one
 * filter, then a table with the selected rows first and the search results
 * below. Only the filter and the extra columns differ.
 */
function PickerShell({
  noun,
  query,
  onQueryChange,
  filterLabel,
  filterValue,
  onFilterChange,
  filterOptions,
  filterAllLabel,
  filterError,
  selected,
  onChange,
  columns,
  search,
  excludeIds,
}: {
  noun: string;
  query: string;
  onQueryChange: (value: string) => void;
  filterLabel: string;
  filterValue: string;
  onFilterChange: (value: string) => void;
  filterOptions: Array<{ value: string; label: string }> | null;
  filterAllLabel: string;
  filterError: string;
  selected: PickerItem[];
  onChange: (items: PickerItem[]) => void;
  columns: PickerColumn[];
  search: PickerSearch;
  excludeIds?: Set<string>;
}) {
  const selectedIds = new Set(selected.map((item) => item.id));
  const others = search.results.filter(
    (item) => !selectedIds.has(item.id) && !excludeIds?.has(item.id),
  );
  const rows = [
    ...selected.map((item) => ({ item, checked: true })),
    ...others.map((item) => ({ item, checked: false })),
  ];

  function toggle(item: PickerItem, checked: boolean): void {
    if (checked) {
      if (!selectedIds.has(item.id)) onChange([...selected, item]);
    } else {
      onChange(selected.filter((current) => current.id !== item.id));
    }
  }

  return (
    <div className="meeting-picker">
      <div className="meeting-picker-controls">
        <label className="meeting-field">
          <span>Search {noun}s by name</span>
          <input
            type="search"
            value={query}
            onChange={(event) => onQueryChange(event.currentTarget.value)}
            autoComplete="off"
          />
        </label>
        <label className="meeting-field">
          <span>{filterLabel}</span>
          <select
            value={filterValue}
            onChange={(event) => onFilterChange(event.currentTarget.value)}
            disabled={!filterOptions}
          >
            <option value="">{filterOptions ? filterAllLabel : "Loading…"}</option>
            {filterOptions?.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {filterError && <p className="meeting-error" role="alert">{filterError}</p>}

      {rows.length > 0 && (
        <div
          className="meeting-picker-table-scroll"
          onScroll={(event) => {
            // Near the bottom: load the next rows from the server.
            const box = event.currentTarget;
            if (
              search.hasMore &&
              !search.loadingMore &&
              box.scrollTop + box.clientHeight >= box.scrollHeight - 40
            ) {
              void search.showMore();
            }
          }}
        >
          <table className="meeting-picker-table">
            <thead>
              <tr>
                <th scope="col" className="meeting-picker-check">
                  <span className="visually-hidden">Selected</span>
                </th>
                <th scope="col">Name</th>
                {columns.map((column) => (
                  <th scope="col" key={column.header}>{column.header}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ item, checked }) => (
                <tr key={item.id} className={checked ? "is-selected" : undefined}>
                  <td className="meeting-picker-check">
                    <input
                      type="checkbox"
                      checked={checked}
                      aria-label={`${checked ? "Remove" : "Add"} ${item.name}`}
                      onChange={(event) => toggle(item, event.currentTarget.checked)}
                    />
                  </td>
                  <td className="meeting-picker-name">{item.name}</td>
                  {columns.map((column) => (
                    <td key={column.header}>{column.render(item, checked)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {search.loadingMore && <p className="meeting-picker-status" role="status">Loading…</p>}
        </div>
      )}

      {search.loading && <p className="meeting-picker-status" role="status">Searching…</p>}
      {search.error && <p className="meeting-error" role="alert">{search.error}</p>}
      {!search.loading && !search.error && !others.length && (
        <p className="meeting-picker-status">
          {selected.length ? `No other ${noun}s found.` : `No ${noun}s found.`}
        </p>
      )}
    </div>
  );
}

function PatientPicker({
  selected,
  onChange,
  reasons,
  onReasonChange,
}: {
  selected: PickerItem[];
  onChange: (patients: PickerItem[]) => void;
  /** Optional reason for discussion per selected patient id. */
  reasons: Record<string, string>;
  onReasonChange: (patientId: string, reason: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [diagnosis, setDiagnosis] = useState("");
  const [options, setOptions] = useState<DiagnosisOption[] | null>(null);
  const [optionsError, setOptionsError] = useState("");
  // Active cancer diagnoses of the patients shown, by patient id ("" = none recorded).
  const [diagnoses, setDiagnoses] = useState<Map<string, string>>(new Map());
  const term = query.trim();

  useEffect(() => {
    const controller = new AbortController();
    loadDiagnosisOptions(controller.signal)
      .then((loaded) => {
        if (!controller.signal.aborted) setOptions(loaded);
      })
      .catch((requestError: unknown) => {
        if (controller.signal.aborted) return;
        setOptions([]);
        setOptionsError(getErrorMessage(requestError, "The diagnosis filter could not be loaded."));
      });
    return () => controller.abort();
  }, []);

  async function load(pageUrl: string | null, signal?: AbortSignal): Promise<PickerPage> {
    let url = pageUrl;
    if (!url) {
      const params = new URLSearchParams({ _count: String(PICKER_STEP), _sort: "family" });
      if (diagnosis) {
        // Patients with this active diagnosis (and the typed name), found server-side.
        const conditionParams = new URLSearchParams({
          "clinical-status": ACTIVE_CONDITION_STATUSES,
          code: diagnosis,
          _elements: "subject",
          _count: "100",
        });
        if (term) conditionParams.set("subject:Patient.name", term);
        const conditions = await fetchAllPages<Condition>(
          `/fhir/Condition?${conditionParams}`,
          "Condition",
          signal,
        );
        const ids = [
          ...new Set(
            conditions.flatMap((condition) => {
              const id = getReferenceId(condition.subject?.reference);
              return id ? [id] : [];
            }),
          ),
        ];
        if (!ids.length) return { items: [], next: null };
        params.set("_id", ids.join(","));
      } else if (term) {
        params.set("name", term);
      }
      url = `/fhir/Patient?${params}`;
    }
    const page = await fetchResourcePage<Patient>(url, "Patient", signal);
    return {
      items: page.resources.flatMap((patient) =>
        patient.id ? [{ id: patient.id, name: getPatientName(patient) }] : [],
      ),
      next: page.next,
    };
  }

  const search = usePickerSearch(true, `${term}\u0000${diagnosis}`, load, "patient");

  // One Condition search per batch of newly shown patients fills the diagnosis column.
  const shownIds = [...selected, ...search.results].map((patient) => patient.id);
  const missingKey = [...new Set(shownIds.filter((id) => !diagnoses.has(id)))].sort().join(",");
  useEffect(() => {
    if (!missingKey) return;
    const ids = missingKey.split(",");
    const controller = new AbortController();
    fetchActiveDiagnoses(ids, controller.signal)
      .then((found) => {
        if (!controller.signal.aborted) setDiagnoses((current) => new Map([...current, ...found]));
      })
      .catch(() => {
        // The column is informative only; leave it empty if the search fails.
        if (!controller.signal.aborted) {
          setDiagnoses((current) => new Map([...current, ...ids.map((id) => [id, ""] as const)]));
        }
      });
    return () => controller.abort();
  }, [missingKey]);

  return (
    <PickerShell
      noun="patient"
      query={query}
      onQueryChange={setQuery}
      filterLabel="Active diagnosis"
      filterValue={diagnosis}
      onFilterChange={setDiagnosis}
      filterOptions={options?.map((option) => ({ value: option.token, label: option.label })) ?? null}
      filterAllLabel="All patients"
      filterError={optionsError}
      selected={selected}
      onChange={onChange}
      search={search}
      columns={[
        {
          header: "Active diagnosis",
          render: (patient) =>
            diagnoses.has(patient.id) ? (
              diagnoses.get(patient.id) || <span className="meeting-item-detail">None recorded</span>
            ) : (
              <span className="meeting-item-detail">…</span>
            ),
        },
        {
          header: "Reason for discussion",
          render: (patient, isSelected) =>
            isSelected ? (
              <input
                type="text"
                className="meeting-reason-input"
                value={reasons[patient.id] ?? ""}
                onChange={(event) => onReasonChange(patient.id, event.currentTarget.value)}
                placeholder="Optional"
                aria-label={`Reason for discussing ${patient.name}`}
              />
            ) : null,
        },
      ]}
    />
  );
}

/** Marks the second phase of the participant search: practitioners without a role. */
const PRACTITIONERS_WITHOUT_ROLE = "practitioners-without-role";

function PractitionerPicker({
  selected,
  onChange,
  coordinatorId,
}: {
  selected: PickerItem[];
  onChange: (practitioners: PickerItem[]) => void;
  /** The coordinator is recorded separately, so it is not offered here. */
  coordinatorId: string | null;
}) {
  const [query, setQuery] = useState("");
  const [role, setRole] = useState("");
  const [directory, setDirectory] = useState<RoleDirectory | null>(null);
  const [directoryError, setDirectoryError] = useState("");
  const term = query.trim();

  useEffect(() => {
    const controller = new AbortController();
    loadRoleDirectory(controller.signal)
      .then((loaded) => {
        if (!controller.signal.aborted) setDirectory(loaded);
      })
      .catch((requestError: unknown) => {
        if (controller.signal.aborted) return;
        setDirectory({ labels: [], byPractitioner: new Map() });
        setDirectoryError(getErrorMessage(requestError, "The role filter could not be loaded."));
      });
    return () => controller.abort();
  }, []);

  /**
   * Practitioners with a role come first (sorted by family name), then the
   * others; both lists are searched on the server, also by name.
   */
  async function load(pageUrl: string | null, signal?: AbortSignal): Promise<PickerPage> {
    const withRole = [...(directory?.byPractitioner ?? [])]
      .filter(([, labels]) => !role || labels.includes(role))
      .map(([id]) => id);
    const params = new URLSearchParams({ _count: String(PICKER_STEP), _sort: "family" });
    if (term) params.set("name", term);

    let url: string;
    let firstPhase = false;
    if (pageUrl === PRACTITIONERS_WITHOUT_ROLE) {
      if (withRole.length) params.set("_id:not", withRole.join(","));
      url = `/fhir/Practitioner?${params}`;
    } else if (pageUrl) {
      url = pageUrl;
      firstPhase = !pageUrl.includes("_id%3Anot") && !pageUrl.includes("_id:not");
    } else if (withRole.length) {
      params.set("_id", withRole.join(","));
      url = `/fhir/Practitioner?${params}`;
      firstPhase = true;
    } else if (role) {
      return { items: [], next: null };
    } else {
      url = `/fhir/Practitioner?${params}`;
    }

    const page = await fetchResourcePage<Practitioner>(url, "Practitioner", signal);
    return {
      items: page.resources.flatMap((practitioner) =>
        practitioner.id
          ? [{ id: practitioner.id, name: getPractitionerName(practitioner) }]
          : [],
      ),
      // After the practitioners with a role, continue with the others (not when filtering by role).
      next: page.next ?? (firstPhase && !role ? PRACTITIONERS_WITHOUT_ROLE : null),
    };
  }

  const search = usePickerSearch(Boolean(directory), `${term}\u0000${role}`, load, "participant");

  return (
    <PickerShell
      noun="participant"
      query={query}
      onQueryChange={setQuery}
      filterLabel="Role"
      filterValue={role}
      onFilterChange={setRole}
      filterOptions={directory?.labels.map((label) => ({ value: label, label })) ?? null}
      filterAllLabel="All roles"
      filterError={directoryError}
      selected={selected}
      onChange={onChange}
      search={search}
      excludeIds={coordinatorId ? new Set([coordinatorId]) : undefined}
      columns={[
        {
          header: "Role",
          render: (practitioner) =>
            directory?.byPractitioner.get(practitioner.id)?.join(", ") ?? (
              <span className="meeting-item-detail">No role recorded</span>
            ),
        },
      ]}
    />
  );
}

function toLocalDateTime(value?: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return localDate.toISOString().slice(0, 16);
}

function selectedPatientsFromAppointment(
  appointment?: Appointment,
): PatientSelection[] {
  if (!appointment) return [];
  const selected = new Map<string, PatientSelection>();
  for (const participant of appointment.participant ?? []) {
    const id = getReferenceId(participant.actor?.reference);
    if (id) {
      selected.set(id, {
        id,
        name: participant.actor?.display ?? `Patient ${id}`,
      });
    }
  }
  for (const reference of appointment.supportingInformation ?? []) {
    const id = getReferenceId(reference.reference);
    if (id && !selected.has(id)) {
      selected.set(id, {
        id,
        name: reference.display ?? `Patient ${id}`,
      });
    }
  }
  return [...selected.values()];
}

function AppointmentForm({
  appointment,
  onClose,
  onSaved,
}: {
  appointment?: Appointment;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { user: currentUser, loading: userLoading, error: userError } = useCurrentUser();
  const [description, setDescription] = useState(appointment?.description ?? "");
  const [start, setStart] = useState(toLocalDateTime(appointment?.start));
  // New meetings get "MTB <date>" as title; it follows the date until edited by hand.
  const [titleEdited, setTitleEdited] = useState(Boolean(appointment));
  // Reason for discussion per patient, stored in each patient's report for this meeting.
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [reports, setReports] = useState<Map<string, Composition>>(new Map());
  const [reasonsLoading, setReasonsLoading] = useState(Boolean(appointment?.id));
  // Set once a new Appointment is created, so a retry after a failed reason save updates it.
  const [createdId, setCreatedId] = useState<string | undefined>(undefined);
  const oldCoordinator = appointment ? getCoordinator(appointment) : undefined;
  // A recorded coordinator is kept; a new meeting is coordinated by the current user.
  const coordinatorReference =
    getParticipantReference(oldCoordinator ?? {}) ?? currentUser?.reference ?? "";
  const coordinatorDisplay = oldCoordinator
    ? getActorName(oldCoordinator)
    : currentUser?.display ?? "";
  const [selectedPractitioners, setSelectedPractitioners] = useState<PickerItem[]>(() =>
    (appointment?.participant ?? []).flatMap((participant) => {
      if (isCoordinatorParticipant(participant)) return [];
      const id = getTypedReferenceId(participant.actor?.reference, "Practitioner");
      return id ? [{ id, name: participant.actor?.display ?? `Practitioner ${id}` }] : [];
    }),
  );
  const [patients, setPatients] = useState(() =>
    selectedPatientsFromAppointment(appointment),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  function changeStart(value: string): void {
    setStart(value);
    if (!titleEdited) setDescription(value ? `MTB ${value.slice(0, 10)}` : "");
  }

  // Editing a meeting: load the agenda patients' reports (one search) to show their reasons.
  useEffect(() => {
    if (!appointment?.id) return;
    const controller = new AbortController();
    const patientIds = selectedPatientsFromAppointment(appointment).map((patient) => patient.id);
    fetchAgendaReports(appointment.id, patientIds, controller.signal)
      .then((found) => {
        if (controller.signal.aborted) return;
        setReports(found);
        setReasons(Object.fromEntries([...found].map(([id, report]) => [id, readReason(report)])));
      })
      .catch((requestError: unknown) => {
        if (!controller.signal.aborted) {
          setError(getErrorMessage(requestError, "Reasons for discussion could not be loaded."));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setReasonsLoading(false);
      });
    return () => controller.abort();
  }, [appointment?.id]);

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError("");
    if (!description.trim()) {
      setError("Enter a meeting title or description.");
      return;
    }
    if (!start || Number.isNaN(new Date(start).getTime())) {
      setError("Enter a valid meeting date and time.");
      return;
    }
    if (!coordinatorReference) {
      setError(userError || "The meeting coordinator could not be determined.");
      return;
    }
    if (!patients.length) {
      setError("Select at least one patient for the agenda.");
      return;
    }

    setSaving(true);
    try {
      const startDate = new Date(start);
      const startIso = startDate.toISOString();
      const previousStart = appointment?.start
        ? new Date(appointment.start).getTime()
        : Number.NaN;
      const previousEnd = appointment?.end
        ? new Date(appointment.end).getTime()
        : Number.NaN;
      const duration =
        Number.isFinite(previousStart) &&
        Number.isFinite(previousEnd) &&
        previousEnd > previousStart
          ? previousEnd - previousStart
          : 60 * 60 * 1000;
      const coordinatorParticipant: Participant =
        oldCoordinator ??
        ({
          type: [
            {
              coding: [
                {
                  system: coordinatorCodeSystem,
                  code: coordinatorCode,
                  display: "Meeting coordinator",
                },
              ],
              text: "Meeting coordinator",
            },
          ],
          actor: { reference: coordinatorReference, display: coordinatorDisplay },
          status: "accepted",
        } satisfies Participant);
      const existingParticipants = appointment?.participant ?? [];
      const existingByReference = new Map(
        existingParticipants.flatMap((participant) => {
          const reference = participant.actor?.reference;
          return reference ? [[reference, participant]] : [];
        }),
      );
      const practitionerParticipants = selectedPractitioners
        .map((practitioner) => ({ ...practitioner, reference: `Practitioner/${practitioner.id}` }))
        .filter(({ reference }) => reference !== coordinatorReference)
        .map(
          ({ reference, name }): Participant =>
            existingByReference.get(reference) ?? {
              actor: { reference, display: name },
              status: "accepted",
            },
        );
      const preservedRoleParticipants = existingParticipants.filter(
        (participant) =>
          participant.actor?.reference?.startsWith("PractitionerRole/") &&
          participant.actor.reference !== coordinatorReference,
      );
      const patientParticipants = patients.map((patient): Participant => {
        const reference = `Patient/${patient.id}`;
        const existing = existingByReference.get(reference);
        return (
          existing ?? {
            actor: { reference, display: patient.name },
            status: "accepted",
          }
        );
      });
      const participants = uniqueByReference([
        coordinatorParticipant,
        ...practitionerParticipants,
        ...preservedRoleParticipants,
        ...patientParticipants,
      ]);
      const selectedPatientReferences = new Set(
        patients.map((patient) => `Patient/${patient.id}`),
      );
      const supportingInformation = [
        ...(appointment?.supportingInformation ?? []).filter(
          (reference) =>
            !reference.reference?.startsWith("Patient/") ||
            selectedPatientReferences.has(reference.reference),
        ),
        ...patients
          .filter(
            (patient) =>
              !appointment?.supportingInformation?.some(
                (reference) =>
                  reference.reference === `Patient/${patient.id}`,
              ),
          )
          .map((patient) => ({
            reference: `Patient/${patient.id}`,
            display: patient.name,
          })),
      ];
      const identifier =
        appointment?.identifier?.length
          ? appointment.identifier
          : [
              {
                system: meetingIdentifierSystem,
                value: `mtb-${crypto.randomUUID()}`,
              },
            ];
      const resource: Appointment = {
        ...(appointment ?? { resourceType: "Appointment" as const }),
        resourceType: "Appointment",
        status: appointment?.status ?? "booked",
        identifier,
        description: description.trim(),
        start: startIso,
        end: new Date(startDate.getTime() + duration).toISOString(),
        participant: participants,
        supportingInformation,
        meta: appointment?.meta ?? {
          security: [
            {
              system:
                "http://terminology.hl7.org/CodeSystem/v3-ActReason",
              code: "HTEST",
            },
          ],
          tag: [
            { system: "urn:mtb-lymphoma:tags", code: "synthetic-demo" },
          ],
        },
      };
      const appointmentId = appointment?.id ?? createdId;
      const isEditing = Boolean(appointmentId);
      const response = await window.fetch(
        appointmentId
          ? `/fhir/Appointment/${encodeURIComponent(appointmentId)}`
          : "/fhir/Appointment",
        {
          method: isEditing ? "PUT" : "POST",
          headers: {
            Accept: "application/fhir+json",
            "Content-Type": "application/fhir+json",
            Prefer: "return=representation",
          },
          body: JSON.stringify(appointmentId ? { ...resource, id: appointmentId } : resource),
        },
      );
      if (!response.ok) {
        throw await getRequestError(
          response,
          isEditing ? "Appointment update" : "Appointment creation",
        );
      }
      const savedAppointment = (await response.json().catch(() => null)) as Appointment | null;
      const savedId = savedAppointment?.id ?? appointmentId;
      if (!savedId) throw new Error("The FHIR server did not return the saved meeting.");
      if (!appointmentId) setCreatedId(savedId);

      try {
        await saveAgendaReasons(
          { id: savedId, description: resource.description, start: resource.start, participant: participants },
          patients,
          reasons,
          reports,
          coordinatorParticipant.actor ?? { reference: coordinatorReference },
        );
      } catch (reasonError) {
        throw new Error(
          `The meeting was saved, but the reasons for discussion were not: ${getErrorMessage(
            reasonError,
            "unknown error",
          )} Save again to retry.`,
        );
      }
      onSaved();
    } catch (requestError) {
      setError(
        getErrorMessage(requestError, "The meeting could not be saved."),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="meeting-modal-backdrop">
      <section
        className="meeting-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="appointment-form-title"
      >
        <div className="meeting-modal-heading">
          <div>
            <p className="eyebrow">MTB WORKFLOW</p>
            <h2 id="appointment-form-title">
              {appointment ? "Edit appointment" : "Create new appointment"}
            </h2>
          </div>
          <button
            type="button"
            className="meeting-modal-close"
            aria-label="Close appointment form"
            disabled={saving}
            onClick={onClose}
          >
            ×
          </button>
        </div>
        {error && <p className="meeting-error" role="alert">{error}</p>}
        {!coordinatorReference && userError && (
          <p className="meeting-error" role="alert">{userError}</p>
        )}
        <form className="meeting-form" onSubmit={(event) => void save(event)}>
          <div className="meeting-form-grid">
            <label className="meeting-field meeting-field--wide">
              <span>Title</span>
              <input
                type="text"
                value={description}
                onChange={(event) => {
                  setDescription(event.currentTarget.value);
                  setTitleEdited(Boolean(event.currentTarget.value.trim()));
                }}
                required
              />
            </label>
            <div className="meeting-field">
              <span>Date and time</span>
              <DateTimePicker label="Date and time" value={start} onChange={changeStart} />
            </div>
            <div className="meeting-field">
              <span>Coordinator</span>
              <p className="meeting-static-value">
                {coordinatorDisplay ||
                  (userLoading ? "Loading…" : "Not available")}
                {coordinatorReference && coordinatorReference === currentUser?.reference && (
                  <span className="meeting-item-detail"> (you)</span>
                )}
              </p>
            </div>
          </div>

          <fieldset className="meeting-fieldset">
            <legend>Participants</legend>
            <PractitionerPicker
              selected={selectedPractitioners}
              onChange={setSelectedPractitioners}
              coordinatorId={getTypedReferenceId(coordinatorReference, "Practitioner")}
            />
            {appointment?.participant?.some((participant) =>
              participant.actor?.reference?.startsWith("PractitionerRole/"),
            ) && (
              <p className="meeting-picker-status">
                Existing PractitionerRole participants are retained when editing.
              </p>
            )}
          </fieldset>

          <fieldset className="meeting-fieldset">
            <legend>Patient agenda</legend>
            <PatientPicker
              selected={patients}
              onChange={setPatients}
              reasons={reasons}
              onReasonChange={(patientId, reason) =>
                setReasons((current) => ({ ...current, [patientId]: reason }))
              }
            />
            {reasonsLoading && (
              <p className="meeting-picker-status" role="status">Loading reasons for discussion…</p>
            )}
          </fieldset>

          <div className="meeting-form-actions">
            <button
              type="button"
              className="secondary-button"
              disabled={saving}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="primary-button"
              disabled={saving || reasonsLoading || !coordinatorReference}
            >
              {saving
                ? "Saving…"
                : appointment
                  ? "Save changes"
                  : "Create appointment"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

export function MeetingsPage({
  navigate,
}: {
  navigate: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const [formAppointment, setFormAppointment] = useState<Appointment | null | undefined>(
    undefined,
  );
  const [refreshKey, setRefreshKey] = useState(0);
  function finishForm(): void {
    setFormAppointment(undefined);
    invalidateMeetingPageCache();
    setRefreshKey((key) => key + 1);
  }

  return (
    <section className="meeting-page" aria-labelledby="meetings-page-title">
      <div className="meeting-page-toolbar">
        <div>
          <h2 id="meetings-page-title" className="visually-hidden">Meetings</h2>
          <p>Manage scheduled meetings and patient agendas.</p>
        </div>
        <button
          type="button"
          className="primary-button"
          onClick={() => setFormAppointment(null)}
        >
          Create new appointment
        </button>
      </div>

      <div className="meeting-sections">
        <MeetingSection
          status="arrived"
          title="In progress"
          refreshKey={refreshKey}
          onEdit={setFormAppointment}
          onOpen={navigate}
        />
        <MeetingSection
          status="booked"
          title="Scheduled"
          refreshKey={refreshKey}
          onEdit={setFormAppointment}
          onOpen={navigate}
        />
        <MeetingSection
          status="fulfilled"
          title="Done"
          refreshKey={refreshKey}
          onEdit={setFormAppointment}
          onOpen={navigate}
        />
      </div>

      {formAppointment !== undefined && (
        <AppointmentForm
          appointment={formAppointment ?? undefined}
          onClose={() => setFormAppointment(undefined)}
          onSaved={finishForm}
        />
      )}
    </section>
  );
}

/**
 * Moves a meeting forward when its reports are finished, reading the
 * current Appointment first:
 *   - "arrived" (In progress): the first agenda patient has a final report;
 *     only a `booked` meeting changes.
 *   - "fulfilled" (Done): every agenda patient has a final report.
 * Returns false when nothing had to change.
 */
export async function advanceAppointmentStatus(
  appointmentId: string,
  target: "arrived" | "fulfilled",
): Promise<boolean> {
  const url = `/fhir/Appointment/${encodeURIComponent(appointmentId)}`;
  const response = await window.fetch(url, { headers: fhirHeaders });
  if (!response.ok) throw await getRequestError(response, "Appointment read");
  const appointment = (await response.json()) as Appointment;
  if (appointment.resourceType !== "Appointment") {
    throw new Error("The FHIR server returned an invalid Appointment.");
  }
  if (appointment.status === "fulfilled") return false;
  if (target === "arrived" && appointment.status !== "booked") return false;
  const versionId = appointment.meta?.versionId;
  const update = await window.fetch(url, {
    method: "PUT",
    headers: {
      Accept: "application/fhir+json",
      "Content-Type": "application/fhir+json",
      Prefer: "return=minimal",
      ...(typeof versionId === "string" ? { "If-Match": `W/"${versionId}"` } : {}),
    },
    body: JSON.stringify({ ...appointment, status: target }),
  });
  if (!update.ok) {
    throw await getRequestError(update, "Updating the meeting status");
  }
  invalidateMeetingPageCache();
  return true;
}

export function getAppointmentPatientAgenda(
  appointment: Appointment,
): PatientSelection[] {
  const patients = new Map<string, PatientSelection>();
  for (const participant of appointment.participant ?? []) {
    const id = getReferenceId(participant.actor?.reference);
    if (id) {
      patients.set(id, {
        id,
        name: participant.actor?.display ?? `Patient ${id}`,
      });
    }
  }
  for (const reference of appointment.supportingInformation ?? []) {
    const id = getReferenceId(reference.reference);
    if (id && !patients.has(id)) {
      patients.set(id, {
        id,
        name: reference.display ?? `Patient ${id}`,
      });
    }
  }
  return [...patients.values()];
}

/** Reads one Appointment through the proxy, cached for about a minute. */
export function useAppointment(appointmentId: string): {
  appointment: Appointment | null;
  loading: boolean;
  error: string;
} {
  const [appointment, setAppointment] = useState<Appointment | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const cached = meetingDetailCache.get(appointmentId);
    if (cached && cached.expiresAt > Date.now()) {
      setAppointment(cached.appointment);
      setError("");
      setLoading(false);
      return () => controller.abort();
    }
    setLoading(true);
    setError("");
    void window
      .fetch(`/fhir/Appointment/${encodeURIComponent(appointmentId)}`, {
        headers: fhirHeaders,
        signal: controller.signal,
      })
      .then(async (response) => {
        if (!response.ok) {
          throw await getRequestError(response, "Appointment read");
        }
        const resource = (await response.json()) as Appointment;
        if (resource.resourceType !== "Appointment") {
          throw new Error("The FHIR server returned an invalid Appointment.");
        }
        if (!controller.signal.aborted) {
          setAppointment(resource);
          meetingDetailCache.set(appointmentId, {
            expiresAt: Date.now() + 60_000,
            appointment: resource,
          });
        }
      })
      .catch((requestError: unknown) => {
        if (!controller.signal.aborted) {
          setError(
            getErrorMessage(
              requestError,
              "The meeting agenda could not be loaded.",
            ),
          );
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [appointmentId]);

  return { appointment, loading, error };
}

export function MeetingAgendaPage({
  appointmentId,
  onNavigateTo,
}: {
  appointmentId: string;
  onNavigateTo: (path: string) => void;
}) {
  const { appointment, loading, error } = useAppointment(appointmentId);
  // Reasons for discussion, from each patient's report for this meeting (one search).
  const [reasons, setReasons] = useState<Map<string, string>>(new Map());
  const [diagnoses, setDiagnoses] = useState<Map<string, string>>(new Map());
  const agendaKey = appointment
    ? getAppointmentPatientAgenda(appointment).map((patient) => patient.id).join(",")
    : "";
  useEffect(() => {
    if (!agendaKey) return;
    const controller = new AbortController();
    fetchAgendaReports(appointmentId, agendaKey.split(","), controller.signal)
      .then((reports) => {
        if (controller.signal.aborted) return;
        setReasons(new Map([...reports].map(([id, report]) => [id, readReason(report)])));
      })
      .catch(() => {
        // Reasons are optional context; the agenda still works without them.
      });
    fetchActiveDiagnoses(agendaKey.split(","), controller.signal)
      .then((found) => {
        if (!controller.signal.aborted) setDiagnoses(found);
      })
      .catch(() => {
        // Diagnoses are context too; leave them out if the search fails.
      });
    return () => controller.abort();
  }, [appointmentId, agendaKey]);

  if (loading) {
    return <p className="meeting-empty" role="status">Loading meeting agenda…</p>;
  }
  if (error || !appointment) {
    return (
      <section className="meeting-agenda-page">
        {error && <p className="meeting-error" role="alert">{error}</p>}
        <button
          type="button"
          className="secondary-button"
          onClick={() => onNavigateTo("/meetings")}
        >
          Back to meetings
        </button>
      </section>
    );
  }

  const patients = getAppointmentPatientAgenda(appointment);
  const coordinator = getCoordinator(appointment);
  const nonCoordinatorParticipants =
    appointment.participant?.filter(
      (participant) =>
        !isCoordinatorParticipant(participant) &&
        !getReferenceId(participant.actor?.reference),
    ) ?? [];

  return (
    <section className="meeting-agenda-page">
      <a
        className="meeting-back-link"
        href="/meetings"
        onClick={(event) => {
          event.preventDefault();
          onNavigateTo("/meetings");
        }}
      >
        ← Back to meetings
      </a>
      <header className="meeting-agenda-header">
        <div>
          <p className="eyebrow">MEETING AGENDA</p>
          <h2>{appointment.description || "Untitled meeting"}</h2>
          <p>{getAppointmentIdentifier(appointment)}</p>
        </div>
        <span className={`meeting-status meeting-status--${appointment.status}`}>
          {appointment.status === "booked"
            ? "Scheduled"
            : appointment.status === "arrived"
              ? "In progress"
              : appointment.status === "fulfilled"
                ? "Done"
                : appointment.status}
        </span>
      </header>
      <dl className="meeting-agenda-details">
        <div>
          <dt>Date and time</dt>
          <dd>{formatAppointmentDate(appointment.start)}</dd>
        </div>
        <div>
          <dt>Coordinator</dt>
          <dd>{coordinator ? getActorName(coordinator) : "Not recorded"}</dd>
        </div>
        <div>
          <dt>Practitioners</dt>
          <dd>
            {nonCoordinatorParticipants.length
              ? nonCoordinatorParticipants.map(getActorName).join(", ")
              : "Not recorded"}
          </dd>
        </div>
      </dl>
      <section className="meeting-agenda-patients" aria-labelledby="meeting-agenda-patients-title">
        <div>
          <h3 id="meeting-agenda-patients-title">Patient agenda</h3>
          <p>{patients.length} patient{patients.length === 1 ? "" : "s"}</p>
        </div>
        {patients.length ? (
          <ol className="meeting-agenda-list">
            {patients.map((patient, index) => (
              <li key={patient.id}>
                <a
                  href={`/meetings/${encodeURIComponent(appointmentId)}/case/${encodeURIComponent(patient.id)}`}
                  onClick={(event) => {
                    event.preventDefault();
                    onNavigateTo(
                      `/meetings/${encodeURIComponent(appointmentId)}/case/${encodeURIComponent(patient.id)}`,
                    );
                  }}
                >
                  <span className="meeting-agenda-number" aria-hidden="true">{index + 1}</span>
                  <span className="meeting-agenda-text">
                    <strong>{patient.name}</strong>
                    {diagnoses.get(patient.id) && (
                      <span className="meeting-agenda-diagnosis">{diagnoses.get(patient.id)}</span>
                    )}
                    {reasons.get(patient.id) && (
                      <span className="meeting-agenda-reason">{reasons.get(patient.id)}</span>
                    )}
                  </span>
                  <span className="meeting-agenda-open" aria-hidden="true">Open case →</span>
                </a>
              </li>
            ))}
          </ol>
        ) : (
          <p className="meeting-empty">No patient agenda is attached.</p>
        )}
      </section>
    </section>
  );
}
