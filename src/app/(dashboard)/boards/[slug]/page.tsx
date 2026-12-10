// /boards/[slug], the List page: your tasks, in whichever way you want to
// look at them.
//
// Spec: docs/plans/ui-refresh/spec-spaces-lists.md section 2, `/boards/[slug]`.
//
// WHAT CHANGED HERE:
//   * the title row is the design system's: BackButton (Folder name, else
//     Space name) · tile · name · lock · Share · "…". It had no back control
//     at all (audit High #7) and its "…" is now the one ContainerMenu, whose
//     Copy link writes `/boards/<slug>` rather than `/boards/<id>` on a route
//     that only resolves a slug (audit High #1);
//   * an id in place of the slug 308s to the slug, so every link already in a
//     chat window or a notification resolves (audit High #1, the other half);
//   * private views are honoured. `views` came straight out of the page's own
//     Prisma include with no `isShared` filter, so a view someone marked
//     "Private view" was private in the dialog and public here
//     (audit High #5). The rule is one function, shared with the API route;
//   * the generic "Automate" link becomes the menu's Automations row, scoped
//     to this List, and the bare AskSidekickButton goes: AI is the one slot.

import { notFound, redirect, permanentRedirect } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { Lock } from "lucide-react";
import { parseSprintMeta } from "@/lib/sprint";
import { ShareButton } from "@/components/access/share-button";
import { ContainerMenuTrigger } from "@/components/layout/os/container-menu";
import { BackButton } from "@/components/ui/back-button";
import { EntityTile } from "@/components/ui/entity-tile";
import { listViewsForViewer } from "@/lib/work/default-view";
import { needsCoreListViews } from "@/lib/work/list-view-seed";
import { Breadcrumb } from "@/components/layout/os/top-bar/breadcrumb";
import { BoardViewTabs } from "./board-view-tabs";
import { getBoardStatuses, listBoardItems } from "@/lib/board-items";
import { ensureCoreListViews } from "@/lib/board";
import { nodeCtxFromLevel, nodePathWorld } from "@/lib/access/node-access";
import { roleAtLeast } from "@/lib/access/node-rules";
import type { PlacementCrumb } from "@/lib/work/placement";
import { hasModule } from "@/lib/space-modules";
import { BoardAddTaskButton } from "@/components/board-view/board-add-task-button";
import { BoardCanvas } from "@/components/board-view/board-canvas";
import { parseBoardSchema } from "@/lib/field-catalog";
import { ArrivalNotice } from "@/components/layout/os/arrival-notice";
import { canSaveView } from "@/lib/work/view-visibility";
import { LIST_LINK_CANVAS_LIVE } from "@/lib/list-links";
import { listReader } from "@/lib/list-links-server";
import { redactFieldsForViewer } from "@/lib/board-items-view";
import { parseRowColorRules } from "@/lib/list-comfort";
import { orgRoleOf } from "@/lib/access/org-role";

export const dynamic = "force-dynamic";

