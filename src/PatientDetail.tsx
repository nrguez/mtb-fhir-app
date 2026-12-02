import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  CANCER_TERMS,
  getFhirCacheValue,
  getProxyPageUrl,
  setFhirCacheValue,
} from "./fhir";
import {
  PatientTimeline,
  type TimelineEvent,
  type TimelineEventDetails,
  type TimelineEvidenceType,
  type TimelineMeasurement,
  type TimelineResultDetail,
} from "./PatientTimeline";
import {
  buildVariantSummary,
  type VariantSummary,
  readVariant,
  GENETICS_CATEGORY,
  VARIANT_ASSESSMENT_LOINC,
} from "./genomics";
import { VariantsPanel } from "./VariantsPanel";
import { type Composition as ReportComposition, readReason } from "./reportStore";
import { ReportMedia } from "./ReportMedia";

type FhirResource = {
  resourceType?: string;
  id?: string;
  [key: string]: unknown;
};

type FhirBundle<T extends FhirResource> = {
  resourceType?: string;
  entry?: Array<{ resource?: T }>;
  link?: Array<{ relation?: string; url?: string }>;
};

type FhirPage<T extends FhirResource> = {
  resources: T[];
  next: string | null;
};

type ResourceFeed<T extends FhirResource> = {
  resources: T[];
  next: string | null;
  loading: boolean;
  loadingMore: boolean;
  hasLoaded: boolean;
  error: string;
  loadMore: () => void;
};

type CodeableConcept = {
  text?: string;
  coding?: Array<{ system?: string; code?: string; display?: string }>;
};

type Reference = {
  reference?: string;
  display?: string;
};

type Patient = FhirResource & {
  resourceType?: "Patient";
  name?: Array<{ family?: string; given?: string[]; text?: string }>;
  identifier?: Array<{ system?: string; value?: string }>;
  gender?: string;
  birthDate?: string;
};

type Condition = FhirResource & {
  code?: CodeableConcept;
  category?: CodeableConcept[];
  clinicalStatus?: CodeableConcept;
  onsetDateTime?: string;
  abatementDateTime?: string;
  evidence?: Array<{ detail?: Reference[] }>;
};

type Observation = FhirResource & {
  code?: CodeableConcept;
  effectiveDateTime?: string;
  effectivePeriod?: { start?: string; end?: string };
  issued?: string;
  valueQuantity?: { value?: number; unit?: string; code?: string };
  valueString?: string;
  valueInteger?: number;
  valueBoolean?: boolean;
  valueCodeableConcept?: CodeableConcept;
  interpretation?: CodeableConcept[];
  component?: Array<{
    code?: CodeableConcept;
    valueQuantity?: { value?: number; unit?: string; code?: string };
    valueString?: string;
    valueInteger?: number;
    valueCodeableConcept?: CodeableConcept;
  }>;
  partOf?: Reference[];
  basedOn?: Reference[];
  specimen?: Reference;
};

type DiagnosticReport = FhirResource & {
  code?: CodeableConcept;
  status?: string;
  category?: CodeableConcept[];
  conclusion?: string;
  effectiveDateTime?: string;
  effectivePeriod?: { start?: string; end?: string };
  result?: Reference[];
  imagingStudy?: Reference[];
  specimen?: Reference[];
};

type Procedure = FhirResource & {
  code?: CodeableConcept;
  performedDateTime?: string;
  performedPeriod?: { start?: string; end?: string };
  report?: Reference[];
};

type MedicationAdministration = FhirResource & {
  medicationCodeableConcept?: CodeableConcept;
  medicationReference?: Reference;
  effectiveDateTime?: string;
  effectivePeriod?: { start?: string; end?: string };
};

type MedicationRequest = FhirResource & {
  medicationCodeableConcept?: CodeableConcept;
  medicationReference?: Reference;
  authoredOn?: string;
  status?: string;
  dosageInstruction?: Array<{
    text?: string;
    doseAndRate?: Array<{ doseQuantity?: unknown }>;
    route?: CodeableConcept;
    timing?: {
      code?: CodeableConcept;
      repeat?: {
        frequency?: number;
        period?: number;
        periodUnit?: string;
      };
    };
  }>;
};

type ImagingStudy = FhirResource & {
  description?: string;
  procedureCode?: CodeableConcept[];
  started?: string;
};

type Appointment = FhirResource & {
  description?: string;
  start?: string;
  end?: string;
};

type Composition = FhirResource & {
  status?: string;
  date?: string;
  title?: string;
  event?: Array<{ detail?: Reference[] }>;
  section?: Array<{
    title?: string;
    code?: CodeableConcept;
    text?: { div?: string };
  }>;
};

type EventType = TimelineEvent["type"];

type NormalizedEvent = TimelineEvent & {
  start: string | undefined;
  sourceResource: FhirResource;
};

type ResourceRange = {
  start?: string;
  end?: string;
};

export async function fetchFhirPage<T extends FhirResource>(
  url: string,
  resourceType: string,
  signal: AbortSignal,
): Promise<FhirPage<T>> {
  const cachedPage = getFhirCacheValue<FhirPage<T>>(url);
  if (cachedPage) return cachedPage;

  const response = await fetch(url, {
    headers: { Accept: "application/fhir+json" },
    signal,
  });
  if (!response.ok) {
    throw new Error(
      `${resourceType} search failed (HTTP ${response.status}).`,
    );
  }

  const bundle = (await response.json()) as FhirBundle<T>;
  if (bundle.resourceType !== "Bundle") {
    throw new Error(`The FHIR server returned an invalid ${resourceType} Bundle.`);
  }

  const nextLink = bundle.link?.find((link) => link.relation === "next")?.url;
  const page = {
    resources:
      bundle.entry?.flatMap((entry) =>
        entry.resource ? [entry.resource] : [],
      ) ?? [],
    next: nextLink ? getProxyPageUrl(nextLink, url, resourceType) : null,
  };
  setFhirCacheValue(url, page);
  return page;
}

