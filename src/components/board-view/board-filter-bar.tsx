"use client";

// Board filters — the rule-based Where/<field>/<operator>/<value> model
// (ClickUp parity, 2026-08-06) that replaced the earlier fixed-facet
// bar. BoardCanvas owns the state, persists it per-view in
// View.config.filters, and applies it to every item-driven renderer;
// the FilterMenu here is the one panel every board toolbar mounts.
//
// Saved filter sets live alongside the live rules in
// View.config.savedFilters ([{ name, connector, rules }]).

import { useEffect, useMemo, useRef, useState } from "react";
import { ListFilter, Plus, Trash2, X } from "lucide-react";
import {
  PRIORITY_OPTIONS,
  isDoneStatus,
  type BoardItemRow,
  type ItemTag,
  type StatusOption,
} from "@/lib/board-items-shared";
import type { FieldDef } from "@/lib/field-catalog";
import { ruleFieldIdOf } from "@/lib/field-keys";
import type { PersonRef } from "./assignee-picker";
import { useItemTypes } from "./use-item-types";
import { Switch } from "@/components/ui/switch";
import { MorePortal } from "@/components/layout/os/more-portal";
// The matching itself lives in a pure module (Phase 5b), so a List's
// Conditional colors rules and a server-side reader evaluate a rule exactly
// the way this bar does. Re-exported, so every import of these names from
// this file keeps working.
import {
  matchesRule,
  rowAssigneeIds,
  ruleActive,
  type FilterOperator,
  type FilterRule,
} from "@/lib/work/filter-rules";

export { matchesRule, rowAssigneeIds, ruleActive };
export type { FilterOperator, FilterRule };

// ── Model ──────────────────────────────────────────────────────────

const ALL_OPERATORS: readonly FilterOperator[] = ["is", "isNot", "isSet", "isNotSet", "before", "after", "on", "contains"];

export const OPERATOR_LABEL: Record<FilterOperator, string> = {
  is: "is",
  isNot: "is not",
  isSet: "is set",
  isNotSet: "is not set",
  before: "is before",
  after: "is after",
  on: "is on",
  contains: "contains",
};

/** Built-in filterable fields. Any other `field` string is a custom field's
 *  id (its key, or "field:<key>" for a key a built-in also uses) and is
 *  matched against that field's own Item.metadata value. */
export type BuiltinFilterField = "status" | "assignee" | "priority" | "due" | "tags" | "title" | "type";

export interface BoardFilters {
  search: string;
  connector: "AND" | "OR";
  rules: FilterRule[];
  hideDone: boolean;
}

export interface SavedFilterRule {
  field: string;
  operator: FilterOperator;
  value: string;
}

export interface SavedFilter {
  name: string;
  connector: "AND" | "OR";
  rules: SavedFilterRule[];
}

export const EMPTY_FILTERS: BoardFilters = {
  search: "",
  connector: "AND",
  rules: [],
  hideDone: false,
};

let _ruleSeq = 0;
export function newRuleId(): string {
  _ruleSeq += 1;
  return `rule-${_ruleSeq}`;
}

function mkRule(field: string, operator: FilterOperator, value: string): FilterRule {
  return { id: newRuleId(), field, operator, value };
}

function isOperator(v: unknown): v is FilterOperator {
  return typeof v === "string" && (ALL_OPERATORS as readonly string[]).includes(v);
}

/** Operators each field supports (drives the operator dropdown AND is
 *  the source of truth for what applyFilters will honor). */
export function operatorsFor(field: string): FilterOperator[] {
  switch (field) {
    case "due":
      return ["on", "before", "after", "isSet", "isNotSet"];
    case "title":
      return ["contains"];
    case "status":
    case "assignee":
    case "priority":
    case "tags":
    case "type":
      return ["is", "isNot", "isSet", "isNotSet"];
    default:
      // Custom fields — free-text semantics against metadata[field].
      return ["contains", "is", "isNot", "isSet", "isNotSet"];
  }
}

