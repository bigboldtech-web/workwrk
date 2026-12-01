// pdf.js for the browser, loaded once, with its worker served by this app.
//
// The worker is bundled from the installed pdfjs-dist (`new Worker(new URL(...,
// import.meta.url))`, which Turbopack bundles as its own chunk), so it is
// always the same version as the library and never comes from a third-party
// host: a drive renders people's PDFs, and the engine that parses them is ours
// to serve. Untrusted files are parsed in that worker, off the page's thread.
//
// Client only. pdfjs-dist is imported inside the function, never at module
// scope: its display layer touches DOMMatrix on import, which a server render
// does not have (src/components/agreements/pdf-pages.tsx learned this).

type PdfJs = typeof import("pdfjs-dist");

let loading: Promise<PdfJs> | null = null;

export function loadPdfJs(): Promise<PdfJs> {
  if (!loading) {
    loading = import("pdfjs-dist")
      .then((lib) => {
        if (!lib.GlobalWorkerOptions.workerPort) {
          lib.GlobalWorkerOptions.workerPort = new Worker(
            new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url),
            { type: "module" },
          );
        }
        return lib;
      })
      .catch((e: unknown) => {
        // A failed load (offline, a chunk that moved in a deploy) may be retried.
        loading = null;
        throw e;
      });
  }
  return loading;
}

/** Largest PDF a grid tile downloads for its page-1 picture. Bigger ones keep the type glyph. */
export const PDF_THUMB_MAX_BYTES = 20 * 1024 * 1024;
/** Largest PDF the preview drawer draws; bigger ones are downloaded instead. */
export const PDF_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;
/** Pages the preview drawer draws; the rest are one Download away. */
export const PDF_PREVIEW_MAX_PAGES = 30;

/**
 * A PDF's bytes, from the same address the drawer and the download use.
 * Same-origin files carry the session cookie; a signed S3 link carries its own
 * signature. A size over `maxBytes` is refused before the body is read when
 * the server says how big it is.
 */
export async function fetchPdfBytes(url: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
  const res = await fetch(url, { credentials: "same-origin", signal });
  if (!res.ok) throw new Error(`PDF fetch failed (${res.status})`);
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new Error("PDF too large");
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) throw new Error("PDF too large");
  return buf;
}
