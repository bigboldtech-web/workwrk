"use client";

// SpaceDrive: the Files tab of a Folder or a Space, a drive inside the Space
// tree (founder 2026-11-30: files "has to be something like Google Drive",
// in a tab beside Bird's eye, instead of a Files card under Contents).
//
//   toolbar  Sort (Name, Last modified, Size, Type) · list or grid (the same
//            remembered choice as Library Files) · "Search in <name>" · with
//            Can edit the one blue Upload (its chevron: New folder)
//   body     drop files anywhere on the tab to upload them here, with an
//            upload strip and per-file Retry; the sub-folders first (each
//            opens its own Files tab), then the files. List: the TableCard,
//            select many to Move, add to Favorites or Trash. Grid: tiles,
//            images as thumbnails
//   a file   click opens the preview drawer (`&file=` rides in the address,
//            so a reload keeps it open); right-click or "..." opens the one
//            file menu, its edit rows only with Can edit
//   search   reaches every folder below this one (a Space: all of it), with
//            a Location column naming where each match sits
//
// Reads GET /api/files?view=all&spaceFolderId= (a Space: &spaceId=&spaceRoot=1),
// the one read gate per row. Writes POST /api/upload, then POST /api/files with
// this container as the place, where the server holds Can edit.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowUp, FolderInput, FolderPlus, LayoutGrid, Rows3, Star, Trash2, Upload, X } from "lucide-react";
import { OsToolbar } from "@/components/layout/os/page-header";
import { OsEmptyView } from "@/components/layout/os/empty-view";
import { useOsShell } from "@/components/layout/os/shell-context";
import { useOsToast } from "@/components/layout/os/toast";
import { useBoot } from "@/components/layout/os/boot-context";
import { useConfirm } from "@/components/ui/dialog-provider";
import { MenuItem } from "@/components/ui/menu";
import { BulkAction, TableCard, type TableColumn } from "@/components/ui/table-card";
import { SplitPrimary } from "@/components/ui/split-primary";
import { EntityTile } from "@/components/ui/entity-tile";
import { PersonAvatar } from "@/components/board-view/assignee-picker";
import { NewFolderDialog } from "@/components/layout/os/new-folder-dialog";
import { refreshSidebar } from "@/components/layout/os/sidebar-refresh";
import { FileRowMenuHost, useFileRowMenu, dispatchFilesChanged, type FileMenuTarget } from "@/components/files/file-row-menu";
import { FilePreviewDrawer, type PreviewFile } from "@/components/files/file-preview-drawer";
import { BulkMoveDialog, RowMenuTrigger, SearchField, fileGlyph, type FileMoveTarget } from "@/components/files/drive-parts";
import { PdfThumb } from "@/components/files/pdf-thumb";
import { treeChanged } from "@/lib/work/container-events";
import { apiFetch } from "@/lib/api-fetch";
import { useFormat } from "@/lib/format/use-date-prefs";
import { readFilesViewType } from "@/lib/docs-prefs";
import { fileTypeBucket, type FilesSort } from "@/lib/files-list";
import { timeOf } from "@/lib/list-query";
import { MAX_UPLOAD_BYTES } from "@/lib/upload-limits";
import { formatBytes } from "@/lib/format/date";
import { trashRestoreSentence } from "@/lib/trash-view";
import { cn } from "@/lib/utils";

export type DriveScope =
  | { kind: "folder"; id: string; spaceId: string; name: string }
  | { kind: "space"; id: string; slug: string; name: string };

/** A sub-folder tile. The server page decides what the viewer may see of it. */
export interface DriveFolder {
  id: string;
  name: string;
  icon: string | null;
  color: string | null;
  /** The viewer only passes through it: it opens the path view, not a Files tab. */
  path: boolean;
  /** The folder's own "..." (ContainerMenuTrigger), drawn by the server page. */
  menu?: ReactNode;
}

type FileRow = PreviewFile;
type RowItem = { kind: "folder"; folder: DriveFolder } | { kind: "file"; file: FileRow };
type ListResponse = { data: FileRow[]; total: number; totalBytes: number; nextCursor: string | null };
type UploadJob = { key: string; name: string; file: File; status: "queued" | "uploading" | "done" | "failed"; error?: string };

const SORTS: { value: FilesSort; label: string }[] = [
  { value: "name", label: "Name" },
  { value: "uploaded", label: "Last modified" },
  { value: "size", label: "Size" },
  { value: "type", label: "Type" },
];
const PAGE_SIZE = 100;
const defaultDir = (s: FilesSort): "asc" | "desc" => (s === "name" || s === "type" ? "asc" : "desc");
const folderHref = (f: DriveFolder) => (f.path ? `/folders/${encodeURIComponent(f.id)}` : `/folders/${encodeURIComponent(f.id)}?tab=files`);

