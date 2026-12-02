// Team report 2026-12-02, two Board bugs:
// 1. Scrolled down a long Board, the column names were gone, so nobody could
//    tell In Progress from In QA. The names now stick to the top of the
//    columns' own scroll box.
// 2. Tabs named for one person showed everyone's tasks: the filter set on a
//    shared view stayed with the person who set it, and only the closed
//    filter panel said so. The toolbar now says so, with Save for everyone.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

describe("Board column names stay in view", () => {
  const kanban = read("src/components/board-view/board-kanban-view.tsx");

  it("the columns scroll in one box, both ways, so a sticky name has something to stick to", () => {
    // overflow-x-auto alone made the row a scroll box that never scrolled
    // up and down, so a sticky name inside it stuck to nothing.
    expect(kanban).not.toMatch(/className="flex gap-3 overflow-x-auto/);
    // Without min-h-0 the root grows to every card, the box with it, and the
    // page scrolls instead of the box (the review of a3c97328).
    expect(kanban).toMatch(/<div className="flex min-h-0 flex-1 flex-col gap-2">/);
    expect(kanban).toMatch(/className="min-h-80 flex-1 overflow-auto pb-2"/);
    expect(kanban).toMatch(/className="flex min-h-full w-max min-w-full gap-3"/);
  });

  it("each column's name is sticky and opaque, so cards scroll under it unseen", () => {
    const header = kanban.match(/className="(sticky top-0[^"]*)"/);
    expect(header).not.toBeNull();
    const cls = header![1];
    expect(cls).toMatch(/\bz-10\b/);
    expect(cls).toMatch(/color-mix\(in_srgb,var\(--color-zinc-100\)_60%,var\(--color-app\)\)/);
    expect(cls).toMatch(/dark:bg-subtle/);
    // A see-through tint (bg-x/60) would let the cards show through.
    expect(cls).not.toMatch(/bg-[a-z]+-\d+\/\d+/);
  });

  it("the List page and the Personal List give a Board a bounded height", () => {
    const listPage = read("src/app/(dashboard)/boards/[slug]/page.tsx");
    expect(listPage).toMatch(/activeView\?\.type === "KANBAN" \? " flex min-h-0 flex-col" : ""/);
    // <main> is the Personal List's scroller and the page renders straight
    // into it, so a Board there needs its own full-height column above the
    // wrapper; every other view keeps the old layout ("contents").
    const personal = read("src/app/(dashboard)/my-work/personal/page.tsx");
    expect(personal).toMatch(/const isKanban = activeView\?\.type === "KANBAN";/);
    expect(personal).toMatch(/<div className=\{isKanban \? "flex h-full flex-col" : "contents"\}>/);
    expect(personal).toMatch(/isKanban \? " flex flex-col" : ""/);
  });

  it("the drop line sits above the cards but under the stuck name", () => {
    expect(kanban).toMatch(/absolute inset-x-1 z-\[1\] h-0\.5/);
  });
});

describe("A filter only you see says so in the toolbar", () => {
  const bar = read("src/components/board-view/board-filter-bar.tsx");
  const menu = bar.slice(bar.indexOf("export function FilterMenu"));
  const canvas = read("src/components/board-view/board-canvas.tsx");

  it("the chip itself reads Only you, panel open or closed, in every toolbar", () => {
    expect(menu).toMatch(/const onlyYou = Boolean\(personal\?\.onlyYou\);/);
    expect(menu).toMatch(/\{onlyYou \? <span[^>]*>\{active \? "· " : ""\}Only you<\/span> : null\}/);
    expect(menu).toMatch(/aria-label=\{onlyYou \? "Filter, only you see it" : "Filter"\}/);
  });

  it("puts Reset and Save for everyone beside the chip only where the toolbar has room", () => {
    expect(menu).toMatch(/const ownActions = personal\?\.onlyYou && personal\.inlineActions && !open \?/);
    // The Table toolbar is one full row; the panel offers both there.
    expect(canvas).toMatch(/inlineActions: viewType !== "TABLE"/);
    const from = menu.indexOf("const ownActions");
    const actions = menu.slice(from, menu.indexOf("return (", from));
    expect(actions).toMatch(/onClick=\{personal\.onReset\}/);
    expect(actions).toMatch(/\{personal\.canSave \? \(/);
    expect(actions).toMatch(/onClick=\{personal\.onSave\}/);
    // The page's one blue primary is "+ Task"; this is a quiet text button.
    expect(actions).not.toMatch(/bg-\[var\(--os-brand\)\]/);
  });

  it("compares what the filters show, not how they are written", () => {
    expect(canvas).toMatch(/onlyYou: !sameEffectiveFilters\(filters, viewFilters\)/);
    expect(canvas).toMatch(/const raw = sameEffectiveFilters\(next, base\) \? null : serializeFilters\(next\);/);
  });

  it("says saved for everyone only once the view holds the filter", () => {
    const save = canvas.slice(canvas.indexOf("const saveFiltersForEveryone"), canvas.indexOf("const resetOwnFilters"));
    const landed = save.indexOf("if (!landed) return;");
    expect(landed).toBeGreaterThan(-1);
    expect(save.indexOf("setViewFilters(chosen)")).toBeGreaterThan(landed);
    expect(save.indexOf('toast("Filter saved for everyone')).toBeGreaterThan(landed);
    expect(save).toMatch(/if \(liveViewId\.current === viewId\) setViewFilters\(chosen\);/);
  });
});
