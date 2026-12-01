"use client";

// PdfDocPreview: the pages of a PDF in the file preview drawer, drawn by our
// own pdf.js (src/lib/pdf/load-pdfjs.ts).
//
// It replaces a sandboxed iframe that showed nothing: a browser will not run
// its PDF viewer inside a sandboxed frame, and /api/uploads sends a PDF as a
// download (Content-Disposition: attachment), so the drawer's preview was an
// empty box. Drawn as canvases, the file stays a download for every other
// door and the drawer still shows it.
//
// A page is drawn when it scrolls into view, at the drawer's width (sharp on a
// 2x screen); the first PDF_PREVIEW_MAX_PAGES pages are offered, and a file
// over PDF_PREVIEW_MAX_BYTES is not downloaded for a preview at all. Anything
// that cannot be drawn says so and points at Download.

import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { SkeletonLines } from "@/components/ui/skeleton";
import { PDF_PREVIEW_MAX_BYTES, PDF_PREVIEW_MAX_PAGES, fetchPdfBytes, loadPdfJs } from "@/lib/pdf/load-pdfjs";

type State =
  | { status: "loading" }
  | { status: "ready"; doc: PDFDocumentProxy; pages: number; ratio: number }
  | { status: "error" }
  | { status: "too-large" };

export function PdfDocPreview({ url, size }: { url: string; size: number }) {
  const tooLarge = size > PDF_PREVIEW_MAX_BYTES;
  const [state, setState] = useState<State>(tooLarge ? { status: "too-large" } : { status: "loading" });

  useEffect(() => {
    if (tooLarge) return;
    const ac = new AbortController();
    let live = true;
    let destroy: (() => void) | null = null;
    void (async () => {
      try {
        const [lib, data] = await Promise.all([loadPdfJs(), fetchPdfBytes(url, PDF_PREVIEW_MAX_BYTES, ac.signal)]);
        if (!live) return;
        const task = lib.getDocument({ data });
        destroy = () => { void task.destroy(); };
        const doc = await task.promise;
        const first = await doc.getPage(1);
        const vp = first.getViewport({ scale: 1 });
        if (live) setState({ status: "ready", doc, pages: doc.numPages, ratio: vp.height / vp.width });
      } catch {
        if (live) setState({ status: "error" });
      }
    })();
    return () => { live = false; ac.abort(); destroy?.(); };
  }, [url, tooLarge]);

  if (state.status === "too-large") {
    return <p className="py-10 text-center text-base text-ink-2">This PDF is too large to preview here. Download it to read it.</p>;
  }
  if (state.status === "error") {
    return <p className="py-10 text-center text-base text-ink-2">Couldn&apos;t show this PDF. Download it to open it.</p>;
  }
  if (state.status === "loading") {
    return <div className="w-full" aria-busy="true" aria-label="Loading the PDF"><SkeletonLines lines={6} /></div>;
  }
  const shown = Math.min(state.pages, PDF_PREVIEW_MAX_PAGES);
  return (
    <div className="w-full">
      <div className="flex max-h-[70vh] flex-col gap-3 overflow-y-auto" role="document" aria-label={`PDF, ${state.pages} page${state.pages === 1 ? "" : "s"}`}>
        {Array.from({ length: shown }, (_, i) => (
          <PdfPageCanvas key={i} doc={state.doc} pageNumber={i + 1} ratio={state.ratio} />
        ))}
      </div>
      {state.pages > shown ? (
        <p className="mt-2 text-sm text-ink-2">Showing the first {shown} of {state.pages} pages. Download the file to read the rest.</p>
      ) : null}
    </div>
  );
}

function PdfPageCanvas({ doc, pageNumber, ratio }: { doc: PDFDocumentProxy; pageNumber: number; ratio: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  // Until a page is drawn it holds page 1's shape, so the scroll length is right.
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || typeof IntersectionObserver === "undefined") return;
    let live = true;
    let task: RenderTask | null = null;
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      void (async () => {
        try {
          const page = await doc.getPage(pageNumber);
          if (!live) return;
          const cssWidth = canvas.clientWidth || 480;
          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          const base = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: (cssWidth * dpr) / base.width });
          canvas.width = Math.max(1, Math.floor(viewport.width));
          canvas.height = Math.max(1, Math.floor(viewport.height));
          task = page.render({ canvas, viewport, background: "white" });
          await task.promise;
          if (live) setDims({ w: canvas.width, h: canvas.height });
        } catch { /* cancelled, or a page that will not draw: it stays blank */ }
      })();
    }, { rootMargin: "200px" });
    io.observe(canvas);
    return () => { live = false; io.disconnect(); task?.cancel(); };
  }, [doc, pageNumber]);

  return (
    <canvas
      ref={ref}
      aria-label={`Page ${pageNumber}`}
      className="block w-full shrink-0 rounded-sm border border-line bg-white"
      style={{ aspectRatio: dims ? `${dims.w} / ${dims.h}` : `1 / ${ratio}` }}
    />
  );
}
