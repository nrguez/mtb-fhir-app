import { useEffect, useState } from "react";

/**
 * The demo has no sign-in: every visitor works as this practitioner, who is
 * also the default coordinator of new meetings. The Practitioner is looked up
 * on the FHIR server by name, never hardcoded by id.
 */
export const CURRENT_USER_NAME = { given: "Tracie", family: "Lesch" } as const;

export type CurrentUser = {
  /** e.g. "Practitioner/64bea989-…" */
  reference: string;
  /** Name as recorded, e.g. "Dr. Tracie Lesch". */
  display: string;
  /** Name without prefix, e.g. "Tracie Lesch". */
  name: string;
  initials: string;
};

type PractitionerName = {
  text?: string;
  given?: string[];
  family?: string;
  prefix?: string[];
};

let pending: Promise<CurrentUser | null> | null = null;

async function lookUpCurrentUser(): Promise<CurrentUser | null> {
  const params = new URLSearchParams({
    given: CURRENT_USER_NAME.given,
    family: CURRENT_USER_NAME.family,
    _count: "2",
  });
  const response = await window.fetch(`/fhir/Practitioner?${params}`, {
    headers: { Accept: "application/fhir+json" },
  });
  if (!response.ok) {
    throw new Error(`Practitioner search failed (HTTP ${response.status}).`);
  }
  const bundle = (await response.json()) as {
    entry?: Array<{ resource?: { id?: string; name?: PractitionerName[] } }>;
  };
  const practitioner = bundle.entry?.find((entry) => entry.resource?.id)?.resource;
  if (!practitioner?.id) return null;
  const recorded = practitioner.name?.[0];
  const name =
    [...(recorded?.given ?? []), recorded?.family].filter(Boolean).join(" ") ||
    `${CURRENT_USER_NAME.given} ${CURRENT_USER_NAME.family}`;
  const display =
    recorded?.text ?? [...(recorded?.prefix ?? []), name].filter(Boolean).join(" ");
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase())
    .slice(0, 2)
    .join("");
  return { reference: `Practitioner/${practitioner.id}`, display, name, initials };
}

/** Resolves the current user's Practitioner once per page load. */
export function fetchCurrentUser(): Promise<CurrentUser | null> {
  pending ??= lookUpCurrentUser().catch((error: unknown) => {
    pending = null; // allow a retry after a failed request
    throw error;
  });
  return pending;
}

export function useCurrentUser(): {
  user: CurrentUser | null;
  loading: boolean;
  error: string;
} {
  const [state, setState] = useState<{ user: CurrentUser | null; loading: boolean; error: string }>({
    user: null,
    loading: true,
    error: "",
  });
  useEffect(() => {
    let active = true;
    fetchCurrentUser()
      .then((user) => {
        if (!active) return;
        setState({
          user,
          loading: false,
          error: user
            ? ""
            : `The current user (${CURRENT_USER_NAME.given} ${CURRENT_USER_NAME.family}) was not found on the FHIR server.`,
        });
      })
      .catch((error: unknown) => {
        if (!active) return;
        setState({
          user: null,
          loading: false,
          error: error instanceof Error ? error.message : "The current user could not be loaded.",
        });
      });
    return () => {
      active = false;
    };
  }, []);
  return state;
}
