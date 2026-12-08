// Preferences — per-user shell state (sidebar, home, theme, density)
// with org-level defaults and locked-keys overrides (Decision D5).
//
// Merge order, top-down:
//   1. Hardcoded fallback (DEFAULT_*) — what a brand-new org/user sees.
//   2. OrgPreference.{sidebarDefault,homeDefault,themeDefault,densityDefault}
//   3. UserPreference.{sidebar,home,theme,density}
//   4. Re-stamp any dot-path listed in OrgPreference.lockedKeys with
//      the org's value (admin can freeze keys against user override).

import { prisma } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma";
import { getActiveModuleAppKeys } from "@/lib/entitlements";
import { deepMergePatch } from "@/lib/preferences-schema";
// Type-only on purpose: rail-apps.ts imports the client apps-catalog at
// runtime, and this module is server code — a value import would drag the
// whole client component graph into every API route bundle.
import type { OrgAppsConfig } from "@/lib/rail-apps";

// ── Shapes ─────────────────────────────────────────────────────────

export interface SidebarPref {
  pinned: string[];           // nav keys pinned to top (e.g. "home", "inbox")
  hidden: string[];           // nav keys explicitly hidden
  order: string[];            // user's chosen order for navigable items
  iconsOnly: boolean;         // collapsed (icons only) vs labeled
  sectionsOrder: string[];    // order of sidebar sections ("favorites", "spaces", ...)
  // Settings spec 9.2: personal sidebar state moving out of localStorage.
  width?: number;
  collapsed?: boolean;
  quickTools?: string[];
  collapsedSections?: string[];
  hiddenSections?: string[];
  /** Open Space and Folder rows in the Spaces tree (was a module-level Map). */
  expanded?: string[];
  /** Spaces this viewer hid from their own tree; still reachable from /spaces. */
  hiddenSpaceIds?: string[];
  /** Expanded rows of the Docs hub's DOCS tree (was localStorage). */
  docsTreeOpen?: string[];
  /** Expanded drive folders under the Docs hub's Files row. */
  docsFoldersOpen?: string[];
  /** Whether the Docs hub's Files row itself is expanded. Default: closed. */
  docsFilesOpen?: boolean;
  // 2026-08-22 ACCESS system — the org rail config (which apps the rail
  // shows, in what order, with what tier floors). Meaningful on the ORG
  // row (OrgPreference.sidebarDefault) ONLY; a copy on a user row is
  // ignored — getEffectivePreferences stamps the org value over it.
  // Stored raw: consumers run rail-apps' tolerant parseOrgAppsConfig.
  apps?: OrgAppsConfig;
}

