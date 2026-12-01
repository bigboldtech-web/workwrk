"use client";

// PdfThumb: a PDF's first page as its grid tile picture, as Google Drive
// shows it (founder 2026-12-01). Used by Library Files and by a Folder's or a
// Space's Files tab (SpaceDrive), so both drives look the same.
//
// A tile asks while it is on or near the screen and lets go when it scrolls
// away, through the one queue (src/lib/pdf/thumb-scheduler.ts: two at a time,
// one job per file, kept for this visit only, in memory, never on disk: the
// pen test held a company file to an hour in a browser's cache). Until the
// picture is ready, and for a file over PDF_THUMB_MAX_BYTES, an unreadable
// one, or a viewer who asked their browser to save data, the tile keeps the
// type glyph it always had (`fallback`): a preview is a bonus, never a gap.

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  PDF_THUMB_MAX_BYTES, fetchPdfBytes, isPermanentPdfError, loadPdfEngine, scrollParent, withTimeout,
} from "@/lib/pdf/load-pdfjs";
import { createThumbScheduler } from "@/lib/pdf/thumb-scheduler";
import { cn } from "@/lib/utils";

/** The picture's width in pixels: crisp on a 2x screen for a ~240px tile. */
const THUMB_WIDTH = 480;
/** One picture may take this long (download included) before it gives up. */
const THUMB_TIMEOUT_MS = 30_000;

function toBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

async function renderFirstPage(url: string, signal: AbortSignal): Promise<string> {
  // The timeout aborts the download and the document like a tile leaving does.
  const inner = new AbortController();
  const follow = () => inner.abort();
  signal.addEventListener("abort", follow, { once: true });
  let destroy: (() => void) | null = null;
  try {
    return await withTimeout((async () => {
      const [{ lib, worker }, data] = await Promise.all([loadPdfEngine(), fetchPdfBytes(url, PDF_THUMB_MAX_BYTES, inner.signal)]);
      if (inner.signal.aborted) throw new Error("aborted");
      const task = lib.getDocument({ data, worker });
      destroy = () => { void task.destroy(); };
      inner.signal.addEventListener("abort", destroy, { once: true });
      const doc = await task.promise;
      const page = await doc.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: THUMB_WIDTH / base.width });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      await page.render({ canvas, viewport, background: "white" }).promise;
      // WebP where the browser can write it; Safari hands back a PNG, which is
      // several times larger, so JPEG instead.
      let blob = await toBlob(canvas, "image/webp", 0.85);
      if (!blob || blob.type !== "image/webp") blob = await toBlob(canvas, "image/jpeg", 0.85);
      canvas.width = 0; canvas.height = 0;
      if (!blob) throw new Error("no picture");
      return URL.createObjectURL(blob);
    })(), THUMB_TIMEOUT_MS, () => inner.abort());
  } finally {
    signal.removeEventListener("abort", follow);
    (destroy as (() => void) | null)?.();
  }
}

const thumbs = createThumbScheduler<string>({
  concurrency: 2,
  maxCached: 300,
  render: renderFirstPage,
  revoke: (u) => URL.revokeObjectURL(u),
  isPermanent: isPermanentPdfError,
});

/** A viewer who turned on their browser's data saver gets the glyph, never a download. */
function savesData(): boolean {
  const c = (typeof navigator !== "undefined" ? (navigator as Navigator & { connection?: { saveData?: boolean } }).connection : undefined);
  return !!c?.saveData;
}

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
  const skip = size > PDF_THUMB_MAX_BYTES;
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
    if (src || skip || savesData() || thumbs.peek(key) === "failed") return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    let live = true;
    let job: { release: () => void } | null = null;
    const io = new IntersectionObserver((entries) => {
      const near = entries[entries.length - 1]?.isIntersecting ?? false;
      if (near && !job) {
        const j = thumbs.request(key, url);
        job = j;
        j.promise.then(
          (u) => { if (job === j) job = null; if (live) setShown({ key, src: u }); },
          () => { if (job === j) job = null; /* the glyph stays */ },
        );
      } else if (!near && job) {
        // Scrolled away before its turn: let the tiles on screen go first.
        job.release();
        job = null;
      }
    }, { root: scrollParent(el), rootMargin: "300px" });
    io.observe(el);
    return () => { live = false; io.disconnect(); job?.release(); };
  }, [key, url, src, skip]);

  return (
    <span ref={ref} className={cn("flex h-full w-full items-center justify-center", className)}>
      {src ? <img src={src} alt="" draggable={false} className="h-full w-full bg-white object-cover object-top" /> : fallback}
    </span>
  );
}
