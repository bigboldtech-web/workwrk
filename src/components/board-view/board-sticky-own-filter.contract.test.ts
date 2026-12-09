// Team report 2026-12-02, two Board bugs:
// 1. Scrolled down a long Board, the column names were gone, so nobody could
//    tell In Progress from In QA. Since founder 2026-12-09 ("only scroll that
//    particular section"), each column scrolls on its own: its name sits
//    above its cards and never scrolls, and the Board scrolls sideways only.
// 2. Tabs named for one person showed everyone's tasks: the filter set on a
//    shared view stayed with the person who set it, and only the closed
//    filter panel said so. The toolbar now says so, with Save for everyone.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

describe("Board column names stay in view", () => {
  const kanban = read("src/components/board-view/board-kanban-view.tsx");

  it("the Board box is exactly as tall as it is given and scrolls sideways only", () => {
    // Without min-h-0 the root grows to every card, the box with it, and the
    // page scrolls instead of the columns (the review of a3c97328).
    expect(kanban).toMatch(/<div className="flex min-h-0 flex-1 flex-col gap-2">/);
    // A flex box, so the row of columns is stretched to its height; never
    // scrolling up and down itself, so no column can carry another with it.
    expect(kanban).toMatch(/className="flex min-h-80 flex-1 overflow-x-auto overflow-y-hidden pb-2"/);
    // shrink-0: the row keeps every column's width and the box scrolls to it.
    expect(kanban).toMatch(/className="flex w-max min-w-full shrink-0 gap-3"/);
    expect(kanban).not.toMatch(/className="min-h-80 flex-1 overflow-auto pb-2"/);
  });

  it("each column fills that height, its name fixed above, and only its cards scroll", () => {
    // min-h-0: a column may be shorter than its cards, so they overflow into
    // the column's own scroller instead of stretching the row.
    expect(kanban).toMatch(/className=\{`group\/col flex min-h-0 flex-col w-\[300px\] flex-shrink-0 /);
    // The name: out of the cards' scroller, never shrunk, never sticky.
    const header = kanban.match(/className="(-mt-1 flex shrink-0 items-center gap-2[^"]*)"/);
    expect(header).not.toBeNull();
    expect(header![1]).not.toMatch(/\bsticky\b/);
    // The cards: the column's one scroller, taking the height left.
    const cards = kanban.match(/className="(relative -mx-1 min-h-\[40px\] flex-1 [^"]*)"/);
    expect(cards).not.toBeNull();
    expect(cards![1]).toMatch(/\boverflow-y-auto\b/);
    // Room inside the scroll edge for a selected card's ring and the drop
    // line above the first card, which the scroller would clip.
    expect(cards![1]).toMatch(/\bpx-1\b/);
    expect(cards![1]).toMatch(/\bpt-1\.5\b/);
    // overscroll-contain would also stop a sideways swipe over a column
    // from moving the Board.
    expect(cards![1]).not.toMatch(/overscroll-contain/);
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

  it("the drop line sits above the cards", () => {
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
