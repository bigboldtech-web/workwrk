// The one test for "is this a path in this app?", for any value that decides
// where a person is sent (a return link, a card's link, a landing page).
//
// A single leading slash is not enough. Browsers read "/\evil.example" as
// "//evil.example", another host, and drop tabs and newlines from a URL, so
// "/\t/evil.example" is the same trick. Backslashes and control characters
// never appear in a real app path, so any of them refuses the value.
// src/lib/nav/safe-callback.ts applies the same rule (plus its own segment
// list) to /login's callbackUrl.

export function isSameOriginPath(p: unknown): p is string {
  return typeof p === "string" && p.startsWith("/") && !p.startsWith("//") && !/[\\\u0000-\u001f\u007f]/.test(p);
}