/**
 * Parse View.config.filters into the current model. Backward-compatible:
 * the pre-2026-08 facet shape ({ statuses, owners, priorities, tagIds,
 * itemTypes, hideDone, search }) is migrated into equivalent rules —
 * one rule per selection ("__unassigned__" / "__none__" sentinels become
 * "is not set"). Selections within one facet were OR'd, facets AND'd;
 * a flat connector can't express both, so multi-facet legacy configs
 * migrate with AND (single-facet ones keep exact OR semantics).
 */
export function parseFilters(raw: unknown): BoardFilters {
  const r = (raw ?? {}) as Record<string, unknown>;
  const search = typeof r.search === "string" ? r.search : "";
  const hideDone = r.hideDone === true;

  if (Array.isArray(r.rules)) {
    const rules: FilterRule[] = [];
    for (const entry of r.rules) {
      if (!entry || typeof entry !== "object") continue;
      const o = entry as Record<string, unknown>;
      if (typeof o.field !== "string" || !o.field) continue;
      rules.push(mkRule(o.field, isOperator(o.operator) ? o.operator : "is", typeof o.value === "string" ? o.value : ""));
    }
    return { search, connector: r.connector === "OR" ? "OR" : "AND", rules, hideDone };
  }

  // Legacy facet shape → migration shim.
  const arr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const rules: FilterRule[] = [];
  for (const v of arr(r.statuses)) rules.push(mkRule("status", "is", v));
  for (const v of arr(r.owners)) rules.push(v === "__unassigned__" ? mkRule("assignee", "isNotSet", "") : mkRule("assignee", "is", v));
  for (const v of arr(r.priorities)) rules.push(mkRule("priority", "is", v));
  for (const v of arr(r.tagIds)) rules.push(mkRule("tags", "is", v));
  for (const v of arr(r.itemTypes)) rules.push(v === "__none__" ? mkRule("type", "isNotSet", "") : mkRule("type", "is", v));
  const facets = new Set(rules.map((x) => x.field));
  return { search, connector: rules.length > 1 && facets.size === 1 ? "OR" : "AND", rules, hideDone };
}

/** The persistable shape for View.config.filters (rule ids stripped). */
export function serializeFilters(f: BoardFilters): Record<string, unknown> {
  return {
    search: f.search,
    connector: f.connector,
    rules: f.rules.map(({ field, operator, value }) => ({ field, operator, value })),
    hideDone: f.hideDone,
  };
}

export function parseSavedFilters(raw: unknown): SavedFilter[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedFilter[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const o = entry as Record<string, unknown>;
    if (typeof o.name !== "string" || !o.name.trim()) continue;
    const rules: SavedFilterRule[] = [];
    for (const ruleRaw of Array.isArray(o.rules) ? o.rules : []) {
      if (!ruleRaw || typeof ruleRaw !== "object") continue;
      const ro = ruleRaw as Record<string, unknown>;
      if (typeof ro.field !== "string" || !ro.field) continue;
      rules.push({ field: ro.field, operator: isOperator(ro.operator) ? ro.operator : "is", value: typeof ro.value === "string" ? ro.value : "" });
    }
    out.push({ name: o.name, connector: o.connector === "OR" ? "OR" : "AND", rules });
  }
  return out;
}

/** Whether two filters say the same thing (rule ids aside). */
export function sameFilters(a: BoardFilters, b: BoardFilters): boolean {
  return JSON.stringify(serializeFilters(a)) === JSON.stringify(serializeFilters(b));
}

/**
 * Whether two filters show the same tasks. A rule with no value yet filters
 * nothing, and AND or OR with fewer than two rules that do changes nothing,
 * so neither makes a filter "differ" from the view's (the toolbar's "Only
 * you" would otherwise show over a filter that hides no task).
 */
