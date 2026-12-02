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
    const personal = read("src/app/(dashboard)/my-work/personal/page.tsx");
    expect(personal).toMatch(/activeView\?\.type === "KANBAN" \? " flex flex-col" : ""/);
  });
});

describe("A filter only you see says so in the toolbar", () => {
  const bar = read("src/components/board-view/board-filter-bar.tsx");
  const menu = bar.slice(bar.indexOf("export function FilterMenu"));

  it("shows the notice beside the chip while the panel is closed", () => {
    expect(menu).toMatch(/const ownNotice = personal\?\.onlyYou && !open \?/);
    const notice = menu.indexOf("{ownNotice}");
    const chip = menu.indexOf('aria-label="Filter"');
    expect(notice).toBeGreaterThan(-1);
    expect(notice).toBeLessThan(chip);
  });

  it("offers Reset to everyone and Save for everyone only to those who may save", () => {
    const notice = menu.slice(menu.indexOf("const ownNotice"), menu.indexOf("{ownNotice}"));
    expect(notice).toMatch(/onClick=\{personal\.onReset\}/);
    expect(notice).toMatch(/\{personal\.canSave \? \(/);
    expect(notice).toMatch(/onClick=\{personal\.onSave\}/);
    // The page's one blue primary is "+ Task"; this is a quiet text button.
    expect(notice).not.toMatch(/bg-\[var\(--os-brand\)\]/);
  });
});
