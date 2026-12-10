"use client";

// TaskDependencies: the task's "Waiting on" and "Blocking" lists
// (spec-task-detail section 2, Related: the two labelled groups; founder
// 2026-12-09: "unless I complete the dependencies, I cannot complete the
// task"). The rule is the server's (src/lib/items/dependency-rule.ts): a task
// waiting on a task that is not done cannot be completed, by any path. This
// section shows it and edits it:
//
//   Waiting on  the tasks that must be done first. A banner says how many
//               are not done yet, which is what stops this task completing.
//   Blocking    the tasks waiting on this one.
//
// A task the reader cannot open is never named, nor its state: it shows as
// "A task you can't open", and can still be removed by someone who may edit
// either task. Adding opens an inline search (no portal, so it works inside
// the drawer's dialog): the newest tasks of this List first, then any task
// the reader can open by title.

import { useCallback, useEffect, useRef, useState } from "react";
import { useLayer } from "@/components/layout/os/shell-context";
import { useRouter } from "next/navigation";
import { Check, CircleAlert, Lock, Plus, Search, X } from "lucide-react";
import { Dots } from "@/components/ui/dots";
import { accessMessage } from "@/lib/access-message";
import { sectionHrefNow } from "@/components/layout/os/use-object-href";

interface DepRow {
  linkId: string;
  taskId: string;
  title: string;
  statusLabel: string;
  statusColor: string | null;
  done: boolean;
  listName: string;
  /** Can edit on either task (the server's answer). */
  canRemove: boolean;
}

/** A task the reader cannot open: never named, never its state. */
interface HiddenRow {
  linkId: string;
  canRemove: boolean;
}

interface DepList {
  waitingOn: DepRow[];
  blocking: DepRow[];
  hiddenWaitingOn: HiddenRow[];
  hiddenBlocking: HiddenRow[];
  /** Tasks this one waits on that are not done, whatever this task's status. */
  unfinished: number;
}

interface Candidate {
  id: string;
  title: string;
  listName: string;
  statusLabel: string;
  statusColor: string | null;
  done: boolean;
}

type Side = "waiting_on" | "blocking";

interface Props {
  itemId: string;
  /** Can edit this task: adds and removes. Adding to "Blocking" also needs
   *  Can edit on the other task, which the server checks and says so. */
  canEdit: boolean;
  /** Opens a task in the same host (the drawer navigates, the page routes). */
  onOpenItem?: (itemId: string) => void;
  /** This task's status, as shown now, is in its done group: nothing holds
   *  it up any more, so no "Blocked" (a reopen shows it again at once). */
  done?: boolean;
  /** Reloads when this changes (the host's poll). */
  refreshKey?: string;
  /** How many dependencies show, so the detail can hide an empty section. */
  onCountChange?: (n: number) => void;
  /** How many tasks this one waits on are not done (0 = not blocked). */
  onBlockedChange?: (n: number) => void;
  /** Opened from "Add dependency": the Waiting on search starts open. */
  autoOpen?: boolean;
}

