import { serve } from "bun";
import index from "./index.html";

/*
 * /fhir/* forwards to the configured FHIR server, but only the requests the
 * app itself makes. Everything else is answered with 403 here and never
 * reaches the FHIR server.
 *
 *   GET   metadata, [Type] (search), [Type]/[id] (read) for READ_TYPES;
 *         of the "_" search parameters only SEARCH_CONTROLS, _count <= MAX_COUNT
 *   POST  [Type]       for WRITE_TYPES (create)
 *   PUT   [Type]/[id]  for WRITE_TYPES (update)
 *
 * Write bodies must be a JSON resource of the same type (and, for PUT, the
 * same id) and at most MAX_BODY_BYTES. Only the request headers the app
 * needs are forwarded.
 */
const READ_TYPES = new Set([
  "AdverseEvent",
  "Appointment",
  "Composition",
  "Condition",
  "DiagnosticReport",
  "Flag",
  "ImagingStudy",
  "Media",
  "MedicationAdministration",
  "MedicationRequest",
  "Observation",
  "Patient",
  "Practitioner",
  "PractitionerRole",
  "Procedure",
  "Specimen",
]);
const WRITE_TYPES = new Set(["Appointment", "Composition", "Patient"]);
const SEARCH_CONTROLS = new Set(["_count", "_elements", "_id", "_id:not", "_offset", "_sort", "_total"]);
const MAX_COUNT = 100;
const FORWARDED_HEADERS = ["content-type", "if-match", "prefer"];
const MAX_BODY_BYTES = 1_000_000;
const ID_PATTERN = /^[A-Za-z0-9\-.]{1,64}$/;

function forbidden(message: string): Response {
  return Response.json(
    {
      resourceType: "OperationOutcome",
      issue: [{ severity: "error", code: "forbidden", diagnostics: message }],
    },
    { status: 403 },
  );
}

type Checked = { ok: true; body?: string } | { ok: false; response: Response };

/** Allows only the request shapes listed above. */
async function checkRequest(req: Request, segments: string[], search: string): Promise<Checked> {
  const [type, id, ...rest] = segments;
  const deny = (message: string): Checked => ({ ok: false, response: forbidden(message) });

  if (rest.length) return deny("This FHIR path is not available.");
  if (id !== undefined && !ID_PATTERN.test(id)) return deny("Invalid resource id.");

  if (req.method === "GET") {
    if (type === "metadata" && id === undefined) return search ? deny("Unsupported parameter.") : { ok: true };
    if (!type || !READ_TYPES.has(type)) return deny("This FHIR path is not available.");
    for (const [name, value] of new URLSearchParams(search)) {
      // Plain search parameters are fine; of the special "_" ones only those
      // the app and server paging use (no _include, _revinclude, _has, ...).
      if (name.startsWith("_") && !SEARCH_CONTROLS.has(name)) return deny(`Unsupported parameter ${name}.`);
      if (name === "_count" && !(Number(value) >= 0 && Number(value) <= MAX_COUNT)) {
        return deny("Unsupported page size.");
      }
    }
    return { ok: true };
  }

  const isCreate = req.method === "POST" && id === undefined;
  const isUpdate = req.method === "PUT" && id !== undefined;
  if (!(isCreate || isUpdate) || !type || !WRITE_TYPES.has(type) || search) {
    return deny("This FHIR operation is not available.");
  }

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return deny("Request body too large.");
  const body = await req.text();
  if (body.length > MAX_BODY_BYTES) return deny("Request body too large.");
  let resource: { resourceType?: unknown; id?: unknown };
  try {
    resource = JSON.parse(body);
  } catch {
    return deny("Request body must be a FHIR JSON resource.");
  }
  if (resource?.resourceType !== type) return deny("Resource type does not match the path.");
  if (isUpdate && resource.id !== id) return deny("Resource id does not match the path.");
  return { ok: true, body };
}

const server = serve({
  routes: {
    "/fhir/*": async (req) => {
      const base = process.env.FHIR_BASE_URL;
      const token = process.env.BEARER_TOKEN;
      if (!base || !token) {
        return Response.json(
          { error: "FHIR_BASE_URL and BEARER_TOKEN must be set" },
          { status: 500 },
        );
      }

      const incoming = new URL(req.url);
      const suffix = incoming.pathname.replace(/^\/fhir\/?/, "");
      let segments: string[];
      try {
        segments = suffix.split("/").filter(Boolean).map(decodeURIComponent);
      } catch {
        return forbidden("Invalid path.");
      }
      const checked = await checkRequest(req, segments, incoming.search);
      if (!checked.ok) return checked.response;

      const target = new URL(
        segments.map(encodeURIComponent).join("/"),
        base.endsWith("/") ? base : `${base}/`,
      );
      target.search = incoming.search;

      const headers = new Headers({
        Authorization: `Bearer ${token}`,
        Accept: "application/fhir+json",
      });
      for (const name of FORWARDED_HEADERS) {
        const value = req.headers.get(name);
        if (value) headers.set(name, value);
      }

      let upstream: Response;
      try {
        upstream = await fetch(target, {
          method: req.method,
          headers,
          body: checked.body,
        });
      } catch {
        return Response.json(
          { error: "The configured FHIR server could not be reached" },
          { status: 502 },
        );
      }

      const responseHeaders = new Headers(upstream.headers);
      for (const name of [
        "connection",
        "content-encoding",
        "content-length",
        "keep-alive",
        "transfer-encoding",
      ]) {
        responseHeaders.delete(name);
      }

      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: responseHeaders,
      });
    },

    // Serve the app shell for client-side routes.
    "/*": index,
  },

  development: process.env.NODE_ENV !== "production" && {
    // Enable browser hot reloading in development
    hmr: true,

    // Echo console logs from the browser to the server
    console: true,
  },
});

console.log(`🚀 Server running at ${server.url}`);