export interface HomePref {
  /**
   * Which OPTIONAL rows and sections the Work sidebar shows
   * (settings-architecture 4.2 assigns this key to "the Work sidebar and the
   * Space overview"). Read through `readSidebarCards` in src/lib/home-prefs.ts,
   * which also maps the old CustomizePanel card keys once. Home's six widgets
   * deliberately use a DIFFERENT key, `home.work.surface.home.viewOptions
   * .widgets`, so one array can never mean two things.
   */
  cards: string[];
  order: string[];            // display order
  // Phase 78 — favorite (starred) board ids. Surfaced in the board
  // page header star toggle + sidebar Favorites section.
  favoriteBoardIds?: string[];
  // Phase 80 — favorite (starred) Space ids. Same shape.
  favoriteSpaceIds?: string[];
  // Top-pinned favorites of ANY kind (space/folder/board/table/doc/whiteboard),
  // rendered as chips in the topbar strip (ClickUp "Favorite → Top"). The
  // sidebar-favorites lists above cover the "Favorite → Sidebar" destination.
  topPins?: { kind: string; id: string }[];
  // Phase 15+ — favorite (starred) Doc/note ids. Surfaced in the Notes
  // sidebar Favorites section and as the filled star on /docs/[id].
  favoriteDocIds?: string[];
  // Phase 83 — favorite (starred) Folder ids.
  favoriteFolderIds?: string[];
  // Phase 84 — favorite (starred) Table ids.
  favoriteTableIds?: string[];
  // Phase 5 (Data): favorite (starred) Form ids, the Tables hub FAVORITES rows.
  favoriteFormIds?: string[];
  // Phase 89 — favorite (starred) Whiteboard + File ids.
  favoriteWhiteboardIds?: string[];
  favoriteFileIds?: string[];
  // My Tasks card layout — react-grid-layout per-breakpoint shape.
  // { lg: [{ i, x, y, w, h }], md: [...], sm: [...] }
  taskCardLayout?: Record<string, Array<{ i: string; x: number; y: number; w: number; h: number }>>;
  // Hidden card keys on My Tasks (Manage cards menu)
  taskCardsHidden?: string[];
  // Space Overview tab — same shape, separate key.
  overviewCardLayout?: Record<string, Array<{ i: string; x: number; y: number; w: number; h: number }>>;
  overviewCardsHidden?: string[];
  // Notification settings (/account/notifications). Lives inside the home
  // JSON column on purpose — UserPreference has fixed columns and this
  // avoids a schema migration. Missing key = all defaults (true).
  // Enforced server-side by src/lib/notify-prefs.ts.
  notifications?: {
    inbox?: Record<string, boolean>;
    email?: Record<string, boolean>; // includes the "master" switch key
    /** Inbox display prefs (was a stripped top-level `inbox` key; settings spec 7.3). */
    inboxView?: {
      showAll?: boolean;
      groupByDate?: boolean;
      sortNewest?: boolean;
      /** Days after a row was cleared that the cron deletes it; null = never. */
      deleteClearedDays?: number | null;
      /** Legacy (the old "Auto-clear read" words): accepted, never acted on. */
      autoClearDays?: number | null;
      defaultTab?: "primary" | "other" | "mentions";
      /** Legacy, accepted and ignored: two modes that rendered one list. */
      mode?: "fullscreen" | "inline";
    };
    mutedUntil?: string | null;
    quietHours?: { start?: string; end?: string; days?: number[]; enabled?: boolean };
    muted?: string[];
    desktop?: boolean;
    /** "Ring for incoming calls" (spec-talk section 4 step 10). A SIBLING
     *  of `desktop`, not a child: `desktop` stays the plain boolean
     *  settings-architecture 4.3 defines. */
    desktopRingCalls?: boolean;
    reminderEmail?: boolean;
    /** The reminder panel's "Also email me" switch, remembered. */
    reminderEmailDefault?: boolean;
  };
  /** The key My Tasks writes (settings spec 9.3 widening; same shape as taskCardLayout). */
  taskCardLayoutV3?: Record<string, Array<{ i: string; x: number; y: number; w: number; h: number }>>;
  locale?: { language?: string; timezone?: string; weekStart?: number; dateFormat?: string; timeFormat?: "12h" | "24h" };
  ui?: {
    reducedMotion?: boolean;
    showUpcoming?: boolean;
    dismissed?: string[];
    contrast?: "normal" | "high";
    /** The SOP page's Details strip, collapsed or not (spec-process section 2). */
    sopDetailsCollapsed?: boolean;
    /** The Policies and Contracts lists' view-type switcher (spec-process section 2). */
    policiesViewType?: "list" | "cards";
    contractsViewType?: "list" | "cards";
  };
  // Docs hub per-surface display options (spec-docs-knowledge section 4,
  // change request G22a). READ PER FIELD, never by spreading the namespace:
  // getEffectivePreferences merges `home` with a deep merge, but a reader that
  // assumes a whole object is present will still break on an old row that has
  // only one of its keys. DOCS_SURFACE_DEFAULTS below is the one reader.
  docs?: { columns?: Record<string, boolean>; outline?: boolean };
  canvas?: { viewType?: "grid" | "list"; columns?: Record<string, boolean> };
  files?: { viewType?: "grid" | "list"; columns?: Record<string, boolean> };
  notetaker?: { lastListId?: string | null };
  /** The SOP library's Display options (spec-process section 2 `/sops`). */
  sops?: { columns?: Record<string, boolean> };
  /** The /tables list's Display columns and the sheet's View checks (spec-tables-forms section 2). */
  tables?: { columns?: Record<string, boolean>; gridlines?: boolean; formulaBar?: boolean };
  /** The /forms list's Display columns and the builder's Display options. */
  forms?: { columns?: Record<string, boolean>; showHelpText?: boolean; showFieldNumbers?: boolean };
  // Planner hub per-surface display options (spec-planner section 2, Phase 4).
  // READ PER FIELD through src/lib/planner-prefs.ts, never by spreading:
  // getEffectivePreferences merges `home` with a shallow spread, so a stored
  // namespace carrying one key replaces the whole object.
  planner?: {
    view?: "week" | "month" | "people";
    sources?: string[];
    showWeekends?: boolean;
    showDeclined?: boolean;
    showReminders?: boolean;
    highlightWorkHours?: boolean;
    showUnscheduled?: boolean;
  };
  timesheets?: { showNotes?: boolean; showSource?: boolean };
  work?: {
    savedFilters?: unknown[];
    pinnedViews?: string[];
    /** Keyed by view id or by one of preferences-schema's RESERVED_SURFACE_KEYS. */
    surface?: Record<string, unknown>;
    /** One viewer's sort/group/columns over a SHARED saved view, by view id. */
    viewOverrides?: Record<string, unknown>;
    /** Task-detail visible field keys, by List id (spec-task-detail section 2). */
    itemFields?: Record<string, string[]>;
    /** Task drawer width in px, 480..720. */
    drawerWidth?: number;
  };
  // Recently-viewed Docs (Docs hub "Recent" tab + "Date viewed" column).
  // MRU-ordered, ISO timestamps, capped at 20. Written by
  // /api/me/recent-docs on every successful doc load.
  recentDocViews?: { id: string; at: string }[];
}