export function TaskDependencies({ itemId, canEdit, onOpenItem, done = false, refreshKey, onCountChange, onBlockedChange, autoOpen = false }: Props) {
  const router = useRouter();
  // A host without an in-place opener (none passed) opens the task's page.
  const openTask = onOpenItem ?? ((id: string) => router.push(sectionHrefNow(`/item/${id}`)));
  const [deps, setDeps] = useState<DepList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState<Side | null>(autoOpen ? "waiting_on" : null);
  const [busyLink, setBusyLink] = useState<string | null>(null);
  // Bumped after an add or a remove: the list is read again.
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  // Derived during render, React's pattern for state that follows a prop.
  // Another task in the same host: nothing of the last one's shows (its
  // "Blocked" least of all) while this one's loads.
  const [shownFor, setShownFor] = useState(itemId);
  if (shownFor !== itemId) {
    setShownFor(itemId);
    setDeps(null);
    setError(null);
    setPicking(null);
  }
  // "Add dependency" pressed (the section is mounted long before): open the
  // Waiting on search.
  const [autoOpenSeen, setAutoOpenSeen] = useState(autoOpen);
  if (autoOpenSeen !== autoOpen) {
    setAutoOpenSeen(autoOpen);
    if (autoOpen) setPicking("waiting_on");
  }

  useEffect(() => {
    let alive = true;
    fetch(`/api/items/${encodeURIComponent(itemId)}/dependencies`, { cache: "no-store" })
      .then(async (res) => ({ res, data: await res.json().catch(() => null) }))
      .then(({ res, data }) => {
        if (!alive) return;
        if (!res.ok) {
          setError(accessMessage(data, "Couldn't load the dependencies."));
          return;
        }
        setError(null);
        setDeps(data as DepList);
      })
      .catch(() => {
        if (alive) setError("Couldn't load the dependencies. Check your connection.");
      });
    return () => {
      alive = false;
    };
  }, [itemId, refreshKey, tick]);

  // A blocker finished in another tab or by someone else says nothing to
  // this task: read again when the person comes back to the window. Focus
  // and visibilitychange both fire on one return, and a person flicking
  // between windows returns often, so at most once in 15 seconds.
  useEffect(() => {
    let lastAt = Date.now();
    const again = () => {
      if (document.visibilityState !== "visible" || Date.now() - lastAt < 15_000) return;
      lastAt = Date.now();
      reload();
    };
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    return () => {
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, [reload]);

  // What holds this task up, as it stands NOW: none once it shows as done.
  const blockedBy = deps && !done ? deps.unfinished : 0;
  useEffect(() => {
    onBlockedChange?.(blockedBy);
  }, [blockedBy, onBlockedChange]);
  useEffect(() => {
    if (deps) onCountChange?.(deps.waitingOn.length + deps.hiddenWaitingOn.length + deps.blocking.length + deps.hiddenBlocking.length);
  }, [deps, onCountChange]);

  const add = async (side: Side, taskId: string): Promise<boolean> => {
    setError(null);
    try {
      const res = await fetch(`/api/items/${encodeURIComponent(itemId)}/dependencies`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ side, taskId }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(accessMessage(data, "Couldn't add the dependency."));
        return false;
      }
      reload();
      return true;
    } catch {
      setError("Couldn't add the dependency. Check your connection and try again.");
      return false;
    }
  };

  const remove = async (linkId: string) => {
    setError(null);
    setBusyLink(linkId);
    try {
      const res = await fetch(`/api/items/${encodeURIComponent(itemId)}/dependencies/${encodeURIComponent(linkId)}`, { method: "DELETE" });
      const data = await res.json().catch(() => null);
      if (!res.ok) setError(accessMessage(data, "Couldn't remove the dependency."));
      reload();
    } catch {
      setError("Couldn't remove the dependency. Check your connection and try again.");
    } finally {
      setBusyLink(null);
    }
  };

  const linkedIds = new Set([...(deps?.waitingOn ?? []), ...(deps?.blocking ?? [])].map((d) => d.taskId));

  return (
    <div>
      <h3 className="mb-2 flex items-center gap-2 text-xs uppercase tracking-wide text-ink-2">Dependencies</h3>
      {deps === null ? (
        error ? (
          <p role="alert" className="flex items-center gap-2 text-xs text-danger-text">
            {error}
            <button type="button" onClick={reload} className="rounded px-1.5 py-0.5 font-medium text-ink-2 hover:bg-hover hover:text-ink">
              Try again
            </button>
          </p>
        ) : (
          <div className="py-1"><Dots variant="pending" label="Loading dependencies" className="text-ink-3" /></div>
        )
      ) : (
        <div className="space-y-4">
          {blockedBy > 0 ? (
            <p role="status" className="flex items-start gap-2 rounded-md bg-warning-bg px-3 py-2 text-sm text-warning-text">
              <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              {blockedBy === 1
                ? "Blocked: this task can't be completed until the task it's waiting on is done."
                : `Blocked: this task can't be completed until the ${blockedBy} tasks it's waiting on are done.`}
            </p>
          ) : null}
          <Group
            title="Waiting on"
            hint="Tasks that must be done before this one can be completed."
            rows={deps.waitingOn}
            hidden={deps.hiddenWaitingOn}
            canEdit={canEdit}
            busyLink={busyLink}
            onOpenItem={openTask}
            onRemove={remove}
            picking={picking === "waiting_on"}
            onPick={() => setPicking("waiting_on")}
            onClosePick={() => setPicking(null)}
            onAdd={(taskId) => add("waiting_on", taskId)}
            itemId={itemId}
            excludeIds={linkedIds}
            addLabel="Add a task this one waits on"
          />
          <Group
            title="Blocking"
            hint="Tasks that can't be completed until this one is done."
            rows={deps.blocking}
            hidden={deps.hiddenBlocking}
            canEdit={canEdit}
            busyLink={busyLink}
            onOpenItem={openTask}
            onRemove={remove}
            picking={picking === "blocking"}
            onPick={() => setPicking("blocking")}
            onClosePick={() => setPicking(null)}
            onAdd={(taskId) => add("blocking", taskId)}
            itemId={itemId}
            excludeIds={linkedIds}
            addLabel="Add a task waiting on this one"
          />
        </div>
      )}
      {error && deps !== null ? <p role="alert" className="mt-1.5 text-xs text-danger-text">{error}</p> : null}
    </div>
  );
}

function Group({
  title,
  hint,
  rows,
  hidden,
  canEdit,
  busyLink,
  onOpenItem,
  onRemove,
  picking,
  onPick,
  onClosePick,
  onAdd,
  itemId,
  excludeIds,
  addLabel,
}: {
  title: string;
  hint: string;
  rows: DepRow[];
  /** Tasks the reader cannot open: each removable by an editor of either task. */
  hidden: HiddenRow[];
  canEdit: boolean;
  busyLink: string | null;
  onOpenItem?: (itemId: string) => void;
  onRemove: (linkId: string) => Promise<void>;
  picking: boolean;
  onPick: () => void;
  onClosePick: () => void;
  onAdd: (taskId: string) => Promise<boolean>;
  itemId: string;
  excludeIds: Set<string>;
  addLabel: string;
}) {
  const empty = rows.length === 0 && hidden.length === 0;
  // The search closed: focus goes back to this group's Add, not to the page
  // (unless the person already moved it somewhere).
  const addRef = useRef<HTMLButtonElement>(null);
  const wasPicking = useRef(picking);
  useEffect(() => {
    const focusLost = document.activeElement === null || document.activeElement === document.body;
    if (wasPicking.current && !picking && focusLost) addRef.current?.focus();
    wasPicking.current = picking;
  }, [picking]);
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium text-ink">{title}</h4>
        {canEdit && !picking ? (
          <button
            ref={addRef}
            type="button"
            onClick={onPick}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-ink-2 hover:bg-hover hover:text-ink"
            aria-label={addLabel}
            title={addLabel}
          >
            <Plus className="h-3 w-3" aria-hidden="true" />
            Add
          </button>
        ) : null}
      </div>
      {empty && !picking ? <p className="text-xs leading-relaxed text-ink-3">{hint}</p> : null}
      {!empty ? (
        <ul className="divide-y divide-line-soft rounded-lg border border-line">
          {rows.map((r) => (
            <li key={r.linkId} className="group/dep flex items-center">
              <button
                type="button"
                onClick={() => onOpenItem?.(r.taskId)}
                className="flex min-w-0 flex-1 items-center gap-2 py-2 pl-3 pr-2 text-left hover:bg-hover"
              >
                {r.done ? (
                  <Check className="h-3.5 w-3.5 shrink-0 text-success-text" aria-label="Done" />
                ) : (
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: r.statusColor ?? "var(--color-ink-3)" }} aria-hidden="true" />
                )}
                <span className={`min-w-0 flex-1 truncate text-base ${r.done ? "text-ink-3 line-through" : "text-ink"}`}>{r.title}</span>
                {r.listName ? <span className="hidden max-w-[140px] shrink-0 truncate text-xs text-ink-3 sm:inline">in {r.listName}</span> : null}
                <span
                  className="shrink-0 rounded px-1.5 py-0.5 text-xs font-medium"
                  style={r.statusColor ? { background: `${r.statusColor}22`, color: r.statusColor } : undefined}
                >
                  {r.statusLabel || "No status"}
                </span>
              </button>
              {r.canRemove ? (
                <RemoveButton busy={busyLink === r.linkId} label={`Remove "${r.title}"`} onClick={() => void onRemove(r.linkId)} />
              ) : null}
            </li>
          ))}
          {hidden.map((h) => (
            <li key={h.linkId} className="group/dep flex items-center">
              <span className="flex min-w-0 flex-1 items-center gap-2 py-2 pl-3 pr-2 text-base text-ink-3">
                <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="flex-1 truncate">A task you can&apos;t open</span>
              </span>
              {h.canRemove ? (
                <RemoveButton busy={busyLink === h.linkId} label="Remove the task you can't open" onClick={() => void onRemove(h.linkId)} />
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {picking ? <DependencyPicker itemId={itemId} excludeIds={excludeIds} onAdd={onAdd} onClose={onClosePick} label={addLabel} /> : null}
    </div>
  );
}

function RemoveButton({ busy, label, onClick }: { busy: boolean; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className="mr-1.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-ink-3 opacity-0 transition-opacity hover:bg-hover hover:text-danger-text focus-visible:opacity-100 group-hover/dep:opacity-100 disabled:opacity-100"
      aria-label={label}
      title="Remove"
    >
      {busy ? <Dots variant="pending" label="Removing" /> : <X className="h-3.5 w-3.5" />}
    </button>
  );
}

/** The inline task search: type to find, click (or Enter on the first) to add. */
function DependencyPicker({
  itemId,
  excludeIds,
  onAdd,
  onClose,
  label,
}: {
  itemId: string;
  excludeIds: Set<string>;
  onAdd: (taskId: string) => Promise<boolean>;
  onClose: () => void;
  label: string;
}) {
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<Candidate[] | null>(null);
  // The query `rows` answer: Enter picks only from the answer to what is
  // typed now, never the last query's first row.
  const [rowsFor, setRowsFor] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Esc closes the search wherever focus is in it (a result, the X), never
  // the task behind it: the search is the top layer, as Picker does.
  useLayer(true, { kind: "popover", close: onClose });

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // The server searches by title from two letters (one matches nearly
  // everything); below that it lists this List's newest, which one letter
  // narrows here.
  const typed = query.trim();
  const sent = typed.length >= 2 ? typed : "";
  useEffect(() => {
    let live = true;
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/items/${encodeURIComponent(itemId)}/dependencies?pick=1&q=${encodeURIComponent(sent)}`, { cache: "no-store" });
        const data = await res.json().catch(() => null);
        if (!live) return;
        setRows(res.ok && Array.isArray(data?.candidates) ? (data.candidates as Candidate[]) : []);
        setRowsFor(sent);
      } catch {
        if (!live) return;
        setRows([]);
        setRowsFor(sent);
      }
    }, sent ? 200 : 0);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [itemId, sent]);

  const letter = typed.length === 1 ? typed.toLowerCase() : "";
  const shown = (rows ?? []).filter((r) => !excludeIds.has(r.id) && (!letter || r.title.toLowerCase().includes(letter)));

  const pick = async (id: string) => {
    if (adding) return;
    setAdding(id);
    const ok = await onAdd(id);
    setAdding(null);
    if (ok) onClose();
  };

  return (
    <div className="mt-1.5 rounded-lg border border-line bg-raised">
      <div className="flex items-center gap-2 border-b border-line-soft px-3 py-2">
        <Search className="h-3.5 w-3.5 shrink-0 text-ink-3" aria-hidden="true" />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              // Closing the search must never close the task behind it.
              e.stopPropagation();
              onClose();
            }
            if (e.key === "Enter" && shown[0] && rowsFor === sent) {
              e.preventDefault();
              void pick(shown[0].id);
            }
          }}
          placeholder="Search tasks…"
          aria-label={label}
          className="flex-1 bg-transparent text-base outline-none placeholder:text-ink-3"
        />
        <button type="button" onClick={onClose} className="inline-flex h-6 w-6 items-center justify-center rounded text-ink-3 hover:bg-hover hover:text-ink" aria-label="Close search">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <ul className="max-h-64 overflow-y-auto py-1" aria-label="Matching tasks">
        {rows === null ? (
          <li className="px-3 py-2"><Dots variant="pending" label="Searching" className="text-ink-3" /></li>
        ) : shown.length === 0 ? (
          <li className="px-3 py-2 text-sm text-ink-3">{typed ? "No tasks match." : "Type to search your tasks."}</li>
        ) : (
          shown.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                onClick={() => void pick(c.id)}
                disabled={adding !== null}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-hover disabled:opacity-60"
              >
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: c.statusColor ?? "var(--color-ink-3)" }} aria-hidden="true" />
                <span className={`min-w-0 flex-1 truncate text-base ${c.done ? "text-ink-3 line-through" : "text-ink"}`}>{c.title}</span>
                {c.listName ? <span className="max-w-[160px] shrink-0 truncate text-xs text-ink-3">{c.listName}</span> : null}
                {adding === c.id ? <Dots variant="pending" label="Adding" className="shrink-0 text-ink-3" /> : null}
              </button>
            </li>
          ))
        )}
      </ul>
    </div>
  );
}
