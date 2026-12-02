/*
 * Shared helpers for MTB report Compositions (LOINC 101541-1): search,
 * linking to the meeting, narrative text and saving. Used by the report
 * panel (MtbReport.tsx) and the meeting form (Meetings.tsx); it imports
 * neither, so there are no circular imports.
 */
import { getProxyPageUrl } from "./fhir";

export type Coding = { system?: string; code?: string; display?: string };
export type Concept = { coding?: Coding[]; text?: string };
export type Reference = { reference?: string; display?: string };

export type Section = {
  title?: string;
  code?: Concept;
  text?: { status?: string; div?: string };
  entry?: Reference[];
  [key: string]: unknown;
};

export type Composition = {
  resourceType: "Composition";
  id?: string;
  meta?: { versionId?: string; [key: string]: unknown };
  status?: string;
  subject?: Reference;
  date?: string;
  event?: Array<{ detail?: Reference[]; [key: string]: unknown }>;
  section?: Section[];
  [key: string]: unknown;
};

export type ReportAppointment = {
  id?: string;
  description?: string;
  start?: string;
  participant?: Array<{
    type?: Concept[];
    actor?: Reference;
    status?: string;
  }>;
};

export type Participant = { reference?: string; name: string; role?: string; coordinator: boolean };

export const MTB_REPORT_TYPE: Concept = {
  coding: [
    {
      system: "http://loinc.org",
      code: "101541-1",
      display: "Multidisciplinary Comprehensive Plan of Care Note",
    },
  ],
  text: "MTB patient report",
};
export const APP_CODES = "urn:mtb-lymphoma:codes";

export const COORDINATOR_CODES = new Set(["meeting-coordinator", "768734005"]);
export const FHIR_JSON = { Accept: "application/fhir+json" };

export function reportSearchUrl(patientIds: string[], extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({
    subject: patientIds.map((id) => `Patient/${id}`).join(","),
    type: "http://loinc.org|101541-1",
    _sort: "-date",
    _count: "50",
    ...extra,
  });
  return `/fhir/Composition?${params}`;
}