/** The date the Last modified column and sort use: the later of added and changed. */
const touchedIso = (f: { createdAt: string; updatedAt: string }) => new Date(Math.max(timeOf(f.createdAt), timeOf(f.updatedAt))).toISOString();

let jobSeq = 0;

/** Keep `?file=` in the address without a navigation (the page is server-rendered). */
function syncFileParam(id: string | null) {
  try {
    const u = new URL(window.location.href);
    if (id) u.searchParams.set("file", id);
    else u.searchParams.delete("file");
    window.history.replaceState(null, "", `${u.pathname}${u.search}${u.hash}`);
  } catch { /* the address is a convenience; the drawer is the state */ }
}

export function SpaceDrive({ scope, folders, canEdit, initialFileId = null, tabParam = null }: {
  scope: DriveScope;
  folders: DriveFolder[];
  /** Can edit on this container: upload, new folder, rename, move, trash. */
  canEdit: boolean;
  initialFileId?: string | null;
  /**
   * The address parameter that names this tab, written in on mount when the
   * page chose the tab without one (a Folder of files only opens here bare).
   * Without it a refresh after New folder would re-decide the bare address
   * and land on Contents, unmounting the drive mid-upload.
   */
  tabParam?: { name: string; value: string } | null;
}) {
  const router = useRouter();
  const { rowVersion, prefs, patchPrefs } = useOsShell();
  const { boot } = useBoot();
  const { toast } = useOsToast();
  const confirm = useConfirm();
  const fmt = useFormat();
  const viewType = readFilesViewType(prefs.home);
  useEffect(() => {
    if (!tabParam) return;
    try {
      const u = new URL(window.location.href);
      if (u.searchParams.get(tabParam.name) === tabParam.value) return;
      u.searchParams.set(tabParam.name, tabParam.value);
      window.history.replaceState(null, "", `${u.pathname}${u.search}${u.hash}`);
    } catch { /* the address is a convenience */ }
  }, [tabParam]);

  /* ── query ── */
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<FilesSort>("name");
  const [dir, setDir] = useState<"asc" | "desc">("asc");
  const [cursor, setCursor] = useState<string | null>(null);
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const changeSort = useCallback((next: FilesSort) => {
    if (next === sort) setDir((d) => (d === "asc" ? "desc" : "asc"));
    else { setSort(next); setDir(defaultDir(next)); }
    setCursor(null); setCursorStack([]);
  }, [sort]);
  const changeQuery = useCallback((v: string) => { setQ(v); setCursor(null); setCursorStack([]); }, []);

  const queryString = useMemo(() => {
    const p = new URLSearchParams({ view: "all", sort, dir, limit: String(PAGE_SIZE) });
    if (scope.kind === "folder") p.set("spaceFolderId", scope.id);
    else { p.set("spaceId", scope.id); p.set("spaceRoot", "1"); }
    if (q) p.set("q", q);
    if (cursor) p.set("cursor", cursor);
    return p.toString();
  }, [scope.kind, scope.id, sort, dir, q, cursor]);

  /* ── rows ── */
  const [rows, setRows] = useState<FileRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [totalBytes, setTotalBytes] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Only the newest request may paint: a slow Space-wide search must never
  // land over the browse that replaced it.
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = (loadSeq.current += 1);
    const r = await apiFetch<ListResponse>(`/api/files?${queryString}`, { cache: "no-store" });
    if (seq !== loadSeq.current) return;
    if (!r.ok) { setLoadError(true); return; }
    setLoadError(false);
    setRows(r.data.data); setTotal(r.data.total); setTotalBytes(r.data.totalBytes); setNextCursor(r.data.nextCursor);
    // A selection never outlives the rows it named.
    setSelected((prev) => (prev.size ? new Set([...prev].filter((id) => r.data.data.some((f) => f.id === id))) : prev));
  }, [queryString]);
  // A tick after the effect, so the loader's own setState never runs inside an effect body.
  useEffect(() => { const t = setTimeout(() => void load(), 0); return () => clearTimeout(t); }, [load]);
  const rv = rowVersion("files");
  useEffect(() => { if (rv <= 0) return; const t = setTimeout(() => void load(), 0); return () => clearTimeout(t); }, [rv, load]);
  useEffect(() => {
    const on = () => void load();
    window.addEventListener("workwrk:files-changed", on);
    window.addEventListener("workwrk:favs-changed", on);
    return () => { window.removeEventListener("workwrk:files-changed", on); window.removeEventListener("workwrk:favs-changed", on); };
  }, [load]);

  const pageIndex = cursorStack.length;
  const fromN = total === 0 ? 0 : pageIndex * PAGE_SIZE + 1;
  const toN = Math.min(total, pageIndex * PAGE_SIZE + (rows?.length ?? 0));
  const goNext = nextCursor ? () => { setCursorStack((st) => [...st, cursor ?? ""]); setCursor(nextCursor); } : undefined;
  const goPrev = cursorStack.length ? () => { const prev = cursorStack[cursorStack.length - 1] ?? ""; setCursorStack((st) => st.slice(0, -1)); setCursor(prev || null); } : undefined;

  /* ── preview ── */
  const [previewId, setPreviewId] = useState<string | null>(initialFileId);
  const previewRow = useMemo(() => (previewId ? rows?.find((f) => f.id === previewId) ?? null : null), [previewId, rows]);
  const openPreview = useCallback((id: string) => { setPreviewId(id); syncFileParam(id); }, []);
  const closePreview = useCallback(() => { setPreviewId(null); syncFileParam(null); }, []);

  /* ── upload ── */
  const inputRef = useRef<HTMLInputElement>(null);
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  const place = useMemo(() => (scope.kind === "folder" ? { spaceFolderId: scope.id } : { spaceId: scope.id }), [scope.kind, scope.id]);
  // The toast's Retry outlives this render; it reaches the current runner.
  const runJobRef = useRef<((job: UploadJob) => Promise<void>) | null>(null);
  const runJob = useCallback(async (job: UploadJob) => {
    setJobs((prev) => prev.map((j) => (j.key === job.key ? { ...j, status: "uploading", error: undefined } : j)));
    try {
      if (job.file.size > MAX_UPLOAD_BYTES) throw new Error(`Larger than ${formatBytes(MAX_UPLOAD_BYTES)}`);
      const fd = new FormData();
      fd.append("file", job.file);
      const up = await fetch("/api/upload", { method: "POST", body: fd });
      if (!up.ok) { const e = await up.json().catch(() => ({})); throw new Error(e?.error || `Upload failed (${up.status})`); }
      const u = await up.json();
      const url = u.url ?? u.data?.url;
      const s3Key = u.s3Key ?? u.data?.s3Key;
      if (!url) throw new Error("Upload failed");
      const r = await apiFetch("/api/files", {
        method: "POST",
        json: { name: job.file.name, mimeType: job.file.type || "application/octet-stream", size: job.file.size, url, ...place, ...(typeof s3Key === "string" && s3Key ? { s3Key } : {}) },
      });
      if (!r.ok) throw new Error(r.error || "Couldn't save the file");
      setJobs((prev) => prev.map((j) => (j.key === job.key ? { ...j, status: "done" } : j)));
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Upload failed";
      setJobs((prev) => prev.map((j) => (j.key === job.key ? { ...j, status: "failed", error: msg } : j)));
      // Said out loud too: the strip goes with the tab if the person moves on
      // mid-batch, and a failed file must never be lost quietly.
      toast(`${job.name}: ${msg}`, { tone: "danger", action: { label: "Retry", onClick: () => void runJobRef.current?.(job).then(() => dispatchFilesChanged()) } });
    }
  }, [place, toast]);
  useEffect(() => { runJobRef.current = runJob; }, [runJob]);
  const uploadFiles = useCallback(async (list: FileList | File[]) => {
    const files = Array.from(list);
    if (files.length === 0) return;
    const next: UploadJob[] = files.map((f) => ({ key: `u${(jobSeq += 1)}`, name: f.name, file: f, status: "queued" }));
    setJobs((prev) => [...prev.filter((j) => j.status !== "done"), ...next]);
    for (const job of next) await runJob(job);
    dispatchFilesChanged();
  }, [runJob]);
  const retryJob = useCallback(async (job: UploadJob) => { await runJob(job); dispatchFilesChanged(); }, [runJob]);
  useEffect(() => {
    if (jobs.length === 0 || jobs.some((j) => j.status !== "done")) return;
    const t = setTimeout(() => setJobs([]), 2500);
    return () => clearTimeout(t);
  }, [jobs]);
  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes("Files");
  const viewerHinted = useRef(false);

  /* ── new folder ── */
  const [newFolderOpen, setNewFolderOpen] = useState(false);

  /* ── favorites, menu, bulk ── */
  const toggleFav = useCallback(async (f: FileRow) => {
    const next = !f.favorite;
    setRows((prev) => prev?.map((r) => (r.id === f.id ? { ...r, favorite: next } : r)) ?? prev);
    const r = await apiFetch("/api/me/favorites/files", { method: "POST", json: { fileId: f.id, on: next } });
    if (!r.ok) { setRows((prev) => prev?.map((x) => (x.id === f.id ? { ...x, favorite: !next } : x)) ?? prev); toast("Couldn't update favorite", { tone: "danger" }); return; }
    window.dispatchEvent(new CustomEvent("workwrk:favs-changed"));
  }, [toast]);
  const menu = useFileRowMenu();
  // Can edit is this container's. A search also finds files in the folders
  // below, where the viewer's role may differ, so those rows offer reading
  // only here; their own Files tab offers the rest.
  const editsRow = useCallback((f: FileRow) => canEdit && (scope.kind === "folder" ? f.spaceFolderId === scope.id : !f.spaceFolderId), [canEdit, scope.kind, scope.id]);
  const toTarget = (f: FileRow): FileMenuTarget => ({ id: f.id, name: f.name, mimeType: f.mimeType, folderId: f.folderId, favorite: f.favorite, summary: f.summary, canEdit: editsRow(f) });
  const selectedRows = useMemo(() => (rows ?? []).filter((r) => selected.has(r.id)), [rows, selected]);
  const selectionEditable = selectedRows.length > 0 && selectedRows.every(editsRow);
  const [bulkMove, setBulkMove] = useState<FileRow | null>(null);
  async function bulkFavorite() {
    const ids = [...selected];
    await Promise.allSettled(ids.map((id) => apiFetch("/api/me/favorites/files", { method: "POST", json: { fileId: id, on: true } })));
    window.dispatchEvent(new CustomEvent("workwrk:favs-changed"));
    toast(`Added ${ids.length} file${ids.length === 1 ? "" : "s"} to favorites`);
    setSelected(new Set());
  }
  async function bulkTrash() {
    const ids = [...selected];
    const ok = await confirm({ title: `Move ${ids.length} file${ids.length === 1 ? "" : "s"} to Trash?`, description: trashRestoreSentence(boot.org, true), destructive: true, confirmLabel: "Move to Trash" });
    if (!ok) return;
    const results = await Promise.allSettled(ids.map((id) => apiFetch(`/api/files/${id}`, { method: "DELETE" })));
    const failed = results.filter((r) => r.status === "rejected" || !r.value.ok).length;
    toast(failed ? `Moved ${ids.length - failed}, ${failed} failed` : "Moved to Trash", failed ? { tone: "danger" } : { action: { label: "View Trash", onClick: () => router.push("/trash?type=file") } });
    setSelected(new Set()); dispatchFilesChanged();
  }
  async function bulkMoveTo(target: FileMoveTarget) {
    const ids = [...selected];
    const results = await Promise.allSettled(ids.map((id) => apiFetch(`/api/files/${id}`, { method: "PATCH", json: target })));
    const failed = results.filter((r) => r.status === "rejected" || !r.value.ok).length;
    toast(failed ? `Moved ${ids.length - failed}, ${failed} failed` : `Moved ${ids.length} file${ids.length === 1 ? "" : "s"}`, failed ? { tone: "danger" } : undefined);
    setSelected(new Set()); dispatchFilesChanged();
  }

  /* ── what shows ── */
  const searching = !!q;
  const items = useMemo<RowItem[] | null>(() => {
    if (rows === null) return null;
    // Sub-folders lead the first page only, and never a search's matches.
    const folderRows: RowItem[] = searching || cursor ? [] : folders.map((f) => ({ kind: "folder" as const, folder: f }));
    return [...folderRows, ...rows.map((f) => ({ kind: "file" as const, file: f }))];
  }, [rows, folders, searching, cursor]);
  const nothingHere = rows !== null && rows.length === 0 && folders.length === 0 && !searching && !cursor;
  const placeLabel = scope.name;
  const locationOf = (f: FileRow): { label: string; href: string | null } => {
    if (f.spaceFolder && !(scope.kind === "folder" && f.spaceFolder.id === scope.id)) {
      return { label: f.spaceFolder.name, href: `/folders/${encodeURIComponent(f.spaceFolder.id)}?tab=files` };
    }
    return { label: placeLabel, href: null };
  };

  const columns = useMemo<TableColumn<RowItem>[]>(() => {
    const out: TableColumn<RowItem>[] = [{
      key: "name", label: "Name", title: true, sortable: true, width: "minmax(240px,2fr)",
      render: (it) => {
        if (it.kind === "folder") {
          return (
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <EntityTile size="xs" icon={it.folder.icon} color={it.folder.color} name={it.folder.name} fallback="folder" />
              <span className="truncate">{it.folder.name}</span>
            </span>
          );
        }
        const f = it.file;
        const Glyph = fileGlyph(f.mimeType);
        return (
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <Glyph className="h-4 w-4 shrink-0 text-ink-2" strokeWidth={1.5} aria-hidden />
            <span className="min-w-0 flex-1 truncate" title={f.name}>{f.name}</span>
            <button type="button" onClick={(e) => { e.preventDefault(); e.stopPropagation(); void toggleFav(f); }} aria-label={f.favorite ? "Remove from favorites" : "Add to favorites"} aria-pressed={f.favorite} title={f.favorite ? "Remove from favorites" : "Add to favorites"}
              className={cn("inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-active", f.favorite ? "text-ink" : "text-ink-3 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100")}>
              <Star className="h-4 w-4" strokeWidth={1.5} style={f.favorite ? { fill: "currentColor" } : undefined} aria-hidden />
            </button>
          </span>
        );
      },
    }];
    if (searching) {
      out.push({ key: "location", label: "Location", width: "minmax(140px,1fr)", hideBelow: 700, render: (it) => {
        if (it.kind === "folder") return null;
        const loc = locationOf(it.file);
        return loc.href
          ? <Link href={loc.href} onClick={(e) => e.stopPropagation()} className="truncate text-ink-2 hover:underline">{loc.label}</Link>
          : <span className="truncate text-ink-2">{loc.label}</span>;
      } });
    }
    out.push({ key: "owner", label: "Uploaded by", width: "minmax(140px,1fr)", hideBelow: 760, render: (it) => it.kind === "file" && it.file.uploadedBy
      ? <span className="inline-flex min-w-0 items-center gap-2"><PersonAvatar person={it.file.uploadedBy} size={24} /><span className="truncate">{it.file.uploadedBy.name ?? `${it.file.uploadedBy.firstName ?? ""} ${it.file.uploadedBy.lastName ?? ""}`.trim()}</span></span>
      : null });
    out.push({ key: "uploaded", label: "Last modified", sortable: true, width: "130px", render: (it) => {
      if (it.kind === "folder") return null;
      const t = touchedIso(it.file);
      return <span className="tabular-nums text-ink-2" title={fmt.title(t)}>{fmt.date(t)}</span>;
    } });
    out.push({ key: "size", label: "Size", sortable: true, numeric: true, width: "100px", render: (it) => (it.kind === "file" ? <span className="text-ink-2">{fmt.bytes(it.file.size)}</span> : <span className="text-ink-3">Folder</span>) });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching, fmt, toggleFav, scope.id, scope.kind, placeLabel]);

  const emptyNode = searching
    ? <span className="inline-flex items-center gap-2">No files match “{q}” · <button type="button" onClick={() => changeQuery("")} className="font-medium text-brand-deep hover:underline">Clear search</button></span>
    : "No files here yet";
  const activeJobs = jobs.filter((j) => j.status !== "done");
  const doneJobs = jobs.filter((j) => j.status === "done").length;

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        if (!canEdit) {
          // The cursor says no; say why, once per visit (drop never fires here).
          if (!viewerHinted.current) { viewerHinted.current = true; toast(`You can view ${placeLabel}, so you can't add files to it`); }
          return;
        }
        dragDepth.current += 1; setDragOver(true);
      }}
      onDragOver={(e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = canEdit ? "copy" : "none"; }}
      onDragLeave={() => { if (!canEdit) return; dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragOver(false); }}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        // Always handled here: a file dropped on a page that ignores it makes
        // the browser leave the app to open it.
        e.preventDefault();
        dragDepth.current = 0; setDragOver(false);
        if (!canEdit) return;
        if (e.dataTransfer.files.length > 0) void uploadFiles(e.dataTransfer.files);
      }}
    >
      <input ref={inputRef} type="file" multiple hidden onChange={(e) => { if (e.target.files) void uploadFiles(e.target.files); e.target.value = ""; }} />
      <OsToolbar
        sort={{
          options: SORTS,
          value: sort,
          label: `${SORTS.find((s) => s.value === sort)?.label ?? "Name"}`,
          active: true,
          menuLabel: "Sort files",
          onChange: (v) => changeSort(v as FilesSort),
        }}
        left={(
          <button
            type="button"
            onClick={() => { setDir((d) => (d === "asc" ? "desc" : "asc")); setCursor(null); setCursorStack([]); }}
            aria-label={dir === "asc" ? "Ascending, switch to descending" : "Descending, switch to ascending"}
            title={dir === "asc" ? "Ascending" : "Descending"}
            className="-ms-1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-2 hover:bg-hover hover:text-ink"
          >
            {dir === "asc" ? <ArrowUp className="h-4 w-4" strokeWidth={1.5} aria-hidden /> : <ArrowDown className="h-4 w-4" strokeWidth={1.5} aria-hidden />}
          </button>
        )}
        switcher={{
          value: viewType,
          options: [{ key: "list", label: "List", icon: Rows3 }, { key: "grid", label: "Grid", icon: LayoutGrid }],
          onChange: (k) => void patchPrefs({ home: { files: { viewType: k as "grid" | "list" } } }),
        }}
        right={(
          <>
            <SearchField value={q} onChange={changeQuery} placeholder={`Search in ${placeLabel}`} className="w-[220px]" />
            {canEdit ? (
              <SplitPrimary label="Upload" icon={Upload} onClick={() => inputRef.current?.click()} menuLabel="More ways to add">
                <MenuItem icon={Upload} label="Upload files" onClick={() => inputRef.current?.click()} />
                <MenuItem icon={FolderPlus} label="New folder" onClick={() => setNewFolderOpen(true)} />
              </SplitPrimary>
            ) : null}
          </>
        )}
      />

      <div className="os-chrome min-h-0 flex-1 overflow-y-auto px-6 pb-6 pt-1">
        {dragOver ? (
          <div className="pointer-events-none absolute inset-2 top-12 z-20 flex items-center justify-center rounded-lg border-2 border-dashed border-brand bg-[color-mix(in_srgb,var(--os-brand)_6%,transparent)] text-base font-medium text-brand-deep">
            Drop to upload into {placeLabel}
          </div>
        ) : null}

        <div className="flex min-w-0 flex-col gap-3">
          {jobs.length > 0 ? (
            <div className="flex flex-col rounded-lg border border-line bg-raised" role="status">
              <div className="flex h-11 items-center gap-3 px-4 text-base text-ink">
                <Upload className="h-4 w-4 shrink-0 text-ink-2" strokeWidth={1.5} aria-hidden />
                <span className="min-w-0 flex-1 truncate">
                  {activeJobs.some((j) => j.status === "uploading" || j.status === "queued")
                    ? `Uploading ${Math.min(doneJobs + 1, jobs.length)} of ${jobs.length} · ${activeJobs.find((j) => j.status === "uploading")?.name ?? activeJobs[0]?.name ?? ""}`
                    : activeJobs.length > 0 ? `${activeJobs.length} upload${activeJobs.length === 1 ? "" : "s"} failed` : `Uploaded ${doneJobs} file${doneJobs === 1 ? "" : "s"}`}
                </span>
                {activeJobs.some((j) => j.status === "failed") ? <button type="button" onClick={() => { for (const j of activeJobs) if (j.status === "failed") void retryJob(j); }} className="text-sm font-medium text-brand-deep hover:underline">Retry failed</button> : null}
                <button type="button" onClick={() => setJobs((prev) => prev.filter((j) => j.status === "uploading" || j.status === "queued"))} aria-label="Dismiss" className="inline-flex h-8 w-8 items-center justify-center rounded-md text-ink-2 hover:bg-hover"><X className="h-4 w-4" strokeWidth={1.5} aria-hidden /></button>
              </div>
              <div className="h-1 w-full bg-active"><div className="h-1 bg-brand transition-[width]" style={{ width: `${jobs.length ? Math.round((doneJobs / jobs.length) * 100) : 0}%` }} /></div>
              {activeJobs.filter((j) => j.status === "failed").map((j) => (
                <div key={j.key} className="flex h-9 items-center gap-3 border-t border-line-soft px-4 text-sm">
                  <span className="min-w-0 flex-1 truncate text-ink">{j.name}</span>
                  <span className="truncate text-danger-text">Failed · {j.error}</span>
                  <button type="button" onClick={() => void retryJob(j)} className="font-medium text-brand-deep hover:underline">Retry</button>
                  <button type="button" onClick={() => setJobs((prev) => prev.filter((x) => x.key !== j.key))} className="text-ink-2 hover:text-ink">Dismiss</button>
                </div>
              ))}
            </div>
          ) : null}

          {loadError ? (
            <OsEmptyView variant="error" context="docs" title="Couldn't load the files" action={{ label: "Retry", onClick: () => void load() }} />
          ) : nothingHere ? (
            <OsEmptyView
              context="docs"
              title={`No files in ${placeLabel} yet`}
              hint={canEdit ? `Drag files here, or upload up to ${formatBytes(MAX_UPLOAD_BYTES)} each.` : "Files added here show up for everyone who can open it."}
              action={canEdit ? { label: "Upload files", onClick: () => inputRef.current?.click() } : undefined}
            />
          ) : viewType === "grid" ? (
            <DriveGrid
              items={items}
              highlight={previewId}
              onOpenFile={openPreview}
              onFav={toggleFav}
              menu={menu}
              toTarget={toTarget}
              emptyNode={emptyNode}
              fmt={fmt}
              total={total}
              totalBytes={totalBytes}
              from={fromN}
              to={toN}
              onPrev={goPrev}
              onNext={goNext}
            />
          ) : (
            <TableCard<RowItem>
              ariaLabel={`Files in ${placeLabel}`}
              columns={columns}
              rows={items}
              rowKey={(it) => (it.kind === "folder" ? `folder:${it.folder.id}` : it.file.id)}
              rowHref={(it) => (it.kind === "folder" ? folderHref(it.folder) : null)}
              onRowClick={(it, e) => { if (it.kind === "file") { e.preventDefault(); openPreview(it.file.id); } }}
              selectable
              isRowSelectable={(it) => it.kind === "file"}
              selected={selected}
              rowLabel={(it) => (it.kind === "folder" ? it.folder.name : it.file.name)}
              onSelectedChange={(s) => setSelected(new Set([...s].filter((k) => !k.startsWith("folder:"))))}
              sort={{ key: sort, dir }}
              onSort={(key) => changeSort(key as FilesSort)}
              highlightKey={previewId}
              onRowContextMenu={(it, e) => { if (it.kind === "file") menu.openFileAt(e, toTarget(it.file)); }}
              rowMenu={(it) => it.kind === "folder"
                ? (it.folder.menu ?? null)
                : <RowMenuTrigger onOpen={(ref) => menu.openFileFrom(ref, toTarget(it.file))} open={menu.state?.kind === "file" && menu.state.file.id === it.file.id} label="File actions" />}
              empty={emptyNode}
              footer={{ total, noun: "files", from: fromN, to: toN, onPrev: goPrev, onNext: goNext, hidePaging: !goPrev && !goNext, extra: totalBytes > 0 ? `· ${fmt.bytes(totalBytes)}` : undefined }}
              bulkActions={
                <>
                  {selectionEditable ? <BulkAction icon={FolderInput} label="Move to…" onClick={() => { const first = selectedRows[0]; if (first) setBulkMove(first); }} /> : null}
                  <BulkAction icon={Star} label="Add to favorites" onClick={() => void bulkFavorite()} />
                  {selectionEditable ? <BulkAction icon={Trash2} label="Move to Trash" destructive onClick={() => void bulkTrash()} /> : null}
                </>
              }
            />
          )}
        </div>
      </div>

      <FileRowMenuHost menu={menu} onChanged={() => void load()} onPreview={(f) => openPreview(f.id)} />
      {previewId ? <FilePreviewDrawer key={previewId} fileId={previewId} initial={previewRow} onClose={closePreview} onChanged={() => void load()} canEdit={previewRow ? editsRow(previewRow) : canEdit && !searching} /> : null}
      {bulkMove ? (
        <BulkMoveDialog file={bulkMove} count={selected.size} onClose={() => setBulkMove(null)} onMove={(t) => { setBulkMove(null); void bulkMoveTo(t); }} />
      ) : null}
      {canEdit ? (
        <NewFolderDialog
          open={newFolderOpen}
          onOpenChange={setNewFolderOpen}
          spaceId={scope.kind === "folder" ? scope.spaceId : scope.id}
          parentFolderId={scope.kind === "folder" ? scope.id : null}
          onCreated={() => {
            setNewFolderOpen(false);
            refreshSidebar();
            treeChanged({ kind: "folder", action: "created" });
            // The sub-folder tiles come from the server page.
            router.refresh();
          }}
        />
      ) : null}
    </div>
  );
}

