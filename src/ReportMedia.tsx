import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { getFhirCacheValue, setFhirCacheValue } from "./fhir";

/*
 * Key images of a DiagnosticReport (DiagnosticReport.media → Media).
 * Each Media is read through the same-origin /fhir proxy only when the
 * report is opened, so the list never loads images it does not show.
 */

export type ReportMediaLink = { reference: string; comment?: string };

type LoadedImage = {
  reference: string;
  src?: string;
  title?: string;
  comment?: string;
  error?: string;
};

type MediaResource = {
  resourceType?: string;
  content?: { contentType?: string; data?: string; url?: string; title?: string };
};

async function loadMedia(link: ReportMediaLink, signal: AbortSignal): Promise<LoadedImage> {
  const url = `/fhir/${link.reference}`;
  let media = getFhirCacheValue<MediaResource>(url);
  if (!media) {
    const response = await fetch(url, {
      headers: { Accept: "application/fhir+json" },
      signal,
    });
    if (!response.ok) throw new Error(`Image could not be loaded (HTTP ${response.status}).`);
    media = (await response.json()) as MediaResource;
    setFhirCacheValue(url, media);
  }
  const content = media.content;
  const base = { reference: link.reference, title: content?.title, comment: link.comment };
  if (media.resourceType !== "Media") return { ...base, error: "Linked resource is not a Media." };
  if (content?.data && content.contentType?.startsWith("image/")) {
    return { ...base, src: `data:${content.contentType};base64,${content.data}` };
  }
  // Only inline image data is shown; external URLs are not fetched.
  return { ...base, error: "No inline image data recorded." };
}

export function ReportMedia({ links }: { links: ReportMediaLink[] }) {
  const [images, setImages] = useState<LoadedImage[] | null>(null);
  const [enlarged, setEnlarged] = useState<LoadedImage | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setImages(null);
    Promise.all(
      links.map((link) =>
        loadMedia(link, controller.signal).catch((error: unknown) => ({
          reference: link.reference,
          comment: link.comment,
          error: error instanceof Error ? error.message : "Image could not be loaded.",
        })),
      ),
    ).then((loaded) => {
      if (!controller.signal.aborted) setImages(loaded);
    });
    return () => controller.abort();
  }, [links.map((link) => link.reference).join("|")]);

  useEffect(() => {
    if (!enlarged) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setEnlarged(null);
      }
    };
    document.addEventListener("keydown", close, true);
    return () => document.removeEventListener("keydown", close, true);
  }, [enlarged]);

  if (!images) return <p className="rm-status">Loading images…</p>;

  return (
    <>
      <div className="rm-grid">
        {images.map((image) => (
          <figure className="rm-figure" key={image.reference}>
            {image.src ? (
              <button
                type="button"
                className="rm-thumb"
                onClick={() => setEnlarged(image)}
                aria-label={`Enlarge ${image.title ?? "image"}`}
              >
                <img src={image.src} alt={image.title ?? image.comment ?? "Report image"} />
              </button>
            ) : (
              <p className="rm-status">{image.error}</p>
            )}
            <figcaption>{image.title ?? image.comment ?? "Image"}</figcaption>
          </figure>
        ))}
      </div>
      {enlarged?.src &&
        createPortal(
        <div
          className="rm-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={enlarged.title ?? "Report image"}
          onClick={() => setEnlarged(null)}
        >
          <img src={enlarged.src} alt={enlarged.title ?? "Report image"} />
          <p>{enlarged.title} · click or press Esc to close</p>
        </div>,
          // Rendered on <body>: the sticky detail column is its own stacking
          // context, so timeline labels could otherwise paint over it.
          document.body,
        )}
    </>
  );
}