export default async function BoardPage(props: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ view?: string; item?: string; panel?: string }>;
}) {
  const { slug } = await props.params;
  const sp = await props.searchParams;
  const session = await getServerSession(authOptions);
  if (!session?.user) redirect("/login");
  const u = session.user as { id?: string; organizationId?: string; accessLevel?: string };
  if (!u.id || !u.organizationId) redirect("/login");

  const board = await prisma.board.findFirst({
    where: { slug, organizationId: u.organizationId },
    include: {
      space: { select: { id: true, slug: true, name: true, visibility: true, icon: true, color: true, settings: true } },
      folder: { select: { id: true, name: true, icon: true, color: true } },
      views: { orderBy: [{ displayOrder: "asc" }, { name: "asc" }] },
    },
  });
  // audit spaces-boards High #1: Copy link wrote `/boards/<id>` for years and
  // this route only ever resolved a slug, so every pasted List link was a 404.
  // The menu writes the slug now, and an id still resolves, permanently, so the
  // links already sitting in chat windows and notifications work.
  if (!board) {
    const byId = await prisma.board.findFirst({
      where: { id: slug, organizationId: u.organizationId },
      select: { slug: true },
    });
    if (byId) {
      const qs = new URLSearchParams(
        Object.entries(sp).filter((e): e is [string, string] => typeof e[1] === "string"),
      ).toString();
      permanentRedirect(`/boards/${byId.slug}${qs ? `?${qs}` : ""}`);
    }
  }
  if (!board || !board.space) notFound();

  // Self-heal: give every task List the full core view set (Board, List,
  // Calendar, Gantt) so switching views always shows the same tasks. A List
  // that already has its set issues no query here at all. One that lacks a
  // view is topped up and its views read again, whether this request made the
  // rows or waited on the lock while another request made them (review #36):
  // either way this request's own snapshot is short a view.
  let allViews = board.views;
  if (needsCoreListViews(allViews)) {
    await ensureCoreListViews(board.id, u.id);
    allViews = await prisma.view.findMany({
      where: { boardId: board.id },
      orderBy: [{ displayOrder: "asc" }, { name: "asc" }],
    });
  }
  // audit High #5: "Private view" was cosmetic here. The dialog wrote
  // `isShared: false` and `ownerId`, and this page read every row anyway.
  // listViewsForViewer (src/lib/work/default-view.ts) filters with the same
  // rule `GET /api/boards/[id]/views` applies, and resolves the default the
  // same way (decision 8: a pinned view, else the Board), so the page, the
  // API and the strip's first tab cannot disagree.
  const { views, defaultView, pinned, pinnedById } = listViewsForViewer(allViews, u.id);

  // READ GATE: the SAME resolver this page's own endpoints use
  // (getBoardForReader and canContributeBoard delegate to it). One walk
  // answers the role on this List (its own grant, its owner, its Folder chain,
  // its Space, with the PRIVATE cut) and what the crumb may name above it.
  const nodeCtx = nodeCtxFromLevel(u.id, u.organizationId, u.accessLevel);
  const { steps, self } = await nodePathWorld(nodeCtx, { kind: "list", id: board.id });
  if (!roleAtLeast(self.role, "VIEW")) notFound();

  // The crumb names the Space and the Folders above this List while the
  // viewer can open each or passes through it on the way here (a path
  // container opens its path view), and stops at the first they can do
  // neither with: no gap, nothing hidden named.
  const trail: PlacementCrumb[] = [];
  for (const st of steps) {
    if (!st.readable && !st.path) break;
    trail.push(
      st.kind === "space"
        ? { label: st.name, href: `/spaces/${encodeURIComponent(st.slug ?? st.id)}`, tile: { icon: st.icon, color: st.color, name: st.name } }
        : { label: st.name, href: `/folders/${encodeURIComponent(st.id)}` },
    );
  }
  // The menu names the List's Folder only where the crumb does.
  const folderHref = board.folder ? `/folders/${encodeURIComponent(board.folder.id)}` : null;
  const namedFolder = folderHref && trail.some((c) => c.href === folderHref) ? board.folder : null;
  const back = trail[trail.length - 1] ?? { label: "Work", href: "/home" };

  // Who pinned the default, for the Unpin row's "Pinned by" line. Scoped to
  // the organisation: a mark can only ever name a colleague.
  const pinnedBy = pinnedById
    ? await prisma.user.findFirst({
        where: { id: pinnedById, organizationId: u.organizationId },
        select: { firstName: true, lastName: true },
      })
    : null;
  const pinnedByName = pinnedBy ? `${pinnedBy.firstName} ${pinnedBy.lastName}`.trim() || null : null;
  // Active view = ?view=<id> if it matches an existing view; else default.
  // Tab click is a Link that updates this param.
  const activeView =
    (sp.view ? views.find((v) => v.id === sp.view) : null) ?? defaultView;

  // THREE DIFFERENT QUESTIONS, THREE DIFFERENT GATES (audit High #2).
  //   canContribute  = may this person write CONTENT here (tasks, inline edits,
  //                    the "+ Task" primary)? That is `canContributeBoard`, and
  //                    it was `canEditSpace`, which is the MANAGE gate: a Space
  //                    Member who may create tasks was shown a read-only List,
  //                    and a Can view member was shown the blue "+ Task",
  //                    "Statuses", "Fields" and "+ View" on a List where every
  //                    one of those calls answers 403.
  //   canManage      = may they change the List itself (statuses, fields,
  //                    views, delete)? `canEditBoard`.
  //   canDeleteTasks = the same FULL gate DELETE ?hard=1 wants.
  //
  // The content flag is NOT called `canEdit` any more, on purpose. One name
  // covering "may write a task" and "may change the List" is what let the
  // management gate end up on the row controls in the first place.
  //
  // THE FIRST PAINT IS PROJECTED FOR THIS VIEWER, and it is the same read the
  // poll makes: the List's own rows plus the tasks linked into it (Phase 5b,
  // while LIST_LINK_CANVAS_LIVE is on), each shown as this viewer may see it
  // (their own connect values, no reserved key, a linked row in this List's
  // namespace). A paint that differed from the poll would flicker rows in and
  // out twelve seconds after load.
  //
  // The gates are read off `self`, the walk above: the same resolver
  // canContributeBoard and canEditBoard delegate to, answered once for this
  // request rather than three more times.
  const accessLevel = u.accessLevel ?? "EMPLOYEE";
  const viewer = { userId: u.id, organizationId: u.organizationId, accessLevel };
  const items = await listBoardItems(board.id, { view: { viewer, contextBoardId: board.id }, includeLinked: LIST_LINK_CANVAS_LIVE });
  const canContribute = roleAtLeast(self.role, "EDIT");
  const canManage = roleAtLeast(self.role, "FULL");
  // Below Can edit, the tasks assigned to this viewer are still theirs to
  // change (rule 9), except at Can comment held as their whole access here
  // (founder decision 3; with Can view from anywhere else the resolver
  // already answers Can edit assigned tasks): the views open those rows and
  // cards, never the List's own arranging.
  const assigneeEdit = !canContribute ? { userId: u.id, lift: self.role !== "COMMENT" } : null;
  const accessChip =
    self.role === "ASSIGNED"
      ? {
          label: "Can edit assigned tasks",
          title: `You can read and discuss every task in ${board.name} and change the tasks assigned to you or that you made. Adding tasks or views needs Can edit, and custom fields or statuses need Full access. Ask a List or Space admin to change your access.`,
        }
      : self.role === "COMMENT"
        ? {
            label: "Can comment",
            title: `You can read and discuss every task in ${board.name}, but not change one, not even your own. Ask a List or Space admin to change your access.`,
          }
        : {
            label: "View only",
            title: `You have view access to ${board.name}: you can switch views, read tasks and change the tasks assigned to you or that you made, but adding tasks or views needs Can edit, and custom fields or statuses need Full access. Ask a List or Space admin to change your access.`,
          };
  const canDeleteTasks = canManage;
  // A connect column names only the Lists this viewer can read, a mirror only
  // its lookups into them: the same redaction every fields read applies.
  const initialFields = await redactFieldsForViewer(parseBoardSchema(board.schema).fields, listReader(viewer));
  // Conditional row colours are display, so every reader of this page gets
  // them on first paint; the canvas re-reads them when the List's settings
  // change.
  const settings = board.settings && typeof board.settings === "object" && !Array.isArray(board.settings)
    ? (board.settings as Record<string, unknown>)
    : {};
  const initialRowColorRules = parseRowColorRules(settings.rowColorRules);
  // Pin column and Row height write the view, so they render only where the
  // PATCH would be accepted: the route's own gate, computed here.
  const mayConfigureView = activeView ? canSaveView(activeView, u.id, canContribute) : false;
  // Schedule report needs what the report route needs: Can view from the one
  // resolver (boardForViewer, the same walk as `self` above: a Folder grantee
  // is a reader like any other now, and opens the schedule dialog too) and a
  // member, never a Guest.
  const scheduleReports = roleAtLeast(self.role, "VIEW") && orgRoleOf({ accessLevel }) !== "GUEST";
  // Per-List statuses (backbone #1) — the board's own set, or the
  // canonical default trio when Board.statuses is null.
  const statuses = getBoardStatuses(board);
  // Sprint identity (migration-free) — null for ordinary Lists.
  const sprint = parseSprintMeta(board.settings);

  return (
    <div className="flex flex-col h-full bg-app">
      {/* A redirect that lands here with ?notice= (the legacy /marketing/{id}
          resolver, for a campaign that was never moved) gets its one toast. */}
      <ArrivalNotice />
      {/* Location lives in the navy bar and nowhere else (principle 3). The
          in-page Space / Folder / Board row is gone; the crumbs it printed are
          declared here instead, so the bar finally names the Space, the Folder
          and this board. The Space link's destination is that Space crumb (and
          the Work sidebar's Space row); the Folder segment was a span, never a
          link, so no destination is lost. */}
      <Breadcrumb items={[...trail, { label: board.name }]} />
      {/* Title row (40) per design-system section 4: back · tile · name · lock
          · Share · "…". The generic "Automate" link and the bare
          AskSidekickButton are gone: Automations is a menu row scoped to THIS
          List, and AI is the one slot the shell owns. */}
      <div className="flex h-[40px] items-center gap-2 px-6">
        <BackButton fallbackHref={back.href ?? "/home"} label={back.label} className="me-0.5" />
        <EntityTile
          size="md"
          icon={board.icon}
          color={board.color}
          name={board.name}
          fallback="list"
        />
        <h1 className="inline-flex min-w-0 items-center gap-1.5 text-title font-semibold text-ink">
          <span className="truncate" title={board.name}>{board.name}</span>
          {board.visibility === "PRIVATE" ? (
            <Lock className="w-3.5 h-3.5 text-ink-3 shrink-0" aria-label="Restricted" />
          ) : null}
        </h1>

        {/* A refusal has to be readable. Without this, a Can view member met a
            List with no "+ Task", no row menus and no explanation, which reads
            as a broken page rather than as the access they were given. */}
        {!canContribute ? (
          <span className="shrink-0 rounded-full border border-line px-2 py-0.5 text-xs text-ink-3" title={accessChip.title}>
            {accessChip.label}
          </span>
        ) : null}

        <div className="flex-1" />

        <ShareButton
          target={{
            kind: "list",
            id: board.id,
            name: board.name,
            visibility: board.visibility as "PRIVATE" | "WORKSPACE" | "ORG",
            parentSpaceName: board.space.name,
          }}
          canManage={canManage}
        />
        <ContainerMenuTrigger
          container={{
            kind: "list",
            id: board.id,
            name: board.name,
            slug: board.slug,
            icon: board.icon ?? null,
            color: board.color ?? null,
            visibility: board.visibility as "PRIVATE" | "WORKSPACE" | "ORG",
            description: board.description,
            createdAt: board.createdAt.toISOString(),
            spaceId: board.space.id,
            spaceSlug: board.space.slug,
            spaceName: board.space.name,
            folderId: board.folder?.id ?? null,
            folderName: namedFolder?.name ?? null,
            contents: `${items.length} task${items.length === 1 ? "" : "s"}`,
          }}
          role={canManage ? "full" : canContribute ? "edit" : "view"}
        />
      </div>

      {/* View tabs — clicking switches the active view via ?view=<id>.
          Phase 65: tabs were previously inert (always rendered default).

          `canManage` here is the CONTRIBUTE flag on purpose. A view is a saved
          filter, which is content, and the API already agreed: PATCH
          /api/boards/[id]/views/[viewId] gates on canContributeBoard, so a
          Board member could already rename a tab, re-order one and rewrite its
          config. Only CREATE sat on the management ladder, which is backwards
          in risk terms and is exactly the founder's "if I give some access to
          someone they are also not able to make some changes". DELETING a
          shared view stays on the management ladder, in canManageView, because
          that destroys other people's saved work, so the management answer
          goes in as canDeleteShared. */}
      <BoardViewTabs
        views={views.map((v) => ({ id: v.id, name: v.name, type: v.type, isDefault: v.isDefault, config: v.config, isShared: v.isShared, ownerId: v.ownerId }))}
        boardId={board.id}
        boardSlug={board.slug}
        boardName={board.name}
        activeViewId={activeView?.id ?? null}
        defaultViewId={defaultView?.id ?? null}
        defaultPinned={pinned}
        pinnedByName={pinnedByName}
        canManage={canContribute}
        canDeleteShared={canManage}
        currentUserId={u.id}
        scheduleReports={scheduleReports}
      />

      {/* Renderer — its single toolbar row (filters + Statuses/Fields + the
          "+ Task" passed below) is the one concise ClickUp-style toolbar.
          A Board fills the rest of the screen and each of its columns
          scrolls on its own, its name fixed at the top (team report
          2026-12-02, founder 2026-12-09); every other view scrolls here as
          before. */}
      <div className={`flex-1 overflow-y-auto px-4 pt-1 pb-4${activeView?.type === "KANBAN" ? " flex min-h-0 flex-col" : ""}`}>
        <BoardCanvas
          boardId={board.id}
          viewId={activeView?.id ?? null}
          viewType={activeView?.type ?? "TABLE"}
          viewConfig={(activeView?.config as Record<string, unknown> | null) ?? {}}
          initialItems={items}
          initialFields={initialFields}
          initialRowColorRules={initialRowColorRules}
          statuses={statuses}
          canContribute={canContribute}
          canManage={canManage}
          canDeleteTasks={canDeleteTasks}
          canSaveView={mayConfigureView}
          viewMineAlone={Boolean(activeView && !activeView.isShared && activeView.ownerId === u.id)}
          currentUserId={u.id}
          assigneeEdit={assigneeEdit}
          sprint={sprint}
          addTaskSlot={
            // The one blue primary, and only for people who can use it. It was
            // passed unconditionally, so a Can view member got a "+ Task"
            // button whose POST answers 403 (spec section 1, the read-only row
            // for /boards/[slug]: "the create primary absent").
            //
            // key: this server-created element lands inside BoardCanvas's
            // toolbar children array; RSC-deserialized elements skip jsx-time
            // key validation, so an explicit key keeps React's list check quiet.
            canContribute ? (
              <BoardAddTaskButton
                key="add-task"
                boardId={board.id}
                boardSlug={board.slug}
                boardName={board.name}
                spaceId={board.space.id}
              />
            ) : null
          }
          moduleGating={{
            priority: hasModule(board.space.settings, "PRIORITY"),
            tags: hasModule(board.space.settings, "TAGS"),
            timeTracking: hasModule(board.space.settings, "TIME_TRACKING"),
            customFields: hasModule(board.space.settings, "CUSTOM_FIELDS"),
          }}
        />
      </div>
    </div>
  );
}
