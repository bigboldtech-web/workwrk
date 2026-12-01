"use client";

// PdfThumb: a PDF's first page as its grid tile picture, as Google Drive
// shows it (founder 2026-12-01). Used by Library Files and by a Folder's or a
// Space's Files tab (SpaceDrive), so both drives look the same.
//
// A tile asks only when it is near the screen, through the one queue
// (src/lib/pdf/thumb-scheduler.ts: two at a time, one job per file, dropped
// when the tile leaves, kept for the visit). Until the picture is ready, and
// for a file too large, unreadable or not a PDF after all, the tile keeps the
// type glyph it always had (`fallback`): a preview is a bonus, never a gap.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { PDF_THUMB_MAX_BYTES, fetchPdfBytes, loadPdfJs } from "@/lib/pdf/load-pdfjs";
import { createThumbScheduler } from "@/lib/pdf/thumb-scheduler";
import { cn } from "@/lib/utils";

/** The picture's width in pixels: crisp on a 2x screen for a ~240px tile. */
const THUMB_WIDTH = 480;

async function renderFirstPage(url: string, signal: AbortSignal): Promise<string> {
  const [lib, data] = await Promise.all([loadPdfJs(), fetchPdfBytes(url, PDF_THUMB_MAX_BYTES, signal)]);
  if (signal.aborted) throw new Error("aborted");
  const task = lib.getDocument({ data });
  const stop = () => { void task.destroy(); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: THUMB_WIDTH / base.width });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    await page.render({ canvas, viewport, background: "white" }).promise;
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.85));
    if (!blob) throw new Error("no picture");
    return URL.createObjectURL(blob);
  } finally {
    signal.removeEventListener("abort", stop);
    void task.destroy();
  }
}

const thumbs = createThumbScheduler<string>({
  concurrency: 2,
  maxCached: 300,
  render: renderFirstPage,
  revoke: (u) => URL.revokeObjectURL(u),
});

export function PdfThumb({ fileId, url, size, version, fallback, className }: {
  fileId: string;
  /** The address the list handed out (same-origin, or a signed S3 link). */
  url: string;
  /** Bytes, from the row: a file over the cap never downloads. */
  size: number;
  /** Changes when the file does (its updatedAt), so a replaced file is drawn again. */
  version: string;
  /** What the tile showed before: the type glyph. */
  fallback: ReactNode;
  className?: string;
}) {
  const key = `${fileId}:${version}`;
  const tooBig = size > PDF_THUMB_MAX_BYTES;
  const [shown, setShown] = useState<{ key: string; src: string | null }>(() => {
    const known = thumbs.peek(key);
    return { key, src: known && known !== "failed" ? known : null };
  });
  // A new file in the same tile starts from what is known about it.
  if (shown.key !== key) {
    const known = thumbs.peek(key);
    setShown({ key, src: known && known !== "failed" ? known : null });
  }
  const src = shown.key === key ? shown.src : null;
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (src || tooBig || thumbs.peek(key) === "failed") return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    let release: (() => void) | null = null;
    let live = true;
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      const job = thumbs.request(key, url);
      release = job.release;
      job.promise.then(
        (u) => { if (live) setShown({ key, src: u }); },
        () => { /* the glyph stays */ },
      );
    }, { rootMargin: "300px" });
    io.observe(el);
    return () => { live = false; io.disconnect(); release?.(); };
  }, [key, url, src, tooBig]);

  return (
    <span ref={ref} className={cn("flex h-full w-full items-center justify-center", className)}>
      {src ? <img src={src} alt="" draggable={false} className="h-full w-full bg-white object-cover object-top" /> : fallback}
    </span>
  );
}
