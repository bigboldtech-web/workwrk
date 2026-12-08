// GET  /api/files?folderId=…   list files (in a folder, or root if omitted)
// POST /api/files               create a FileEntry after upload returns a URL
//
// Upload itself stays in /api/upload (multipart). This route only owns
// the DB record + folder placement. Star/rename/move/delete via [id].

import { BAD_JSON, badJson } from "@/lib/http/json-body";
import { NextRequest } from "next/server";
import { withFreshFileUrls } from "@/lib/file-urls";
import { prisma } from "@/lib/prisma";
import {
  getSessionOrFail, getOrgId, getUserId, jsonError, jsonSuccess,
} from "@/lib/api-helpers";
import { canReadBoard } from "@/lib/board";
import { readableFileRows } from "@/lib/file-access";
import { nodeCtxFromLevel } from "@/lib/access/node-access";
import { PlacementConflict, lockParentFolder, resolveCreate } from "@/lib/access/node-placement";
import { getEffectivePreferences } from "@/lib/preferences";
import { folderAndBelow, matchesFilesFilters, matchesFilesView, parseFilesListQuery, sortFiles, type FileCandidate } from "@/lib/files-list";
import { sliceByCursor } from "@/lib/list-query";
import { isSameOriginPath } from "@/lib/nav/same-origin-path";

/**
 * The read gate over a set of files, one world for the whole batch
 * (src/lib/file-access.ts, the one resolver): a file with no Space is
 * org-wide; a file in a Space folder shows to whoever can view that Folder;
 * a file tagged to a Space shows to whoever can view that Space.
 */
async function gateFiles<T extends { id: string; spaceId: string | null; spaceFolderId: string | null }>(
  files: T[],
  viewer: { organizationId: string; userId: string; accessLevel: string },
): Promise<T[]> {
  return readableFileRows(files, viewer);
}

/**
 * GET /api/files?view=all|starred|recent|spaces&folderId=&q=&type=&uploadedBy=
 *   &from=&to=&sort=name|uploaded|size|type&dir=&cursor=&limit=40
 *   -> { data: FileRow[], total, totalBytes, nextCursor }
 * With `spaceFolderId=` (a Folder) or `spaceId=&spaceRoot=1` (a Space's top
 * level) and any list param, the same envelope for that container's Files tab.
 *
 * The /files list page (spec-docs-knowledge section 2). Filters COMPOSE
 * (search inside a folder, starred of one type), the gate runs before the
 * page slice so the total is real, and the 500-row cap is gone. The legacy
 * array shape survives for the callers that pass none of the list params
 * (Space file cards, attachments).
 */
