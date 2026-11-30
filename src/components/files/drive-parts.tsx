"use client";

// The small pieces every drive surface shares: Library Files (/files) and a
// Folder's or a Space's Files tab (SpaceDrive). One copy each, so the two
// drives cannot drift apart in how a file looks, how search waits for the
// typing to stop, or how a selection moves.

import { useEffect, useRef, useState, type RefObject } from "react";
import { Archive, Code2, File as FileIcon, FileText, Film, Image as ImageIcon, Music, Search } from "lucide-react";
import { RowMoreButton } from "@/components/ui/table-card";
import { MoveFileDialog } from "@/components/files/move-file-dialog";
import { apiFetch } from "@/lib/api-fetch";
import { fileTypeBucket } from "@/lib/files-list";
import { cn } from "@/lib/utils";

/** The type glyph for a mime type (images, video, audio, archives, documents, PDFs, other). */
export function fileGlyph(mime: string) {
  switch (fileTypeBucket(mime)) {
    case "images": return ImageIcon;
    case "video": return Film;
    case "audio": return Music;
    case "archives": return Archive;
    case "documents": return mime.includes("json") ? Code2 : FileText;
    case "pdfs": return FileText;
    default: return FileIcon;
  }
}

/** A search box that reports 350ms after the typing stops, and adopts a new value from outside. */
export function SearchField({ value, onChange, placeholder, className }: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  className?: string;
}) {
  const [draft, setDraft] = useState(value);
  // Adopt a new outside value during render (the Picker pattern), never in an effect.
  const [seen, setSeen] = useState(value);
  if (seen !== value) { setSeen(value); setDraft(value); }
  useEffect(() => {
    if (draft === value) return;
    const t = setTimeout(() => onChange(draft.trim()), 350);
    return () => clearTimeout(t);
  }, [draft, value, onChange]);
  return (
    <label className="relative block">
      <Search className="pointer-events-none absolute start-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-3" strokeWidth={1.5} aria-hidden />
      <input
        type="search"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          // Esc clears the box; only a committed search is reported cleared,
          // so the Library never pushes a second, identical address.
          if (e.key !== "Escape" || !draft) return;
          e.preventDefault(); e.stopPropagation();
          setDraft("");
          if (value !== "") onChange("");
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        className={cn("h-9 w-[200px] max-md:w-36 rounded-md border border-line-strong bg-raised ps-8 pe-2 text-base text-ink placeholder:text-ink-3 focus:outline-none focus-visible:border-brand", className)}
      />
    </label>
  );
}

/** The 32px "..." that opens a row's menu, anchored to itself. */
export function RowMenuTrigger({ onOpen, open, label }: { onOpen: (ref: RefObject<HTMLButtonElement | null>) => void; open?: boolean; label: string }) {
  const ref = useRef<HTMLButtonElement>(null);
  return <RowMoreButton buttonRef={ref} open={open} onClick={() => onOpen(ref)} label={label} />;
}

export type FileMoveTarget = { folderId?: string | null; spaceFolderId?: string | null; spaceId?: string | null };

/**
 * The bulk Move to…: MoveFileDialog picks the destination and moves the
 * first file itself; the destination it landed in is read back and replayed
 * on the rest of the selection.
 */
export function BulkMoveDialog({ file, count, onClose, onMove }: {
  file: { id: string; name: string; folderId: string | null };
  count: number;
  onClose: () => void;
  onMove: (t: FileMoveTarget) => void;
}) {
  const [applied, setApplied] = useState(false);
  return (
    <MoveFileDialog
      fileId={file.id}
      fileName={count > 1 ? `${count} files` : file.name}
      currentFolderId={file.folderId}
      onClose={onClose}
      onMoved={() => {
        if (applied) return;
        setApplied(true);
        void (async () => {
          const r = await apiFetch<{ data?: { folderId: string | null; spaceId?: string | null; spaceFolderId?: string | null } } | { folderId: string | null; spaceId?: string | null; spaceFolderId?: string | null }>(`/api/files/${file.id}`, { cache: "no-store" });
          if (!r.ok) return;
          const row = ("data" in r.data && r.data.data ? r.data.data : r.data) as { folderId: string | null; spaceId?: string | null; spaceFolderId?: string | null };
          onMove(row.spaceFolderId ? { spaceFolderId: row.spaceFolderId, folderId: null } : row.spaceId ? { spaceId: row.spaceId, spaceFolderId: null, folderId: null } : { folderId: row.folderId ?? null, spaceId: null, spaceFolderId: null });
        })();
      }}
    />
  );
}
