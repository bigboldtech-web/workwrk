// The rendered description keeps the empty lines a person typed (team report
// 2026-12-09: "cannot add blank/empty lines"). Rendered in node, no browser.
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownLite } from "./markdown-lite";

const html = (source: string) => renderToStaticMarkup(createElement(MarkdownLite, { source }));
const gaps = (out: string) => [...out.matchAll(/data-blank-lines="(\d+)"[^>]*style="height:(\d+)lh"/g)].map((m) => [Number(m[1]), Number(m[2])]);

describe("MarkdownLite blank lines", () => {
  it("draws the empty lines between paragraphs, one line each", () => {
    const out = html("Intro\n\nForwarded to tickets@:\nPickup delayed\n\n\nAlso done:");
    expect(gaps(out)).toEqual([[1, 1], [2, 2]]);
    expect(out.match(/<p /g)).toHaveLength(3);
  });

  it("draws a long run as one element, not one per line", () => {
    const out = html(`a${"\n".repeat(501)}b`);
    expect(gaps(out)).toEqual([[500, 500]]);
    expect(out.match(/aria-hidden="true"/g)).toHaveLength(1);
  });

  it("draws nothing for empty lines before the first line or after the last", () => {
    expect(gaps(html("\n\n\nonly\n\n"))).toEqual([]);
  });

  it("renders nothing at all for a body of empty lines", () => {
    expect(html("\n \n\t\n")).toBe("");
  });
});