async function pagedList(req: NextRequest, session: { user: unknown }, orgId: string) {
  const q = parseFilesListQuery(new URL(req.url).searchParams);
  const userId = getUserId(session as Parameters<typeof getUserId>[0]);
  const accessLevel = (session.user as { accessLevel?: string }).accessLevel ?? "EMPLOYEE";

  // A Folder's or a Space's Files tab reads that container's rows only (and,
  // for a search, everything under it), never the whole company's files. The
  // read gate below still decides every row: a container the viewer cannot
  // open answers an empty list, never a 404 that would confirm it exists.
  const scope = await containerScope(orgId, q);
  const [rows, prefs] = await Promise.all([
    prisma.fileEntry.findMany({
      where: { organizationId: orgId, ...scope.where },
      select: { id: true, name: true, mimeType: true, size: true, folderId: true, spaceId: true, spaceFolderId: true, uploadedById: true, starred: true, createdAt: true, updatedAt: true },
    }),
    getEffectivePreferences(userId, orgId),
  ]);
  const gated = await gateFiles(rows, { organizationId: orgId, userId, accessLevel });
  const home = prefs.home as { favoriteFileIds?: string[] };
  const facts = {
    favoriteIds: new Set<string>(Array.isArray(home.favoriteFileIds) ? home.favoriteFileIds : []),
    containerFolderIds: scope.folderIds,
  };

  const filtered: FileCandidate[] = gated.filter((f) => matchesFilesView(f, q, facts) && matchesFilesFilters(f, q));
  const sorted = sortFiles(filtered, q.sort, q.dir);
  const totalBytes = sorted.reduce((acc, f) => acc + (f.size || 0), 0);
  const { page, nextCursor } = sliceByCursor(sorted, q.cursor, q.limit);

  const pageIds = page.map((f) => f.id);
  const full = pageIds.length ? await prisma.fileEntry.findMany({ where: { id: { in: pageIds } } }) : [];
  const byId = new Map(full.map((f) => [f.id, f]));
  const ordered = pageIds.map((id) => byId.get(id)).filter((f): f is NonNullable<typeof f> => !!f);

  const uploaderIds = [...new Set(ordered.map((f) => f.uploadedById))];
  const sfIds = [...new Set(ordered.map((f) => f.spaceFolderId).filter((x): x is string => !!x))];
  const spIds = [...new Set(ordered.map((f) => f.spaceId).filter((x): x is string => !!x))];
  const folderIds = [...new Set(ordered.map((f) => f.folderId).filter((x): x is string => !!x))];
  const [users, sfs, sps, folders, fresh] = await Promise.all([
    uploaderIds.length ? prisma.user.findMany({ where: { id: { in: uploaderIds } }, select: { id: true, firstName: true, lastName: true, avatar: true } }) : Promise.resolve([]),
    sfIds.length ? prisma.folder.findMany({ where: { id: { in: sfIds } }, select: { id: true, name: true } }) : Promise.resolve([]),
    spIds.length ? prisma.space.findMany({ where: { id: { in: spIds } }, select: { id: true, name: true, slug: true, icon: true, color: true } }) : Promise.resolve([]),
    folderIds.length ? prisma.fileFolder.findMany({ where: { id: { in: folderIds } }, select: { id: true, name: true } }) : Promise.resolve([]),
    withFreshFileUrls(ordered),
  ]);
  const userById = new Map(users.map((u) => [u.id, u]));
  const sfById = new Map(sfs.map((f) => [f.id, f]));
  const spById = new Map(sps.map((x) => [x.id, x]));
  const folderById = new Map(folders.map((f) => [f.id, f]));

  const data = fresh.map((f) => {
    const u = userById.get(f.uploadedById);
    const sp = f.spaceId ? spById.get(f.spaceId) : undefined;
    const sf = f.spaceFolderId ? sfById.get(f.spaceFolderId) : undefined;
    const fo = f.folderId ? folderById.get(f.folderId) : undefined;
    return {
      ...f,
      favorite: facts.favoriteIds.has(f.id),
      uploadedBy: u ? { id: u.id, name: `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() || null, avatar: u.avatar, firstName: u.firstName, lastName: u.lastName } : null,
      folder: fo ? { id: fo.id, name: fo.name } : null,
      spaceFolder: sf ? { id: sf.id, name: sf.name } : null,
      space: sp ? { id: sp.id, name: sp.name, slug: sp.slug, icon: sp.icon, color: sp.color } : null,
    };
  });
  return jsonSuccess({ data, total: sorted.length, totalBytes, nextCursor });
}

/**
 * The rows a container's Files tab reads. A Folder browses its own files and
 * searches its live sub-folders too (archived ones are in Trash, and so are
 * their files); a Space browses its top level and searches all of it.
 */
async function containerScope(
  orgId: string,
  q: ReturnType<typeof parseFilesListQuery>,
): Promise<{ where: Record<string, unknown>; folderIds?: Set<string> }> {
  const c = q.container;
  if (!c) return { where: {} };
  if (c.kind === "space") return { where: q.q ? { spaceId: c.id } : { spaceId: c.id, spaceFolderId: null } };
  if (!q.q) return { where: { spaceFolderId: c.id } };
  const root = await prisma.folder.findFirst({ where: { id: c.id, organizationId: orgId }, select: { spaceId: true } });
  if (!root) return { where: { spaceFolderId: c.id }, folderIds: new Set([c.id]) };
  const all = await prisma.folder.findMany({
    where: { organizationId: orgId, spaceId: root.spaceId, archivedAt: null },
    select: { id: true, parentFolderId: true },
  });
  const folderIds = folderAndBelow(c.id, all);
  return { where: { spaceFolderId: { in: [...folderIds] } }, folderIds };
}

export async function GET(req: NextRequest) {
  const { error, session } = await getSessionOrFail();
  if (error) return error;
  const orgId = getOrgId(session);
  const sp = new URL(req.url).searchParams;

  if (parseFilesListQuery(sp).paged && !sp.get("boardId")) return pagedList(req, session, orgId);

  // ?boardId= — files attached to this board's items via EntityLink
  // (BOARD_ITEM → FILE). Powers the board File-gallery view. Gated by
  // the board read resolver, so per-board visibility composes in.
  const boardId = sp.get("boardId");
  if (boardId) {
    const accessLevelB = (session.user as { accessLevel?: string }).accessLevel ?? "EMPLOYEE";
    const canRead = await canReadBoard(boardId, getUserId(session), accessLevelB);
    if (!canRead) return jsonError("not found", 404);
    const items = await prisma.item.findMany({
      where: { boardId, archivedAt: null },
      select: { id: true },
    });
    const itemIds = items.map((i) => i.id);
    const links = itemIds.length
      ? await prisma.entityLink.findMany({
          where: {
            organizationId: orgId,
            targetType: "FILE",
            sourceType: "BOARD_ITEM",
            sourceId: { in: itemIds },
          },
          select: { targetId: true, sourceId: true },
        })
      : [];
    const fileIds = Array.from(new Set(links.map((l) => l.targetId)));
    const files = fileIds.length
      ? await prisma.fileEntry.findMany({
          where: { id: { in: fileIds }, organizationId: orgId },
          orderBy: { updatedAt: "desc" },
        })
      : [];
    // Map each file back to one of its source items for "open task".
    const itemByFile = new Map<string, string>();
    for (const l of links) if (!itemByFile.has(l.targetId)) itemByFile.set(l.targetId, l.sourceId);
    // A link on a task never opens the file it names: each file answers to
    // the file read rule, as it does everywhere else (gateFiles). A reader of
    // the List saw every linked file with a fresh download URL, one in a
    // Space they cannot open included.
    const readable = await gateFiles(files, { organizationId: orgId, userId: getUserId(session), accessLevel: accessLevelB });
    const fresh = await withFreshFileUrls(readable);
    return jsonSuccess(fresh.map((f) => ({ ...f, itemId: itemByFile.get(f.id) ?? null })));
  }

  const folderIdRaw = sp.get("folderId");
  const folderId = folderIdRaw === "root" || folderIdRaw === null ? null : folderIdRaw;
  const starred = sp.get("starred") === "true";
  const search = sp.get("q")?.trim().toLowerCase() ?? "";
  const spaceIdFilter = sp.get("spaceId"); // "" or null = all; specific id = scoped

  const spaceFolderIdFilter = sp.get("spaceFolderId");
  const spaceRoot = sp.get("spaceRoot") === "1"; // files at a Space's root (no folder)

  const where: Record<string, unknown> = { organizationId: orgId };
  if (search) where.name = { contains: search, mode: "insensitive" };
  else if (starred) where.starred = true;
  else if (spaceFolderIdFilter) where.spaceFolderId = spaceFolderIdFilter;
  else if (spaceRoot && spaceIdFilter) where.spaceFolderId = null;
  else where.folderId = folderId;
  if (spaceIdFilter) where.spaceId = spaceIdFilter;

  const files = await prisma.fileEntry.findMany({
    where,
    orderBy: [{ starred: "desc" }, { updatedAt: "desc" }],
    take: 500,
  });

  // The read gate: files with spaceId=null stay visible to everyone in the
  // org (unscoped); a Space folder's files to whoever can view that Folder;
  // a Space's own files to whoever can view that Space. One world per page.
  const accessLevel = (session.user as { accessLevel?: string }).accessLevel ?? "EMPLOYEE";
  const userId = getUserId(session);
  const gated = await gateFiles(files, { organizationId: orgId, userId, accessLevel });

  // Attach the Space-folder name so the Library drive can show where a
  // space-anchored file lives (chip linking back to the folder).
  const sfIds = [...new Set(gated.map((f) => f.spaceFolderId).filter((x): x is string => !!x))];
  const sfNames = sfIds.length
    ? new Map((await prisma.folder.findMany({ where: { id: { in: sfIds } }, select: { id: true, name: true } })).map((f) => [f.id, f.name]))
    : new Map<string, string>();
  // Space chip for space-root files (no folder): name + slug for the link.
  const spIds = [...new Set(gated.filter((f) => f.spaceId && !f.spaceFolderId).map((f) => f.spaceId as string))];
  const spInfo = spIds.length
    ? new Map((await prisma.space.findMany({ where: { id: { in: spIds } }, select: { id: true, name: true, slug: true } })).map((x) => [x.id, x]))
    : new Map<string, { id: string; name: string; slug: string }>();
  const freshGated = await withFreshFileUrls(gated);
  const enriched = freshGated.map((f) => ({
    ...f,
    spaceFolder: f.spaceFolderId && sfNames.has(f.spaceFolderId) ? { id: f.spaceFolderId, name: sfNames.get(f.spaceFolderId)! } : null,
    space: f.spaceId && !f.spaceFolderId && spInfo.has(f.spaceId) ? spInfo.get(f.spaceId)! : null,
  }));

  return jsonSuccess(enriched);
}

export async function POST(req: NextRequest) {
  const { error, session } = await getSessionOrFail();
  if (error) return error;
  const orgId = getOrgId(session);
  const userId = getUserId(session);

  const body = await req.json().catch(() => BAD_JSON);

  if (body === BAD_JSON) return badJson();
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 200) : "";
  const mimeType = typeof body.mimeType === "string" ? body.mimeType : "application/octet-stream";
  const size = Number(body.size) || 0;
  const url = typeof body.url === "string" ? body.url : "";
  // The client passes s3Key explicitly; as a belt-and-braces for any
  // caller that forgets, derive it from a presigned S3 URL's path
  // (fleet finding: seven upload flows each had to remember this).
  let s3Key = typeof body.s3Key === "string" && body.s3Key ? body.s3Key.slice(0, 512) : null;
  if (!s3Key && typeof body.url === "string" && body.url.includes("X-Amz-")) {
    try {
      const path = decodeURIComponent(new URL(body.url).pathname.replace(/^\//, ""));
      const bucket = process.env.S3_BUCKET || "";
      s3Key = (bucket && path.startsWith(bucket + "/") ? path.slice(bucket.length + 1) : path).slice(0, 512) || null;
    } catch { /* not a parsable URL — leave null */ }
  }
  // A file is registered only into the company that stored it: an S3 key
  // must sit under its own orgs/<id>/ prefix, and a disk name written with
  // another company's id is refused. A link to someone else's file (seen on
  // a share page, say) must never become this company's file to read. And a
  // registered key is never the row's to free on its own: Trash's permanent
  // delete frees only a file /api/upload stamped for this row's own uploader
  // that nothing else names (src/lib/trash.ts ownedStoredFile).
  if (s3Key && !s3Key.startsWith(`orgs/${orgId}/`)) return jsonError("That file was not uploaded to this workspace.", 400);
  if (url.startsWith("/api/uploads/")) {
    const name = url.split("/").pop() ?? "";
    const foreign = /^(file|logo)-([a-z0-9]+)-/i.exec(name);
    if (foreign && foreign[2] !== orgId) return jsonError("That file was not uploaded to this workspace.", 400);
  }
  const folderId = typeof body.folderId === "string" && body.folderId ? body.folderId : null;
  let spaceId = typeof body.spaceId === "string" && body.spaceId ? body.spaceId : null;
  const spaceFolderId = typeof body.spaceFolderId === "string" && body.spaceFolderId ? body.spaceFolderId : null;
  const description = typeof body.description === "string" ? body.description.slice(0, 500) : null;

  if (!name || !url) return jsonError("name + url required");
  // Every file is opened and downloaded through this url, so it must be a
  // web address (an upload's signed link, a pasted share link) or one of our
  // own paths (/api/uploads/...). A javascript: or data: url stored here
  // would run, or fake a page, for whoever opens the file.
  if (!/^https?:\/\/[^\s]+$/i.test(url) && !isSameOriginPath(url)) {
    return jsonError("A file link must be a web address starting with https://", 400);
  }

  if (folderId) {
    const folder = await prisma.fileFolder.findFirst({ where: { id: folderId, organizationId: orgId }, select: { id: true } });
    if (!folder) return jsonError("folder not found", 404);
  }

  // THE PLACEMENT RULE (node-rules P1 and P3), one call for both places a
  // file sits in the Space tree. A file in a Space folder is a node of that
  // Folder; a file with a Space and no folder sits at the Space's root, which
  // is what the Space page's Files card lists (every file tagged to the
  // Space, a task attachment included). Either way it is content added in a
  // container: Can edit or higher there, and Can view, Can comment or a path
  // through the Space never add one. The Space comes from the folder, never
  // from the request: a spaceId that disagrees with the folder is a 400, a
  // folder in Trash a 400, a container in another org or out of the
  // viewer's sight a 404. A file in no Space is the org's.
  const accessLevel = (session.user as { accessLevel?: string }).accessLevel ?? "EMPLOYEE";
  const nodeCtx = nodeCtxFromLevel(userId, orgId, accessLevel);
  if (spaceFolderId || spaceId) {
    const placed = await resolveCreate(nodeCtx, { spaceId, folderId: spaceFolderId }, "file");
    if (!placed.ok) {
      return jsonError(placed.status === 404 ? (spaceFolderId ? "space folder not found" : "space not found") : placed.error, placed.status);
    }
    spaceId = placed.spaceId;
  }

  try {
    // The create half of P3: the folder's Space is read under a share lock
    // inside the write, so a move of that folder can never leave this file in
    // the Space the folder just left.
    const entry = await prisma.$transaction(async (tx) => {
      let landedSpaceId = spaceId;
      if (spaceFolderId) {
        const parent = await lockParentFolder(tx, orgId, spaceFolderId);
        if (!parent) throw new PlacementConflict("That folder just moved or went to Trash. Pick the place again.");
        landedSpaceId = parent.spaceId;
      }
      return tx.fileEntry.create({
        data: { organizationId: orgId, name, mimeType, size, url,
          s3Key, folderId, spaceId: landedSpaceId, spaceFolderId, uploadedById: userId, description },
      });
    });
    return jsonSuccess(entry, 201);
  } catch (err) {
    if (err instanceof PlacementConflict) return jsonError(err.message, err.status);
    throw err;
  }
}