export function refersTo(reference: Reference | undefined, type: string, id?: string): boolean {
  if (!id || !reference?.reference) return false;
  const parts = reference.reference.split(/[/?#]/).filter(Boolean);
  return parts[parts.length - 2] === type && parts[parts.length - 1] === id;
}

export function referenceId(reference: Reference | undefined, type: string): string | undefined {
  const parts = reference?.reference?.split(/[/?#]/).filter(Boolean) ?? [];
  return parts[parts.length - 2] === type ? parts[parts.length - 1] : undefined;
}

export function isForAppointment(composition: Composition, appointmentId: string): boolean {
  return (composition.event ?? []).some((event) =>
    (event.detail ?? []).some((detail) => refersTo(detail, "Appointment", appointmentId)),
  );
}

export function hasCoding(concept: Concept | undefined, target: Coding): boolean {
  return Boolean(
    concept?.coding?.some(
      (coding) => coding.system === target.system && coding.code === target.code,
    ),
  );
}

export function isFinal(status?: string): boolean {
  return status === "final" || status === "amended";
}

export function getParticipants(appointment: ReportAppointment): Participant[] {
  return (appointment.participant ?? [])
    .filter(
      (participant) =>
        participant.actor &&
        !participant.actor.reference?.startsWith("Patient/") &&
        participant.status !== "declined",
    )
    .map((participant) => {
      const type = participant.type?.[0];
      return {
        reference: participant.actor?.reference,
        name: participant.actor?.display ?? participant.actor?.reference ?? "Unknown",
        role: type?.text ?? type?.coding?.find((coding) => coding.display)?.display,
        coordinator: Boolean(
          participant.type?.some(
            (item) =>
              item.text?.toLowerCase().includes("coordinator") ||
              item.coding?.some((coding) => COORDINATOR_CODES.has(coding.code ?? "")),
          ),
        ),
      };
    });
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function xhtml(body: string): string {
  return `<div xmlns="http://www.w3.org/1999/xhtml">${body}</div>`;
}

export function textToXhtml(text: string): string {
  return xhtml(
    text
      .trim()
      .split(/\n{2,}/)
      .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, "<br/>")}</p>`)
      .join(""),
  );
}

/** XHTML narrative → plain text, keeping paragraph and line breaks. */
export function xhtmlToText(div?: string): string {
  if (!div) return "";
  const marked = div
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(li|tr)>/gi, "\n")
    .replace(/<\/(p|ul|ol|h\d|table)>/gi, "\n\n");
  const parsed = new DOMParser().parseFromString(marked, "text/html");
  return (parsed.body.textContent ?? "")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function requestError(response: Response, action: string): Promise<Error> {
  let detail = "";
  try {
    const outcome = (await response.json()) as {
      issue?: Array<{ diagnostics?: string; details?: { text?: string } }>;
    };
    detail = (outcome.issue ?? [])
      .map((issue) => issue.diagnostics ?? issue.details?.text)
      .filter(Boolean)
      .join(" ");
  } catch {
    detail = "";
  }
  if (response.status === 412) {
    return new Error(`${action} failed: the report was changed elsewhere. Reload the page and try again.`);
  }
  return new Error(`${action} failed (HTTP ${response.status})${detail ? `: ${detail}` : "."}`);
}

export async function saveComposition(composition: Composition): Promise<Composition> {
  const isUpdate = Boolean(composition.id);
  const versionId = composition.meta?.versionId;
  const response = await fetch(
    isUpdate ? `/fhir/Composition/${encodeURIComponent(composition.id!)}` : "/fhir/Composition",
    {
      method: isUpdate ? "PUT" : "POST",
      headers: {
        ...FHIR_JSON,
        "Content-Type": "application/fhir+json",
        Prefer: "return=representation",
        ...(isUpdate && versionId ? { "If-Match": `W/"${versionId}"` } : {}),
      },
      body: JSON.stringify(composition),
    },
  );
  if (!response.ok) throw await requestError(response, "Saving the MTB report");
  const saved = (await response.json().catch(() => null)) as Composition | null;
  if (saved?.resourceType === "Composition" && saved.id) return saved;
  throw new Error("The FHIR server did not return the saved MTB report.");
}

/**
 * One search over the agenda's patients: the ids of those with a final
 * (or amended) MTB report whose event.detail references this Appointment.
 */
export async function fetchCompletedAgendaPatients(
  appointmentId: string,
  patientIds: string[],
  signal?: AbortSignal,
): Promise<Set<string>> {
  const done = new Set<string>();
  if (!patientIds.length) return done;
  let url: string | null = reportSearchUrl(patientIds, { status: "final,amended" });
  while (url) {
    const response = await fetch(url, { headers: FHIR_JSON, signal });
    if (!response.ok) throw await requestError(response, "Checking agenda reports");
    const bundle = (await response.json()) as {
      entry?: Array<{ resource?: Composition }>;
      link?: Array<{ relation?: string; url?: string }>;
    };
    for (const entry of bundle.entry ?? []) {
      const composition = entry.resource;
      const subjectId = referenceId(composition?.subject, "Patient");
      if (composition && subjectId && isForAppointment(composition, appointmentId)) {
        done.add(subjectId);
      }
    }
    const next = bundle.link?.find((link) => link.relation === "next")?.url;
    url = next ? getProxyPageUrl(next, url, "Composition") : null;
  }
  return done;
}

/** Per-patient reason for discussion, entered when the patient is added to a meeting. */
export const REASON_SECTION: Coding = {
  system: "http://loinc.org",
  code: "85231-9",
  display: "Tumor Board Note",
};
export const REASON_TITLE = "Reason for discussion";

export function findReasonIndex(sections: Section[]): number {
  return sections.findIndex(
    (section) =>
      hasCoding(section.code, REASON_SECTION) ||
      /^reason for discussion$/i.test(section.title?.trim() ?? ""),
  );
}

export function readReason(composition: Composition | null | undefined): string {
  const section = composition?.section?.[findReasonIndex(composition?.section ?? [])];
  return section && section.text?.status !== "empty" ? xhtmlToText(section.text?.div) : "";
}

/** The composition with its reason section replaced, added at the top, or removed when empty. */
export function withReason(composition: Composition, reason: string): Composition {
  const sections = [...(composition.section ?? [])];
  const index = findReasonIndex(sections);
  if (!reason.trim()) {
    if (index >= 0) sections.splice(index, 1);
  } else {
    const section: Section = {
      ...(index >= 0 ? sections[index] : {}),
      title: REASON_TITLE,
      code: { coding: [REASON_SECTION] },
      text: { status: "additional", div: textToXhtml(reason) },
    };
    if (index >= 0) sections[index] = section;
    else sections.unshift(section);
  }
  return { ...composition, section: sections };
}

/** A new, empty MTB report for one patient and meeting (status set by the caller). */
export function newReportComposition(
  appointment: ReportAppointment,
  patient: { id: string; name: string },
  author: Reference,
): Composition {
  return {
    resourceType: "Composition",
    meta: {
      security: [{ system: "http://terminology.hl7.org/CodeSystem/v3-ActReason", code: "HTEST" }],
      tag: [{ system: "urn:mtb-lymphoma:tags", code: "synthetic-demo" }],
    },
    identifier: { system: "urn:mtb-lymphoma:identifiers", value: `mtb-report-${crypto.randomUUID()}` },
    type: MTB_REPORT_TYPE,
    subject: { reference: `Patient/${patient.id}`, display: patient.name },
    author: [author],
    title: "Molecular Tumor Board Patient Report",
    event: [
      {
        ...(appointment.start ? { period: { start: appointment.start } } : {}),
        detail: [
          {
            reference: `Appointment/${appointment.id}`,
            display: appointment.description || "MTB meeting",
          },
        ],
      },
    ],
    section: [],
  };
}

/** One search over the agenda's patients: each patient's report for this meeting, any status. */
export async function fetchAgendaReports(
  appointmentId: string,
  patientIds: string[],
  signal?: AbortSignal,
): Promise<Map<string, Composition>> {
  const reports = new Map<string, Composition>();
  if (!patientIds.length) return reports;
  let url: string | null = reportSearchUrl(patientIds);
  while (url) {
    const response = await fetch(url, { headers: FHIR_JSON, signal });
    if (!response.ok) throw await requestError(response, "MTB report search");
    const bundle = (await response.json()) as {
      entry?: Array<{ resource?: Composition }>;
      link?: Array<{ relation?: string; url?: string }>;
    };
    for (const entry of bundle.entry ?? []) {
      const composition = entry.resource;
      const subjectId = referenceId(composition?.subject, "Patient");
      // Results are newest first; keep the newest report per patient.
      if (composition && subjectId && !reports.has(subjectId) && isForAppointment(composition, appointmentId)) {
        reports.set(subjectId, composition);
      }
    }
    const next = bundle.link?.find((link) => link.relation === "next")?.url;
    url = next ? getProxyPageUrl(next, url, "Composition") : null;
  }
  return reports;
}

/**
 * Saves each agenda patient's reason for discussion into that patient's
 * report for the meeting: updates an existing report when the reason
 * changed, or creates a draft report when a reason is entered for a
 * patient without one. A changed final report is saved as amended.
 */
export async function saveAgendaReasons(
  appointment: ReportAppointment,
  patients: Array<{ id: string; name: string }>,
  reasons: Record<string, string>,
  existing: Map<string, Composition>,
  author: Reference,
): Promise<void> {
  for (const patient of patients) {
    const reason = (reasons[patient.id] ?? "").trim();
    const current = existing.get(patient.id);
    if (current) {
      if (readReason(current) === reason) continue;
      await saveComposition({
        ...withReason(current, reason),
        status: isFinal(current.status) ? "amended" : current.status ?? "preliminary",
        date: new Date().toISOString(),
      });
    } else if (reason) {
      await saveComposition({
        ...withReason(newReportComposition(appointment, patient, author), reason),
        status: "preliminary",
        date: new Date().toISOString(),
      });
    }
  }
}
