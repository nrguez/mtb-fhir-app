import { useEffect, useState, type MouseEvent } from "react";
import {
  formatAppointmentDate,
  getAppointmentPatientAgenda,
  useAppointment,
} from "./Meetings";
import { MtbReportPanel } from "./MtbReport";
import { fetchCompletedAgendaPatients } from "./reportStore";
import { PatientDetailPage } from "./PatientDetail";

function workspacePath(appointmentId: string, patientId: string): string {
  return `/meetings/${encodeURIComponent(appointmentId)}/case/${encodeURIComponent(patientId)}`;
}

/** Discussion status marker: complete when the patient has a final MTB report for this meeting. */
function AgendaStatusIcon({ complete }: { complete: boolean }) {
  if (complete) {
    return (
      <svg
        className="meeting-workspace-status-icon is-complete"
        viewBox="0 0 16 16"
        width="12"
        height="12"
        role="img"
        aria-label="Discussed, report final"
      >
        <title>Discussed, report final</title>
        <circle cx="8" cy="8" r="7" />
        <path d="M4.8 8.3 7 10.4l4.2-4.6" />
      </svg>
    );
  }
  return (
    <svg
      className="meeting-workspace-status-icon"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      role="img"
      aria-label="Not yet discussed"
    >
      <title>Not yet discussed</title>
      <circle cx="8" cy="8" r="6" />
    </svg>
  );
}

export function MeetingWorkspace({
  appointmentId,
  patientId,
  navigate,
  onNavigateTo,
}: {
  appointmentId: string;
  patientId: string;
  navigate: (event: MouseEvent<HTMLAnchorElement>) => void;
  onNavigateTo: (path: string) => void;
}) {
  const { appointment, loading, error } = useAppointment(appointmentId);
  // Agenda patients with a final MTB report for this meeting (one search).
  const [completed, setCompleted] = useState<Set<string>>(new Set());
  const [completionKey, setCompletionKey] = useState(0);
  const agendaIds = appointment
    ? getAppointmentPatientAgenda(appointment).map((patient) => patient.id)
    : [];
  const agendaKey = agendaIds.join(",");

  useEffect(() => {
    if (!appointment?.id || !agendaKey) return;
    const controller = new AbortController();
    fetchCompletedAgendaPatients(appointment.id, agendaKey.split(","), controller.signal)
      .then((ids) => {
        if (!controller.signal.aborted) setCompleted(ids);
      })
      .catch(() => {
        // Completion marks are informational; the tabs stay usable without them.
      });
    return () => controller.abort();
  }, [appointment?.id, agendaKey, completionKey]);

  if (loading) {
    return (
      <section className="patient-detail-status-card">
        <p className="patient-detail-status" role="status">Loading meeting…</p>
      </section>
    );
  }

  if (error || !appointment) {
    return (
      <section className="patient-detail-status-card">
        <p className="patient-detail-error" role="alert">
          {error || "The meeting could not be loaded."}
        </p>
        <a className="text-link" href="/meetings" onClick={navigate}>
          Back to meetings
        </a>
      </section>
    );
  }

  const agenda = getAppointmentPatientAgenda(appointment);
  const currentIndex = agenda.findIndex((patient) => patient.id === patientId);
  const nextPatient = currentIndex >= 0 ? agenda[currentIndex + 1] : agenda[0];

  return (
    <div className="meeting-workspace">
      <header className="meeting-workspace-header">
        <div className="meeting-workspace-bar">
          <a
            className="meeting-workspace-back"
            href={`/meetings/${encodeURIComponent(appointmentId)}`}
            onClick={navigate}
          >
            ← Agenda
          </a>
          <div className="meeting-workspace-title">
            <strong>{appointment.description || "Untitled meeting"}</strong>
            <span>{formatAppointmentDate(appointment.start)}</span>
          </div>
          <button
            type="button"
            className="primary-button meeting-workspace-next"
            disabled={!nextPatient}
            onClick={() =>
              nextPatient &&
              onNavigateTo(workspacePath(appointmentId, nextPatient.id))
            }
          >
            {nextPatient ? `Next: ${nextPatient.name}` : "Last patient"}
            {nextPatient && <span aria-hidden="true">→</span>}
          </button>
        </div>
        <nav className="meeting-workspace-tabs" aria-label="Meeting patients">
          {agenda.map((patient) => {
            const active = patient.id === patientId;
            return (
              <a
                key={patient.id}
                href={workspacePath(appointmentId, patient.id)}
                onClick={navigate}
                className={active ? "active" : undefined}
                aria-current={active ? "page" : undefined}
              >
                <AgendaStatusIcon complete={completed.has(patient.id)} />
                <span>{patient.name}</span>
              </a>
            );
          })}
          {!agenda.length && (
            <span className="meeting-workspace-tabs-empty">
              No patients on this agenda.
            </span>
          )}
        </nav>
      </header>

      <div className="meeting-workspace-main">
        <PatientDetailPage
          key={patientId}
          patientId={patientId}
          navigate={navigate}
          meetingDate={appointment.start}
          asideReturnLabel="Back to the MTB report"
          currentAppointmentId={appointmentId}
          renderMeetingReport={({ appointment: meeting, variantsView, close, closeLabel }) => (
            <MtbReportPanel
              readOnly
              appointment={meeting}
              patientId={patientId}
              variantsView={variantsView}
              onClose={close}
              closeLabel={closeLabel}
            />
          )}
          renderAside={(variants) => (
            <MtbReportPanel
              key={patientId}
              appointment={appointment}
              patientId={patientId}
              agendaPatientIds={agenda.map((patient) => patient.id)}
              onAgendaChanged={() => setCompletionKey((key) => key + 1)}
              variantsView={variants}
            />
          )}
        />
      </div>
    </div>
  );
}