export function sameEffectiveFilters(a: BoardFilters, b: BoardFilters): boolean {
  const norm = (f: BoardFilters) => {
    const rules = f.rules.filter(ruleActive).map(({ field, operator, value }) => ({ field, operator, value }));
    return JSON.stringify({ search: f.search.trim(), hideDone: f.hideDone, connector: rules.length > 1 ? f.connector : "AND", rules });
  };
  return norm(a) === norm(b);
}

export function activeRuleCount(f: BoardFilters): number {
  return f.rules.filter(ruleActive).length;
}

export function filtersActive(f: BoardFilters): boolean {
  return !!(f.search.trim() || activeRuleCount(f) || f.hideDone);
}

// ── Matching ───────────────────────────────────────────────────────
//
// matchesRule, rowAssigneeIds and ruleActive live in
// src/lib/work/filter-rules.ts and are re-exported at the top of this file.

/**
 * Apply filters to the flat item list. Rules combine with the connector
 * (AND/OR); search + hideDone always AND on top. Ancestors of surviving
 * subtasks are kept so the table can render the parent chain.
 *
 * `opts.statusOf` (Phase 5b) is how a List reads the status of a row shown in
 * it through a link: that row's stored status is a value of its HOME set, so
 * a Status rule compares the status it has in THIS List (list-link-rows.ts
 * boardStatusFor), and "Hide closed" reads the home status's own group. With
 * no `opts`, every row is read exactly as before.
 */
export function applyFilters(
  items: BoardItemRow[],
  f: BoardFilters,
  statuses: StatusOption[],
  opts?: { statusOf?: (row: BoardItemRow) => string | null },
): BoardItemRow[] {
  if (!filtersActive(f)) return items;
  const q = f.search.trim().toLowerCase();
  const rules = f.rules.filter(ruleActive);
  const statusOf = opts?.statusOf;

  const isDone = (it: BoardItemRow): boolean => {
    const home = it.listLink?.homeStatus;
    if (home) return home.group !== "ACTIVE";
    return isDoneStatus(statuses, statusOf ? statusOf(it) : it.status);
  };
  const ruleMatches = (it: BoardItemRow, r: FilterRule): boolean =>
    statusOf && r.field === "status" ? matchesRule({ ...it, status: statusOf(it) }, r) : matchesRule(it, r);

  const matches = (it: BoardItemRow): boolean => {
    if (f.hideDone && isDone(it)) return false;
    if (rules.length) {
      const ok = f.connector === "OR" ? rules.some((r) => ruleMatches(it, r)) : rules.every((r) => ruleMatches(it, r));
      if (!ok) return false;
    }
    if (q) {
      const people = (it.assignees?.length ? it.assignees : it.owner ? [it.owner] : [])
        .map((p) => `${p.firstName ?? ""} ${p.lastName ?? ""}`)
        .join(" ")
        .toLowerCase();
      const tagNames = (it.tags ?? []).map((t) => t.name.toLowerCase()).join(" ");
      const desc = typeof it.metadata?.description === "string" ? (it.metadata.description as string).toLowerCase() : "";
      const hay = `${it.title.toLowerCase()} ${people} ${tagNames} ${desc}`;
      if (!hay.includes(q)) return false;
    }
    return true;
  };

  const byId = new Map(items.map((it) => [it.id, it] as const));
  const keep = new Set<string>();
  for (const it of items) {
    if (!matches(it)) continue;
    keep.add(it.id);
    // Walk up so a matching subtask doesn't get orphaned.
    let parentId = it.parentItemId ?? null;
    while (parentId && !keep.has(parentId)) {
      keep.add(parentId);
      parentId = byId.get(parentId)?.parentItemId ?? null;
    }
  }
  return items.filter((it) => keep.has(it.id));
}

/** Whether these filters keep this one task off the view. */
export function hiddenByFilters(
  item: BoardItemRow,
  f: BoardFilters,
  statuses: StatusOption[],
  opts?: { statusOf?: (row: BoardItemRow) => string | null },
): boolean {
  return filtersActive(f) && applyFilters([item], f, statuses, opts).length === 0;
}

