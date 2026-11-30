// Space detail — ClickUp-style chrome (rebuilt 2026-06-03 design pivot,
// extended 2026-06-03 Phase 11 to surface the wizard payload).
//
// White background, breadcrumb, title row with Ask AI + Share,
// then About card (preset/owner/KRAs/modules) + folder/board content.
// The "+ New Folder" and "+ New Board" buttons live in SpaceActions
// (client island) on the right side.

import { notFound, permanentRedirect, redirect } from "next/navigation";
import { SpaceFilesCard } from "@/components/spaces/space-files-card";
import { SpaceDrive, type DriveFolder } from "@/components/files/space-drive";
import { SpaceBookmarks, type SpaceBookmark } from "@/components/spaces/space-bookmarks";
import { AskSidekickButton } from "@/components/layout/os/ask-sidekick-button";
import { ContainerMenuTrigger } from "@/components/layout/os/container-menu";
import { BackButton } from "@/components/ui/back-button";
import { Breadcrumb } from "@/components/layout/os/top-bar/breadcrumb";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  Folder as FolderIcon, Lock,
  User as UserIconSmall,
  FileText,
  List as ListIcon, Calendar as CalendarIcon,
  ChevronLeft, ChevronRight, X,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { FolderCardCreate, ListCardCreate } from "@/components/layout/os/space-overview-create";
import { SpaceQuickStart } from "@/components/layout/os/space-quick-start";
import { SpaceShareButton } from "@/components/layout/os/space-share-button";
import { ListCsvExport } from "@/components/board-view/list-csv-export";
import { getEffectivePreferences } from "@/lib/preferences";
import { EntityTile } from "@/components/ui/entity-tile";
import { PathContainerView } from "@/components/access/path-container-view";
import { nodeCtxFromLevel, nodeRole, spaceTree } from "@/lib/access/node-access";
import { pathViewRows, type FolderNode, type ListNode } from "@/lib/access/node-tree";
import { SpaceViewTabs } from "./space-view-tabs";
import { SpaceListItemsTable } from "./space-list-items";
import { getBoardStatuses, isDoneStatus, type StatusOption } from "@/lib/board-items-shared";
import { readableListsInSpace } from "@/lib/space";
import {
  defaultSpaceView, hiddenSpaceViews, readSpaceDefaultView, resolveSpaceView, spaceTabHref,
} from "@/lib/work/space-default-view";
import { SpaceBirdseye } from "@/components/space-birdseye/space-birdseye";
import { SpaceWorkloadView } from "./space-workload-view";
import { viewerFromSession } from "@/lib/access/viewer";
import { OverviewCustomizeBanner, OverviewToolbar } from "@/components/layout/os/overview-customize";
import { SpaceOverviewGrid } from "@/components/layout/os/space-overview-grid";
// A Space page is Work, so its doc links are the docs' Work addresses:
// they open in place, with this Space's tree beside them.
import { objectHref } from "@/lib/nav/object-href";
import type { WorkflowConfig } from "@/components/layout/os/space-wizard-types";
import { mergeListTaskCounts } from "@/lib/list-links";
import { linkedTreeCountGroups } from "@/lib/list-links-server";
import {
  NO_SPACE_LIST_FILTERS, SPACE_TASKS_CAP, datedCutNotice, readSpaceDatedTasks, spaceTasksCutNotice,
  spaceTasksCount, spaceTasksExportHref, spaceTasksHeading, spaceTasksOrder, spaceTasksWhere,
  type SpaceListDue, type SpaceListSort,
} from "@/lib/work/space-tasks";

export const dynamic = "force-dynamic";

const DEFAULT_SPACE_COLOR = "#71717A";

function parseMonthParam(raw: string | undefined): Date | null {
  if (!raw) return null;
  const m = /^(\d{4})-(\d{2})$/.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (year < 1970 || year > 2200 || month < 1 || month > 12) return null;
  return new Date(year, month - 1, 1);
}