export interface ThemePref {
  appearance: "LIGHT" | "DARK" | "AUTO";
  accent: string;             // one of the brand accents: "mint" | "purple" | ...
  /** Navy (default) or Light chrome (spec-shell 1.9); absent = navy. */
  chrome?: "navy" | "light";
}

/** Data-row density (design-system 3.2): comfortable 44 / cozy 36 / compact 32. */
export type DensityPref = "compact" | "cozy" | "comfortable";

export interface EffectivePreferences {
  sidebar: SidebarPref;
  home: HomePref;
  theme: ThemePref;
  density: DensityPref;
  lockedKeys: string[];       // pass-through for UI to disable controls
  /** Premium modules the org has ACTIVE, by rail app key (see lib/modules.ts).
   *  The client rail hides a module app whose key is absent here. */
  modules: { activeAppKeys: string[] };
}

// ── Defaults ───────────────────────────────────────────────────────

export const DEFAULT_SIDEBAR: SidebarPref = {
  pinned: [
    "home", "planner", "ai", "teams", "docs",
    "library", "forms", "clips", "goals", "timesheets",
  ],
  hidden: [],
  order: [
    "home", "spaces", "planner", "ai", "teams", "docs",
    "whiteboards", "forms", "clips", "goals", "timesheets",
  ],
  iconsOnly: false,
  sectionsOrder: ["favorites", "spaces"],
};

export const DEFAULT_HOME: HomePref = {
  cards: ["recent", "docs", "bookmarks", "folders", "lists"],
  order: ["recent", "docs", "bookmarks", "folders", "lists"],
};

export const DEFAULT_THEME: ThemePref = {
  appearance: "LIGHT",
  // "workwrk" = the brand blue #0073EA (the base --os-brand tokens, no CSS
  // override). The old default was "purple", which painted every
  // var(--os-brand) surface #7C3AED for anyone who never opened the theme
  // picker — clashing with the design system and the hardcoded-blue chrome.
  accent: "workwrk",
};

// Comfortable 44 is the shipped default (design-system 0.3 row 1, 3.2);
// stored "cozy" and "compact" rows keep their meaning (36 / 32).
export const DEFAULT_DENSITY: DensityPref = "comfortable";

/** The Json column boundary: the typed pref shapes are plain JSON by construction. */
function asJson(v: unknown): Prisma.InputJsonValue | undefined {
  return v === undefined || v === null ? undefined : (v as Prisma.InputJsonValue);
}

// ── Locked-keys dot-path helpers ──────────────────────────────────
//
// The API accepts only the lockable keys (partitionLockedKeys), but a path is
// still a stored string: one naming __proto__, constructor or prototype would
// walk off the preferences into Object.prototype, so neither helper follows it.