// ── FilterMenu — the toolbar chip + ClickUp-style rule panel ───────

const selectCls = "h-7 rounded-md border border-zinc-200 bg-white text-sm px-1.5 focus:outline-none focus:border-zinc-400";

interface FilterMenuProps {
  filters: BoardFilters;
  onChange: (next: BoardFilters) => void;
  /** The board's own status set — drives the Status value dropdown. */
  statuses: StatusOption[];
  /** Board rows — tag value options come from tags actually in use. */
  items: BoardItemRow[];
  /** Custom fields (Board.schema.fields) — each is filterable as text. */
  customFields?: FieldDef[];
  /** Scopes the Assignee value dropdown to the people on this list. */
  boardId?: string | null;
  savedFilters?: SavedFilter[];
  /** Absent → the Saved section is hidden (no view to persist into). */
  onSavedFiltersChange?: (next: SavedFilter[]) => void;
  /**
   * A shared view's filter is the view's; what this person picks is theirs
   * (src/lib/work/personal-filters.ts). Present on such a view, and then the
   * panel says when theirs differs, with the way to share it or go back.
   */
  personal?: {
    onlyYou: boolean;
    canSave: boolean;
    onSave: () => void;
    onReset: () => void;
    /** Reset and Save for everyone beside the chip too (a toolbar with room). */
    inlineActions?: boolean;
  };
}