function usePagedResourceFeed<T extends FhirResource>(
  initialUrl: string | null,
  resourceType: string,
): ResourceFeed<T> {
  const [resources, setResources] = useState<T[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(initialUrl));
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [error, setError] = useState("");
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!initialUrl) {
      setResources([]);
      setNext(null);
      setLoading(false);
      setLoadingMore(false);
      setHasLoaded(false);
      setError("");
      return;
    }

    const controller = new AbortController();
    controllerRef.current = controller;
    setResources([]);
    setNext(null);
    setLoading(true);
    setLoadingMore(false);
    setHasLoaded(false);
    setError("");

    void fetchFhirPage<T>(initialUrl, resourceType, controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return;
        setResources(page.resources);
        setNext(page.next);
        setHasLoaded(true);
      })
      .catch((requestError: unknown) => {
        if (controller.signal.aborted) return;
        setError(
          requestError instanceof Error
            ? requestError.message
            : `${resourceType} records could not be loaded.`,
        );
        setHasLoaded(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
        if (controllerRef.current === controller) controllerRef.current = null;
      });

    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [initialUrl, resourceType]);

  const loadMore = useCallback(() => {
    if (!next || loadingMore) return;

    const controller = new AbortController();
    controllerRef.current?.abort();
    controllerRef.current = controller;
    setLoadingMore(true);
    setError("");

    void fetchFhirPage<T>(next, resourceType, controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return;
        setResources((current) => [...current, ...page.resources]);
        setNext(page.next);
      })
      .catch((requestError: unknown) => {
        if (controller.signal.aborted) return;
        setError(
          requestError instanceof Error
            ? requestError.message
            : `${resourceType} records could not be loaded.`,
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingMore(false);
        if (controllerRef.current === controller) controllerRef.current = null;
      });
  }, [loadingMore, next, resourceType]);

  return { resources, next, loading, loadingMore, hasLoaded, error, loadMore };
}

