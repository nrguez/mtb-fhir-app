import {
  useCallback,
  useEffect,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { PatientDetailPage } from "./PatientDetail";
import { MeetingAgendaPage, MeetingsPage } from "./Meetings";
import { MeetingWorkspace } from "./MeetingWorkspace";
import { MtbReportPanel } from "./MtbReport";
import { getProxyPageUrl, invalidateFhirCache } from "./fhir";
import { useCurrentUser } from "./currentUser";
import { DateTimePicker } from "./DateTimePicker";
import "./index.css";

type Patient = {
  resourceType?: "Patient";
  id?: string;
  identifier?: Array<{ system?: string; value?: string }>;
  name?: Array<{ family?: string; given?: string[]; text?: string }>;
  gender?: string;
  birthDate?: string;
  meta?: {
    source?: string;
    security?: Array<{ system?: string; code?: string }>;
    tag?: Array<{ system?: string; code?: string }>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

type PatientBundle = {
  resourceType?: string;
  entry?: Array<{ resource?: Patient }>;
  link?: Array<{ relation?: string; url?: string }>;
};

type PatientPage = {
  patients: Patient[];
  next: string | null;
  previous: string | null;
};

type PatientPageHistory = {
  url: string;
  offset: number;
};

type Route = {
  title: string;
  description: string;
};

function getPatientSearchUrl(name?: string): string {
  const params = new URLSearchParams({
    _count: "20",
    // Newest first: a single value per patient, so paging never skips anyone,
    // and a patient just created or edited appears at the top.
    _sort: "-_lastUpdated",
    _elements: "identifier,name,gender,birthDate,meta",
    _total: "none",
  });
  if (name) params.set("name", name);
  return `/fhir/Patient?${params}`;
}

async function fetchPatientPage(
  url: string,
  signal: AbortSignal,
): Promise<PatientPage> {
  const response = await fetch(url, {
    headers: { Accept: "application/fhir+json" },
    signal,
  });
  if (!response.ok) {
    throw new Error(`Patient search failed (HTTP ${response.status}).`);
  }

  const bundle = (await response.json()) as PatientBundle;
  if (bundle.resourceType !== "Bundle") {
    throw new Error("The FHIR server returned an invalid Patient search Bundle.");
  }

  const getPageUrl = (relation: string): string | null => {
    const link = bundle.link?.find((item) => item.relation === relation)?.url;
    return link ? getProxyPageUrl(link, url, "Patient") : null;
  };

  return {
    patients:
      bundle.entry?.flatMap((entry) =>
        entry.resource ? [entry.resource] : [],
      ) ?? [],
    next: getPageUrl("next"),
    previous: getPageUrl("previous"),
  };
}

function getPatientName(patient: Patient): string {
  const name = patient.name?.[0];
  if (!name) return "Unknown patient";
  if (name.text) return name.text;
  return [...(name.given ?? []), name.family].filter(Boolean).join(" ") ||
    "Unknown patient";
}

function getPatientSource(source?: string): string {
  const sourceUrn = source?.split("#", 1)[0];
  if (sourceUrn === "urn:mtb-lymphoma:source:manual") return "Manual";
  if (sourceUrn === "urn:mtb-lymphoma:source:ehr") return "EMR";
  return "Unknown";
}

function formatPatientDate(value?: string): string {
  if (!value) return "Not recorded";
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date);
}

function PatientsPage({
  navigate,
}: {
  navigate: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const [name, setName] = useState("");
  const [pageUrl, setPageUrl] = useState<string | null>(null);
  const [page, setPage] = useState<PatientPage | null>(null);
  const [pageOffset, setPageOffset] = useState(0);
  const [pageHistory, setPageHistory] = useState<PatientPageHistory[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const searchTerm = name.trim();

  useEffect(() => {
    const controller = new AbortController();
    const rootUrl = getPatientSearchUrl(
      searchTerm.length > 0 ? searchTerm : undefined,
    );

    setLoading(true);
    setError("");

    const loadPage = async () => {
      const requestedUrl = pageUrl ?? rootUrl;
      try {
        const result = await fetchPatientPage(requestedUrl, controller.signal);
        if (!controller.signal.aborted) setPage(result);
      } catch (requestError) {
        if (controller.signal.aborted) return;

        if (pageUrl) {
          setNotice("That page link failed. Showing the first page instead.");
          setPage(null);
          setPageOffset(0);
          setPageHistory([]);
          setPageUrl(null);
          return;
        }

        setPage(null);
        setError(
          requestError instanceof Error
            ? requestError.message
            : "The patient list could not be loaded.",
        );
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };

    const delay = searchTerm.length > 0 ? 300 : 0;
    const timeout = window.setTimeout(() => void loadPage(), delay);
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [pageUrl, searchTerm]);

  const patients = page?.patients ?? [];
  const visiblePatients = patients.slice(pageOffset, pageOffset + 10);
  const canGoPrevious =
    pageOffset > 0 || pageHistory.length > 0 || Boolean(page?.previous);
  const canGoNext =
    pageOffset + 10 < patients.length || Boolean(page?.next);

  function showNextPatients(): void {
    if (pageOffset + 10 < patients.length) {
      setNotice("");
      setPageOffset((offset) => offset + 10);
      return;
    }
    if (!page?.next) return;
    setNotice("");
    const rootUrl = getPatientSearchUrl(
      searchTerm.length > 0 ? searchTerm : undefined,
    );
    setPageHistory((history) => [
      ...history,
      { url: pageUrl ?? rootUrl, offset: pageOffset },
    ]);
    setPageOffset(0);
    setPageUrl(page.next);
  }

  function showPreviousPatients(): void {
    if (pageOffset > 0) {
      setNotice("");
      setPageOffset((offset) => Math.max(0, offset - 10));
      return;
    }
    const previousPage = pageHistory[pageHistory.length - 1];
    if (previousPage) {
      setNotice("");
      const rootUrl = getPatientSearchUrl(
        searchTerm.length > 0 ? searchTerm : undefined,
      );
      setPageHistory((history) => history.slice(0, -1));
      setPageOffset(previousPage.offset);
      setPageUrl(previousPage.url === rootUrl ? null : previousPage.url);
      return;
    }
    if (page?.previous) {
      setNotice("");
      setPageOffset(0);
      setPageUrl(page.previous);
    }
  }

  return (
    <section className="patient-list-card" aria-labelledby="patient-list-title">
      <div className="patient-list-toolbar">
        <div>
          <h2 id="patient-list-title">Patient directory</h2>
          <p>Browse records or search by patient name.</p>
        </div>
        <div className="patient-list-controls">
          <label className="patient-search">
            <span className="visually-hidden">Search patients by name</span>
            <span className="search-icon" aria-hidden="true" />
            <input
              type="search"
              value={name}
              onChange={(event) => {
                setName(event.currentTarget.value);
                setPageUrl(null);
                setPageOffset(0);
                setPageHistory([]);
                setNotice("");
              }}
              placeholder="Search by name"
              autoComplete="off"
            />
          </label>
          <a
            className="primary-button"
            href="/patients/new"
            onClick={navigate}
          >
            Create new patient
          </a>
        </div>
      </div>

      {notice && <p className="patient-list-notice" role="status">{notice}</p>}
      {error && <p className="patient-list-error" role="alert">{error}</p>}

      <div className="patient-table-scroll">
        <table className="patient-table">
          <thead>
            <tr>
              <th scope="col">Patient identifier</th>
              <th scope="col">Name</th>
              <th scope="col">Gender</th>
              <th scope="col">Birth date</th>
              <th scope="col">Source</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {visiblePatients.map((patient) => {
              const id = patient.id;
              const identifier = patient.identifier?.find(
                (item) => item.value,
              );
              return (
                <tr key={id ?? identifier?.value ?? getPatientName(patient)}>
                  <td>
                    <span
                      className="patient-identifier"
                      title={identifier?.system}
                    >
                      {identifier?.value ?? "Not recorded"}
                    </span>
                  </td>
                  <td>
                    {id ? (
                      <a
                        className="patient-name-link"
                        href={`/patients/${encodeURIComponent(id)}`}
                        onClick={navigate}
                      >
                        {getPatientName(patient)}
                      </a>
                    ) : (
                      getPatientName(patient)
                    )}
                  </td>
                  <td className="patient-muted">
                    {patient.gender || "Unknown"}
                  </td>
                  <td className="patient-muted">
                    {formatPatientDate(patient.birthDate)}
                  </td>
                  <td>
                    <span className="patient-source">
                      {getPatientSource(patient.meta?.source)}
                    </span>
                  </td>
                  <td>
                    <div className="patient-row-actions">
                      {id ? (
                        <>
                          <a
                            href={`/patients/${encodeURIComponent(id)}`}
                            onClick={navigate}
                          >
                            View
                          </a>
                          <a
                            href={`/patients/${encodeURIComponent(id)}?edit=1`}
                            onClick={navigate}
                          >
                            Edit
                          </a>
                        </>
                      ) : (
                        <span className="patient-muted">Unavailable</span>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {loading && <p className="patient-list-status" role="status">Loading patients…</p>}
        {!loading && !error && !patients.length && (
          <p className="patient-list-status">No patients found.</p>
        )}
      </div>

      <div className="patient-pagination">
        <span>
          {loading
            ? "Loading page"
              : visiblePatients.length
                ? `Showing ${visiblePatients.length} patients`
              : "No results"}
        </span>
        <div>
          <button
            type="button"
            className="secondary-button"
            disabled={loading || !canGoPrevious}
            onClick={showPreviousPatients}
          >
            Previous
          </button>
          <button
            type="button"
            className="secondary-button"
            disabled={loading || !canGoNext}
            onClick={showNextPatients}
          >
            Next
          </button>
        </div>
      </div>
    </section>
  );
}

type PatientFormFields = {
  identifier: string;
  given: string;
  family: string;
  gender: string;
  birthDate: string;
};

type PatientFormErrors = Partial<Record<keyof PatientFormFields, string>>;

const PATIENT_IDENTIFIER_SYSTEM = "urn:mtb-lymphoma:identifiers";

function getLocalDate(): string {
  const date = new Date();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** A suggested identifier for a new patient, e.g. "MTB-4820193" (editable). */
function suggestPatientIdentifier(): string {
  const digits = crypto.getRandomValues(new Uint32Array(1))[0]! % 10_000_000;
  return `MTB-${String(digits).padStart(7, "0")}`;
}

/** Every field is required. */
function validatePatientForm(fields: PatientFormFields): PatientFormErrors {
  const errors: PatientFormErrors = {};
  if (!fields.identifier.trim()) errors.identifier = "Identifier is required.";
  if (!fields.given.trim()) errors.given = "Given name is required.";
  if (!fields.family.trim()) errors.family = "Family name is required.";
  if (!fields.gender) errors.gender = "Select a gender.";

  const birthDate = fields.birthDate;
  if (!birthDate) {
    errors.birthDate = "Birth date is required.";
  } else {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDate);
    if (!match) {
      errors.birthDate = "Enter a valid birth date.";
    } else {
      const [, yearText, monthText, dayText] = match;
      const year = Number(yearText);
      const month = Number(monthText);
      const day = Number(dayText);
      const date = new Date(Date.UTC(year, month - 1, day));
      const validDate =
        date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day;

      if (!validDate) {
        errors.birthDate = "Enter a valid birth date.";
      } else if (birthDate < "1900-01-01") {
        errors.birthDate = "Birth date cannot be before 1900.";
      } else if (birthDate > getLocalDate()) {
        errors.birthDate = "Birth date cannot be in the future.";
      }
    }
  }

  return errors;
}


/** Popup frame of the patient form, same look as the appointment form. */
function PatientFormModal({
  editing,
  closeDisabled,
  onClose,
  children,
}: {
  editing: boolean;
  closeDisabled?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <div className="meeting-modal-backdrop">
      <section
        className="meeting-modal patient-form-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="patient-form-title"
      >
        <div className="meeting-modal-heading">
          <div>
            <p className="eyebrow">PATIENT RECORD</p>
            <h2 id="patient-form-title">{editing ? "Edit patient" : "Create new patient"}</h2>
          </div>
          <button
            type="button"
            className="meeting-modal-close"
            aria-label="Close patient form"
            disabled={closeDisabled}
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <div className="patient-form-card">{children}</div>
      </section>
    </div>
  );
}

function PatientForm({
  patientId,
  onNavigateTo,
  onSaved,
}: {
  patientId?: string;
  onNavigateTo: (path: string) => void;
  /** Called after a successful save, before returning to the list. */
  onSaved?: () => void;
}) {
  const close = () => onNavigateTo("/patients");
  const [patient, setPatient] = useState<Patient | null>(null);
  const [given, setGiven] = useState("");
  const [family, setFamily] = useState("");
  const [gender, setGender] = useState("");
  // New patients get a suggested identifier; it can be edited before saving.
  const [identifier, setIdentifier] = useState(() => (patientId ? "" : suggestPatientIdentifier()));
  const [birthDate, setBirthDate] = useState("");
  const [errors, setErrors] = useState<PatientFormErrors>({});
  const [loading, setLoading] = useState(Boolean(patientId));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!patientId) return;

    const controller = new AbortController();
    setLoading(true);
    setError("");

    const loadPatient = async () => {
      try {
        const response = await fetch(
          `/fhir/Patient/${encodeURIComponent(patientId)}`,
          { headers: { Accept: "application/fhir+json" }, signal: controller.signal },
        );
        if (!response.ok) {
          throw new Error(`Patient could not be loaded (HTTP ${response.status}).`);
        }

        const loadedPatient = (await response.json()) as Patient;
        if (loadedPatient.resourceType !== "Patient") {
          throw new Error("The FHIR server returned an invalid Patient resource.");
        }
        if (controller.signal.aborted) return;

        setPatient(loadedPatient);
        const name = loadedPatient.name?.[0];
        setGiven((name?.given ?? []).join(" "));
        setFamily(name?.family ?? "");
        setGender(loadedPatient.gender ?? "");
        setIdentifier(loadedPatient.identifier?.find((item) => item.value)?.value ?? "");
        setBirthDate(loadedPatient.birthDate ?? "");
      } catch (loadError) {
        if (controller.signal.aborted) return;
        setError(
          loadError instanceof Error
            ? loadError.message
            : "Patient could not be loaded.",
        );
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };

    void loadPatient();
    return () => controller.abort();
  }, [patientId]);

  async function savePatient(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const validationErrors = validatePatientForm({ identifier, given, family, gender, birthDate });
    setErrors(validationErrors);
    setError("");
    if (Object.keys(validationErrors).length > 0) return;

    // The identifier is stored in the first identifier that has a value
    // (the one the patient list shows), or added with the app's system.
    const trimmedIdentifier = identifier.trim();
    const existingIdentifiers = patient?.identifier ?? [];
    const identifierIndex = existingIdentifiers.findIndex((item) => item.value);
    const identifiers =
      identifierIndex >= 0
        ? existingIdentifiers.map((item, index) =>
            index === identifierIndex ? { ...item, value: trimmedIdentifier } : item,
          )
        : [...existingIdentifiers, { system: PATIENT_IDENTIFIER_SYSTEM, value: trimmedIdentifier }];

    setSaving(true);
    try {
      // One search: the identifier must not belong to another patient.
      const duplicateParams = new URLSearchParams({
        // No system: the value must be unique whatever system records it.
        identifier: trimmedIdentifier,
        _elements: "id",
        _count: "2",
      });
      const duplicateResponse = await fetch(`/fhir/Patient?${duplicateParams}`, {
        headers: { Accept: "application/fhir+json" },
      });
      if (!duplicateResponse.ok) {
        throw new Error(`The identifier could not be checked (HTTP ${duplicateResponse.status}).`);
      }
      const duplicates = (await duplicateResponse.json()) as { entry?: Array<{ resource?: { id?: string } }> };
      if (duplicates.entry?.some((entry) => entry.resource?.id && entry.resource.id !== patientId)) {
        setErrors({ identifier: "Another patient already has this identifier." });
        return;
      }
    } catch (checkError) {
      setError(checkError instanceof Error ? checkError.message : "The identifier could not be checked.");
      return;
    } finally {
      setSaving(false);
    }

    const trimmedGiven = given.trim();
    const trimmedFamily = family.trim();
    const existingName = patient?.name?.[0];
    const resource: Patient = patientId && patient
      ? {
          ...patient,
          name: [
            {
              ...existingName,
              ...(trimmedGiven ? { given: [trimmedGiven] } : { given: [] }),
              family: trimmedFamily,
              text: undefined,
            },
            ...(patient.name?.slice(1) ?? []),
          ],
          identifier: identifiers,
          gender,
          birthDate,
        }
      : {
          resourceType: "Patient",
          identifier: identifiers,
          name: [
            {
              ...(trimmedGiven ? { given: [trimmedGiven] } : {}),
              family: trimmedFamily,
            },
          ],
          gender,
          birthDate,
          meta: {
            source: "urn:mtb-lymphoma:source:manual",
            security: [
              {
                system: "http://terminology.hl7.org/CodeSystem/v3-ActReason",
                code: "HTEST",
              },
            ],
            tag: [
              {
                system: "urn:mtb-lymphoma:tags",
                code: "synthetic-demo",
              },
            ],
          },
        };

    setSaving(true);
    try {
      const response = await fetch(
        patientId
          ? `/fhir/Patient/${encodeURIComponent(patientId)}`
          : "/fhir/Patient",
        {
          method: patientId ? "PUT" : "POST",
          headers: {
            Accept: "application/fhir+json",
            "Content-Type": "application/fhir+json",
            Prefer: "return=minimal",
          },
          body: JSON.stringify(resource),
        },
      );
      if (!response.ok) {
        throw new Error(`Patient could not be saved (HTTP ${response.status}).`);
      }
      if (patientId) {
        invalidateFhirCache(`/fhir/Patient/${encodeURIComponent(patientId)}`);
      }
      onSaved?.();
      onNavigateTo("/patients");
    } catch (saveError) {
      setError(
        saveError instanceof Error
          ? saveError.message
          : "Patient could not be saved.",
      );
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <PatientFormModal editing onClose={close}>
        <p className="patient-form-status" role="status">Loading patient…</p>
      </PatientFormModal>
    );
  }

  if (patientId && !patient) {
    return (
      <PatientFormModal editing onClose={close}>
        <p className="patient-form-error" role="alert">
          {error || "Patient could not be loaded."}
        </p>
        <div className="patient-form-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={() => onNavigateTo("/patients")}
          >
            Back to patients
          </button>
        </div>
      </PatientFormModal>
    );
  }

  return (
    <PatientFormModal editing={Boolean(patientId)} closeDisabled={saving} onClose={close}>
      {error && <p className="patient-form-error" role="alert">{error}</p>}
      <form className="patient-form" onSubmit={(event) => void savePatient(event)} noValidate>
        <div className="patient-form-grid">
          <label className="patient-form-field patient-form-field--wide">
            <span>Patient identifier <span aria-hidden="true">*</span></span>
            <input
              type="text"
              value={identifier}
              onChange={(event) => {
                setIdentifier(event.currentTarget.value);
                setErrors((previous) => ({ ...previous, identifier: undefined }));
              }}
              autoComplete="off"
              spellCheck={false}
              required
              aria-invalid={Boolean(errors.identifier)}
              aria-describedby={errors.identifier ? "patient-identifier-error" : undefined}
            />
            {errors.identifier && (
              <span className="patient-field-error" id="patient-identifier-error">
                {errors.identifier}
              </span>
            )}
          </label>
          <label className="patient-form-field">
            <span>Given name <span aria-hidden="true">*</span></span>
            <input
              type="text"
              value={given}
              onChange={(event) => {
                setGiven(event.currentTarget.value);
                setErrors((previous) => ({ ...previous, given: undefined }));
              }}
              autoComplete="given-name"
              required
              aria-invalid={Boolean(errors.given)}
              aria-describedby={errors.given ? "patient-given-error" : undefined}
            />
            {errors.given && (
              <span className="patient-field-error" id="patient-given-error">
                {errors.given}
              </span>
            )}
          </label>
          <label className="patient-form-field">
            <span>Family name <span aria-hidden="true">*</span></span>
            <input
              type="text"
              value={family}
              onChange={(event) => {
                setFamily(event.currentTarget.value);
                setErrors((previous) => ({ ...previous, family: undefined }));
              }}
              autoComplete="family-name"
              required
              aria-invalid={Boolean(errors.family)}
              aria-describedby={errors.family ? "patient-family-error" : undefined}
            />
            {errors.family && (
              <span className="patient-field-error" id="patient-family-error">
                {errors.family}
              </span>
            )}
          </label>
          <label className="patient-form-field">
            <span>Gender <span aria-hidden="true">*</span></span>
            <select
              value={gender}
              onChange={(event) => {
                setGender(event.currentTarget.value);
                setErrors((previous) => ({ ...previous, gender: undefined }));
              }}
              required
              aria-invalid={Boolean(errors.gender)}
              aria-describedby={errors.gender ? "patient-gender-error" : undefined}
            >
              <option value="" disabled>
                Select gender
              </option>
              <option value="male">Male</option>
              <option value="female">Female</option>
              <option value="other">Other</option>
              <option value="unknown">Unknown</option>
            </select>
            {errors.gender && (
              <span className="patient-field-error" id="patient-gender-error">
                {errors.gender}
              </span>
            )}
          </label>
          <div className="patient-form-field">
            <span>Birth date <span aria-hidden="true">*</span></span>
            <DateTimePicker
              mode="date"
              label="Birth date"
              value={birthDate}
              min="1900-01-01"
              max={getLocalDate()}
              onChange={(value) => {
                setBirthDate(value);
                setErrors((previous) => ({ ...previous, birthDate: undefined }));
              }}
            />
            {errors.birthDate && (
              <span className="patient-field-error" id="patient-birthDate-error" role="alert">
                {errors.birthDate}
              </span>
            )}
          </div>
        </div>
        <div className="patient-form-actions">
          <button
            type="button"
            className="secondary-button"
            disabled={saving}
            onClick={() => onNavigateTo("/patients")}
          >
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={saving}>
            {saving ? "Saving…" : patientId ? "Save changes" : "Create patient"}
          </button>
        </div>
      </form>
    </PatientFormModal>
  );
}

function getRoute(pathname: string): Route | null {
  if (pathname === "/patients") {
    return {
      title: "Patients",
      description: "Browse patient records.",
    };
  }
  if (pathname === "/patients/new") {
    return {
      title: "Create patient",
      description: "Add a patient record.",
    };
  }
  if (/^\/patients\/[^/]+$/.test(pathname)) {
    return {
      title: "Patient details",
      description: "Patient demographics and clinical data.",
    };
  }
  if (pathname === "/meetings") {
    return {
      title: "Meetings",
      description: "Manage molecular tumor board meetings and patient agendas.",
    };
  }
  if (/^\/meetings\/[^/]+\/case\/[^/]+$/.test(pathname)) {
    return {
      title: "Meeting workspace",
      description: "Patient case workspace for the selected meeting.",
    };
  }
  if (/^\/meetings\/[^/]+$/.test(pathname)) {
    return {
      title: "Meeting agenda",
      description: "Review the meeting agenda and open a patient case.",
    };
  }
  return null;
}

export function App() {
  const [currentLocation, setCurrentLocation] = useState(() => ({
    pathname: window.location.pathname,
    search: window.location.search,
  }));
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const { user: currentUser } = useCurrentUser();
  const pathname = currentLocation.pathname;
  const [connectionState, setConnectionState] = useState<
    "checking" | "connected" | "unavailable"
  >("checking");
  const [connectionError, setConnectionError] = useState("");

  const checkConnection = useCallback(async () => {
    setConnectionState("checking");
    setConnectionError("");
    try {
      const response = await fetch("/fhir/metadata", {
        headers: { Accept: "application/fhir+json" },
      });
      if (!response.ok) {
        throw new Error(
          `FHIR server request failed (HTTP ${response.status}).`,
        );
      }
      setConnectionState("connected");
    } catch (error) {
      setConnectionError(
        error instanceof Error
          ? error.message
          : "The FHIR server could not be reached.",
      );
      setConnectionState("unavailable");
    }
  }, []);

  useEffect(() => {
    void checkConnection();
  }, [checkConnection]);

  useEffect(() => {
    const handlePopState = () =>
      setCurrentLocation({
        pathname: window.location.pathname,
        search: window.location.search,
      });
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  const route = getRoute(pathname);
  const editMatch = pathname.match(/^\/patients\/([^/]+)$/);
  const editPatientId = editMatch?.[1] && editMatch[1] !== "new"
    ? decodeURIComponent(editMatch[1])
    : undefined;
  const meetingCaseMatch = pathname.match(
    /^\/meetings\/([^/]+)\/case\/([^/]+)$/,
  );
  const meetingAgendaMatch = pathname.match(/^\/meetings\/([^/]+)$/);
  const meetingCasePatientId = meetingCaseMatch?.[2]
    ? decodeURIComponent(meetingCaseMatch[2])
    : undefined;
  const isPatientEdit =
    Boolean(editPatientId) &&
    new URLSearchParams(currentLocation.search).get("edit") === "1";
  const isPatientList =
    pathname === "/patients" || pathname === "/patients/new" || isPatientEdit;
  const [patientListVersion, setPatientListVersion] = useState(0);
  const isPatientDetail =
    (Boolean(editPatientId) && !isPatientEdit) ||
    Boolean(meetingCasePatientId);
  // Give the timeline room: collapse the main navigation when a patient opens.
  useEffect(() => {
    if (isPatientDetail) setSidebarCollapsed(true);
  }, [isPatientDetail]);

  const activeSection = pathname.startsWith("/meetings")
    ? "meetings"
    : "patients";

  function navigateTo(path: string) {
    window.history.pushState(null, "", path);
    setCurrentLocation({
      pathname: window.location.pathname,
      search: window.location.search,
    });
  }

  function navigate(event: MouseEvent<HTMLAnchorElement>) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const link = event.currentTarget;
    if (link.origin !== window.location.origin) return;
    event.preventDefault();
    navigateTo(`${link.pathname}${link.search}${link.hash}`);
  }

  useEffect(() => {
    if (pathname === "/") {
      window.history.replaceState(null, "", "/patients");
      setCurrentLocation({
        pathname: "/patients",
        search: "",
      });
    }
  }, [pathname]);

  return (
    <div
      className={`app-shell${isPatientDetail ? " app-shell--patient-detail" : ""}${sidebarCollapsed ? " app-shell--sidebar-collapsed" : ""}`}
    >
      <aside className={`app-sidebar${sidebarCollapsed ? " app-sidebar--collapsed" : ""}`}>
        <div className="sidebar-header">
          <a className="brand" href="/patients" onClick={navigate}>
            <span className="brand-mark" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round">
                <path d="M7 3c0 4.5 10 6.5 10 9s-10 4.5-10 9" strokeWidth="2" />
                <path d="M17 3c0 4.5-10 6.5-10 9s10 4.5 10 9" strokeWidth="2" opacity="0.6" />
                <path d="M9 5.5h6M10.5 9h3M10.5 15h3M9 18.5h6" strokeWidth="1.4" opacity="0.85" />
              </svg>
            </span>
            <span className="brand-copy">
              <strong>MTB Workspace</strong>
            </span>
          </a>
        </div>
        <p className="brand-tagline">
          <span>Multidisciplinary</span>
          <span>Molecular Tumor Board</span>
          <span className="brand-note">Optimized for lymphoma cases</span>
        </p>
        <nav
          className="primary-nav"
          id="primary-navigation"
          aria-label="Main navigation"
        >
          <a
            href="/patients"
            onClick={navigate}
            className={activeSection === "patients" ? "nav-link active" : "nav-link"}
            aria-current={activeSection === "patients" ? "page" : undefined}
            aria-label="Patients"
            title={sidebarCollapsed ? "Patients" : undefined}
          >
            <span className="nav-link-short" aria-hidden="true">P</span>
            <span className="nav-link-label">Patients</span>
          </a>
          <a
            href="/meetings"
            onClick={navigate}
            className={activeSection === "meetings" ? "nav-link active" : "nav-link"}
            aria-current={activeSection === "meetings" ? "page" : undefined}
            aria-label="Meetings"
            title={sidebarCollapsed ? "Meetings" : undefined}
          >
            <span className="nav-link-short" aria-hidden="true">M</span>
            <span className="nav-link-label">Meetings</span>
          </a>
        </nav>
        <div className="sidebar-toggle-row">
          <button
            className="sidebar-toggle"
            type="button"
            aria-label={sidebarCollapsed ? "Expand navigation" : "Collapse navigation"}
            aria-expanded={!sidebarCollapsed}
            aria-controls="primary-navigation"
            onClick={() => setSidebarCollapsed((collapsed) => !collapsed)}
          >
            <span aria-hidden="true">{sidebarCollapsed ? "›" : "‹"}</span>
          </button>
        </div>
        {currentUser && (
          <div className="sidebar-user" title={sidebarCollapsed ? currentUser.display : undefined}>
            <span className="sidebar-user-avatar" aria-hidden="true">{currentUser.initials}</span>
            <span className="sidebar-user-copy">
              <strong>{currentUser.name}</strong>
              <span>Signed in</span>
            </span>
          </div>
        )}
      </aside>

      <main
        className={`main-content${isPatientDetail ? " main-content--patient-detail" : ""}`}
      >
        <div className="page-heading">
          <div>
            {!isPatientList && <p className="eyebrow">MOLECULAR TUMOR BOARD</p>}
            <h1>{isPatientList ? "Patients" : route?.title ?? "Page not found"}</h1>
          </div>
        </div>

        {connectionState === "unavailable" && (
          <section className="error-card" role="alert">
            <div className="error-icon" aria-hidden="true">!</div>
            <div className="error-copy">
              <h2>FHIR server is unreachable</h2>
              <p>
                The app could not connect to its FHIR server. Check the server
                configuration and network, then try again.
              </p>
              <p className="error-detail">{connectionError}</p>
            </div>
            <button className="retry-button" onClick={() => void checkConnection()}>
              Retry connection
            </button>
          </section>
        )}

        {isPatientList ? (
          <>
            {/* The patient form opens as a popup over the list. */}
            <PatientsPage key={patientListVersion} navigate={navigate} />
            {pathname === "/patients/new" ? (
              <PatientForm
                onNavigateTo={navigateTo}
                onSaved={() => setPatientListVersion((version) => version + 1)}
              />
            ) : isPatientEdit && editPatientId ? (
              <PatientForm
                patientId={editPatientId}
                onNavigateTo={navigateTo}
                onSaved={() => setPatientListVersion((version) => version + 1)}
              />
            ) : null}
          </>
        ) : editPatientId ? (
          <PatientDetailPage
            patientId={editPatientId}
            navigate={navigate}
            renderMeetingReport={({ appointment, variantsView, close, closeLabel }) => (
              <MtbReportPanel
                readOnly
                appointment={appointment}
                patientId={editPatientId}
                variantsView={variantsView}
                onClose={close}
                closeLabel={closeLabel}
              />
            )}
          />
        ) : pathname === "/meetings" ? (
          <MeetingsPage navigate={navigate} />
        ) : meetingCaseMatch?.[1] && meetingCasePatientId ? (
          <MeetingWorkspace
            appointmentId={decodeURIComponent(meetingCaseMatch[1])}
            patientId={meetingCasePatientId}
            navigate={navigate}
            onNavigateTo={navigateTo}
          />
        ) : meetingAgendaMatch?.[1] ? (
          <MeetingAgendaPage
            appointmentId={decodeURIComponent(meetingAgendaMatch[1])}
            onNavigateTo={navigateTo}
          />
        ) : (
          <section className="placeholder-card">
            <div className="placeholder-symbol" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
            <div>
              <h2>{route ? "Workspace ready" : "This page doesn't exist"}</h2>
              <p>
                {route?.description ??
                  "Choose Patients or Meetings from the navigation to continue."}
              </p>
            </div>
            {!route && (
              <a className="text-link" href="/patients" onClick={navigate}>
                Go to patients <span aria-hidden="true">→</span>
              </a>
            )}
          </section>
        )}
      </main>
    </div>
  );
}

export default App;