function formatMonthParam(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function startOfWeek(d: Date): Date {
  const out = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dow = out.getDay();
  out.setDate(out.getDate() - dow);
  return out;
}

function timeAgo(d: Date): string {
  const diff = Date.now() - d.getTime();
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d ago`;
  const wk = Math.floor(day / 7);
  if (wk < 4) return `${wk}w ago`;
  const mo = Math.floor(day / 30);
  if (mo < 12) return `${mo}mo ago`;
  return `${Math.floor(day / 365)}y ago`;
}

function readWorkflow(settings: unknown): WorkflowConfig | null {
  if (!settings || typeof settings !== "object") return null;
  const w = (settings as Record<string, unknown>).workflow;
  if (!w || typeof w !== "object") return null;
  const raw = w as WorkflowConfig;
  const rawStatuses = (raw as { statuses?: unknown }).statuses;
  if (!Array.isArray(rawStatuses)) return raw;
  // The wizard wrote each status as { key }, the seeded Space templates
  // (prisma/seed-templates.ts) write the Board shape { value }. Read both:
  // a status with neither is dropped, so a groupBy on the DONE keys never
  // receives undefined (it threw for every Space made from a seeded
  // template that has a DONE status).
  const statuses = (rawStatuses as Array<Record<string, unknown>>)
    .map((st) => {
      const key = typeof st.key === "string" ? st.key : typeof st.value === "string" ? st.value : null;
      return key ? ({ ...st, key } as WorkflowConfig["statuses"][number]) : null;
    })
    .filter((st): st is WorkflowConfig["statuses"][number] => st !== null);
  return { ...raw, statuses };
}

/** Saved bookmarks off Space.settings.bookmarks (tolerant of any shape). */
function readBookmarks(settings: unknown): SpaceBookmark[] {
  if (!settings || typeof settings !== "object") return [];
  const raw = (settings as Record<string, unknown>).bookmarks;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (b): b is SpaceBookmark =>
      !!b && typeof b === "object" && typeof (b as SpaceBookmark).id === "string" && typeof (b as SpaceBookmark).url === "string",
  );
}

type ListSort = SpaceListSort;
const LIST_SORTS: { key: ListSort; label: string }[] = [
  { key: "updated", label: "Recently updated" },
  { key: "title", label: "Title (A→Z)" },
  { key: "status", label: "Status" },
  { key: "board", label: "Board" },
];

type ListDue = SpaceListDue;
const LIST_DUE_OPTIONS: { key: ListDue; label: string }[] = [
  { key: "any", label: "Any due date" },
  { key: "overdue", label: "Overdue" },
  { key: "today", label: "Due today" },
  { key: "week", label: "Due this week" },
  { key: "month", label: "Due this month" },
];

type ListGroupBy = "none" | "status" | "board" | "owner";
const LIST_GROUPS: { key: ListGroupBy; label: string }[] = [
  { key: "none", label: "No grouping" },
  { key: "status", label: "Group by status" },
  { key: "board", label: "Group by board" },
  { key: "owner", label: "Group by owner" },
];

interface ListUrlOpts {
  sort: ListSort;
  statuses: Set<string> | null;
  owners: Set<string> | null;
  groupBy: ListGroupBy;
  due: ListDue;
}

export default async function SpacePage(props: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ view?: string; focus?: string; file?: string; month?: string; sort?: string; status?: string; owner?: string; groupBy?: string; due?: string }>;
}) {
  const { slug } = await props.params;
  const sp = await props.searchParams;
  const listSort: ListSort = (LIST_SORTS.find((s) => s.key === sp.sort)?.key ?? "updated") as ListSort;
  const listStatusFilter = sp.status
    ? new Set(sp.status.split(",").map((s) => s.trim()).filter(Boolean))
    : null;
  const listOwnerFilter = sp.owner
    ? new Set(sp.owner.split(",").map((s) => s.trim()).filter(Boolean))
    : null;
  const listGroupBy: ListGroupBy =
    (LIST_GROUPS.find((g) => g.key === sp.groupBy)?.key ?? "none") as ListGroupBy;
  const listDue: ListDue =
    (LIST_DUE_OPTIONS.find((d) => d.key === sp.due)?.key ?? "any") as ListDue;

  // Calendar month param — "YYYY-MM" format. Falls back to current
  // month if absent or unparseable. Used only when view === "calendar"
  // but parsed unconditionally so the Calendar render branch can stay
  // pure.
  const parsedMonth = parseMonthParam(sp.month);
  const calendarBase = parsedMonth ?? new Date();
  const monthStart = new Date(calendarBase.getFullYear(), calendarBase.getMonth(), 1);
  const monthEnd = new Date(calendarBase.getFullYear(), calendarBase.getMonth() + 1, 1);
  const session = await getServerSession(authOptions);
  if (!session?.user) redirect("/login");
  const u = session.user as { id?: string; organizationId?: string; accessLevel?: string };
  if (!u.id || !u.organizationId) redirect("/login");

  // The Lists are not read here: readableListsInSpace below is the one
  // predicate for which of them this viewer reads. The root folders stay,
  // for the Folders card.
  const space = await prisma.space.findFirst({
    where: { slug, organizationId: u.organizationId },
    include: { _count: { select: { members: true } } },
  });
  if (!space) {
    // An id in the slug position (a grant notification links a Space by its
    // id, the /boards precedent): send it on to the slug, the query kept.
    const byId = await prisma.space.findFirst({
      where: { id: slug, organizationId: u.organizationId },
      select: { slug: true },
    });
    if (byId) {
      const qs = new URLSearchParams(
        Object.entries(sp).filter((e): e is [string, string] => typeof e[1] === "string"),
      ).toString();
      permanentRedirect(`/spaces/${encodeURIComponent(byId.slug)}${qs ? `?${qs}` : ""}`);
    }
    notFound();
  }

  // WHAT THIS VIEWER SEES OF THE SPACE, from the one resolver
  // (src/lib/access/node-access.ts). The tree below is exactly the Work
  // sidebar's (GET /api/spaces/[id]/children): every Folder, List, doc,
  // table and canvas the viewer can open, and nothing else, so every card
  // and every aggregate on this page is built from readable Lists only.
  const nodeCtx = nodeCtxFromLevel(u.id, u.organizationId, u.accessLevel);
  const decision = await nodeRole(nodeCtx, { kind: "space", id: space.id });
  const tree = decision.role !== "none" || decision.path ? await spaceTree(nodeCtx, space.id) : null;
  if (!tree) notFound();
  if (tree.access === "path") {
    // Someone given a Folder, List, doc, table or canvas inside this Space
    // passes through it: its name and the branches that lead to what they
    // were given, and nothing else (decision A3).
    return (
      <PathContainerView
        kind="space"
        id={space.id}
        name={space.name}
        icon={space.icon}
        color={space.color}
        trail={[]}
        rows={pathViewRows(tree, { kind: "space", id: space.id }, space.slug)}
      />
    );
  }

  // Every rendered Folder and List at every depth, with the viewer's own role
  // on each (a row's menu offers what that row allows, never the Space's).
  const treeLists: ListNode[] = [...tree.boards];
  const walkTree = (nodes: FolderNode[]) => {
    for (const n of nodes) {
      treeLists.push(...n.boards);
      walkTree(n.childFolders);
    }
  };
  walkTree(tree.folders);
  const listRoleById = new Map(treeLists.map((l) => [l.id, l.role] as const));
  // The top-level Folder cards: the Folders the tree renders at the root.
  const visibleFolders = tree.folders;
  // The viewer's role on the Space itself: Full access manages it (members,
  // bookmarks, create), Can edit contributes (the item popup, the Files
  // card), Can view reads.
  const spaceRole: "full" | "edit" | "view" =
    tree.spaceRole === "full" ? "full" : tree.spaceRole === "edit" ? "edit" : "view";
  const spaceCanEdit = spaceRole === "full" || spaceRole === "edit";
  const bookmarksCanEdit = spaceRole === "full";
  // The placement rule's create half (node-rules P1): Can edit or higher on
  // the Space makes Folders and Lists at its root, exactly what POST
  // /api/folders and POST /api/boards accept, so the "+" on the Folders and
  // Lists cards shows for Can edit too. Can view never creates.
  const spaceCanCreate = spaceCanEdit;
  const spaceBookmarks = readBookmarks(space.settings);

  const workflow = readWorkflow(space.settings);

  // Which tab this request opens. Module gating: Calendar shows only when the
  // CALENDAR_VIEW module is on (a Space with no modules config counts as "all
  // on"). A pinned Space view (Space.settings.defaultView) is what the bare URL
  // opens; a ?view= link always wins, and a hidden view opens Overview. One
  // rule, shared with the tab strip (src/lib/work/space-default-view.ts).
  const pinnedView = readSpaceDefaultView(space.settings);
  const hiddenViews = hiddenSpaceViews(space.settings);
  const view = resolveSpaceView({ requested: sp.view, pinned: pinnedView, hidden: hiddenViews });

  // The Lists of this Space the viewer can read, in the Work tree's order:
  // ONE predicate for every tab below, the header's count and Bird's eye,
  // answered from the tree the resolver built above (the same walk the Work
  // sidebar renders, so the page and the sidebar cannot disagree, and the
  // world is loaded once). A PRIVATE List, or a List under a PRIVATE Folder,
  // that the viewer cannot open never leaks an item title or a status count
  // here. The old inline rule read only the root folders' Lists and never a
  // grant, so a List in a sub-folder was missing from every cross-List tab
  // and a PRIVATE List shared to someone never appeared for them.
  const { lists: readableLists, folderCount } = await readableListsInSpace(
    space.id,
    { userId: u.id, organizationId: u.organizationId, accessLevel: u.accessLevel },
    { includeSchema: view === "calendar" || view === "gantt", tree },
  );

  // Location lives in the navy bar and nowhere else (principle 3). The
  // Space's own name only reaches that bar if this page declares it, which is
  // why the in-page "Spaces" link is gone and Breadcrumb is here: a dynamic
  // route is the one place no static table knows the object's name.
  const header = (
    <>
      <Breadcrumb items={[{ label: "Spaces", href: "/spaces" }, { label: space.name }]} />
      {/* Title row: back-map line 38 and spec section 1 both say the Space page
          carries a BackButton to /spaces, always rendered. /folders/[id] and
          /boards/[slug] have had one since this stage; this page did not. */}
      <div className="px-6">
        <div className="flex h-[40px] items-center gap-2">
          <BackButton fallbackHref="/spaces" label="Spaces" className="me-0.5" />
          <EntityTile size="md" icon={space.icon} color={space.color} name={space.name} />
          <h1 className="text-title font-semibold text-ink flex items-center gap-1.5 min-w-0">
            <span className="truncate" title={space.description || space.name}>{space.name}</span>
            {space.visibility === "PRIVATE" ? (
              <Lock className="w-3.5 h-3.5 text-ink-3 shrink-0" aria-label="Restricted" />
            ) : null}
            {/* Space-level filtering lives inside the List view's own toolbar
                (sort / status / owner / due). The former title-row filter icon
                had no handler, so it's removed rather than left inert. */}
          </h1>
          {/* Was a ChevronDown with no onClick and no menu. Same affordance,
              now the real Space menu the sidebar row uses. It counts what the
              viewer can open: it used to count every List and folder of the
              Space, unreadable and archived ones included, on every tab. */}
          <ContainerMenuTrigger
            container={{
              kind: "space", id: space.id, slug: space.slug, name: space.name,
              icon: space.icon, color: space.color, visibility: space.visibility,
              description: space.description, createdAt: space.createdAt.toISOString(),
              spaceId: space.id, spaceSlug: space.slug, spaceName: space.name,
              contents: `${readableLists.length} lists · ${folderCount} folders · ${space._count.members} members`,
            }}
            role={spaceRole}
          />
          <div className="flex-1" />
          <Link
            href={`/automation/workflows?spaceId=${encodeURIComponent(space.id)}`}
            className="text-xs text-zinc-700 hover:text-zinc-900 flex items-center gap-1.5 px-2 py-1 rounded hover:bg-zinc-100"
            title="Automations"
          >
            {/* Grey, not amber: yellow is reserved for warning, and Automate
                is an action, not a caution state (principle 7). */}
            <Zap className="w-3.5 h-3.5 text-zinc-500" />
            Automate
          </Link>
          <AskSidekickButton prompt={`Help me with the ${space.name} space.`} />
          <SpaceShareButton
            spaceId={space.id}
            spaceName={space.name}
            initialVisibility={space.visibility}
          />
        </div>
      </div>

      {/* View tabs, the Space-level view switcher. A pinned view renders
          first; right-click (or long-press, or the keyboard) pins one. */}
      <SpaceViewTabs
        view={view}
        spaceSlug={space.slug}
        spaceId={space.id}
        hiddenViews={hiddenViews}
        pinnedView={pinnedView}
        canPin={spaceCanEdit}
      />
    </>
  );

  // Bird's eye loads its own data, one call per load, from the client: none
  // of the Overview, List, Board, Team, Calendar or Gantt queries below runs
  // for it.
  if (view === "birdseye") {
    return (
      <div className="flex h-full min-h-0 flex-col bg-app">
        {header}
        <SpaceBirdseye
          scope={{ kind: "space", id: space.id, slug: space.slug }}
          overviewHref={spaceTabHref(space.slug, "birdseye", defaultSpaceView(pinnedView, hiddenViews))}
          initialFocusId={sp.focus ?? null}
          canCreateList={spaceCanCreate}
        />
      </div>
    );
  }

  // Files is the Space's drive (founder 2026-11-30, "like Google Drive"): its
  // top-level Folders, each opening its own Files tab, then the files at its
  // top level. It loads its own data from the client, like Bird's eye.
  if (view === "files") {
    const driveFolders: DriveFolder[] = visibleFolders.map((f) => {
      const opens = !f.path && !!f.role && !!f.visibility;
      return {
        id: f.id, name: f.name, icon: f.icon, color: f.color, path: !opens,
        menu: opens ? (
          <ContainerMenuTrigger
            container={{
              kind: "folder", id: f.id, name: f.name, icon: f.icon, color: f.color,
              visibility: f.visibility!,
              spaceId: space.id, spaceSlug: space.slug, spaceName: space.name,
            }}
            role={f.role!}
          />
        ) : undefined,
      };
    });
    return (
      <div className="flex h-full min-h-0 flex-col bg-app">
        {header}
        <SpaceDrive
          scope={{ kind: "space", id: space.id, slug: space.slug, name: space.name }}
          folders={driveFolders}
          canEdit={spaceCanEdit}
          initialFileId={sp.file ?? null}
        />
      </div>
    );
  }

  // Workload loads its own data too (GET /api/spaces/[id]/workload), so
  // moving its window is a fetch, never a page reload.
  if (view === "workload") {
    return (
      <div className="flex flex-col h-full bg-white">
        {header}
        <div className="flex-1 overflow-y-auto px-6 py-4">
          <SpaceWorkloadView spaceId={space.id} />
        </div>
      </div>
    );
  }

  // Every List below is a readable one (readableListsInSpace above), so no
  // aggregate card can leak a title or a status count from a List the viewer
  // cannot open: the same class of leak Phase 22b closed on the Library APIs.
  // Build a boardId → date-field key map for the Calendar tab. Each
  // board's first DATE-typed field is the calendar-projection target,
  // matching how the per-board CalendarView picks `calendarField`
  // in board-view.tsx. Items without a value at that key are
  // excluded from the calendar grid (no "fall back to createdAt"
  // mixing — that mixed surface was misleading).
  const dateKeyByBoard = new Map<string, string>();
  for (const b of readableLists) {
    // Board.schema.fields store the field type under `type` (FieldDef), not
    // `fieldType` — the earlier `fieldType` read never matched, so the DATE
    // projection was dead on the Space Calendar + Gantt. Accept DATETIME too.
    const schema = b.schema as { fields?: Array<{ key: string; type: string }> } | null;
    const dateField = schema?.fields?.find((f) => f.type === "DATE" || f.type === "DATETIME");
    if (dateField?.key) dateKeyByBoard.set(b.id, dateField.key);
  }
  const boardIds = readableLists.map((b) => b.id);

  // Recent Docs + tables + recent items + status counts + prefs in
  // parallel. All are read-only chrome; missing rows degrade gracefully.
  const [recentDocs, spaceTables, recentItems, statusGroups, prefs] = await Promise.all([
    // The docs the tree places at the Space's root: the Space docs the viewer
    // can open (a restricted one they are not on never shows here).
    tree.docs.length
      ? prisma.doc.findMany({
          where: { organizationId: u.organizationId, id: { in: tree.docs.map((d) => d.id) }, archivedAt: null },
          orderBy: { updatedAt: "desc" },
          take: 5,
          select: { id: true, title: true, excerpt: true, updatedAt: true },
        })
      : Promise.resolve([] as { id: string; title: string; excerpt: string | null; updatedAt: Date }[]),
    prisma.dataTable.findMany({
      where: { organizationId: u.organizationId, spaceId: space.id, id: { in: tree.tables.map((t) => t.id) } },
      orderBy: { updatedAt: "desc" },
      take: 6,
      select: {
        id: true, name: true, description: true,
        _count: { select: { rows: { where: { deletedAt: null } } } },
      },
    }),
    boardIds.length > 0
      ? prisma.item.findMany({
          where: { boardId: { in: boardIds }, archivedAt: null },
          orderBy: { updatedAt: "desc" },
          take: 8,
          select: {
            id: true, title: true, status: true, updatedAt: true,
            board: { select: { slug: true, name: true } },
          },
        })
      : Promise.resolve([] as never[]),
    boardIds.length > 0
      ? prisma.item.groupBy({
          by: ["status"],
          where: { boardId: { in: boardIds }, archivedAt: null },
          _count: { _all: true },
        })
      : Promise.resolve([] as { status: string | null; _count: { _all: number } }[]),
    getEffectivePreferences(u.id, u.organizationId),
  ]);

  // audit spaces-boards Medium #11: the Lists card printed a progress bar
  // hardcoded to width 0% with the label "0/, ", a Color column containing the
  // raw hex string, and an Owner column containing no owner. All three are
  // real now, from two group-bys and one user lookup.
  //
  // Done is each List's OWN status set (isDoneStatus), the rule the Folder
  // page uses, so one List shows one percentage on both pages. It used to be
  // the Space wizard's DONE keys plus "DONE" and "done", which called a
  // content List's Published, or any CLOSED status, not done here while the
  // Folder page called it done.
  const [listStatusCounts, listOwners] = await Promise.all([
    boardIds.length > 0
      ? prisma.item.groupBy({ by: ["boardId", "status"], where: { boardId: { in: boardIds }, archivedAt: null }, _count: { _all: true } })
      : Promise.resolve([] as { boardId: string; status: string | null; _count: { _all: number } }[]),
    (async () => {
      const ids = Array.from(new Set(readableLists.map((b) => b.ownerId).filter((x): x is string => Boolean(x))));
      if (ids.length === 0) return [] as { id: string; firstName: string | null; lastName: string | null }[];
      return prisma.user.findMany({
        where: { id: { in: ids }, organizationId: u.organizationId },
        select: { id: true, firstName: true, lastName: true },
      });
    })(),
  ]);
  // audit spaces-boards High #3: every cross-List tab on this page rendered
  // `Space.settings.workflow.statuses` for every row. Statuses belong to a
  // List, so each List's own set travels with the rows, keyed by slug. The
  // readable Lists already carry theirs.
  const statusesByList: Record<string, StatusOption[]> = Object.fromEntries(
    readableLists.map((b) => [b.slug, getBoardStatuses(b)]),
  );

  // Phase 5b: a List's progress includes the tasks linked into it from other
  // Lists, each done or open by its HOME status set, exactly as the Folder
  // page counts it. Grouped in Postgres, so the count is exact however many
  // tasks are shared.
  const spaceLinkRows = await linkedTreeCountGroups(boardIds, { organizationId: u.organizationId });
  const homeSets = new Map(readableLists.map((b) => [b.id, getBoardStatuses(b)] as const));
  const otherHomes = [...new Set(spaceLinkRows.map((r) => r.homeBoardId))].filter((h) => !homeSets.has(h));
  if (otherHomes.length) {
    const homes = await prisma.board.findMany({ where: { id: { in: otherHomes } }, select: { id: true, statuses: true } });
    for (const h of homes) homeSets.set(h.id, getBoardStatuses(h));
  }
  const listCounts = mergeListTaskCounts(
    listStatusCounts.map((r) => ({ boardId: r.boardId, status: r.status, count: r._count._all })),
    spaceLinkRows,
    (home, status) => isDoneStatus(homeSets.get(home) ?? getBoardStatuses(null), status),
  );
  const listTotalMap = new Map([...listCounts].map(([id, c]) => [id, c.total]));
  const listDoneMap = new Map([...listCounts].map(([id, c]) => [id, c.done]));
  const listOwnerMap = new Map(
    listOwners.map((o) => [o.id, `${o.firstName ?? ""} ${o.lastName ?? ""}`.trim() || "Unknown"]),
  );

  const hasContent =
    visibleFolders.length > 0 ||
    readableLists.length > 0 ||
    recentDocs.length > 0 ||
    spaceTables.length > 0 ||
    recentItems.length > 0;

  // List + Board + Team views share the same cross-board item pull, capped
  // at SPACE_TASKS_CAP (src/lib/work/space-tasks.ts). Board + Team always
  // sort by recency (cards in columns are recency-ordered); List view sort
  // is user-controlled via ?sort=. Status, owner and due filters only apply
  // to List view: Board view uses status as the column grouping (filtering
  // would empty columns), and owner-filtering inside columns is a future cut.
  //
  // A CUT READ SAYS SO. One row past the cap is read to know it was cut, and
  // then the real total is counted, so the heading reads "200 of 1,234
  // tasks" and the line under the tab names which 200, never "200 items
  // across this Space" for a Space of two thousand.
  const crossSort: ListSort = view === "list" ? listSort : "updated";
  const crossWhere = spaceTasksWhere(
    boardIds,
    view === "list" ? { statuses: listStatusFilter, owners: listOwnerFilter, due: listDue } : NO_SPACE_LIST_FILTERS,
  );
  const crossBoardRead = (view === "list" || view === "board" || view === "team") && boardIds.length > 0
    ? await prisma.item.findMany({
        where: crossWhere,
        orderBy: spaceTasksOrder(crossSort),
        take: SPACE_TASKS_CAP + 1,
        select: {
          id: true, title: true, status: true, updatedAt: true, ownerId: true,
          parentItemId: true,
          board: { select: { slug: true, name: true } },
        },
      })
    : [];
  const crossBoardItems = crossBoardRead.slice(0, SPACE_TASKS_CAP);
  const crossCut = crossBoardRead.length > SPACE_TASKS_CAP;
  const crossTotal = crossCut ? await prisma.item.count({ where: crossWhere }) : crossBoardItems.length;
  const crossCutNotice = crossCut ? spaceTasksCutNotice(crossSort) : null;

  // Build the owner facet list when on List or Team view — distinct
  // owners currently active in items across visible boards. Fed into
  // the List filter dropdown AND the Team view column order.
  const wantsOwnerFacets = view === "list" || view === "team";
  const ownerStats = wantsOwnerFacets && boardIds.length > 0
    ? await prisma.item.groupBy({
        by: ["ownerId"],
        where: { boardId: { in: boardIds }, archivedAt: null, ownerId: { not: null } },
        _count: { _all: true },
      })
    : [];
  const ownerIds = ownerStats.map((o) => o.ownerId).filter((id): id is string => Boolean(id));
  const ownerUsers = ownerIds.length > 0
    ? await prisma.user.findMany({
        where: { id: { in: ownerIds } },
        select: { id: true, firstName: true, lastName: true, email: true, avatar: true },
      })
    : [];
  const ownerById = new Map(ownerUsers.map((u) => [u.id, u]));
  const ownerFacets = ownerStats
    .map((o) => {
      if (!o.ownerId) return null;
      const user = ownerById.get(o.ownerId);
      if (!user) return null;
      const name = [user.firstName, user.lastName].filter(Boolean).join(" ").trim() || user.email;
      return { id: o.ownerId, name, avatar: user.avatar, count: o._count._all };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => b.count - a.count);

  // Calendar fetch: the month's due tasks, plus the undated tasks of Lists
  // that have a DATE field (projected from that field below), in two capped
  // reads that never compete (readSpaceDatedTasks says why). The fallback
  // window is wide, 18 months of creation dates, because a Date-field value
  // can land in this month whenever the task was made.
  const calendarFetchStart = new Date(monthStart.getFullYear(), monthStart.getMonth() - 6, 1);
  const calendarFetchEnd = new Date(monthStart.getFullYear(), monthStart.getMonth() + 12, 1);
  const calendarRead = view === "calendar" && boardIds.length > 0
    ? await readSpaceDatedTasks({ boardIds, dateKeyByBoard, from: monthStart, to: monthEnd, createdFrom: calendarFetchStart, createdTo: calendarFetchEnd })
    : null;
  const calendarItemsRaw = calendarRead?.rows ?? [];

  // Gantt fetch — same projection pattern as Calendar, but the window
  // is 12 weeks (starting on a Sunday on or before today by default,
  // overridable via ?month= which we reuse for week anchoring). Bars
  // span a single week today; future Item.startAt+dueAt columns let
  // them span actual durations.
  const ganttWeekCount = 12;
  const ganttAnchor = new Date(calendarBase);
  const ganttStart = startOfWeek(ganttAnchor);
  const ganttEnd = new Date(ganttStart.getFullYear(), ganttStart.getMonth(), ganttStart.getDate() + ganttWeekCount * 7);
  const ganttRead = view === "gantt" && boardIds.length > 0
    ? await readSpaceDatedTasks({
        boardIds, dateKeyByBoard, from: ganttStart, to: ganttEnd,
        createdFrom: new Date(ganttStart.getFullYear(), ganttStart.getMonth() - 6, 1),
        createdTo: new Date(ganttEnd.getFullYear(), ganttEnd.getMonth() + 6, 1),
      })
    : null;
  const ganttItemsRaw = ganttRead?.rows ?? [];
  const ganttItems = ganttItemsRaw
    .map((it) => {
      // Determine the effective end date (dueAt OR metadata projection)
      let endDate: Date | null = null;
      if (it.dueAt) {
        endDate = it.dueAt;
      } else {
        const key = dateKeyByBoard.get(it.boardId);
        if (key) {
          const meta = it.metadata as Record<string, unknown> | null;
          const raw = meta?.[key];
          if (typeof raw === "string" || raw instanceof Date) {
            const parsed = raw instanceof Date ? raw : new Date(raw);
            if (!Number.isNaN(parsed.getTime())) endDate = parsed;
          }
        }
      }
      if (!endDate) return null;
      // Start date is startAt if set; else equal to end (single-day marker)
      const startDate = it.startAt ?? endDate;
      // Skip items whose range falls entirely outside the visible window
      if (endDate < ganttStart || startDate >= ganttEnd) return null;
      return {
        id: it.id,
        title: it.title,
        status: it.status,
        startDate: startDate < ganttStart ? ganttStart : startDate,
        endDate: endDate >= ganttEnd ? new Date(ganttEnd.getTime() - 1) : endDate,
        boardId: it.boardId,
        board: it.board,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => a.startDate.getTime() - b.startDate.getTime());

  // Project effective date: Item.dueAt wins if set (Phase 58 path),
  // else fall back to the board's DATE field metadata projection.
  // Items with neither are excluded. Filter to the displayed month.
  const calendarItems = calendarItemsRaw
    .map((it) => {
      let eff: Date | null = null;
      if (it.dueAt) {
        eff = it.dueAt;
      } else {
        const key = dateKeyByBoard.get(it.boardId);
        if (!key) return null;
        const meta = it.metadata as Record<string, unknown> | null;
        const raw = meta?.[key];
        if (typeof raw !== "string" && !(raw instanceof Date)) return null;
        const parsed = raw instanceof Date ? raw : new Date(raw);
        if (Number.isNaN(parsed.getTime())) return null;
        eff = parsed;
      }
      if (!eff || eff < monthStart || eff >= monthEnd) return null;
      return {
        id: it.id,
        title: it.title,
        status: it.status,
        date: eff,
        board: it.board,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => a.date.getTime() - b.date.getTime());

  // Build status-bar segments from groupBy + workflow palette. Empty
  // status (no preset, never set) is bucketed under "Unset".
  const statusPalette = new Map(
    (workflow?.statuses ?? []).map((s) => [s.key, { label: s.label, color: s.color, group: s.group }]),
  );
  const statusTotal = statusGroups.reduce((acc, g) => acc + g._count._all, 0);
  const statusSegments = statusGroups
    .map((g) => {
      const key = g.status ?? "__unset__";
      const palette = g.status ? statusPalette.get(g.status) : null;
      return {
        key,
        label: palette?.label ?? (g.status ?? "Unset"),
        color: palette?.color ?? "#A1A1AA",
        count: g._count._all,
        pct: statusTotal > 0 ? (g._count._all / statusTotal) * 100 : 0,
      };
    })
    .sort((a, b) => b.count - a.count);
  const accent = space.color ?? DEFAULT_SPACE_COLOR;
  // The export's own rule (a Guest's role is in orgRole; their accessLevel
  // reads EMPLOYEE), the canvas's too: no button the server would refuse.
  const exportViewer = view === "list" ? await viewerFromSession() : null;

  return (
    <div className="flex flex-col h-full bg-white">
      {header}

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-6 py-4 space-y-6">
        {view === "list" ? (
          <SpaceListSection
            items={crossBoardItems}
            total={crossTotal}
            cutNotice={crossCutNotice}
            exportHref={spaceTasksExportHref(space.id, listSort, { statuses: listStatusFilter, owners: listOwnerFilter, due: listDue })}
            statusPalette={statusPalette}
            workflowStatuses={workflow?.statuses ?? []}
            ownerFacets={ownerFacets}
            opts={{
              sort: listSort,
              statuses: listStatusFilter,
              owners: listOwnerFilter,
              groupBy: listGroupBy,
              due: listDue,
            }}
            viewerId={u.id}
            spaceSlug={space.slug}
            statusesByList={statusesByList}
            canExport={exportViewer !== null && !exportViewer.isAgent && exportViewer.orgRole !== "GUEST"}
          />
        ) : null}
        {view === "board" ? (
          <SpaceBoardSection
            items={crossBoardItems}
            total={crossTotal}
            cutNotice={crossCutNotice}
            workflowStatuses={workflow?.statuses ?? []}
            statusPalette={statusPalette}
            statusesByList={statusesByList}
            accent={accent}
          />
        ) : null}
        {view === "team" ? (
          <SpaceTeamSection
            items={crossBoardItems}
            total={crossTotal}
            cutNotice={crossCutNotice}
            ownerFacets={ownerFacets}
            statusPalette={statusPalette}
            statusesByList={statusesByList}
            accent={accent}
            spaceSlug={space.slug}
          />
        ) : null}
        {view === "calendar" ? (
          <SpaceCalendarSection
            items={calendarItems}
            cutNotice={calendarRead ? datedCutNotice(calendarRead, "month") : null}
            monthStart={monthStart}
            spaceSlug={space.slug}
            statusPalette={statusPalette}
            statusesByList={statusesByList}
            accent={accent}
          />
        ) : null}
        {view === "gantt" ? (
          <SpaceGanttSection
            items={ganttItems}
            cutNotice={ganttRead ? datedCutNotice(ganttRead, "window") : null}
            weekStart={ganttStart}
            weekCount={ganttWeekCount}
            spaceSlug={space.slug}
            statusPalette={statusPalette}
            statusesByList={statusesByList}
            accent={accent}
          />
        ) : null}
        {view === "overview" && !hasContent ? (
          <SpaceQuickStart spaceId={space.id} spaceSlug={space.slug} accent={accent} />
        ) : view === "overview" ? (
          <div className="space-y-4">
            <OverviewCustomizeBanner />
            <OverviewToolbar />
            <SpaceOverviewGrid
              initialLayouts={(prefs?.home?.overviewCardLayout ?? null) as Parameters<typeof SpaceOverviewGrid>[0]["initialLayouts"]}
              initialHidden={prefs?.home?.overviewCardsHidden ?? null}
              overview={{ spaceId: space.id, spaceName: space.name, canManage: bookmarksCanEdit }}
              cards={{
                recent: (
                  <OverviewCard title="Recent">
                    {recentItems.length === 0 ? (
                      <p className="text-xs text-zinc-500 px-2 py-3">No recent activity yet.</p>
                    ) : (
                      <ul className="-mx-2">
                        {recentItems.map((it) => (
                          <li key={it.id}>
                            <Link
                              href={`/item/${it.id}`}
                              className="flex items-center gap-2 px-2 py-1.5 hover:bg-zinc-50 transition-colors rounded text-base"
                            >
                              <ListIcon className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                              <span className="text-zinc-900 truncate">{it.title}</span>
                              <span className="text-zinc-400 shrink-0">·</span>
                              <span className="text-zinc-500 truncate">in {it.board.name}</span>
                            </Link>
                          </li>
                        ))}
                      </ul>
                    )}
                  </OverviewCard>
                ),
                docs: (
                  <OverviewCard title="Docs">
                    {recentDocs.length === 0 ? (
                      <p className="text-xs text-zinc-500 px-2 py-3">No docs in this Space yet.</p>
                    ) : (
                      <ul className="-mx-2">
                        {recentDocs.map((d) => (
                          <li key={d.id}>
                            <Link
                              href={objectHref("doc", d.id, "home", space.slug)}
                              className="flex items-center gap-2 px-2 py-1.5 hover:bg-zinc-50 transition-colors rounded text-base"
                            >
                              <FileText className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                              <span className="text-zinc-900 truncate">{d.title}</span>
                              {/* Every doc here sits at this Space's root, so
                                  its place is the page itself; the line says
                                  when it last changed, the order of the card. */}
                              <span className="text-zinc-400 shrink-0">·</span>
                              <span className="text-zinc-500 shrink-0 tabular-nums">updated {timeAgo(d.updatedAt)}</span>
                            </Link>
                          </li>
                        ))}
                      </ul>
                    )}
                  </OverviewCard>
                ),
                bookmarks: (
                  <OverviewCard title="Bookmarks">
                    <SpaceBookmarks
                      spaceId={space.id}
                      initialBookmarks={spaceBookmarks}
                      canEdit={bookmarksCanEdit}
                    />
                  </OverviewCard>
                ),
                folders: (
                  <OverviewCard title="Folders" action={spaceCanCreate ? <FolderCardCreate spaceId={space.id} /> : null}>
                    {visibleFolders.length === 0 ? (
                      <p className="text-xs text-zinc-500 px-2 py-3">{spaceCanCreate ? "No folders yet." : "No folders yet. Creating one needs Can edit on this Space."}</p>
                    ) : (
                      <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                        {visibleFolders.map((f) => (
                          <li key={f.id} className="group/folder relative">
                            <Link
                              href={`/folders/${f.id}`}
                              className="flex items-center gap-2 px-3 py-2.5 rounded-lg border border-zinc-200 hover:bg-zinc-50 transition-colors"
                            >
                              <FolderIcon className="w-4 h-4 text-zinc-500 shrink-0" style={f.color ? { color: f.color } : undefined} />
                              <span className="text-xs text-zinc-900 truncate flex-1">{f.name}</span>
                            </Link>
                            {f.path || !f.role || !f.visibility ? null : (
                              <span className="absolute right-2 top-1/2 -translate-y-1/2 opacity-0 group-hover/folder:opacity-100 transition-opacity">
                                <ContainerMenuTrigger
                                  container={{
                                    kind: "folder", id: f.id, name: f.name, icon: f.icon, color: f.color,
                                    visibility: f.visibility,
                                    spaceId: space.id, spaceSlug: space.slug, spaceName: space.name,
                                  }}
                                  role={f.role}
                                />
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </OverviewCard>
                ),
                lists: (
                  <OverviewCard title="Lists" action={spaceCanCreate ? <ListCardCreate spaceId={space.id} /> : null}>
                    {readableLists.length === 0 ? (
                      <p className="text-xs text-zinc-500 px-2 py-3">{spaceCanCreate ? "No lists yet." : "No lists yet. Creating one needs Can edit on this Space."}</p>
                    ) : (
                      <div className="rounded-lg border border-line overflow-hidden">
                        <div className="grid grid-cols-[minmax(0,1fr)_64px_150px_88px_150px_44px] items-center gap-3 px-3 py-2 border-b border-line-soft text-xs uppercase tracking-wide text-ink-2">
                          <span>Name</span>
                          <span>Color</span>
                          <span>Tasks</span>
                          <span>Progress</span>
                          <span>Owner</span>
                          <span className="sr-only">Actions</span>
                        </div>
                        <ul>
                          {readableLists.map((b) => {
                            const total = listTotalMap.get(b.id) ?? 0;
                            const done = listDoneMap.get(b.id) ?? 0;
                            const pct = total > 0 ? Math.round((done / total) * 100) : 0;
                            const owner = b.ownerId ? listOwnerMap.get(b.ownerId) ?? null : null;
                            return (
                            <li
                              key={b.id}
                              className="group/board grid grid-cols-[minmax(0,1fr)_64px_150px_88px_150px_44px] items-center gap-3 px-3 py-2 border-b border-line-soft last:border-b-0 hover:bg-hover transition-colors"
                            >
                              <Link href={`/boards/${b.slug}`} className="flex items-center gap-2 min-w-0">
                                <EntityTile size="sm" icon={b.icon} color={b.color} name={b.name} fallback="list" />
                                <span className="text-base text-ink truncate">{b.name}</span>
                              </Link>
                              {/* The List's colour, as a swatch: set from "..." > Color & icon. */}
                              <span className="flex items-center">
                                <span
                                  className="h-3.5 w-3.5 rounded-sm border border-line"
                                  style={{ backgroundColor: b.color ?? "var(--os-surface-2)" }}
                                  title={b.color ?? "No color"}
                                  aria-label={b.color ? `Color ${b.color}` : "No color"}
                                />
                              </span>
                              <span className="text-xs text-ink-2 tabular-nums truncate">
                                {total === 0 ? "No tasks" : `${done} of ${total} done`}
                              </span>
                              <span className="flex items-center gap-2 min-w-0">
                                <span className="h-1 w-10 shrink-0 rounded-full bg-subtle overflow-hidden">
                                  <span className="block h-full bg-brand" style={{ width: `${pct}%` }} />
                                </span>
                                <span className="text-xs text-ink-2 tabular-nums">{pct}%</span>
                              </span>
                              <span className="text-xs text-ink-2 truncate">{owner ?? "No owner"}</span>
                              <span className="inline-flex items-center justify-end opacity-0 group-hover/board:opacity-100 transition-opacity">
                                <ContainerMenuTrigger
                                  container={{
                                    kind: "list", id: b.id, name: b.name, slug: b.slug,
                                    icon: b.icon, color: b.color, visibility: b.visibility,
                                    spaceId: space.id, spaceSlug: space.slug, spaceName: space.name,
                                  }}
                                  role={listRoleById.get(b.id) ?? "view"}
                                />
                              </span>
                            </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                  </OverviewCard>
                ),
                resources: (
                  <OverviewCard title="Resources">
                    <SpaceFilesCard
                      spaceId={space.id}
                      spaceName={space.name}
                      canEdit={spaceCanEdit}
                      filesHref={spaceTabHref(space.slug, "files", defaultSpaceView(pinnedView, hiddenViews))}
                    />
                  </OverviewCard>
                ),
                workload: (
                  <OverviewCard title="Workload by Status">
                    {statusTotal === 0 ? (
                      <p className="text-xs text-zinc-500 px-2 py-3">No items yet to chart.</p>
                    ) : (
                      <div className="flex items-center gap-6">
                        <div
                          className="w-32 h-32 rounded-full shrink-0"
                          role="img"
                          aria-label={`Status pie across ${statusTotal} items`}
                          style={{ background: buildConicGradient(statusSegments) }}
                        />
                        <ul className="flex-1 grid grid-cols-1 gap-1.5 min-w-0">
                          {statusSegments.map((s) => (
                            <li key={s.key} className="flex items-center gap-2 text-xs">
                              <span
                                className="h-2 w-2 rounded-full shrink-0"
                                style={{ backgroundColor: s.color }}
                                aria-hidden
                              />
                              <span className="text-zinc-700 truncate flex-1 uppercase tracking-wide">{s.label}</span>
                              <span className="text-zinc-500 tabular-nums">{s.count}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </OverviewCard>
                ),
              }}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

interface GanttItem {
  id: string;
  title: string;
  status: string | null;
  startDate: Date;
  endDate: Date;
  boardId: string;
  board: { slug: string; name: string };
}

// ── Cross-List status, resolved from the row's OWN List ──────────────
//
// audit spaces-boards High #3. Every cross-List tab on this page used to draw
// `Space.settings.workflow.statuses`, the wizard palette, for every row. A
// status belongs to a LIST, not to a Space, so on the Board view every single
// item fell into the "Unset" column (its value, "To Do", is not in the Space
// palette's {APPROVED, SUBMITTED, TO_DO, DONE, IN_PROGRESS}) and the Team view
// printed raw enum values as labels. The List view was fixed by handing it
// `statusesByList`; these three resolve through the same map.
//
// Resolution order, first hit wins:
//   1. the row's own List's status set, keyed by slug;
//   2. the Space wizard palette, for a List with no set of its own;
//   3. the value itself, rendered as words rather than a raw enum, so a
//      status the page cannot resolve still reads as "In progress" rather
//      than "IN_PROGRESS" (naming-canon.md).
//
// The key is the LOWERCASED LABEL, not the value: two Lists spelling "Done" as
// `DONE` and `done_2` belong in one column, and one column per stored value
// would shatter a Space of ten Lists into thirty columns.

interface StatusChip { key: string; label: string; color: string }

function prettyStatusLabel(value: string): string {
  const words = value.replace(/[_-]+/g, " ").trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function statusChipFor(
  statusesByList: Record<string, StatusOption[]>,
  statusPalette: Map<string, { label: string; color: string; group: string }>,
  listSlug: string | undefined,
  value: string | null | undefined,
): StatusChip | null {
  if (!value) return null;
  const own = listSlug ? statusesByList[listSlug] : undefined;
  const hit = own?.find((o) => o.value === value);
  if (hit) return { key: hit.label.trim().toLowerCase(), label: hit.label, color: hit.color };
  const fromSpace = statusPalette.get(value);
  if (fromSpace) return { key: fromSpace.label.trim().toLowerCase(), label: fromSpace.label, color: fromSpace.color };
  const label = prettyStatusLabel(value);
  return { key: label.toLowerCase(), label, color: "#A1A1AA" };
}

/**
 * The columns a cross-List Board view should draw: every status of every List
 * that has a row here, in List order, de-duplicated by label. The Space wizard
 * palette leads when it has one, so a Space that defined a workflow still sees
 * its own column order first.
 */
function crossListStatusColumns(
  statusesByList: Record<string, StatusOption[]>,
  workflowStatuses: Array<{ key: string; label: string; color: string; group: string }>,
  listSlugs: readonly string[],
): StatusChip[] {
  const out = new Map<string, StatusChip>();
  for (const w of workflowStatuses) {
    const key = w.label.trim().toLowerCase();
    if (!out.has(key)) out.set(key, { key, label: w.label, color: w.color });
  }
  for (const slug of listSlugs) {
    for (const o of statusesByList[slug] ?? []) {
      const key = o.label.trim().toLowerCase();
      if (!out.has(key)) out.set(key, { key, label: o.label, color: o.color });
    }
  }
  return Array.from(out.values());
}

function SpaceGanttSection({
  items,
  cutNotice,
  weekStart,
  weekCount,
  spaceSlug,
  statusPalette,
  statusesByList,
  accent,
}: {
  items: GanttItem[];
  /** One sentence when a read was cut (src/lib/work/space-tasks.ts). */
  cutNotice: string | null;
  weekStart: Date;
  weekCount: number;
  spaceSlug: string;
  statusPalette: Map<string, { label: string; color: string; group: string }>;
  statusesByList: Record<string, StatusOption[]>;
  accent: string;
}) {
  const prevAnchor = new Date(weekStart.getFullYear(), weekStart.getMonth() - 1, weekStart.getDate());
  const nextAnchor = new Date(weekStart.getFullYear(), weekStart.getMonth() + 1, weekStart.getDate());
  const now = new Date();
  const buildHref = (d: Date) =>
    `/spaces/${spaceSlug}?view=gantt&month=${formatMonthParam(d)}`;
  const isCurrentWindow =
    weekStart.getTime() <= now.getTime() &&
    now.getTime() < new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + weekCount * 7).getTime();
  const rangeLabel = `${weekStart.toLocaleString("default", { month: "short", day: "numeric" })} — ${
    new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + weekCount * 7 - 1).toLocaleString("default", { month: "short", day: "numeric", year: "numeric" })
  }`;

  // Build week columns + group items by board.
  const weeks: Date[] = Array.from({ length: weekCount }, (_, i) => {
    return new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + i * 7);
  });
  type Board = { id: string; slug: string; name: string };
  const boardOrder: Board[] = [];
  const seenBoards = new Set<string>();
  for (const it of items) {
    if (!seenBoards.has(it.boardId)) {
      boardOrder.push({ id: it.boardId, slug: it.board.slug, name: it.board.name });
      seenBoards.add(it.boardId);
    }
  }
  boardOrder.sort((a, b) => a.name.localeCompare(b.name));
  const itemsByBoard = new Map<string, GanttItem[]>();
  for (const it of items) {
    const arr = itemsByBoard.get(it.boardId) ?? [];
    arr.push(it);
    itemsByBoard.set(it.boardId, arr);
  }

  return (
    <section>
      <div className="flex items-center gap-2 mb-3">
        <div className="inline-flex items-center rounded-md border border-zinc-200 bg-white">
          <Link
            href={buildHref(prevAnchor)}
            className="inline-flex items-center justify-center h-7 w-7 text-zinc-500 hover:text-zinc-900 hover:bg-zinc-50 rounded-l-md"
            aria-label="Earlier"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
          </Link>
          <Link
            href={buildHref(nextAnchor)}
            className="inline-flex items-center justify-center h-7 w-7 text-zinc-500 hover:text-zinc-900 hover:bg-zinc-50 border-l border-zinc-200"
            aria-label="Later"
          >
            <ChevronRight className="w-3.5 h-3.5" />
          </Link>
          <Link
            href={`/spaces/${spaceSlug}?view=gantt`}
            aria-disabled={isCurrentWindow}
            className={`h-7 px-2.5 text-xs font-medium border-l border-zinc-200 inline-flex items-center rounded-r-md ${
              isCurrentWindow
                ? "text-zinc-400 cursor-default"
                : "text-zinc-700 hover:bg-zinc-50"
            }`}
            tabIndex={isCurrentWindow ? -1 : undefined}
          >
            Today
          </Link>
        </div>
        <h2 className="text-base font-semibold text-zinc-900">{rangeLabel}</h2>
        <div className="flex-1" />
        <span className="text-xs text-zinc-400 hidden sm:inline">
          Items with startAt + dueAt render as duration bars · single-day items show as markers
        </span>
      </div>
      {cutNotice ? <p className="mb-2 text-xs text-zinc-500">{cutNotice}</p> : null}

      {boardOrder.length === 0 ? (
        <div className="rounded-xl border border-zinc-200 bg-white p-10 text-center">
          <div className="text-xs font-medium text-zinc-900 mb-1">No items on the timeline</div>
          <p className="text-xs text-zinc-500">
            Add a DATE field to a Board and assign dates to surface items here.
          </p>
        </div>
      ) : (
        <div className="rounded-xl border border-zinc-200 bg-white overflow-x-auto">
          <div
            className="grid text-xs"
            style={{ gridTemplateColumns: `200px repeat(${weekCount}, minmax(96px, 1fr))` }}
          >
            <div className="bg-zinc-50 border-b border-zinc-200 px-3 py-2 text-micro uppercase tracking-wide text-zinc-500 font-semibold sticky left-0 z-10">
              Board
            </div>
            {weeks.map((w, i) => {
              const isThisWeek =
                w.getFullYear() === now.getFullYear() &&
                w.getMonth() === now.getMonth() &&
                w.getDate() <= now.getDate() &&
                now.getDate() < w.getDate() + 7;
              return (
                <div
                  key={i}
                  className={`border-l border-zinc-100 border-b border-zinc-200 px-2 py-2 text-xs font-medium ${
                    isThisWeek ? "text-zinc-900 bg-zinc-50" : "text-zinc-500 bg-zinc-50"
                  }`}
                >
                  {w.toLocaleString("default", { month: "short", day: "numeric" })}
                </div>
              );
            })}
            {boardOrder.map((b) => (
              <BoardRow
                key={b.id}
                board={b}
                weekStart={weekStart}
                weekCount={weekCount}
                items={itemsByBoard.get(b.id) ?? []}
                statusPalette={statusPalette}
                statusesByList={statusesByList}
                accent={accent}
              />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function BoardRow({
  board,
  weekStart,
  weekCount,
  items,
  statusPalette,
  statusesByList,
  accent,
}: {
  board: { id: string; slug: string; name: string };
  weekStart: Date;
  weekCount: number;
  items: GanttItem[];
  statusPalette: Map<string, { label: string; color: string; group: string }>;
  statusesByList: Record<string, StatusOption[]>;
  accent: string;
}) {
  const totalDays = weekCount * 7;
  const msPerDay = 86_400_000;

  // Lane-pack: greedy first-fit. Each bar gets a lane index; bars in
  // the same lane never overlap. Output: { item, lane } per bar.
  type Bar = { item: GanttItem; startCol: number; spanCols: number; lane: number };
  const sorted = [...items].sort((a, b) => a.startDate.getTime() - b.startDate.getTime());
  const lanes: number[] = []; // index = lane, value = lastEndCol (exclusive)
  const bars: Bar[] = sorted.map((it) => {
    const startDay = Math.max(0, Math.floor((it.startDate.getTime() - weekStart.getTime()) / msPerDay));
    const endDay = Math.min(totalDays - 1, Math.floor((it.endDate.getTime() - weekStart.getTime()) / msPerDay));
    const startCol = startDay;
    const spanCols = Math.max(1, endDay - startDay + 1);
    // Place in first lane with capacity
    let lane = lanes.findIndex((endIdx) => endIdx <= startCol);
    if (lane === -1) { lane = lanes.length; lanes.push(0); }
    lanes[lane] = startCol + spanCols;
    return { item: it, startCol, spanCols, lane };
  });
  const laneCount = Math.max(1, lanes.length);
  const rowHeight = laneCount * 22 + 12; // 22px per bar + breathing room

  return (
    <>
      <div
        className="border-b border-zinc-100 px-3 py-2 text-sm font-medium text-zinc-800 truncate sticky left-0 bg-white z-10 flex items-center"
        style={{ minHeight: rowHeight }}
      >
        <Link href={`/boards/${board.slug}`} className="hover:text-zinc-900 truncate">{board.name}</Link>
      </div>
      <div
        className="border-l border-zinc-100 border-b border-zinc-100 relative"
        style={{ gridColumn: `2 / span ${weekCount}`, minHeight: rowHeight }}
      >
        {/* Week column dividers as light vertical lines */}
        {Array.from({ length: weekCount - 1 }, (_, i) => (
          <span
            key={i}
            aria-hidden
            className="absolute top-0 bottom-0 w-px bg-zinc-100"
            style={{ left: `${((i + 1) / weekCount) * 100}%` }}
          />
        ))}
        {/* Bars positioned by day percent */}
        {bars.map(({ item, startCol, spanCols, lane }) => {
          const leftPct = (startCol / totalDays) * 100;
          const widthPct = (spanCols / totalDays) * 100;
          // The row's OWN List decides the colour: the Space wizard palette
          // does not hold a List's status values (statusChipFor).
          const palette = statusChipFor(statusesByList, statusPalette, item.board.slug, item.status);
          const color = palette?.color ?? accent;
          return (
            <Link
              key={item.id}
              href={`/item/${item.id}`}
              title={`${item.title} — ${item.startDate.toLocaleDateString()}${
                item.startDate.getTime() !== item.endDate.getTime() ? ` → ${item.endDate.toLocaleDateString()}` : ""
              }`}
              className="absolute px-2 py-1 rounded text-xs font-medium text-white truncate hover:opacity-90 leading-tight"
              style={{
                left: `calc(${leftPct}% + 2px)`,
                width: `calc(${widthPct}% - 4px)`,
                top: 6 + lane * 22,
                backgroundColor: color,
              }}
            >
              {item.title}
            </Link>
          );
        })}
      </div>
    </>
  );
}

function SpaceCalendarSection({
  items,
  cutNotice,
  monthStart,
  spaceSlug,
  statusPalette,
  statusesByList,
  accent,
}: {
  items: Array<{
    id: string;
    title: string;
    status: string | null;
    date: Date;
    board: { slug: string; name: string };
  }>;
  /** One sentence when a read was cut (src/lib/work/space-tasks.ts). */
  cutNotice: string | null;
  monthStart: Date;
  spaceSlug: string;
  statusPalette: Map<string, { label: string; color: string; group: string }>;
  statusesByList: Record<string, StatusOption[]>;
  accent: string;
}) {
  const monthLabel = monthStart.toLocaleString("default", { month: "long", year: "numeric" });
  const prevMonth = new Date(monthStart.getFullYear(), monthStart.getMonth() - 1, 1);
  const nextMonth = new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 1);
  const now = new Date();
  const isCurrentMonth =
    monthStart.getFullYear() === now.getFullYear() &&
    monthStart.getMonth() === now.getMonth();
  const buildHref = (m: Date) =>
    `/spaces/${spaceSlug}?view=calendar&month=${formatMonthParam(m)}`;

  // Bucket items by YYYY-MM-DD.
  const buckets = new Map<string, typeof items>();
  for (const it of items) {
    const d = it.date;
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const arr = buckets.get(key) ?? [];
    arr.push(it);
    buckets.set(key, arr);
  }

  // Build a 6-row × 7-col grid covering the month. Start on Sunday.
  const year = monthStart.getFullYear();
  const month = monthStart.getMonth();
  const firstDow = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells: Array<{ key: string; day: number | null; inMonth: boolean }> = [];
  for (let i = 0; i < firstDow; i++) cells.push({ key: `lead-${i}`, day: null, inMonth: false });
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push({
      key: `${year}-${String(month + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
      day: d,
      inMonth: true,
    });
  }
  while (cells.length % 7 !== 0) {
    cells.push({ key: `trail-${cells.length}`, day: null, inMonth: false });
  }

  const todayKey = (() => {
    const t = new Date();
    return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
  })();

  return (
    <section>
      <div className="flex items-center gap-2 mb-3">
        <div className="inline-flex items-center rounded-md border border-zinc-200 bg-white">
          <Link
            href={buildHref(prevMonth)}
            className="inline-flex items-center justify-center h-7 w-7 text-zinc-500 hover:text-zinc-900 hover:bg-zinc-50 rounded-l-md"
            aria-label={`Previous month, ${prevMonth.toLocaleString("default", { month: "long", year: "numeric" })}`}
          >
            <ChevronLeft className="w-3.5 h-3.5" />
          </Link>
          <Link
            href={buildHref(nextMonth)}
            className="inline-flex items-center justify-center h-7 w-7 text-zinc-500 hover:text-zinc-900 hover:bg-zinc-50 border-l border-zinc-200"
            aria-label={`Next month, ${nextMonth.toLocaleString("default", { month: "long", year: "numeric" })}`}
          >
            <ChevronRight className="w-3.5 h-3.5" />
          </Link>
          <Link
            href={buildHref(new Date(now.getFullYear(), now.getMonth(), 1))}
            aria-disabled={isCurrentMonth}
            className={`h-7 px-2.5 text-xs font-medium border-l border-zinc-200 inline-flex items-center rounded-r-md ${
              isCurrentMonth
                ? "text-zinc-400 cursor-default"
                : "text-zinc-700 hover:bg-zinc-50"
            }`}
            tabIndex={isCurrentMonth ? -1 : undefined}
          >
            Today
          </Link>
        </div>
        <h2 className="text-base font-semibold text-zinc-900">{monthLabel}</h2>
        <div className="flex-1" />
        <span className="text-xs text-zinc-400 hidden sm:inline">
          Items with a DATE field value · add one in the Field Shelf to surface
        </span>
      </div>
      {cutNotice ? <p className="mb-2 text-xs text-zinc-500">{cutNotice}</p> : null}
      <div className="rounded-xl border border-zinc-200 bg-white overflow-hidden">
        <div className="grid grid-cols-7 bg-zinc-50 border-b border-zinc-200">
          {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d) => (
            <div key={d} className="px-2 py-2 text-micro font-semibold uppercase tracking-wide text-zinc-500">
              {d}
            </div>
          ))}
        </div>
        <div className="grid grid-cols-7">
          {cells.map((cell) => {
            const dayItems = cell.day !== null ? buckets.get(cell.key) ?? [] : [];
            const isToday = cell.key === todayKey;
            return (
              <div
                key={cell.key}
                className={`min-h-[96px] border-r border-b border-zinc-100 p-1.5 ${
                  cell.inMonth ? "bg-white" : "bg-zinc-50/40"
                } last:border-r-0`}
              >
                {cell.day !== null ? (
                  <div className="flex items-center justify-between mb-1">
                    <span
                      className={`text-xs tabular-nums ${
                        isToday
                          ? "inline-flex h-5 w-5 items-center justify-center rounded-full text-white font-semibold"
                          : "text-zinc-700"
                      }`}
                      style={isToday ? { backgroundColor: accent } : undefined}
                    >
                      {cell.day}
                    </span>
                    {dayItems.length > 0 ? (
                      <span className="text-xs text-zinc-400 tabular-nums">{dayItems.length}</span>
                    ) : null}
                  </div>
                ) : null}
                <ul className="space-y-0.5">
                  {dayItems.slice(0, 3).map((it) => {
                    const palette = statusChipFor(statusesByList, statusPalette, it.board.slug, it.status);
                    const dot = palette?.color ?? "#A1A1AA";
                    return (
                      <li key={it.id}>
                        <Link
                          href={`/item/${it.id}`}
                          className="flex items-center gap-1.5 px-1 py-0.5 rounded text-xs text-zinc-700 hover:bg-zinc-50 truncate"
                        >
                          <span
                            className="h-1.5 w-1.5 rounded-full shrink-0"
                            style={{ backgroundColor: dot }}
                            aria-hidden
                          />
                          <span className="truncate">{it.title}</span>
                        </Link>
                      </li>
                    );
                  })}
                  {dayItems.length > 3 ? (
                    <li className="px-1 text-xs text-zinc-400">+{dayItems.length - 3} more</li>
                  ) : null}
                </ul>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

function SpaceTeamSection({
  items,
  total,
  cutNotice,
  ownerFacets,
  statusPalette,
  statusesByList,
  accent,
  spaceSlug,
}: {
  items: Array<{
    id: string;
    title: string;
    status: string | null;
    ownerId: string | null;
    parentItemId: string | null;
    updatedAt: Date;
    board: { slug: string; name: string };
  }>;
  /** Every task in the readable Lists, counted, not the capped rows. */
  total: number;
  /** The tab's one sentence when its read was cut. */
  cutNotice: string | null;
  ownerFacets: Array<{ id: string; name: string; avatar: string | null; count: number }>;
  statusPalette: Map<string, { label: string; color: string; group: string }>;
  statusesByList: Record<string, StatusOption[]>;
  accent: string;
  spaceSlug: string;
}) {
  if (items.length === 0) {
    return (
      <div className="rounded-xl border border-zinc-200 bg-white p-10 text-center">
        <div className="text-xs font-medium text-zinc-900 mb-1">No items assigned yet</div>
        <p className="text-xs text-zinc-500">
          Items show up here once an owner has been assigned on a Board in this Space.
        </p>
      </div>
    );
  }

  // Columns = ownerFacets order (count desc), plus an "Unowned" column
  // at the end if any items lack an owner. Owners with no items in the
  // filtered set are skipped — keeps focus on who's actually loaded up.
  const grouped = new Map<string, typeof items>();
  for (const o of ownerFacets) grouped.set(o.id, []);
  let hasUnowned = false;
  for (const it of items) {
    if (!it.ownerId) {
      const arr = grouped.get("__unowned__") ?? [];
      if (arr.length === 0) hasUnowned = true;
      arr.push(it);
      grouped.set("__unowned__", arr);
    } else {
      const arr = grouped.get(it.ownerId) ?? grouped.set(it.ownerId, []).get(it.ownerId)!;
      arr.push(it);
    }
  }
  const orderedKeys: string[] = [
    ...ownerFacets.map((o) => o.id).filter((id) => (grouped.get(id)?.length ?? 0) > 0),
    ...(hasUnowned ? ["__unowned__"] : []),
  ];
  const facetById = new Map(ownerFacets.map((o) => [o.id, o]));

  // Per-person status breakdown for the mini-bar in each column header.
  // Mirrors the Space-wide Workload card from Phase 42e but scoped to
  // a single owner's items.
  // Each row's chip comes from its OWN List (see statusChipFor): reading the
  // Space wizard palette here printed raw enum values as labels and filed
  // every row under "Unset".
  function statusSegmentsFor(ownerItems: typeof items) {
    const counts = new Map<string, { chip: StatusChip | null; count: number }>();
    for (const it of ownerItems) {
      const chip = statusChipFor(statusesByList, statusPalette, it.board.slug, it.status);
      const key = chip?.key ?? "__unset__";
      const cur = counts.get(key);
      if (cur) cur.count += 1;
      else counts.set(key, { chip, count: 1 });
    }
    const total = ownerItems.length;
    return Array.from(counts.entries())
      .map(([key, { chip, count }]) => ({
        key,
        label: chip?.label ?? "Unset",
        color: chip?.color ?? "#A1A1AA",
        count,
        pct: total > 0 ? (count / total) * 100 : 0,
      }))
      .sort((a, b) => b.count - a.count);
  }

  return (
    <section>
      <h2 className="text-xs uppercase tracking-wide text-zinc-500 mb-2">
        {spaceTasksCount(items.length, total)} · per-person workload
      </h2>
      <div className="flex gap-3 overflow-x-auto pb-2">
        {orderedKeys.map((key) => {
          const facet = key === "__unowned__" ? null : facetById.get(key);
          const cards = grouped.get(key) ?? [];
          const name = facet?.name ?? "Unowned";
          const segments = statusSegmentsFor(cards);
          return (
            <div
              key={key}
              className="w-[280px] shrink-0 rounded-lg bg-zinc-50/80 border border-zinc-200 flex flex-col max-h-[640px]"
            >
              <div className="px-3 py-2.5 border-b border-zinc-200">
                <div className="flex items-center gap-2">
                  <OwnerBadge name={name} avatar={facet?.avatar ?? null} size="md" />
                  <span className="text-base font-semibold text-zinc-800 flex-1 truncate">{name}</span>
                  <span className="text-xs text-zinc-500 tabular-nums">{cards.length}</span>
                </div>
                {segments.length > 0 ? (
                  <div
                    role="img"
                    aria-label={`Status breakdown: ${segments.map((s) => `${s.label} ${s.count}`).join(", ")}`}
                    className="mt-1.5 flex h-1.5 w-full overflow-hidden rounded-full bg-zinc-100"
                  >
                    {segments.map((s) => {
                      const drillable = key !== "__unowned__" && s.key !== "__unset__";
                      const segStyle = { width: `${s.pct}%`, backgroundColor: s.color };
                      const segClass = "h-full first:rounded-l-full last:rounded-r-full block transition-opacity";
                      const tip = `${s.label} · ${s.count} (${s.pct.toFixed(0)}%)`;
                      if (!drillable) {
                        return (
                          <span key={s.key} title={tip} className={segClass} style={segStyle} />
                        );
                      }
                      const href = buildListHref(spaceSlug, {
                        sort: "updated",
                        statuses: new Set([s.key]),
                        owners: new Set([key]),
                        groupBy: "none",
                        due: "any",
                      });
                      return (
                        <Link
                          key={s.key}
                          href={href}
                          title={`${tip} — open in List`}
                          className={`${segClass} hover:opacity-80`}
                          style={segStyle}
                        />
                      );
                    })}
                  </div>
                ) : null}
              </div>
              <ul className="flex-1 overflow-y-auto p-1.5 space-y-1.5">
                {cards.length === 0 ? (
                  <li className="text-xs text-zinc-400 px-1.5 py-1">No items</li>
                ) : (
                  cards.map((it) => {
                    const palette = statusChipFor(statusesByList, statusPalette, it.board.slug, it.status);
                    const dot = palette?.color ?? "#A1A1AA";
                    return (
                      <li key={it.id}>
                        <Link
                          href={`/item/${it.id}`}
                          className="block rounded-md bg-white border border-zinc-200 hover:border-zinc-300 hover:shadow-sm p-2.5 transition-colors"
                          style={{ borderLeft: `3px solid ${accent}` }}
                        >
                          <div className="text-base font-medium text-zinc-900 line-clamp-2 mb-1">
                            {it.title}
                          </div>
                          <div className="flex items-center justify-between text-xs text-zinc-500">
                            <span className="inline-flex items-center gap-1.5 truncate max-w-[160px]">
                              <span
                                className="h-1.5 w-1.5 rounded-full shrink-0"
                                style={{ backgroundColor: dot }}
                                aria-hidden
                              />
                              <span className="truncate">{palette?.label ?? (it.status ?? "—")}</span>
                            </span>
                            <span className="tabular-nums">{timeAgo(it.updatedAt)}</span>
                          </div>
                        </Link>
                      </li>
                    );
                  })
                )}
              </ul>
            </div>
          );
        })}
      </div>
      {cutNotice ? (
        <div className="mt-2 text-xs text-zinc-500">{cutNotice}</div>
      ) : null}
    </section>
  );
}

function SpaceBoardSection({
  items,
  total,
  cutNotice,
  workflowStatuses,
  statusPalette,
  statusesByList,
  accent,
}: {
  items: Array<{
    id: string;
    title: string;
    status: string | null;
    ownerId: string | null;
    parentItemId: string | null;
    updatedAt: Date;
    board: { slug: string; name: string };
  }>;
  /** Every task in the readable Lists, counted, not the capped rows. */
  total: number;
  /** The tab's one sentence when its read was cut. */
  cutNotice: string | null;
  workflowStatuses: Array<{ key: string; label: string; color: string; group: string }>;
  statusPalette: Map<string, { label: string; color: string; group: string }>;
  statusesByList: Record<string, StatusOption[]>;
  accent: string;
}) {
  if (items.length === 0) {
    return (
      <div className="rounded-xl border border-zinc-200 bg-white p-10 text-center">
        <div className="text-xs font-medium text-zinc-900 mb-1">No items to board yet</div>
        <p className="text-xs text-zinc-500">
          Items show up as cards once a Board in this Space has rows.
        </p>
      </div>
    );
  }

  // Columns come from the Lists that actually have rows here, resolved through
  // statusChipFor. Reading the Space wizard palette alone put every row in this
  // Space into the "Unset" column, because a row's status is its LIST's, not
  // the Space's.
  const chipByItem = new Map<string, StatusChip | null>(
    items.map((it) => [it.id, statusChipFor(statusesByList, statusPalette, it.board.slug, it.status)]),
  );
  const columns = crossListStatusColumns(
    statusesByList,
    workflowStatuses,
    Array.from(new Set(items.map((i) => i.board.slug))),
  );
  const columnKeys: string[] = columns.map((c) => c.key);
  const chipByKey = new Map(columns.map((c) => [c.key, c]));
  // A status a List carries but the column walk missed (a row whose List has
  // no status set at all) still gets its own column rather than being hidden.
  for (const it of items) {
    const chip = chipByItem.get(it.id);
    if (chip && !chipByKey.has(chip.key)) {
      chipByKey.set(chip.key, chip);
      columnKeys.push(chip.key);
    }
  }
  const hasUnsetBucket = items.some((i) => !chipByItem.get(i.id));
  if (hasUnsetBucket) columnKeys.push("__unset__");

  const grouped = new Map<string, typeof items>();
  for (const k of columnKeys) grouped.set(k, []);
  for (const it of items) {
    const bucket = chipByItem.get(it.id)?.key ?? "__unset__";
    const arr = grouped.get(bucket) ?? grouped.set(bucket, []).get(bucket)!;
    arr.push(it);
  }

  return (
    <section>
      <h2 className="text-xs uppercase tracking-wide text-zinc-500 mb-2">
        {spaceTasksHeading(items.length, total, false)} · read-only
      </h2>
      <div className="flex gap-3 overflow-x-auto pb-2">
        {columnKeys.map((key) => {
          const palette = key === "__unset__"
            ? { label: "Unset", color: "#A1A1AA" }
            : chipByKey.get(key) ?? { label: prettyStatusLabel(key), color: "#A1A1AA" };
          const cards = grouped.get(key) ?? [];
          return (
            <div
              key={key}
              className="w-[260px] shrink-0 rounded-lg bg-zinc-50/80 border border-zinc-200 flex flex-col max-h-[640px]"
            >
              <div className="px-3 py-2 flex items-center gap-2 border-b border-zinc-200">
                <span
                  className="h-2 w-2 rounded-full shrink-0"
                  style={{ backgroundColor: palette.color }}
                  aria-hidden
                />
                <span className="text-xs font-semibold uppercase tracking-wide text-zinc-700 flex-1 truncate">
                  {palette.label}
                </span>
                <span className="text-xs text-zinc-500 tabular-nums">{cards.length}</span>
              </div>
              <ul className="flex-1 overflow-y-auto p-1.5 space-y-1.5">
                {cards.length === 0 ? (
                  <li className="text-xs text-zinc-400 px-1.5 py-1">No items</li>
                ) : (
                  cards.map((it) => (
                    <li key={it.id}>
                      <Link
                        href={`/item/${it.id}`}
                        className="block rounded-md bg-white border border-zinc-200 hover:border-zinc-300 hover:shadow-sm p-2.5 transition-colors"
                        style={{ borderLeft: `3px solid ${accent}` }}
                      >
                        <div className="text-base font-medium text-zinc-900 line-clamp-2 mb-1">
                          {it.title}
                        </div>
                        <div className="flex items-center justify-between text-xs text-zinc-500">
                          <span className="truncate max-w-[140px]">{it.board.name}</span>
                          <span className="tabular-nums">{timeAgo(it.updatedAt)}</span>
                        </div>
                      </Link>
                    </li>
                  ))
                )}
              </ul>
            </div>
          );
        })}
      </div>
      {cutNotice ? (
        <div className="mt-2 text-xs text-zinc-500">{cutNotice}</div>
      ) : null}
    </section>
  );
}

function hueFromString(s: string): number {
  // djb2 hash → hue in [0, 360). Stable per-name so the same person
  // always lands on the same tint across the app.
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return Math.abs(h) % 360;
}

function OwnerBadge({
  name,
  avatar,
  size = "sm",
}: {
  name: string;
  avatar: string | null;
  size?: "sm" | "md";
}) {
  const dim = size === "sm" ? "h-5 w-5 text-micro" : "h-6 w-6 text-xs";
  const initials = name
    .split(" ").map((p) => p[0]).filter(Boolean).slice(0, 2).join("").toUpperCase() || "?";
  if (avatar) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={avatar}
        alt={name}
        className={`${dim} rounded-full object-cover shrink-0`}
      />
    );
  }
  const hue = hueFromString(name);
  return (
    <span
      className={`inline-flex items-center justify-center ${dim} rounded-full font-semibold shrink-0`}
      style={{
        backgroundColor: `hsl(${hue}, 60%, 88%)`,
        color: `hsl(${hue}, 65%, 30%)`,
      }}
      aria-label={name}
    >
      {initials}
    </span>
  );
}

function FilterChipStrip({
  opts,
  statusPalette,
  ownerFacets,
  spaceSlug,
}: {
  opts: ListUrlOpts;
  statusPalette: Map<string, { label: string; color: string; group: string }>;
  ownerFacets: Array<{ id: string; name: string; avatar: string | null; count: number }>;
  spaceSlug: string;
}) {
  const statusChips: Array<{ key: string; label: string; color: string }> = [];
  if (opts.statuses) {
    for (const key of opts.statuses) {
      const palette = statusPalette.get(key);
      statusChips.push({
        key,
        label: palette?.label ?? key,
        color: palette?.color ?? "#A1A1AA",
      });
    }
  }
  const ownerById = new Map(ownerFacets.map((o) => [o.id, o]));
  const ownerChips: Array<{ id: string; name: string; avatar: string | null }> = [];
  if (opts.owners) {
    for (const id of opts.owners) {
      const o = ownerById.get(id);
      ownerChips.push({ id, name: o?.name ?? "Unknown", avatar: o?.avatar ?? null });
    }
  }
  const clearAllHref = buildListHref(spaceSlug, { ...opts, statuses: null, owners: null });

  return (
    <div className="flex items-center gap-1.5 mb-3 flex-wrap">
      {statusChips.map((c) => {
        const next = new Set(opts.statuses ?? []);
        next.delete(c.key);
        const href = buildListHref(spaceSlug, { ...opts, statuses: next.size > 0 ? next : null });
        return (
          <Link
            key={`s-${c.key}`}
            href={href}
            className="inline-flex items-center gap-1.5 h-6 pl-1.5 pr-1 rounded-full text-xs font-medium border border-zinc-200 bg-white hover:bg-zinc-50"
          >
            <span className="h-1.5 w-1.5 rounded-full shrink-0" style={{ backgroundColor: c.color }} aria-hidden />
            <span className="text-zinc-700">{c.label}</span>
            <X className="w-2.5 h-2.5 text-zinc-400" />
          </Link>
        );
      })}
      {ownerChips.map((c) => {
        const next = new Set(opts.owners ?? []);
        next.delete(c.id);
        const href = buildListHref(spaceSlug, { ...opts, owners: next.size > 0 ? next : null });
        return (
          <Link
            key={`o-${c.id}`}
            href={href}
            className="inline-flex items-center gap-1.5 h-6 pl-1 pr-1 rounded-full text-xs font-medium border border-zinc-200 bg-white hover:bg-zinc-50"
          >
            <OwnerBadge name={c.name} avatar={c.avatar} />
            <span className="text-zinc-700">{c.name}</span>
            <X className="w-2.5 h-2.5 text-zinc-400" />
          </Link>
        );
      })}
      {statusChips.length + ownerChips.length > 1 ? (
        <Link
          href={clearAllHref}
          className="inline-flex items-center h-6 px-2 rounded-full text-xs text-zinc-500 hover:text-zinc-900 hover:bg-zinc-50"
        >
          Clear all
        </Link>
      ) : null}
    </div>
  );
}

function buildListHref(spaceSlug: string, opts: ListUrlOpts): string {
  const params = new URLSearchParams();
  params.set("view", "list");
  if (opts.sort !== "updated") params.set("sort", opts.sort);
  if (opts.statuses && opts.statuses.size > 0) {
    params.set("status", Array.from(opts.statuses).join(","));
  }
  if (opts.owners && opts.owners.size > 0) {
    params.set("owner", Array.from(opts.owners).join(","));
  }
  if (opts.groupBy !== "none") params.set("groupBy", opts.groupBy);
  if (opts.due !== "any") params.set("due", opts.due);
  return `/spaces/${spaceSlug}?${params.toString()}`;
}

function ListDueMenu({
  opts,
  spaceSlug,
}: {
  opts: ListUrlOpts;
  spaceSlug: string;
}) {
  const activeLabel = LIST_DUE_OPTIONS.find((d) => d.key === opts.due)?.label ?? "Any due date";
  const summaryText = opts.due === "any"
    ? "Any"
    : opts.due === "overdue"
    ? "Overdue"
    : opts.due === "today"
    ? "Today"
    : opts.due === "week"
    ? "This week"
    : "This month";
  return (
    <details className="relative">
      <summary
        className={`list-none cursor-pointer inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md text-xs hover:bg-zinc-50 select-none border ${
          opts.due === "any"
            ? "border-zinc-200 bg-white text-zinc-700"
            : "border-zinc-900 bg-zinc-900 text-white"
        }`}
        title={activeLabel}
      >
        <CalendarIcon className="w-3 h-3" />
        <span>{summaryText}</span>
        <ChevronRight className={`w-3 h-3 rotate-90 ${opts.due === "any" ? "text-zinc-400" : "text-white/70"}`} />
      </summary>
      <div className="absolute right-0 top-full mt-1 z-50 w-[180px] rounded-md border border-zinc-200 bg-white shadow-lg py-1">
        {LIST_DUE_OPTIONS.map((d) => {
          const active = d.key === opts.due;
          return (
            <Link
              key={d.key}
              href={buildListHref(spaceSlug, { ...opts, due: d.key })}
              className={`flex items-center justify-between px-3 py-1.5 text-base ${
                active ? "bg-zinc-50 font-medium text-zinc-900" : "text-zinc-700 hover:bg-zinc-50"
              }`}
            >
              <span>{d.label}</span>
              {active ? <span className="text-zinc-400 text-xs">✓</span> : null}
            </Link>
          );
        })}
      </div>
    </details>
  );
}

function ListGroupByMenu({
  opts,
  spaceSlug,
}: {
  opts: ListUrlOpts;
  spaceSlug: string;
}) {
  const activeLabel = LIST_GROUPS.find((g) => g.key === opts.groupBy)?.label ?? "No grouping";
  return (
    <details className="relative">
      <summary
        className="list-none cursor-pointer inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-zinc-200 bg-white text-xs text-zinc-700 hover:bg-zinc-50 select-none"
      >
        <span className="text-zinc-400">Group:</span>
        <span className="font-medium">{activeLabel.replace(/^Group by /, "") || "None"}</span>
        <ChevronRight className="w-3 h-3 text-zinc-400 rotate-90" />
      </summary>
      <div className="absolute right-0 top-full mt-1 z-50 w-[180px] rounded-md border border-zinc-200 bg-white shadow-lg py-1">
        {LIST_GROUPS.map((g) => {
          const active = g.key === opts.groupBy;
          return (
            <Link
              key={g.key}
              href={buildListHref(spaceSlug, { ...opts, groupBy: g.key })}
              className={`flex items-center justify-between px-3 py-1.5 text-base ${
                active ? "bg-zinc-50 font-medium text-zinc-900" : "text-zinc-700 hover:bg-zinc-50"
              }`}
            >
              <span>{g.label}</span>
              {active ? <span className="text-zinc-400 text-xs">✓</span> : null}
            </Link>
          );
        })}
      </div>
    </details>
  );
}

function ListSortMenu({
  opts,
  spaceSlug,
}: {
  opts: ListUrlOpts;
  spaceSlug: string;
}) {
  const activeLabel = LIST_SORTS.find((s) => s.key === opts.sort)?.label ?? "Recently updated";
  return (
    <details className="relative">
      <summary
        className="list-none cursor-pointer inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-zinc-200 bg-white text-xs text-zinc-700 hover:bg-zinc-50 select-none"
      >
        <span className="text-zinc-400">Sort:</span>
        <span className="font-medium">{activeLabel}</span>
        <ChevronRight className="w-3 h-3 text-zinc-400 rotate-90" />
      </summary>
      <div className="absolute right-0 top-full mt-1 z-50 w-[180px] rounded-md border border-zinc-200 bg-white shadow-lg py-1">
        {LIST_SORTS.map((s) => {
          const active = s.key === opts.sort;
          return (
            <Link
              key={s.key}
              href={buildListHref(spaceSlug, { ...opts, sort: s.key })}
              className={`flex items-center justify-between px-3 py-1.5 text-base ${
                active ? "bg-zinc-50 font-medium text-zinc-900" : "text-zinc-700 hover:bg-zinc-50"
              }`}
            >
              <span>{s.label}</span>
              {active ? <span className="text-zinc-400 text-xs">✓</span> : null}
            </Link>
          );
        })}
      </div>
    </details>
  );
}

function ListStatusFilter({
  statuses,
  opts,
  spaceSlug,
}: {
  statuses: Array<{ key: string; label: string; color: string; group: string }>;
  opts: ListUrlOpts;
  spaceSlug: string;
}) {
  if (statuses.length === 0) return null;
  const activeCount = opts.statuses?.size ?? 0;

  return (
    <details className="relative">
      <summary
        className="list-none cursor-pointer inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-zinc-200 bg-white text-xs text-zinc-700 hover:bg-zinc-50 select-none"
      >
        <span className="text-zinc-400">Status:</span>
        <span className="font-medium">
          {activeCount === 0 ? "All" : `${activeCount} selected`}
        </span>
        <ChevronRight className="w-3 h-3 text-zinc-400 rotate-90" />
      </summary>
      <div className="absolute right-0 top-full mt-1 z-50 w-[220px] rounded-md border border-zinc-200 bg-white shadow-lg py-1">
        {activeCount > 0 ? (
          <Link
            href={buildListHref(spaceSlug, { ...opts, statuses: null })}
            className="block px-3 py-1.5 text-sm text-zinc-500 hover:bg-zinc-50 border-b border-zinc-100"
          >
            Clear filter
          </Link>
        ) : null}
        {statuses.map((s) => {
          const active = opts.statuses?.has(s.key) ?? false;
          const next = new Set(opts.statuses ?? []);
          if (active) next.delete(s.key); else next.add(s.key);
          return (
            <Link
              key={s.key}
              href={buildListHref(spaceSlug, { ...opts, statuses: next.size > 0 ? next : null })}
              className={`flex items-center gap-2 px-3 py-1.5 text-base ${
                active ? "bg-zinc-50 font-medium text-zinc-900" : "text-zinc-700 hover:bg-zinc-50"
              }`}
            >
              <span
                className="h-2 w-2 rounded-full shrink-0"
                style={{ backgroundColor: s.color }}
                aria-hidden
              />
              <span className="flex-1 truncate">{s.label}</span>
              {active ? <span className="text-zinc-400 text-xs">✓</span> : null}
            </Link>
          );
        })}
      </div>
    </details>
  );
}

function ListOwnerFilter({
  owners,
  opts,
  spaceSlug,
}: {
  owners: Array<{ id: string; name: string; avatar: string | null; count: number }>;
  opts: ListUrlOpts;
  spaceSlug: string;
}) {
  if (owners.length === 0) return null;
  const activeCount = opts.owners?.size ?? 0;

  return (
    <details className="relative">
      <summary
        className="list-none cursor-pointer inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-zinc-200 bg-white text-xs text-zinc-700 hover:bg-zinc-50 select-none"
      >
        <span className="text-zinc-400">Owner:</span>
        <span className="font-medium">
          {activeCount === 0 ? "Anyone" : `${activeCount} selected`}
        </span>
        <ChevronRight className="w-3 h-3 text-zinc-400 rotate-90" />
      </summary>
      <div className="absolute right-0 top-full mt-1 z-50 w-[240px] max-h-[320px] overflow-y-auto rounded-md border border-zinc-200 bg-white shadow-lg py-1">
        {activeCount > 0 ? (
          <Link
            href={buildListHref(spaceSlug, { ...opts, owners: null })}
            className="block px-3 py-1.5 text-sm text-zinc-500 hover:bg-zinc-50 border-b border-zinc-100"
          >
            Clear filter
          </Link>
        ) : null}
        {owners.map((o) => {
          const active = opts.owners?.has(o.id) ?? false;
          const next = new Set(opts.owners ?? []);
          if (active) next.delete(o.id); else next.add(o.id);
          return (
            <Link
              key={o.id}
              href={buildListHref(spaceSlug, { ...opts, owners: next.size > 0 ? next : null })}
              className={`flex items-center gap-2 px-3 py-1.5 text-base ${
                active ? "bg-zinc-50 font-medium text-zinc-900" : "text-zinc-700 hover:bg-zinc-50"
              }`}
            >
              <OwnerBadge name={o.name} avatar={o.avatar} size="md" />
              <span className="flex-1 truncate">{o.name}</span>
              <span className="text-xs text-zinc-400 tabular-nums">{o.count}</span>
              {active ? <span className="text-zinc-400 text-xs">✓</span> : null}
            </Link>
          );
        })}
      </div>
    </details>
  );
}

function SpaceListSection({
  items,
  total,
  cutNotice,
  exportHref,
  statusPalette,
  workflowStatuses,
  ownerFacets,
  opts,
  viewerId,
  spaceSlug,
  statusesByList,
  canExport,
}: {
  items: Array<{
    id: string;
    title: string;
    status: string | null;
    ownerId: string | null;
    parentItemId: string | null;
    updatedAt: Date;
    board: { slug: string; name: string };
  }>;
  /** Every task the filters match, counted, not the capped rows. */
  total: number;
  /** One sentence when the read was cut. */
  cutNotice: string | null;
  /** The server export of every matching task (src/app/api/spaces/[id]/tasks/export.csv). */
  exportHref: string;
  statusPalette: Map<string, { label: string; color: string; group: string }>;
  workflowStatuses: Array<{ key: string; label: string; color: string; group: string }>;
  ownerFacets: Array<{ id: string; name: string; avatar: string | null; count: number }>;
  opts: ListUrlOpts;
  viewerId: string;
  spaceSlug: string;
  /** Each List's own statuses, by slug (audit High #3). */
  statusesByList: Record<string, StatusOption[]>;
  /** The CSV download: never for an Agent or a Guest, whom the export refuses (AGENT_TIER_BLURB). */
  canExport: boolean;
}) {
  // The Space workflow palette, as the StatusOption[] both the progress circle
  // and the item popup's status picker expect.
  const statusOptions: StatusOption[] = workflowStatuses.map((s) => ({
    value: s.key, label: s.label, color: s.color, group: s.group as StatusOption["group"],
  }));
  const statusFilterActive = opts.statuses !== null && opts.statuses.size > 0;
  const ownerFilterActive = opts.owners !== null && opts.owners.size > 0;
  const filterActive = statusFilterActive || ownerFilterActive;

  // "Mine" is a single-click affordance for the most common filter
  // pattern. It's just owner=<viewerId> under the hood — toggling
  // the viewer's ID in/out of the owner set.
  const mineActive = opts.owners?.has(viewerId) ?? false;
  const mineToggleSet = new Set(opts.owners ?? []);
  if (mineActive) mineToggleSet.delete(viewerId);
  else mineToggleSet.add(viewerId);
  const mineHref = buildListHref(spaceSlug, {
    ...opts,
    owners: mineToggleSet.size > 0 ? mineToggleSet : null,
  });

  if (items.length === 0 && !filterActive) {
    return (
      <div className="rounded-xl border border-zinc-200 bg-white p-10 text-center">
        <div className="text-xs font-medium text-zinc-900 mb-1">No items in this Space yet</div>
        <p className="text-xs text-zinc-500">
          Items show up here once a Board in this Space has rows. Switch to{" "}
          <span className="text-zinc-700 font-medium">Overview</span> to add primitives.
        </p>
      </div>
    );
  }
  return (
    <section>
      <div className="flex items-center gap-2 mb-2 flex-wrap">
        <h2 className="text-xs uppercase tracking-wide text-zinc-500 flex-1">
          {spaceTasksHeading(items.length, total, filterActive)}
        </h2>
        <Link
          href={mineHref}
          aria-pressed={mineActive}
          className={`inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md text-xs border transition-colors ${
            mineActive
              ? "border-zinc-900 bg-zinc-900 text-white font-medium"
              : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
          }`}
          title={mineActive ? "Showing your items" : "Show only items you own"}
        >
          <UserIconSmall className="w-3 h-3" />
          Mine
        </Link>
        <ListStatusFilter statuses={workflowStatuses} opts={opts} spaceSlug={spaceSlug} />
        <ListOwnerFilter owners={ownerFacets} opts={opts} spaceSlug={spaceSlug} />
        <ListDueMenu opts={opts} spaceSlug={spaceSlug} />
        <ListGroupByMenu opts={opts} spaceSlug={spaceSlug} />
        <ListSortMenu opts={opts} spaceSlug={spaceSlug} />
        {canExport ? <ListCsvExport href={exportHref} count={total} /> : null}
      </div>
      {filterActive ? (
        <FilterChipStrip
          opts={opts}
          statusPalette={statusPalette}
          ownerFacets={ownerFacets}
          spaceSlug={spaceSlug}
        />
      ) : null}
      {items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-200 bg-white p-8 text-center">
          <div className="text-xs font-medium text-zinc-900 mb-1">No items match this filter</div>
          <p className="text-xs text-zinc-500">
            Clear the status filter or pick different statuses to see results.
          </p>
        </div>
      ) : (
        <ListBody
          items={items}
          cutNotice={cutNotice}
          statusPalette={statusPalette}
          ownerFacets={ownerFacets}
          groupBy={opts.groupBy}
          workflowStatuses={workflowStatuses}
          statusOptions={statusOptions}
          statusesByList={statusesByList}
        />
      )}
    </section>
  );
}

function ListBody({
  items,
  cutNotice,
  statusPalette,
  ownerFacets,
  groupBy,
  workflowStatuses,
  statusOptions,
  statusesByList,
}: {
  items: Array<{
    id: string;
    title: string;
    status: string | null;
    ownerId: string | null;
    parentItemId: string | null;
    updatedAt: Date;
    board: { slug: string; name: string };
  }>;
  cutNotice: string | null;
  statusPalette: Map<string, { label: string; color: string; group: string }>;
  ownerFacets: Array<{ id: string; name: string; avatar: string | null; count: number }>;
  groupBy: ListGroupBy;
  workflowStatuses: Array<{ key: string; label: string; color: string; group: string }>;
  statusOptions: StatusOption[];
  /** Each List's own statuses, by slug (audit High #3). */
  statusesByList: Record<string, StatusOption[]>;
}) {
  if (groupBy === "none") {
    return (
      <div className="rounded-xl border border-zinc-200 bg-white overflow-hidden">
        <SpaceListItemsTable items={items} statuses={statusOptions} statusesByList={statusesByList} />
        {cutNotice ? (
          <div className="px-3 py-2 text-xs text-zinc-500 bg-zinc-50 border-t border-zinc-100">{cutNotice}</div>
        ) : null}
      </div>
    );
  }

  // Build group buckets in the right order per groupBy kind.
  type Group = {
    key: string;
    label: string;
    dot: string | null;
    avatarInitials: string | null;
    avatarUrl: string | null;
    items: typeof items;
  };
  const groups: Group[] = [];
  if (groupBy === "status") {
    const ordered = workflowStatuses.length > 0
      ? workflowStatuses.map((s) => ({ key: s.key, label: s.label, dot: s.color }))
      : Array.from(new Set(items.map((i) => i.status ?? "__unset__")))
          .map((k) => ({ key: k, label: k === "__unset__" ? "Unset" : k, dot: "#A1A1AA" }));
    for (const g of ordered) groups.push({ ...g, avatarInitials: null, avatarUrl: null, items: [] });
    if (items.some((i) => !i.status || !statusPalette.has(i.status))) {
      if (!groups.find((g) => g.key === "__unset__")) {
        groups.push({ key: "__unset__", label: "Unset", dot: "#A1A1AA", avatarInitials: null, avatarUrl: null, items: [] });
      }
    }
    for (const it of items) {
      const bucket = it.status && statusPalette.has(it.status) ? it.status : "__unset__";
      const g = groups.find((g) => g.key === bucket);
      if (g) g.items.push(it);
    }
  } else if (groupBy === "board") {
    const byBoard = new Map<string, Group>();
    for (const it of items) {
      const existing = byBoard.get(it.board.slug);
      if (existing) existing.items.push(it);
      else byBoard.set(it.board.slug, {
        key: it.board.slug, label: it.board.name, dot: null, avatarInitials: null, avatarUrl: null, items: [it],
      });
    }
    Array.from(byBoard.values())
      .sort((a, b) => a.label.localeCompare(b.label))
      .forEach((g) => groups.push(g));
  } else if (groupBy === "owner") {
    const facetById = new Map(ownerFacets.map((o, idx) => [o.id, { idx, ...o }]));
    const byOwner = new Map<string, Group>();
    for (const it of items) {
      const key = it.ownerId ?? "__unowned__";
      const facet = key === "__unowned__" ? null : facetById.get(key);
      const label = facet?.name ?? (key === "__unowned__" ? "Unowned" : "Unknown");
      const initials = key === "__unowned__"
        ? "?"
        : label.split(" ").map((p) => p[0]).filter(Boolean).slice(0, 2).join("").toUpperCase() || "?";
      const existing = byOwner.get(key);
      if (existing) existing.items.push(it);
      else byOwner.set(key, {
        key, label, dot: null, avatarInitials: initials, avatarUrl: facet?.avatar ?? null, items: [it],
      });
    }
    Array.from(byOwner.values())
      .sort((a, b) => {
        if (a.key === "__unowned__") return 1;
        if (b.key === "__unowned__") return -1;
        return (facetById.get(a.key)?.idx ?? 0) - (facetById.get(b.key)?.idx ?? 0);
      })
      .forEach((g) => groups.push(g));
  }

  return (
    <div className="space-y-3">
      {groups
        .filter((g) => g.items.length > 0)
        .map((g) => (
          <details key={g.key} open className="rounded-xl border border-zinc-200 bg-white overflow-hidden group/list-grp">
            <summary className="list-none cursor-pointer px-3 py-2 flex items-center gap-2 bg-zinc-50/60 border-b border-zinc-100 select-none">
              <ChevronRight className="w-3 h-3 text-zinc-400 transition-transform group-open/list-grp:rotate-90" />
              {g.dot ? (
                <span className="h-2 w-2 rounded-full shrink-0" style={{ backgroundColor: g.dot }} aria-hidden />
              ) : null}
              {g.avatarInitials ? (
                <OwnerBadge name={g.label} avatar={g.avatarUrl} />
              ) : null}
              <span className="text-sm font-semibold text-zinc-800 flex-1 truncate">{g.label}</span>
              <span className="text-xs text-zinc-500 tabular-nums">{g.items.length}</span>
            </summary>
            <SpaceListItemsTable items={g.items} statuses={statusOptions} statusesByList={statusesByList} />
          </details>
        ))}
      {cutNotice ? (
        <div className="px-3 py-2 text-xs text-zinc-500 rounded-md bg-zinc-50 border border-zinc-200">{cutNotice}</div>
      ) : null}
    </div>
  );
}

// (ListItemsTable replaced by the interactive client SpaceListItemsTable.)

function OverviewCard({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="h-full w-full rounded-xl border border-zinc-200 bg-white p-4 flex flex-col overflow-hidden">
      <div className="dash-card-handle flex items-center justify-between mb-2 cursor-grab active:cursor-grabbing select-none">
        <h2 className="text-xs font-semibold text-zinc-900">{title}</h2>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      <div className="flex-1 overflow-y-auto">{children}</div>
    </section>
  );
}

function buildConicGradient(segs: Array<{ color: string; pct: number }>): string {
  if (segs.length === 0) return "#e4e4e7";
  const parts: string[] = [];
  let acc = 0;
  for (const s of segs) {
    const start = acc;
    const end = acc + s.pct;
    parts.push(`${s.color} ${start.toFixed(2)}% ${end.toFixed(2)}%`);
    acc = end;
  }
  return `conic-gradient(${parts.join(", ")})`;
}