const UNSAFE_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const safePath = (path: string[]) => path.length > 0 && !path.some((seg) => UNSAFE_SEGMENTS.has(seg));

function getAt(obj: unknown, path: string[]): unknown {
  if (!safePath(path)) return undefined;
  let cur: unknown = obj;
  for (const seg of path) {
    if (cur && typeof cur === "object" && seg in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

function setAt(obj: Record<string, unknown>, path: string[], value: unknown): void {
  if (!safePath(path)) return;
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i];
    if (!cur[seg] || typeof cur[seg] !== "object") cur[seg] = {};
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[path[path.length - 1]] = value;
}

// ── Resolvers ──────────────────────────────────────────────────────

interface RawPrefs {
  orgSidebar: SidebarPref | null;
  orgHome: HomePref | null;
  orgTheme: ThemePref | null;
  orgDensity: DensityPref | null;
  lockedKeys: string[];
  userSidebar: SidebarPref | null;
  userHome: HomePref | null;
  userTheme: ThemePref | null;
  userDensity: DensityPref | null;
  /** The org's Locale & work week defaults, from Organization.settings. */
  orgLocale: NonNullable<HomePref["locale"]>;
}

/**
 * The org half of the locale chain (settings-architecture 9.3: defaults, then
 * org, then the person). Only keys the org actually stored, so a key the
 * Locale page never wrote falls through to the product default. The time
 * zone is deliberately NOT layered in: a person who never picked one keeps
 * their device's zone rather than headquarters' (the crons and digests read
 * the org zone on the server). Pure; tested.
 */
export function orgLocaleDefaults(settings: unknown): NonNullable<HomePref["locale"]> {
  const s = settings && typeof settings === "object" && !Array.isArray(settings) ? (settings as Record<string, unknown>) : {};
  const l = s.locale && typeof s.locale === "object" && !Array.isArray(s.locale) ? (s.locale as Record<string, unknown>) : {};
  const out: NonNullable<HomePref["locale"]> = {};
  if (typeof s.language === "string" && s.language) out.language = s.language;
  if (l.weekStart === "MON") out.weekStart = 1;
  else if (l.weekStart === "SUN") out.weekStart = 0;
  if (l.dateFormat === "DMY" || l.dateFormat === "MDY" || l.dateFormat === "YMD") out.dateFormat = l.dateFormat;
  if (l.timeFormat === "12h" || l.timeFormat === "24h") out.timeFormat = l.timeFormat;
  return out;
}

async function loadRaw(userId: string, organizationId: string): Promise<RawPrefs> {
  const [orgRow, userRow, org] = await Promise.all([
    prisma.orgPreference.findUnique({ where: { organizationId } }),
    prisma.userPreference.findUnique({ where: { userId } }),
    prisma.organization.findUnique({ where: { id: organizationId }, select: { settings: true } }),
  ]);

  return {
    orgSidebar: (orgRow?.sidebarDefault as SidebarPref | null) ?? null,
    orgHome: (orgRow?.homeDefault as HomePref | null) ?? null,
    orgTheme: (orgRow?.themeDefault as ThemePref | null) ?? null,
    orgDensity: (orgRow?.densityDefault as DensityPref | null) ?? null,
    lockedKeys: orgRow?.lockedKeys ?? [],
    userSidebar: (userRow?.sidebar as SidebarPref | null) ?? null,
    userHome: (userRow?.home as HomePref | null) ?? null,
    userTheme: (userRow?.theme as ThemePref | null) ?? null,
    userDensity: (userRow?.density as DensityPref | null) ?? null,
    orgLocale: orgLocaleDefaults(org?.settings),
  };
}

/**
 * Resolve the effective preferences for a user. Applies the merge order:
 * defaults → org → user → locked-keys re-stamp from org values.
 */
export async function getEffectivePreferences(userId: string, organizationId: string): Promise<EffectivePreferences> {
  // Entitlement resolves CONCURRENTLY with the preference rows so the module
  // gate adds no serial latency to the rail's per-load /api/preferences call.
  const [raw, activeAppKeys] = await Promise.all([
    loadRaw(userId, organizationId),
    getActiveModuleAppKeys(organizationId),
  ]);

  const merged: EffectivePreferences = {
    sidebar: { ...DEFAULT_SIDEBAR, ...(raw.orgSidebar ?? {}), ...(raw.userSidebar ?? {}) },
    home: { ...DEFAULT_HOME, ...(raw.orgHome ?? {}), ...(raw.userHome ?? {}) },
    theme: { ...DEFAULT_THEME, ...(raw.orgTheme ?? {}), ...(raw.userTheme ?? {}) },
    density: raw.userDensity ?? raw.orgDensity ?? DEFAULT_DENSITY,
    lockedKeys: raw.lockedKeys,
    // Premium module entitlement is ORG-LEVEL (ProductInstallation), never a
    // user preference — resolved (above, concurrently) so the rail hides a
    // disabled module.
    modules: { activeAppKeys },
  };

  // home.locale merges key by key: the org's Locale & work week defaults,
  // then any org home default, then the person's own choices.
  const localeLayers = { ...raw.orgLocale, ...(raw.orgHome?.locale ?? {}), ...(raw.userHome?.locale ?? {}) };
  if (Object.keys(localeLayers).length > 0) merged.home.locale = localeLayers;

  // sidebar.apps (the ACCESS-system rail config) is ORG-LEVEL ONLY: the
  // Super Admin decides which apps every rail shows. Re-stamp it from the
  // org row so a user-row copy (the spread above would have let one
  // through) can never override it. The lockedKeys machinery is NOT used
  // for this in v1 — locking exists to freeze keys users could otherwise
  // set, and users have no write path to sidebar.apps at all (the
  // /api/preferences PATCH schema strips it).
  if (raw.orgSidebar?.apps !== undefined) {
    merged.sidebar.apps = raw.orgSidebar.apps;
  } else {
    delete merged.sidebar.apps;
  }
  // NOTE: sidebar.pinned is legacy (personal pinning is removed) but stays
  // emitted so stale clients keep working mid-deploy.

  // Re-stamp locked keys with org defaults so user can't override.
  // Dot path examples: "sidebar.iconsOnly", "theme.accent", "density".
  for (const key of raw.lockedKeys) {
    const path = key.split(".");
    const orgValue = getAt(
      {
        sidebar: { ...DEFAULT_SIDEBAR, ...(raw.orgSidebar ?? {}) },
        home: { ...DEFAULT_HOME, ...(raw.orgHome ?? {}) },
        theme: { ...DEFAULT_THEME, ...(raw.orgTheme ?? {}) },
        density: raw.orgDensity ?? DEFAULT_DENSITY,
      },
      path,
    );
    if (orgValue !== undefined) {
      setAt(merged as unknown as Record<string, unknown>, path, orgValue);
    }
  }

  return merged;
}

/** Direct read — what's stored on the row, not the merged result. */
export async function getUserPreferenceRow(userId: string) {
  return prisma.userPreference.findUnique({ where: { userId } });
}

export async function getOrgPreferenceRow(organizationId: string) {
  return prisma.orgPreference.findUnique({ where: { organizationId } });
}

export interface UpdateUserPreferenceInput {
  sidebar?: Partial<SidebarPref>;
  home?: Partial<HomePref>;
  theme?: Partial<ThemePref>;
  density?: DensityPref;
}

export async function setUserPreference(userId: string, patch: UpdateUserPreferenceInput) {
  // Read, merge and write under the row's lock. Without it two saves at once
  // each merged into the same old row and the later write dropped the
  // earlier one's keys: reproduced 12 times in 12 with two settings saved
  // together (2026-11-16, a person's own List filter lost to a sidebar save).
  // The insert covers a person with no preference row yet.
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`
      INSERT INTO "UserPreference" ("userId", "updatedAt") VALUES (${userId}, now())
      ON CONFLICT ("userId") DO NOTHING`;
    const [existing] = await tx.$queryRaw<Array<{ sidebar: unknown; home: unknown; theme: unknown; density: string | null }>>`
      SELECT "sidebar", "home", "theme", "density" FROM "UserPreference" WHERE "userId" = ${userId} FOR UPDATE`;
    // Deep merge (src/lib/preferences-schema.ts): plain objects recurse, arrays
    // and scalars replace. A PATCH of `home.notifications.inboxView` therefore
    // keeps `home.notifications.inbox` and `.email`; the previous one-level
    // spread replaced the whole `notifications` object and lost them.
    const sidebar = patch.sidebar
      ? deepMergePatch(existing?.sidebar as SidebarPref | null ?? DEFAULT_SIDEBAR, patch.sidebar as Record<string, unknown>)
      : (existing?.sidebar ?? undefined);
    const home = patch.home
      ? deepMergePatch(existing?.home as HomePref | null ?? DEFAULT_HOME, patch.home as Record<string, unknown>)
      : (existing?.home ?? undefined);
    const theme = patch.theme
      ? deepMergePatch(existing?.theme as ThemePref | null ?? DEFAULT_THEME, patch.theme as Record<string, unknown>)
      : (existing?.theme ?? undefined);
    const density = patch.density ?? existing?.density ?? undefined;

    return tx.userPreference.update({
      where: { userId },
      data: {
        sidebar: asJson(sidebar),
        home: asJson(home),
        theme: asJson(theme),
        density: density ?? null,
      },
    });
  });
}