export function FilterMenu({ filters, onChange, statuses, items, customFields = [], boardId, savedFilters = [], onSavedFiltersChange, personal }: FilterMenuProps) {
  const [open, setOpen] = useState(false);
  const [saveName, setSaveName] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    // Panel is portaled to body (MorePortal) so check both the trigger
    // wrapper and the portaled panel before treating a click as outside.
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || panelRef.current?.contains(t)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  // Candidates for the Assignee value dropdown — the same source the
  // AssigneePicker uses, so the filter offers exactly the people who can
  // hold a task on this list. Without a board in scope it falls back to
  // /api/users, which is what this always called.
  const [members, setMembers] = useState<PersonRef[] | null>(null);
  useEffect(() => {
    if (!open || members !== null) return;
    let active = true;
    const url = boardId
      ? `/api/boards/${encodeURIComponent(boardId)}/assignable?limit=200`
      : `/api/users?${new URLSearchParams({ scope: "all", limit: "200" })}`;
    fetch(url, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { data: [] }))
      .then((d) => { if (active) setMembers(Array.isArray(d?.data) ? (d.data as PersonRef[]) : []); })
      .catch(() => { if (active) setMembers([]); });
    return () => { active = false; };
  }, [open, members, boardId]);

  const tags = useMemo(() => {
    const map = new Map<string, ItemTag>();
    for (const it of items) for (const t of it.tags ?? []) map.set(t.id, t);
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [items]);

  const { list: itemTypes } = useItemTypes();

  const fieldOptions = useMemo(() => [
    { key: "status", label: "Status" },
    { key: "assignee", label: "Assignee" },
    { key: "priority", label: "Priority" },
    { key: "due", label: "Due date" },
    { key: "tags", label: "Tags" },
    { key: "title", label: "Title" },
    ...(itemTypes.length > 0 ? [{ key: "type", label: "Task Type" }] : []),
    // A field keyed like a built-in ("status" on an older List) is offered as
    // "field:status", so its rule reads the field and never the built-in.
    ...customFields.map((f) => ({ key: ruleFieldIdOf(f.key), label: f.label })),
  ], [itemTypes.length, customFields]);

  const update = (id: string, patch: Partial<FilterRule>) =>
    onChange({ ...filters, rules: filters.rules.map((r) => (r.id === id ? { ...r, ...patch } : r)) });

  const setField = (rule: FilterRule, field: string) => {
    const ops = operatorsFor(field);
    update(rule.id, { field, operator: ops.includes(rule.operator) ? rule.operator : ops[0], value: "" });
  };

  const count = activeRuleCount(filters) + (filters.hideDone ? 1 : 0);
  const active = count > 0;

  const saveCurrent = () => {
    const name = saveName.trim();
    if (!name || !onSavedFiltersChange) return;
    const entry: SavedFilter = {
      name,
      connector: filters.connector,
      rules: filters.rules.filter(ruleActive).map(({ field, operator, value }) => ({ field, operator, value })),
    };
    // Same name (case-insensitive) → replace in place.
    onSavedFiltersChange([...savedFilters.filter((s) => s.name.toLowerCase() !== name.toLowerCase()), entry]);
    setSaveName("");
  };

  const applySaved = (s: SavedFilter) => {
    onChange({ ...filters, connector: s.connector, rules: s.rules.map((r) => mkRule(r.field, r.operator, r.value)) });
  };

  // A shared view's filter that is this person's alone says so on the chip,
  // not only inside the panel. Team report 2026-12-02: tabs named for one
  // person ("Shahood's Tasks") showed everyone's tasks, because the filter set
  // on them stayed with the person who set it, and the only place that said
  // so, with the button to share it, was in the closed panel. The chip reads
  // "Only you" wherever it sits. Where the toolbar has room (a Board's wraps)
  // Reset and Save for everyone sit beside it; the Table's toolbar is one full
  // row already, so there they stay in the panel, which says it all too.
  const onlyYou = Boolean(personal?.onlyYou);
  const ownActions = personal?.onlyYou && personal.inlineActions && !open ? (
    <div className="flex items-center gap-0.5 text-xs">
      <button
        type="button"
        onClick={personal.onReset}
        title="Use the filter saved on this view"
        className="h-7 px-1.5 rounded-md text-ink-2 hover:text-ink hover:bg-hover"
      >
        Reset
      </button>
      {personal.canSave ? (
        <button
          type="button"
          onClick={personal.onSave}
          title="Everyone who opens this view starts from this filter"
          className="h-7 px-2 rounded-md font-medium text-[var(--os-brand-ink)] hover:bg-[color-mix(in_srgb,var(--os-brand)_12%,transparent)]"
        >
          Save for everyone
        </button>
      ) : null}
    </div>
  ) : null;

  return (
    <div className="relative flex items-center gap-1" ref={ref}>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={onlyYou ? "Only you see this filter. Open it to save it for everyone or go back to the view's." : "Filter"}
        aria-label={onlyYou ? "Filter, only you see it" : "Filter"}
        aria-expanded={open}
        className={`inline-flex items-center gap-1 h-7 px-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
          active
            ? "text-[var(--os-brand-ink)] bg-[color-mix(in_srgb,var(--os-brand)_12%,transparent)] dark:bg-[color-mix(in_srgb,var(--os-brand)_28%,#1B1F26)]"
            : "text-zinc-500 hover:text-zinc-900 hover:bg-zinc-100"
        }`}
      >
        <ListFilter className="w-4 h-4" />
        {active ? <span className="tabular-nums">{count} Filter{count === 1 ? "" : "s"}</span> : null}
        {onlyYou ? <span className="whitespace-nowrap font-normal">{active ? "· " : ""}Only you</span> : null}
      </button>
      {ownActions}

      {/* Portaled so it escapes the view canvas' overflow clipping and
          clamps to the viewport (was: absolute right-0, clipped left). */}
      <MorePortal anchorRef={anchorRef} panelRef={panelRef} width={480} open={open} placement="below">
        <div className="rounded-lg border border-zinc-200 bg-white shadow-xl p-2.5">
          <div className="text-xs font-semibold uppercase tracking-wide text-zinc-400 mb-2">Filters</div>
          {filters.rules.length === 0 ? (
            <p className="text-sm text-zinc-500 px-0.5 pb-2">No filters. Add one to narrow the list.</p>
          ) : null}

          <div className="space-y-1.5">
            {filters.rules.map((rule, i) => {
              const ops = operatorsFor(rule.field);
              const needsValue = rule.operator !== "isSet" && rule.operator !== "isNotSet";
              return (
                <div key={rule.id} className="flex items-center gap-1.5">
                  <div className="w-[52px] shrink-0">
                    {i === 0 ? (
                      <span className="text-xs text-zinc-400 pl-0.5">Where</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onChange({ ...filters, connector: filters.connector === "AND" ? "OR" : "AND" })}
                        title="Toggle AND / OR"
                        className="h-7 w-full rounded-md border border-zinc-200 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
                      >
                        {filters.connector}
                      </button>
                    )}
                  </div>

                  <select value={rule.field} onChange={(e) => setField(rule, e.target.value)} className={`${selectCls} w-[110px] shrink-0`} aria-label="Filter field">
                    {fieldOptions.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
                  </select>

                  <select value={rule.operator} onChange={(e) => update(rule.id, { operator: e.target.value as FilterOperator })} className={`${selectCls} w-[92px] shrink-0`} aria-label="Filter operator">
                    {ops.map((o) => <option key={o} value={o}>{OPERATOR_LABEL[o]}</option>)}
                  </select>

                  {needsValue ? (
                    rule.field === "status" ? (
                      <select value={rule.value} onChange={(e) => update(rule.id, { value: e.target.value })} className={`${selectCls} flex-1 min-w-0`} aria-label="Filter value">
                        <option value="">Select…</option>
                        {statuses.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                      </select>
                    ) : rule.field === "assignee" ? (
                      <select value={rule.value} onChange={(e) => update(rule.id, { value: e.target.value })} className={`${selectCls} flex-1 min-w-0`} aria-label="Filter value">
                        {/* Not "Loading...": a <select> cannot hold a skeleton, so the
                            empty option says what it IS, an empty option, and
                            the list fills in when the people arrive. */}
                        <option value="">Select…</option>
                        {(members ?? []).map((p) => (
                          <option key={p.id} value={p.id}>{`${p.firstName ?? ""} ${p.lastName ?? ""}`.trim() || p.email || "Unknown"}</option>
                        ))}
                      </select>
                    ) : rule.field === "priority" ? (
                      <select value={rule.value} onChange={(e) => update(rule.id, { value: e.target.value })} className={`${selectCls} flex-1 min-w-0`} aria-label="Filter value">
                        <option value="">Select…</option>
                        {PRIORITY_OPTIONS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
                      </select>
                    ) : rule.field === "tags" ? (
                      <select value={rule.value} onChange={(e) => update(rule.id, { value: e.target.value })} className={`${selectCls} flex-1 min-w-0`} aria-label="Filter value">
                        <option value="">{tags.length ? "Select…" : "No tags on this board"}</option>
                        {tags.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                      </select>
                    ) : rule.field === "type" ? (
                      <select value={rule.value} onChange={(e) => update(rule.id, { value: e.target.value })} className={`${selectCls} flex-1 min-w-0`} aria-label="Filter value">
                        <option value="">Select…</option>
                        {itemTypes.map((t) => <option key={t.id} value={t.id}>{t.singular}</option>)}
                      </select>
                    ) : rule.field === "due" ? (
                      <input type="date" value={rule.value} onChange={(e) => update(rule.id, { value: e.target.value })} className={`${selectCls} flex-1 min-w-0`} aria-label="Filter value" />
                    ) : (
                      <input value={rule.value} onChange={(e) => update(rule.id, { value: e.target.value })} placeholder="Value" className={`${selectCls} flex-1 min-w-0`} aria-label="Filter value" />
                    )
                  ) : <div className="flex-1" />}

                  <button
                    type="button"
                    onClick={() => onChange({ ...filters, rules: filters.rules.filter((r) => r.id !== rule.id) })}
                    className="shrink-0 inline-flex items-center justify-center w-6 h-6 rounded text-zinc-400 hover:text-red-500 hover:bg-red-500/10"
                    aria-label="Remove filter"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-between mt-2">
            <button
              type="button"
              onClick={() => onChange({ ...filters, rules: [...filters.rules, mkRule("status", "is", "")] })}
              className="inline-flex items-center gap-1.5 text-sm text-zinc-600 hover:text-zinc-900"
            >
              <Plus className="w-3.5 h-3.5" /> Add filter
            </button>
            {filters.rules.length > 0 ? (
              <button type="button" onClick={() => onChange({ ...filters, rules: [] })} className="text-sm text-zinc-500 hover:text-zinc-800">
                Clear all
              </button>
            ) : null}
          </div>

          <div className="flex items-center justify-between mt-2.5 pt-2 border-t border-zinc-100">
            <span className="text-sm text-zinc-600">Hide closed tasks</span>
            <Switch checked={filters.hideDone} onChange={(v) => onChange({ ...filters, hideDone: v })} />
          </div>

          {personal?.onlyYou ? (
            <div className="flex items-center gap-2 mt-2.5 pt-2 border-t border-zinc-100">
              <span className="min-w-0 flex-1 text-sm text-zinc-500">Only you see this filter.</span>
              <button type="button" onClick={personal.onReset} title="Use the filter saved on this view" className="text-sm text-zinc-500 hover:text-zinc-800">
                Reset
              </button>
              {personal.canSave ? (
                <button
                  type="button"
                  onClick={personal.onSave}
                  className="h-7 px-2.5 rounded-md text-sm font-medium bg-[var(--os-brand)] hover:bg-[var(--os-brand-deep)] text-white"
                >
                  Save for everyone
                </button>
              ) : null}
            </div>
          ) : null}

          {onSavedFiltersChange ? (
            <div className="mt-2.5 pt-2 border-t border-zinc-100">
              <div className="text-xs font-semibold uppercase tracking-wide text-zinc-400 mb-1">Saved filters</div>
              {savedFilters.length === 0 ? (
                <p className="text-sm text-zinc-500 px-0.5 pb-1">No saved filters yet.</p>
              ) : (
                savedFilters.map((s) => (
                  <div key={s.name} className="group flex items-center gap-1 h-7 px-1 rounded-md hover:bg-zinc-50">
                    <button type="button" onClick={() => applySaved(s)} className="flex-1 min-w-0 text-left text-base text-zinc-700 hover:text-zinc-900 truncate" title={`Apply "${s.name}"`}>
                      {s.name}
                      <span className="ml-1.5 text-xs text-zinc-400 tabular-nums">{s.rules.length} rule{s.rules.length === 1 ? "" : "s"}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onSavedFiltersChange(savedFilters.filter((x) => x.name !== s.name))}
                      className="shrink-0 inline-flex items-center justify-center w-6 h-6 rounded text-zinc-400 opacity-0 group-hover:opacity-100 hover:text-red-500 hover:bg-red-500/10"
                      aria-label={`Delete saved filter ${s.name}`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))
              )}
              <div className="flex items-center gap-1.5 mt-1.5">
                <input
                  value={saveName}
                  onChange={(e) => setSaveName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") saveCurrent(); }}
                  placeholder="Save current filter as…"
                  className={`${selectCls} flex-1 min-w-0`}
                  aria-label="Saved filter name"
                />
                <button
                  type="button"
                  onClick={saveCurrent}
                  disabled={!saveName.trim() || activeRuleCount(filters) === 0}
                  className="h-7 px-2.5 rounded-md text-sm font-medium bg-[var(--os-brand)] hover:bg-[var(--os-brand-deep)] text-white disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  Save
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </MorePortal>
    </div>
  );
}
