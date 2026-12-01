// pdf.js for the browser, loaded once, with its worker served by this app.
//
// The worker is bundled from the installed pdfjs-dist (`new Worker(new URL(...,
// import.meta.url))`, which Turbopack emits as its own static file), so it is
// always the same version as the library and never comes from a third-party
// host: a drive renders people's PDFs, and the engine that parses them is ours
// to serve. Untrusted files are parsed in that worker, off the page's thread.
//
// The worker is handed to every getDocument as `worker`, never set as the
// global `workerPort`: a task given a worker never tears it down, where a
// global port makes every task's destroy() mark the one shared worker as
// "being destroyed", and a PDF opened in that moment fails (pdf.js
// PDFWorker.create). The agreements viewer keeps its own global setup.
//
// A worker that fails to start (its file gone after a deploy, say) never
// answers; its `error` event drops it so the next ask builds a new one, and
// every caller bounds its wait (withTimeout).
//
// Client only. pdfjs-dist is imported inside the function, never at module
// scope: its display layer touches DOMMatrix on import, which a server render
// does not have (src/components/agreements/pdf-pages.tsx learned this).

type PdfJs = typeof import("pdfjs-dist");
export type PdfEngine = { lib: PdfJs; worker: InstanceType<PdfJs["PDFWorker"]> };

let loading: Promise<PdfEngine> | null = null;

export function loadPdfEngine(): Promise<PdfEngine> {
  if (loading) return loading;
  const attempt: Promise<PdfEngine> = import("pdfjs-dist").then((lib) => {
    const port = new Worker(new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url), { type: "module" });
    port.addEventListener("error", () => {
      if (loading === attempt) loading = null;
      try { port.terminate(); } catch { /* already gone */ }
    }, { once: true });
    // create() is the typed door to the same constructor. The worker is passed
    // to getDocument, so no task ever owns or tears it down.
    return { lib, worker: lib.PDFWorker.create({ port }) };
  });
  loading = attempt;
  attempt.catch(() => { if (loading === attempt) loading = null; });
  return attempt;
}

/** Largest PDF a grid tile downloads for its page-1 picture. Bigger ones keep the type glyph. */
export const PDF_THUMB_MAX_BYTES = 5 * 1024 * 1024;
/** Largest PDF the preview drawer draws; bigger ones are downloaded instead. */
export const PDF_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;
/** Pages the preview drawer draws; the rest are one Download away. */
export const PDF_PREVIEW_MAX_PAGES = 30;

export class PdfTooLarge extends Error {
  constructor() { super("PDF too large"); this.name = "PdfTooLarge"; }
}
export class PdfTimeout extends Error {
  constructor() { super("PDF took too long"); this.name = "PdfTimeout"; }
}

/**
 * True when trying again cannot help: the file is not a readable PDF, needs a
 * password, or is over the cap. A network error, a timeout or a worker that
 * died is not permanent, and a later ask tries again.
 */
export function isPermanentPdfError(e: unknown): boolean {
  const name = e instanceof Error ? e.name : "";
  return name === "InvalidPDFException" || name === "PasswordException" || name === "FormatError" || name === "PdfTooLarge";
}

/** Settles with `p`, or rejects with PdfTimeout after `ms` (calling `onTimeout` first). */
export function withTimeout<T>(p: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => { onTimeout?.(); reject(new PdfTimeout()); }, ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e: unknown) => { clearTimeout(t); reject(e); });
  });
}

/**
 * A PDF's bytes, from the same address the drawer and the download use.
 * Same-origin files carry the session cookie; a signed S3 link carries its own
 * signature. The read stops as soon as it passes `maxBytes`, whether or not
 * the server said how big the file is.
 */
export async function fetchPdfBytes(url: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
  const res = await fetch(url, { credentials: "same-origin", signal });
  if (!res.ok) throw new Error(`PDF fetch failed (${res.status})`);
  if (Number(res.headers.get("content-length") ?? "0") > maxBytes) {
    void res.body?.cancel();
    throw new PdfTooLarge();
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new PdfTooLarge();
    return buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      void reader.cancel();
      throw new PdfTooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

/** The nearest ancestor that scrolls, so an IntersectionObserver's margin reaches inside it. */
export function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if (oy === "auto" || oy === "scroll") return p;
  }
  return null;
}