/**
 * Write ONE key of the user's `home` JSON atomically.
 *
 * `setUserPreference` was a read-modify-write of the whole row (findUnique,
 * merge, upsert) with no version check (it now merges under the row's lock),
 * so two concurrent writers to `home`
 * (a top pin and a favorite toggle, a recent-doc marker on every doc open,
 * the sidebar's collapsed sections) each wrote their own snapshot and one
 * lost the other's change (reproduced 5/5 in the review). This is a single
 * `jsonb_set` statement: Postgres serialises it against any other write to
 * the same row, and only the named key moves. The insert branch covers a
 * person with no preference row yet.
 */
export async function setUserHomeKey<K extends keyof HomePref & string>(userId: string, key: K, value: HomePref[K]) {
  const json = JSON.stringify(value ?? null);
  await prisma.$executeRaw`
    INSERT INTO "UserPreference" ("userId", "home", "updatedAt")
    VALUES (${userId}, jsonb_build_object(${key}::text, ${json}::jsonb), now())
    ON CONFLICT ("userId") DO UPDATE
      SET "home" = jsonb_set(coalesce("UserPreference"."home", '{}'::jsonb), ARRAY[${key}::text], ${json}::jsonb, true),
          "updatedAt" = now()`;
}

export interface UpdateOrgPreferenceInput {
  sidebarDefault?: Partial<SidebarPref>;
  homeDefault?: Partial<HomePref>;
  themeDefault?: Partial<ThemePref>;
  densityDefault?: DensityPref;
  lockedKeys?: string[];
}