export function createPatientQueries(patientId: string): Record<string, string> {
  const patientSearch = (
    resourceType: string,
    extras: Record<string, string> = {},
  ) => {
    const params = new URLSearchParams({
      patient: patientId,
      _count: "50",
      ...extras,
    });
    return `/fhir/${resourceType}?${params}`;
  };

  return {
    Condition: patientSearch("Condition", {
      "clinical-status": "active,recurrence,relapse",
    }),
    MedicationRequest: patientSearch("MedicationRequest", {
      status: "active",
    }),
    MedicationAdministration: patientSearch("MedicationAdministration"),
    Procedure: patientSearch("Procedure"),
    Observation: patientSearch("Observation", { _sort: "-date" }),
    // Genomics panel: variant results and the samples they were measured in.
    VariantObservation: patientSearch("Observation", {
      code: `http://loinc.org|${VARIANT_ASSESSMENT_LOINC}`,
      category: GENETICS_CATEGORY,
    }),
    Specimen: patientSearch("Specimen"),
    DiagnosticReport: patientSearch("DiagnosticReport"),
    ImagingStudy: patientSearch("ImagingStudy"),
    Appointment: `/fhir/Appointment?${new URLSearchParams({
      "supporting-info": `Patient/${patientId}`,
      _count: "50",
    })}`,
    // AdverseEvent has no `patient` search parameter in R4; `subject` is supported.
    AdverseEvent: `/fhir/AdverseEvent?${new URLSearchParams({
      subject: `Patient/${patientId}`,
      _count: "50",
    })}`,
    Composition: `/fhir/Composition?${new URLSearchParams({
      subject: `Patient/${patientId}`,
      _sort: "-date",
      _count: "50",
    })}`,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(
  value: unknown,
  key: string,
): string | undefined {
  const field = asRecord(value)?.[key];
  return typeof field === "string" ? field : undefined;
}

function readArray(value: unknown, key: string): unknown[] {
  const field = asRecord(value)?.[key];
  return Array.isArray(field) ? field : [];
}

export function conceptLabel(value: unknown): string | undefined {
  const concept = asRecord(value);
  if (!concept) return undefined;
  if (typeof concept.text === "string" && concept.text.trim()) {
    return concept.text;
  }
  const codings = Array.isArray(concept.coding) ? concept.coding : [];
  for (const codingValue of codings) {
    const coding = asRecord(codingValue);
    const display = coding?.display;
    const code = coding?.code;
    if (typeof display === "string" && display.trim()) return display;
    if (typeof code === "string" && code.trim()) return code;
  }
  return undefined;
}

function conceptCodes(value: unknown): string[] {
  const concept = asRecord(value);
  const codings = Array.isArray(concept?.coding) ? concept.coding : [];
  return codings.flatMap((codingValue) => {
    const coding = asRecord(codingValue);
    return typeof coding?.code === "string" ? [coding.code] : [];
  });
}

function conceptCodings(
  value: unknown,
): Array<{ code?: string; system?: string; display?: string }> {
  const codings = readArray(value, "coding");
  return codings.flatMap((item) => {
    const coding = asRecord(item);
    if (!coding) return [];
    return [{
      code: readString(coding, "code"),
      system: readString(coding, "system"),
      display: readString(coding, "display"),
    }];
  });
}

function referenceTargets(
  reference: unknown,
  resourceType: string,
  id?: string,
): boolean {
  if (!id) return false;
  const value = referenceValue(reference);
  if (!value) return false;
  const segments = value.split(/[/?#]/).filter(Boolean);
  return (
    segments.length >= 2 &&
    segments[segments.length - 2] === resourceType &&
    segments[segments.length - 1] === id
  );
}

function narrativeText(value: unknown): string | undefined {
  if (!value) return undefined;
  if (typeof DOMParser === "undefined") {
    return typeof value === "string"
      ? value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()
      : undefined;
  }
  const parsed = new DOMParser().parseFromString(String(value), "text/html");
  return parsed.body.textContent?.replace(/\s+/g, " ").trim() || undefined;
}

function referenceDisplay(value: unknown): string | undefined {
  return readString(value, "display");
}

function resourceMedicationLabel(resource: FhirResource): string | undefined {
  return (
    conceptLabel(resource.medicationCodeableConcept) ??
    referenceDisplay(resource.medicationReference)
  );
}

function getResourceLabel(resource: FhirResource): string {
  const type = resource.resourceType;
  if (type === "MedicationAdministration" || type === "MedicationRequest") {
    return resourceMedicationLabel(resource) ?? "Medication not recorded";
  }
  if (type === "ImagingStudy") {
    return (
      readString(resource, "description") ??
      conceptLabel(readArray(resource, "procedureCode")[0]) ??
      "Imaging study"
    );
  }
  if (type === "Appointment") {
    return readString(resource, "description") ?? "MTB discussion";
  }
  if (type === "DiagnosticReport") {
    return (
      conceptLabel(resource.code) ??
      readString(resource, "conclusion") ??
      "Diagnostic report"
    );
  }
  if (type === "Condition" || type === "Procedure" || type === "Observation") {
    return conceptLabel(resource.code) ?? `${type} not recorded`;
  }
  if (type === "AdverseEvent") {
    return conceptLabel(resource.event) ?? "Adverse event not recorded";
  }
  return type ?? "FHIR resource";
}

function getEvidenceType(
  resource: FhirResource,
  type: EventType,
): TimelineEvidenceType | undefined {
  if (
    type !== "Procedure" &&
    type !== "Observation" &&
    type !== "DiagnosticReport" &&
    type !== "ImagingStudy"
  ) {
    return undefined;
  }
  if (type === "ImagingStudy") return "imaging";

  const categories = readArray(resource, "category")
    .flatMap((category) => [
      conceptLabel(category) ?? "",
      ...conceptCodes(category),
    ])
    .join(" ");
  const code = conceptLabel(asRecord(resource)?.code) ?? "";
  const searchableText = `${getResourceLabel(resource)} ${code} ${categories}`;

  if (
    type === "DiagnosticReport" &&
    getReportKind(resource as DiagnosticReport) === "radiology"
  ) {
    return "imaging";
  }
  if (
    /\b(radiolog|imaging|PET|CT|MRI|ultrasound|x-ray)\b|echocardiogram|echocardiography/i.test(
      searchableText,
    )
  ) {
    return "imaging";
  }
  if (
    /\b(genetic|genomic|variant|molecular|cytogenetic|FISH)\b|fluorescence in situ hybridization/i.test(
      searchableText,
    )
  ) {
    return "genomics";
  }
  if (
    (type === "DiagnosticReport" &&
      getReportKind(resource as DiagnosticReport) === "pathology") ||
    /\b(patholog|histolog|cytolog|biops(?:y|ies)|aspirat|SP|CP)\b/i.test(
      searchableText,
    )
  ) {
    return "pathology";
  }
  if (/\b(laboratory|lab|blood test)\b/i.test(searchableText)) {
    return "laboratory";
  }
  return "other";
}

function periodRange(value: unknown): ResourceRange {
  return {
    start: readString(value, "start"),
    end: readString(value, "end"),
  };
}

function getResourceRange(
  resource: FhirResource,
  type: EventType,
): ResourceRange {
  if (type === "Condition") {
    const abatementPeriod = periodRange(resource.abatementPeriod);
    return {
      start:
        readString(resource, "onsetDateTime") ??
        periodRange(resource.onsetPeriod).start,
      end:
        readString(resource, "abatementDateTime") ??
        abatementPeriod.end,
    };
  }
  if (type === "MedicationAdministration") {
    return {
      start:
        readString(resource, "effectiveDateTime") ??
        periodRange(resource.effectivePeriod).start,
      end: periodRange(resource.effectivePeriod).end,
    };
  }
  if (type === "Procedure") {
    return {
      start:
        readString(resource, "performedDateTime") ??
        periodRange(resource.performedPeriod).start,
      end: periodRange(resource.performedPeriod).end,
    };
  }
  if (type === "Observation" || type === "DiagnosticReport") {
    return {
      start:
        readString(resource, "effectiveDateTime") ??
        periodRange(resource.effectivePeriod).start,
      end: periodRange(resource.effectivePeriod).end,
    };
  }
  if (type === "ImagingStudy") {
    return { start: readString(resource, "started") };
  }
  if (type === "Appointment") {
    return {
      start: readString(resource, "start"),
      end: readString(resource, "end"),
    };
  }
  if (type === "AdverseEvent") {
    return { start: readString(resource, "date") };
  }
  return { start: readString(resource, "authoredOn") };
}

const OBSERVATION_CATEGORY_SYSTEM =
  "http://terminology.hl7.org/CodeSystem/observation-category";

/**
 * The Observation's recorded category, preferring the standard
 * observation-category coding (e.g. "Exam", "Laboratory"). No guessing:
 * undefined when nothing is recorded.
 */
function observationCategoryLabel(observation: Observation): string | undefined {
  const categories = readArray(observation, "category");
  const codings = categories.flatMap((category) =>
    readArray(category, "coding").map((coding) => ({
      system: readString(coding, "system"),
      code: readString(coding, "code"),
      display: readString(coding, "display"),
    })),
  );
  const standard = codings.find(
    (coding) => coding.system === OBSERVATION_CATEGORY_SYSTEM,
  );
  const preferred = standard ?? codings[0];
  return (
    preferred?.display ??
    preferred?.code ??
    categories.map((category) => readString(category, "text")).find(Boolean)
  );
}

/**
 * DiagnosticReport.category as recorded: its text, else the first coding's
 * display or code (e.g. "Radiology", "Surgical Pathology").
 */
function reportCategoryLabel(report: DiagnosticReport): string | undefined {
  const categories = readArray(report, "category");
  return (
    categories.map((category) => readString(category, "text")).find(Boolean) ??
    categories
      .flatMap((category) => readArray(category, "coding"))
      .map((coding) => readString(coding, "display") ?? readString(coding, "code"))
      .find(Boolean)
  );
}

function referenceValue(value: unknown): string | undefined {
  return readString(value, "reference");
}

function observationGroupId(
  observation: Observation,
  reportParents: Map<string, string>,
  specimenReports: Map<string, string[]>,
): string | undefined {
  for (const link of [
    ...readArray(observation, "partOf"),
    ...readArray(observation, "basedOn"),
  ]) {
    const reference = referenceValue(link);
    if (
      reference?.startsWith("Procedure/") ||
      reference?.startsWith("DiagnosticReport/")
    ) {
      return reference;
    }
  }
  const reported = observation.id
    ? reportParents.get(`Observation/${observation.id}`)
    : undefined;
  if (reported) return reported;
  // Shared Specimen: Observation.specimen is the same Specimen a report lists
  // in DiagnosticReport.specimen. Only link when exactly one report matches.
  const specimen = referenceValue(observation.specimen);
  const reports = specimen ? specimenReports.get(specimen) : undefined;
  return reports?.length === 1 ? reports[0] : undefined;
}

/** Procedure.category codings that place a Procedure in the Treatment lane. */
const TREATMENT_PROCEDURE_CATEGORIES = [
  { system: "http://snomed.info/sct", code: "367336001" }, // Chemotherapy
];

function isTreatmentProcedure(resource: FhirResource): boolean {
  return readArray(resource, "category")
    .concat(asRecord(resource.category) ? [resource.category] : [])
    .flatMap((category) => readArray(category, "coding"))
    .some((coding) =>
      TREATMENT_PROCEDURE_CATEGORIES.some(
        (match) =>
          readString(coding, "system") === match.system &&
          readString(coding, "code") === match.code,
      ),
    );
}

/** Procedure.partOf → "Procedure/<id>" event ids (explicit parent links). */
function partOfIds(resource: FhirResource): string[] {
  return readArray(resource, "partOf")
    .map((reference) => referenceValue(reference)?.split("/").slice(-2).join("/"))
    .filter((id): id is string => Boolean(id));
}

/**
 * Current status as recorded on the resource itself: a Condition whose
 * clinicalStatus is active, recurrence or relapse, or a MedicationRequest
 * whose status is active.
 */
function activeToday(resource: FhirResource, type: EventType): boolean {
  if (type === "Condition") {
    const codes = conceptCodes((resource as Condition).clinicalStatus).map(
      (code) => code.toLowerCase(),
    );
    return codes.some((code) => ["active", "recurrence", "relapse"].includes(code));
  }
  if (type === "MedicationRequest") {
    return (resource as { status?: string }).status === "active";
  }
  return false;
}

/** The recorded code of a Condition, Observation or medication. */
function eventCodings(
  event: NormalizedEvent,
): Array<{ code?: string; system?: string; display?: string }> | undefined {
  const resource = asRecord(event.sourceResource);
  if (!resource) return undefined;
  if (
    event.type === "Condition" ||
    event.type === "Observation" ||
    event.type === "Procedure"
  ) {
    return conceptCodings(resource.code);
  }
  if (event.type === "MedicationRequest" || event.type === "MedicationAdministration") {
    return conceptCodings(resource.medicationCodeableConcept);
  }
  if (event.type === "AdverseEvent") return conceptCodings(resource.event);
  return undefined;
}

function createNormalizedEvents(feeds: {
  conditions: ResourceFeed<Condition>;
  medicationRequests: ResourceFeed<MedicationRequest>;
  medicationAdministrations: ResourceFeed<MedicationAdministration>;
  procedures: ResourceFeed<Procedure>;
  observations: ResourceFeed<Observation>;
  diagnosticReports: ResourceFeed<DiagnosticReport>;
  imagingStudies: ResourceFeed<ImagingStudy>;
  appointments: ResourceFeed<Appointment>;
  adverseEvents: ResourceFeed<FhirResource>;
}): NormalizedEvent[] {
  const reportParents = new Map<string, string>();
  const specimenReports = new Map<string, string[]>();
  for (const report of feeds.diagnosticReports.resources) {
    if (!report.id) continue;
    const reportReference = `DiagnosticReport/${report.id}`;
    for (const result of readArray(report, "result")) {
      const observationReference = referenceValue(result);
      if (observationReference?.startsWith("Observation/")) {
        reportParents.set(observationReference, reportReference);
      }
    }
    for (const specimen of readArray(report, "specimen")) {
      const specimenReference = referenceValue(specimen);
      if (!specimenReference?.startsWith("Specimen/")) continue;
      const reports = specimenReports.get(specimenReference) ?? [];
      if (!reports.includes(reportReference)) reports.push(reportReference);
      specimenReports.set(specimenReference, reports);
    }
  }

  const events: NormalizedEvent[] = [];
  const addEvents = (
    type: EventType,
    resources: FhirResource[],
    icon: string,
  ) => {
    resources.forEach((resource, index) => {
      const range = getResourceRange(resource, type);
      const id = resource.id ?? `${type}-${index + 1}`;
      const groupId =
        type === "Observation"
          ? observationGroupId(
              resource as Observation,
              reportParents,
              specimenReports,
            )
          : undefined;
      const evidenceType = getEvidenceType(resource, type);
      events.push({
        id: `${type}/${id}`,
        type,
        start: range.start,
        end: range.end,
        label: getResourceLabel(resource),
        icon,
        ...(evidenceType ? { evidenceType } : {}),
        ...(groupId ? { groupId } : {}),
        ...(activeToday(resource, type) ? { activeToday: true } : {}),
        ...(type === "Procedure" && isTreatmentProcedure(resource)
          ? { treatment: true, partOf: partOfIds(resource) }
          : {}),
        ...(type === "Observation"
          ? {
              measurements: vitalMeasurements(resource as Observation),
              categoryLabel: observationCategoryLabel(resource as Observation),
            }
          : {}),
        ...(type === "DiagnosticReport"
          ? { categoryLabel: reportCategoryLabel(resource as DiagnosticReport) }
          : {}),
        sourceResource: resource,
      });
    });
  };

  addEvents("Condition", feeds.conditions.resources, "diagnosis");
  addEvents("MedicationRequest", feeds.medicationRequests.resources, "medication");
  addEvents(
    "MedicationAdministration",
    feeds.medicationAdministrations.resources,
    "treatment",
  );
  addEvents("Procedure", feeds.procedures.resources, "procedure");
  addEvents("Observation", feeds.observations.resources, "observation");
  addEvents(
    "DiagnosticReport",
    feeds.diagnosticReports.resources,
    "report",
  );
  addEvents("ImagingStudy", feeds.imagingStudies.resources, "imaging");
  addEvents("Appointment", feeds.appointments.resources, "meeting");
  addEvents("AdverseEvent", feeds.adverseEvents.resources, "adverse");

  // AdverseEvent facts; suspects only via explicit suspectEntity.instance
  // references to resources that are loaded for this patient.
  const labelsById = new Map(events.map((event) => [event.id, event.label]));
  for (const event of events) {
    if (event.type !== "AdverseEvent") continue;
    const resource = event.sourceResource;
    const suspects = readArray(resource, "suspectEntity")
      .map((entity) => referenceValue(asRecord(entity)?.instance))
      .map((reference) => reference?.split("/").slice(-2).join("/"))
      .map((reference) => (reference ? labelsById.get(reference) : undefined))
      .filter((label): label is string => Boolean(label));
    event.adverse = {
      seriousness: conceptLabel(resource.seriousness),
      outcome: conceptLabel(resource.outcome),
      suspects: [...new Set(suspects)],
    };
  }

  return events.sort((left, right) =>
    (right.start ?? "").localeCompare(left.start ?? ""),
  );
}

export function formatDate(value?: string): string {
  if (!value) return "Not recorded";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00`);
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(date);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

export function getAge(birthDate?: string, referenceDate?: string): string {
  if (!birthDate) return "Not recorded";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDate);
  if (!match) return "Not recorded";

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const birth = new Date(year, month - 1, day);
  if (
    birth.getFullYear() !== year ||
    birth.getMonth() !== month - 1 ||
    birth.getDate() !== day
  ) {
    return "Not recorded";
  }

  const reference = referenceDate ? new Date(referenceDate) : new Date();
  const today = Number.isNaN(reference.getTime()) ? new Date() : reference;
  let age = today.getFullYear() - year;
  if (
    today.getMonth() < month - 1 ||
    (today.getMonth() === month - 1 && today.getDate() < day)
  ) {
    age -= 1;
  }
  return age >= 0 ? `${age} years` : "Not recorded";
}

function observationDate(observation: Observation): string | undefined {
  return (
    observation.effectiveDateTime ??
    observation.effectivePeriod?.start ??
    observation.issued
  );
}

function quantityText(value: unknown): string | undefined {
  const quantity = asRecord(value);
  const number = quantity?.value;
  if (!quantity || typeof number !== "number") return undefined;
  const formatted = new Intl.NumberFormat(undefined, {
    maximumFractionDigits: 2,
  }).format(number);
  const rawUnit =
    typeof quantity.unit === "string"
      ? quantity.unit
      : typeof quantity.code === "string"
        ? quantity.code
        : "";
  const unit = displayUnit(rawUnit);
  return unit ? `${formatted}${unit === "%" ? "" : " "}${unit}` : formatted;
}

function displayUnit(unit: string): string {
  const readableUnits: Record<string, string> = {
    "mm[Hg]": "mmHg",
    Cel: "°C",
    "[degF]": "°F",
    "kg/m2": "kg/m²",
  };
  return readableUnits[unit] ?? unit;
}

function observationValue(observation: Observation): string {
  const quantity = quantityText(observation.valueQuantity);
  if (quantity) return quantity;
  if (typeof observation.valueString === "string") {
    return observation.valueString;
  }
  if (typeof observation.valueInteger === "number") {
    return String(observation.valueInteger);
  }
  if (typeof observation.valueBoolean === "boolean") {
    return observation.valueBoolean ? "Yes" : "No";
  }
  const coded = conceptLabel(observation.valueCodeableConcept);
  if (coded) return coded;
  return "Not recorded";
}

function componentText(
  observation: Observation,
  code: string,
): string | undefined {
  const component = observation.component?.find((item) =>
    conceptCodes(item.code).includes(code),
  );
  if (!component) return undefined;
  const quantity = component.valueQuantity?.value;
  if (typeof quantity === "number") return String(quantity);
  return (
    component.valueString ??
    conceptLabel(component.valueCodeableConcept)
  );
}

/** Display line for an Observation; recorded values only, no interpretation added. */
function observationResult(
  observation: Observation,
  evidenceType?: TimelineEvidenceType,
): TimelineResultDetail {
  const interpretation = (observation.interpretation ?? [])
    .map((item) => conceptLabel(item))
    .filter((item): item is string => Boolean(item))
    .join(", ");
  let label = conceptLabel(observation.code) ?? "Observation";
  let value = observationValue(observation);

  // Genetic variant assessment (LOINC 69548-6): show the recorded components.
  if (conceptCodes(observation.code).includes("69548-6")) {
    const variant =
      componentText(observation, "81252-9") ??
      [componentText(observation, "48018-6"), componentText(observation, "48005-3")]
        .filter(Boolean)
        .join(" ");
    const vaf = componentText(observation, "81258-6");
    const vafNumber = vaf === undefined ? Number.NaN : Number(vaf);
    const classification = observation.component
      ?.map((item) => ({
        name: conceptLabel(item.code)?.toLowerCase() ?? "",
        value: conceptLabel(item.valueCodeableConcept) ?? item.valueString,
      }))
      .find((item) => item.name.includes("classification"))?.value;
    if (variant) label = variant;
    value = [
      value,
      Number.isFinite(vafNumber)
        ? `VAF ${Math.round(vafNumber * 1000) / 10}%`
        : undefined,
      classification,
    ]
      .filter(Boolean)
      .join(" · ");
  }

  const variant = readVariant(observation as Record<string, unknown>);
  return {
    label,
    value,
    date: observationDate(observation),
    ...(variant ? { variant } : {}),
    ...(evidenceType ? { evidenceType } : {}),
    ...(interpretation ? { interpretation } : {}),
  };
}

const VITALS = [
  { label: "Blood pressure", code: "85354-9", components: ["8480-6", "8462-4"] },
  { label: "Heart rate", code: "8867-4" },
  { label: "Temperature", code: "8310-5" },
  { label: "Respiratory rate", code: "9279-1" },
  { label: "Oxygen saturation", code: "2708-6" },
  { label: "Height", code: "8302-2" },
  { label: "Weight", code: "29463-7" },
  { label: "BMI", code: "39156-5" },
] as const;

function observationMatchesCode(
  observation: Observation,
  code: string,
): boolean {
  if (conceptCodes(observation.code).includes(code)) return true;
  return readArray(observation, "component").some((component) =>
    conceptCodes(asRecord(component)?.code).includes(code),
  );
}

function bloodPressureValue(observation: Observation): string | undefined {
  const components = readArray(observation, "component");
  const getComponent = (code: string) =>
    components.find((component) =>
      conceptCodes(asRecord(component)?.code).includes(code),
    );
  const systolic = getComponent("8480-6");
  const diastolic = getComponent("8462-4");
  const systolicQuantity = asRecord(systolic)?.valueQuantity;
  const diastolicQuantity = asRecord(diastolic)?.valueQuantity;
  const systolicValue = quantityText(systolicQuantity);
  const diastolicValue = quantityText(diastolicQuantity);
  if (!systolicValue || !diastolicValue) return undefined;
  const systolicRecord = asRecord(systolicQuantity);
  const diastolicRecord = asRecord(diastolicQuantity);
  if (!systolicRecord || !diastolicRecord) {
    return `${systolicValue} / ${diastolicValue}`;
  }
  const systolicNumber = systolicRecord?.value;
  const diastolicNumber = diastolicRecord?.value;
  if (typeof systolicNumber !== "number" || typeof diastolicNumber !== "number") {
    return `${systolicValue} / ${diastolicValue}`;
  }
  const unit = displayUnit(
    typeof systolicRecord.unit === "string"
      ? systolicRecord.unit
      : typeof systolicRecord.code === "string"
        ? systolicRecord.code
        : "",
  );
  const diastolicUnit = displayUnit(
    typeof diastolicRecord.unit === "string"
      ? diastolicRecord.unit
      : typeof diastolicRecord.code === "string"
        ? diastolicRecord.code
        : "",
  );
  const formatNumber = (number: number) =>
    new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(number);
  return unit && unit === diastolicUnit
    ? `${formatNumber(systolicNumber)}/${formatNumber(diastolicNumber)} ${unit}`
    : `${systolicValue} / ${diastolicValue}`;
}

function quantityMeasurement(
  value: unknown,
): TimelineMeasurement | undefined {
  const quantity = asRecord(value);
  const number = quantity?.value;
  if (typeof number !== "number" || !Number.isFinite(number)) return undefined;
  return {
    series: "",
    value: number,
    display: quantityText(value) ?? String(number),
  };
}

function vitalMeasurements(
  observation: Observation,
): TimelineMeasurement[] {
  const vital = VITALS.find((item) =>
    observationMatchesCode(observation, item.code),
  );
  if (!vital) return [];

  if (vital.label === "Blood pressure") {
    const components = readArray(observation, "component");
    const measurementForCode = (code: string, label: string) => {
      const component = components.find((item) =>
        conceptCodes(asRecord(item)?.code).includes(code),
      );
      const measurement = quantityMeasurement(
        asRecord(component)?.valueQuantity,
      );
      return measurement ? { ...measurement, series: label } : undefined;
    };
    return [
      measurementForCode("8480-6", "Blood pressure · Systolic"),
      measurementForCode("8462-4", "Blood pressure · Diastolic"),
    ].filter((measurement): measurement is TimelineMeasurement =>
      Boolean(measurement),
    );
  }

  const measurement =
    quantityMeasurement(observation.valueQuantity) ??
    (typeof observation.valueInteger === "number"
      ? {
          series: "",
          value: observation.valueInteger,
          display: String(observation.valueInteger),
        }
      : undefined);
  return measurement
    ? [{ ...measurement, series: vital.label }]
    : [];
}

export function getLatestActiveCancerDiagnosis(
  conditions: Condition[],
): Condition | undefined {
  const isActive = (condition: Condition) => {
    const status = [
      ...conceptCodes(condition.clinicalStatus),
      conceptLabel(condition.clinicalStatus) ?? "",
    ].map((value) => value.toLowerCase());
    return status.some((value) =>
      ["active", "recurrence", "relapse"].includes(value),
    );
  };
  return conditions
    .filter(
      (condition) =>
        isActive(condition) && CANCER_TERMS.test(conceptLabel(condition.code) ?? ""),
    )
    .sort((left, right) =>
      new Date(
        getResourceRange(right, "Condition").start ?? "",
      ).getTime() -
      new Date(
        getResourceRange(left, "Condition").start ?? "",
      ).getTime(),
    )[0];
}

/** All Procedures whose `report` explicitly references this DiagnosticReport. */
function getRelatedProcedures(
  report: DiagnosticReport,
  procedures: Procedure[],
): Procedure[] {
  return procedures.filter((procedure) =>
    readArray(procedure, "report").some((reference) =>
      referenceTargets(reference, "DiagnosticReport", report.id),
    ),
  );
}

function getReportKind(
  report: DiagnosticReport,
): "radiology" | "pathology" | "other" {
  const categories = report.category ?? [];
  const categoryText = categories
    .flatMap((category) => [
      conceptLabel(category) ?? "",
      ...conceptCodes(category),
    ])
    .join(" ")
    .toLowerCase();
  if (
    categoryText.includes("radiolog") ||
    /\bRAD\b/i.test(categoryText) ||
    (report.imagingStudy?.length ?? 0) > 0
  ) {
    return "radiology";
  }
  if (
    categoryText.includes("patholog") ||
    /\b(SP|CP)\b/i.test(categoryText)
  ) {
    return "pathology";
  }
  return "other";
}

function reportResultObservations(
  report: DiagnosticReport,
  procedures: Procedure[],
  events: NormalizedEvent[],
): TimelineResultDetail[] {
  const resultReferences = readArray(report, "result");
  return events
    .filter((event) => {
      if (event.type !== "Observation") return false;
      const observation = event.sourceResource as Observation;
      const directlyReported =
        resultReferences.some((reference) =>
          referenceTargets(reference, "Observation", observation.id),
        ) ||
        referenceTargets(
          { reference: event.groupId },
          "DiagnosticReport",
          report.id,
        );
      const linkedToProcedure = procedures.some(
        (procedure) =>
          Boolean(procedure.id) &&
          referenceTargets({ reference: event.groupId }, "Procedure", procedure.id),
      );
      return directlyReported || linkedToProcedure;
    })
    // Keep the order recorded in DiagnosticReport.result; other linked results follow.
    .map((event) => ({
      event,
      position: resultReferences.findIndex((reference) =>
        referenceTargets(reference, "Observation", event.sourceResource.id),
      ),
    }))
    .sort(
      (left, right) =>
        (left.position < 0 ? Number.MAX_SAFE_INTEGER : left.position) -
        (right.position < 0 ? Number.MAX_SAFE_INTEGER : right.position),
    )
    .map(({ event }) => event)
    .map((event) =>
      observationResult(
        event.sourceResource as Observation,
        event.evidenceType ?? "other",
      ),
    );
}

/** ImagingStudies explicitly referenced by DiagnosticReport.imagingStudy. */
function reportImagingStudies(
  report: DiagnosticReport,
  events: NormalizedEvent[],
): NormalizedEvent[] {
  return events.filter(
    (event) =>
      event.type === "ImagingStudy" &&
      (report.imagingStudy ?? []).some((reference) =>
        referenceTargets(reference, "ImagingStudy", event.sourceResource.id),
      ),
  );
}

function getCompositionForAppointment(
  appointment: Appointment,
  compositions: Composition[],
): Composition | undefined {
  return compositions.find((composition) =>
    (composition.event ?? []).some((event) =>
      (event.detail ?? []).some((detail) =>
        referenceTargets(detail, "Appointment", appointment.id),
      ),
    ),
  );
}

function getEvaluationNote(composition?: Composition): string | undefined {
  const section = composition?.section?.find((item) => {
    const title = item.title?.toLowerCase() ?? "";
    const codes = conceptCodes(item.code);
    return (
      codes.includes("51848-0") ||
      title.includes("decision") ||
      title.includes("evaluation note")
    );
  });
  return narrativeText(section?.text?.div);
}

function getTimelineEventDetails(
  event: NormalizedEvent,
  events: NormalizedEvent[],
  procedures: Procedure[],
  compositions: Composition[],
): TimelineEventDetails | undefined {
  if (event.type === "Condition") {
    const condition = event.sourceResource as Condition;
    return {
      kind: "diagnosis",
      date: getResourceRange(condition, "Condition").start,
      status:
        conceptLabel(condition.clinicalStatus) ??
        conceptCodes(condition.clinicalStatus)[0] ??
        "Not recorded",
      codings: conceptCodings(condition.code),
    };
  }

  if (event.type === "DiagnosticReport") {
    const report = event.sourceResource as DiagnosticReport;
    const relatedProcedures = getRelatedProcedures(report, procedures);
    const resultEvents = reportResultObservations(
      report,
      relatedProcedures,
      events,
    );
    const imagingStudies = reportImagingStudies(report, events).map(
      (study) => ({ label: study.label, date: study.start }),
    );
    // Key images: only Media the report explicitly links.
    const reportMedia = readArray(report, "media").flatMap((item) => {
      const reference = referenceValue(asRecord(item)?.link)
        ?.split("/")
        .slice(-2)
        .join("/");
      if (!reference?.startsWith("Media/")) return [];
      const comment = readString(item, "comment");
      return [{ reference, ...(comment ? { comment } : {}) }];
    });
    const resourceNarrative = narrativeText(
      readString(asRecord(report.text), "div"),
    );
    const reportText = [
      report.conclusion?.trim(),
      resourceNarrative,
    ].filter((value, index, values) => value && values.indexOf(value) === index)
      .join("\n\n");
    const reportDate =
      getResourceRange(report, "DiagnosticReport").start ??
      readString(report, "issued");
    return {
      kind: "report",
      date: reportDate,
      status: report.status ?? "Not recorded",
      reportKind: getReportKind(report),
      reportText: reportText || undefined,
      procedureName: relatedProcedures.length
        ? relatedProcedures
            .map(
              (procedure) =>
                conceptLabel(procedure.code) ?? "Procedure name not recorded",
            )
            .join(", ")
        : "No linked procedure",
      procedureNames: relatedProcedures.flatMap((procedure) => {
        const label = conceptLabel(procedure.code);
        return label ? [label] : [];
      }),
      ...(imagingStudies.length ? { imagingStudies } : {}),
      ...(reportMedia.length ? { media: reportMedia } : {}),
      results: resultEvents,
    };
  }

  if (event.type === "Observation") {
    const observation = event.sourceResource as Observation;
    return {
      kind: "observation",
      date: observationDate(observation),
      status: readString(observation, "status") ?? "Not recorded",
      results: [observationResult(observation, event.evidenceType)],
    };
  }

  if (event.type === "Procedure") {
    const procedure = event.sourceResource as Procedure;
    const linkedReport = (procedure.report ?? []).map((reference) =>
      events.find(
        (candidate) =>
          candidate.type === "DiagnosticReport" &&
          referenceTargets(
            reference,
            "DiagnosticReport",
            candidate.sourceResource.id,
          ),
      ),
    ).find((candidate): candidate is NormalizedEvent => Boolean(candidate));
    if (linkedReport) return undefined;
    const procedureResults = events
      .filter(
        (candidate) =>
          candidate.type === "Observation" &&
          referenceTargets(
            { reference: candidate.groupId },
            "Procedure",
            procedure.id,
          ),
      )
      .map((candidate) =>
        observationResult(candidate.sourceResource as Observation),
      );
    return {
      kind: "procedure",
      date: getResourceRange(procedure, "Procedure").start,
      status: readString(procedure, "status") ?? "Not recorded",
      procedureName: conceptLabel(procedure.code) ?? event.label,
      results: procedureResults,
    };
  }

  if (event.type === "Appointment") {
    const appointment = event.sourceResource as Appointment;
    const composition = getCompositionForAppointment(
      appointment,
      compositions,
    );
    return {
      kind: "discussion",
      date: appointment.start,
      status: readString(appointment, "status") ?? "Not recorded",
      description: appointment.description ?? event.label,
      compositionTitle: composition?.title,
      compositionStatus: composition?.status,
      reason: readReason(composition as ReportComposition | undefined) || undefined,
      evaluationNote: getEvaluationNote(composition),
    };
  }

  return undefined;
}

/** The variant summary limited to samples collected on or before the given day. */
function variantSummaryAsOf(summary: VariantSummary, date: string): VariantSummary {
  const day = date.slice(0, 10);
  const samples = summary.samples.filter((sample) => !sample.date || sample.date.slice(0, 10) <= day);
  const keys = new Set(samples.map((sample) => sample.key));
  const variants = summary.variants.flatMap((variant) => {
    const results = Object.fromEntries(Object.entries(variant.results).filter(([key]) => keys.has(key)));
    return Object.keys(results).length ? [{ ...variant, results }] : [];
  });
  return { samples, variants };
}

export function PatientDetailPage({
  patientId,
  navigate,
  meetingDate,
  renderAside,
  asideReturnLabel,
  currentAppointmentId,
  renderMeetingReport,
}: {
  patientId: string;
  navigate: (event: MouseEvent<HTMLAnchorElement>) => void;
  /** When set (meeting workspace), age is shown at this date. */
  meetingDate?: string;
  /** Meeting workspace: wraps the variants card (e.g. inside the MTB report). */
  renderAside?: (variants: ReactNode) => ReactNode;
  /** Label of the button that returns from an opened report to the aside. */
  asideReturnLabel?: string;
  /** Meeting workspace: the meeting whose editable report is shown in the aside. */
  currentAppointmentId?: string;
  /**
   * Renders the MTB report of a meeting opened from the timeline. Passed in
   * by the caller (MtbReport imports helpers from this module, so it is not
   * imported here).
   */
  renderMeetingReport?: (args: {
    appointment: FhirResource;
    variantsView: ReactNode;
    close: () => void;
    closeLabel?: string;
  }) => ReactNode;
}) {
  const [patient, setPatient] = useState<Patient | null>(null);
  const [patientLoading, setPatientLoading] = useState(true);
  const [patientError, setPatientError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setPatient(null);
    setPatientLoading(true);
    setPatientError("");

    const loadPatient = async () => {
      try {
        const patientUrl = `/fhir/Patient/${encodeURIComponent(patientId)}`;
        let resource = getFhirCacheValue<Patient>(patientUrl);
        if (!resource) {
          const response = await fetch(patientUrl, {
            headers: { Accept: "application/fhir+json" },
            signal: controller.signal,
          });
          if (!response.ok) {
            throw new Error(`Patient could not be loaded (HTTP ${response.status}).`);
          }
          resource = (await response.json()) as Patient;
        }
        if (resource.resourceType !== "Patient") {
          throw new Error("The FHIR server returned an invalid Patient resource.");
        }
        setFhirCacheValue(
          `/fhir/Patient/${encodeURIComponent(patientId)}`,
          resource,
        );
        if (!controller.signal.aborted) setPatient(resource);
      } catch (requestError) {
        if (controller.signal.aborted) return;
        setPatientError(
          requestError instanceof Error
            ? requestError.message
            : "Patient could not be loaded.",
        );
      } finally {
        if (!controller.signal.aborted) setPatientLoading(false);
      }
    };

    void loadPatient();
    return () => controller.abort();
  }, [patientId]);

  const queries = useMemo(
    () => (patient ? createPatientQueries(patientId) : null),
    [patient, patientId],
  );
  const conditions = usePagedResourceFeed<Condition>(
    queries?.Condition ?? null,
    "Condition",
  );
  const medicationRequests = usePagedResourceFeed<MedicationRequest>(
    queries?.MedicationRequest ?? null,
    "MedicationRequest",
  );
  const medicationAdministrations =
    usePagedResourceFeed<MedicationAdministration>(
      queries?.MedicationAdministration ?? null,
      "MedicationAdministration",
    );
  const procedures = usePagedResourceFeed<Procedure>(
    queries?.Procedure ?? null,
    "Procedure",
  );
  const observations = usePagedResourceFeed<Observation>(
    queries?.Observation ?? null,
    "Observation",
  );
  const diagnosticReports = usePagedResourceFeed<DiagnosticReport>(
    queries?.DiagnosticReport ?? null,
    "DiagnosticReport",
  );
  const imagingStudies = usePagedResourceFeed<ImagingStudy>(
    queries?.ImagingStudy ?? null,
    "ImagingStudy",
  );
  const appointments = usePagedResourceFeed<Appointment>(
    queries?.Appointment ?? null,
    "Appointment",
  );
  const adverseEvents = usePagedResourceFeed<FhirResource>(
    queries?.AdverseEvent ?? null,
    "AdverseEvent",
  );
  const compositions = usePagedResourceFeed<Composition>(
    queries?.Composition ?? null,
    "Composition",
  );
  const variantObservations = usePagedResourceFeed<Observation>(
    queries?.VariantObservation ?? null,
    "Observation",
  );
  const specimens = usePagedResourceFeed<FhirResource>(
    queries?.Specimen ?? null,
    "Specimen",
  );
  const variantSummary = useMemo(
    () =>
      buildVariantSummary(variantObservations.resources, specimens.resources),
    [variantObservations.resources, specimens.resources],
  );

  const feeds = {
    conditions,
    medicationRequests,
    medicationAdministrations,
    procedures,
    observations,
    diagnosticReports,
    imagingStudies,
    appointments,
    adverseEvents,
  };
  const normalizedEvents = useMemo(
    () => createNormalizedEvents(feeds),
    [
      conditions.resources,
      medicationRequests.resources,
      medicationAdministrations.resources,
      procedures.resources,
      observations.resources,
      diagnosticReports.resources,
      imagingStudies.resources,
      appointments.resources,
      adverseEvents.resources,
    ],
  );
  // Procedures and ImagingStudies that a loaded report explicitly references are
  // shown inside that report's popup instead of as separate lane items.
  const foldedEventIds = useMemo(
    () =>
      new Set(
        diagnosticReports.resources.flatMap((report) => [
          ...getRelatedProcedures(report, procedures.resources).flatMap(
            (procedure) => (procedure.id ? [`Procedure/${procedure.id}`] : []),
          ),
          ...reportImagingStudies(report, normalizedEvents).map(
            (study) => study.id,
          ),
        ]),
      ),
    [diagnosticReports.resources, procedures.resources, normalizedEvents],
  );
  const timelineEvents = useMemo(
    () =>
      normalizedEvents
        .filter((event) => !foldedEventIds.has(event.id))
        .map((event) => ({
          id: event.id,
          type: event.type,
          start: event.start,
          end: event.end,
          label: event.label,
          icon: event.icon,
          evidenceType: event.evidenceType,
          groupId: event.groupId,
          measurements: event.measurements,
          categoryLabel: event.categoryLabel,
          activeToday: event.activeToday,
          codings: eventCodings(event),
          adverse: event.adverse,
          treatment: event.treatment,
          partOf: event.partOf,
          details: getTimelineEventDetails(
            event,
            normalizedEvents,
            procedures.resources,
            compositions.resources,
          ),
        })),
    [
      normalizedEvents,
      foldedEventIds,
      procedures.resources,
      compositions.resources,
    ],
  );

  if (patientLoading) {
    return (
      <section className="patient-detail-status-card">
        <p className="patient-detail-status" role="status">Loading patient…</p>
      </section>
    );
  }

  if (patientError || !patient) {
    return (
      <section className="patient-detail-status-card">
        <p className="patient-detail-error" role="alert">
          {patientError || "Patient could not be loaded."}
        </p>
        <a className="text-link" href="/patients" onClick={navigate}>
          Back to patients
        </a>
      </section>
    );
  }

  const name = patient.name?.[0];
  const cancerCondition = conditions.hasLoaded
    ? getLatestActiveCancerDiagnosis(conditions.resources)
    : undefined;
  const diagnosisDate = cancerCondition
    ? getResourceRange(cancerCondition, "Condition").start
    : undefined;
  const queryErrors = [
    { resourceType: "Condition", error: conditions.error },
    { resourceType: "MedicationRequest", error: medicationRequests.error },
    {
      resourceType: "MedicationAdministration",
      error: medicationAdministrations.error,
    },
    { resourceType: "Procedure", error: procedures.error },
    { resourceType: "Observation", error: observations.error },
    { resourceType: "DiagnosticReport", error: diagnosticReports.error },
    { resourceType: "ImagingStudy", error: imagingStudies.error },
    { resourceType: "Appointment", error: appointments.error },
    { resourceType: "AdverseEvent", error: adverseEvents.error },
    { resourceType: "Composition", error: compositions.error },
    { resourceType: "Specimen", error: specimens.error },
  ].filter((item) => item.error);

  const patientIdentifier = patient.identifier?.find(
    (identifier) => identifier.value,
  )?.value;

  // A meeting shows only the samples collected on or before its date.
  const variantsPanelAsOf = (date?: string) => (
    <VariantsPanel
      summary={date ? variantSummaryAsOf(variantSummary, date) : variantSummary}
      loading={variantObservations.loading || specimens.loading}
      error={variantObservations.error}
      hasMore={Boolean(variantObservations.next)}
      loadingMore={variantObservations.loadingMore}
      onLoadMore={variantObservations.loadMore}
    />
  );
  const variantsPanel = variantsPanelAsOf(meetingDate);

  return (
    <div className="patient-detail">
      <header className="patient-detail-header">
        <div className="patient-detail-name">
          <p className="eyebrow">PATIENT</p>
          <h2>
            {name?.text || [ ...(name?.given ?? []), name?.family ].filter(Boolean).join(" ") || "Unknown patient"}
            {patientIdentifier && (
              <>
                ,{" "}
                <span className="patient-detail-identifier">{patientIdentifier}</span>
              </>
            )}
          </h2>
        </div>
        <dl className="patient-demographics">
          <div>
            <dt>Gender</dt>
            <dd>{patient.gender || "Not recorded"}</dd>
          </div>
          <div>
            <dt>Date of birth</dt>
            <dd>{formatDate(patient.birthDate)}</dd>
          </div>
          <div>
            <dt>{meetingDate ? "Age at meeting" : "Age"}</dt>
            <dd>{getAge(patient.birthDate, meetingDate)}</dd>
          </div>
        </dl>
      </header>

      {queryErrors.length > 0 && (
        <div className="patient-timeline-errors" role="alert">
          {queryErrors.map(({ resourceType, error }) => (
            <span key={resourceType}>
              {resourceType}: {error}
            </span>
          ))}
        </div>
      )}

      <PatientTimeline
        events={timelineEvents}
        renderMedia={(links) => <ReportMedia links={links} />}
        diagnosisDate={diagnosisDate}
        aside={renderAside ? renderAside(variantsPanel) : variantsPanel}
        asideReturnLabel={asideReturnLabel}
        isAsideMeeting={(event) => event.id === `Appointment/${currentAppointmentId}`}
        renderMeetingDetail={
          renderMeetingReport
            ? (event, close, closeLabel) => {
                const appointment = normalizedEvents.find((item) => item.id === event.id)?.sourceResource;
                return appointment
                  ? renderMeetingReport({
                      appointment,
                      variantsView: variantsPanelAsOf(readString(appointment, "start")),
                      close,
                      closeLabel,
                    })
                  : null;
              }
            : undefined
        }
      />
    </div>
  );
}