/* ───────────────────────────── grid ───────────────────────────── */

function DriveGrid({ items, highlight, onOpenFile, onFav, menu, toTarget, emptyNode, fmt, total, totalBytes, from, to, onPrev, onNext }: {
  items: RowItem[] | null;
  highlight: string | null;
  onOpenFile: (id: string) => void;
  onFav: (f: FileRow) => void;
  menu: ReturnType<typeof useFileRowMenu>;
  toTarget: (f: FileRow) => FileMenuTarget;
  emptyNode: ReactNode;
  fmt: ReturnType<typeof useFormat>;
  total: number; totalBytes: number; from: number; to: number; onPrev?: () => void; onNext?: () => void;
}) {
  if (items === null) {
    return (
      <div className="grid grid-cols-2 gap-4 md:grid-cols-[repeat(auto-fill,minmax(200px,1fr))]" aria-busy="true" aria-label="Loading">
        {Array.from({ length: 8 }).map((_, i) => <div key={i} className="h-48 rounded-lg bg-skeleton os-skeleton-pulse" />)}
      </div>
    );
  }
  const folders = items.filter((it): it is Extract<RowItem, { kind: "folder" }> => it.kind === "folder");
  const files = items.filter((it): it is Extract<RowItem, { kind: "file" }> => it.kind === "file");
  return (
    <div className="flex flex-col gap-4">
      {folders.length > 0 ? (
        <section aria-label="Folders" className="flex flex-col gap-2">
          <h2 className="text-sm font-medium text-ink-2">Folders</h2>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-[repeat(auto-fill,minmax(220px,1fr))]">
            {folders.map(({ folder: f }) => (
              <div key={f.id} className="group/tile flex h-12 min-w-0 items-center gap-1 rounded-lg border border-line bg-raised ps-3 pe-1 hover:bg-hover">
                <Link href={folderHref(f)} className="flex min-w-0 flex-1 items-center gap-2 self-stretch">
                  <EntityTile size="sm" icon={f.icon} color={f.color} name={f.name} fallback="folder" />
                  <span className="truncate text-base font-medium text-ink" title={f.name}>{f.name}</span>
                </Link>
                {f.menu ? <span className="shrink-0 opacity-0 transition-opacity focus-within:opacity-100 group-hover/tile:opacity-100 has-[[aria-expanded=true]]:opacity-100 [@media(pointer:coarse)]:opacity-100">{f.menu}</span> : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <section aria-label="Files" className="flex flex-col gap-2">
        {folders.length > 0 ? <h2 className="text-sm font-medium text-ink-2">Files</h2> : null}
        {files.length === 0 ? (
          <div className="flex h-11 items-center text-row text-ink-2">{emptyNode}</div>
        ) : (
          <div className="grid grid-cols-2 gap-4 md:grid-cols-[repeat(auto-fill,minmax(200px,1fr))]">
            {files.map(({ file: f }) => {
              const Glyph = fileGlyph(f.mimeType);
              const bucket = fileTypeBucket(f.mimeType);
              const touched = touchedIso(f);
              const glyph = <Glyph className="h-10 w-10 text-ink-2" strokeWidth={1.5} aria-hidden />;
              return (
                <div key={f.id} className={cn("group/tile relative min-w-0", highlight === f.id ? "[&>button]:ring-2 [&>button]:ring-brand" : "")}>
                  <button type="button" onClick={() => onOpenFile(f.id)} onContextMenu={(e) => menu.openFileAt(e, toTarget(f))} className="os-row flex w-full flex-col rounded-lg border border-line bg-raised p-3 text-start hover:bg-hover">
                    <span className="flex aspect-[16/10] w-full items-center justify-center overflow-hidden rounded-md bg-subtle">
                      {bucket === "images" ? <img src={f.url} alt="" loading="lazy" className="h-full w-full object-cover" />
                        : bucket === "pdfs" ? <PdfThumb fileId={f.id} url={f.url} size={f.size} version={f.updatedAt} fallback={glyph} />
                        : glyph}
                    </span>
                    <span className="mt-2 flex min-w-0 items-center gap-1.5">
                      <Glyph className="h-4 w-4 shrink-0 text-ink-2" strokeWidth={1.5} aria-hidden />
                      <span className="truncate text-base font-medium text-ink" title={f.name}>{f.name}</span>
                    </span>
                    <span className="mt-1 text-xs text-ink-2">{fmt.bytes(f.size)} · <span title={fmt.title(touched)}>{fmt.date(touched)}</span></span>
                  </button>
                  <span className="absolute end-2 top-2 flex items-center gap-0.5 rounded-md bg-raised opacity-0 transition-opacity focus-within:opacity-100 group-hover/tile:opacity-100 has-[[aria-expanded=true]]:opacity-100 [@media(pointer:coarse)]:opacity-100">
                    <button type="button" onClick={(e) => { e.preventDefault(); e.stopPropagation(); onFav(f); }} aria-label={f.favorite ? "Remove from favorites" : "Add to favorites"} aria-pressed={f.favorite} className={cn("inline-flex h-8 w-8 items-center justify-center rounded-md hover:bg-active", f.favorite ? "text-ink" : "text-ink-2")}>
                      <Star className="h-4 w-4" strokeWidth={1.5} style={f.favorite ? { fill: "currentColor" } : undefined} aria-hidden />
                    </button>
                    <RowMenuTrigger onOpen={(ref) => menu.openFileFrom(ref, toTarget(f))} open={menu.state?.kind === "file" && menu.state.file.id === f.id} label="File actions" />
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {total > 0 ? (
        <div className="flex h-11 items-center gap-3 rounded-lg border border-line bg-raised px-4 text-sm">
          <span className="font-medium text-ink">Total files <span className="tabular-nums">{fmt.count(total)}</span></span>
          {totalBytes > 0 ? <span className="text-ink-2">· {fmt.bytes(totalBytes)}</span> : null}
          <span className="flex-1" />
          {onPrev || onNext ? (
            <>
              <span className="tabular-nums text-ink-2">{from} to {to}</span>
              <button type="button" onClick={onPrev} disabled={!onPrev} aria-label="Previous page" className="inline-flex h-8 w-8 items-center justify-center rounded-md text-ink-2 hover:bg-hover disabled:opacity-40">‹</button>
              <button type="button" onClick={onNext} disabled={!onNext} aria-label="Next page" className="inline-flex h-8 w-8 items-center justify-center rounded-md text-ink-2 hover:bg-hover disabled:opacity-40">›</button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