export async function setOrgPreference(organizationId: string, patch: UpdateOrgPreferenceInput) {
  const existing = await prisma.orgPreference.findUnique({ where: { organizationId } });
  const sidebar = patch.sidebarDefault
    ? { ...(existing?.sidebarDefault as SidebarPref | null ?? DEFAULT_SIDEBAR), ...patch.sidebarDefault }
    : (existing?.sidebarDefault ?? undefined);
  const home = patch.homeDefault
    ? { ...(existing?.homeDefault as HomePref | null ?? DEFAULT_HOME), ...patch.homeDefault }
    : (existing?.homeDefault ?? undefined);
  const theme = patch.themeDefault
    ? { ...(existing?.themeDefault as ThemePref | null ?? DEFAULT_THEME), ...patch.themeDefault }
    : (existing?.themeDefault ?? undefined);
  const density = patch.densityDefault ?? existing?.densityDefault ?? undefined;

  return prisma.orgPreference.upsert({
    where: { organizationId },
    create: {
      organizationId,
      sidebarDefault: asJson(sidebar),
      homeDefault: asJson(home),
      themeDefault: asJson(theme),
      densityDefault: density ?? null,
      lockedKeys: patch.lockedKeys ?? [],
    },
    update: {
      sidebarDefault: asJson(sidebar),
      homeDefault: asJson(home),
      themeDefault: asJson(theme),
      densityDefault: density ?? null,
      ...(patch.lockedKeys !== undefined ? { lockedKeys: patch.lockedKeys } : {}),
    },
  });
}

export function isLocked(lockedKeys: string[], dotPath: string): boolean {
  return lockedKeys.includes(dotPath);
}
