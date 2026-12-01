import { describe, expect, it } from "vitest";
import { ThumbSkipped, createThumbScheduler } from "./thumb-scheduler";

type Pending = { input: string; signal: AbortSignal; resolve: (u: string) => void; reject: (e: unknown) => void };

function harness(concurrency = 2, maxCached = 3) {
  const pending: Pending[] = [];
  const revoked: string[] = [];
  const s = createThumbScheduler<string>({
    concurrency,
    maxCached,
    render: (input, signal) => new Promise<string>((resolve, reject) => { pending.push({ input, signal, resolve, reject }); }),
    revoke: (u) => { revoked.push(u); },
  });
  return { s, pending, revoked };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("PDF picture queue", () => {
  it("renders at most `concurrency` at once and starts the next as one finishes", async () => {
    const { s, pending } = harness(2);
    const a = s.request("a", "A"); s.request("b", "B"); s.request("c", "C");
    expect(pending.map((p) => p.input)).toEqual(["A", "B"]);
    pending[0].resolve("blob:a");
    await expect(a.promise).resolves.toBe("blob:a");
    await tick();
    expect(pending.map((p) => p.input)).toEqual(["A", "B", "C"]);
  });

  it("renders one file once, however many tiles ask, and serves the cache after", async () => {
    const { s, pending } = harness(2);
    const one = s.request("a", "A");
    const two = s.request("a", "A");
    expect(pending).toHaveLength(1);
    pending[0].resolve("blob:a");
    await expect(one.promise).resolves.toBe("blob:a");
    await expect(two.promise).resolves.toBe("blob:a");
    expect(s.peek("a")).toBe("blob:a");
    await expect(s.request("a", "A").promise).resolves.toBe("blob:a");
    expect(pending).toHaveLength(1);
  });

  it("takes a job out of the queue when its only tile leaves before its turn", async () => {
    const { s, pending } = harness(1);
    s.request("a", "A");
    const b = s.request("b", "B");
    b.release();
    await expect(b.promise).rejects.toBeInstanceOf(ThumbSkipped);
    pending[0].resolve("blob:a");
    await tick();
    expect(pending.map((p) => p.input)).toEqual(["A"]);
    // Asked again later, it queues afresh: a skip is not a failure.
    expect(s.peek("b")).toBeUndefined();
    s.request("b", "B");
    await tick();
    expect(pending.map((p) => p.input)).toEqual(["A", "B"]);
  });

  it("keeps a shared job while one tile still wants it", async () => {
    const { s, pending } = harness(1);
    s.request("a", "A");
    const b1 = s.request("b", "B");
    const b2 = s.request("b", "B");
    b1.release();
    pending[0].resolve("blob:a");
    await tick();
    expect(pending.map((p) => p.input)).toEqual(["A", "B"]);
    pending[1].resolve("blob:b");
    await expect(b2.promise).resolves.toBe("blob:b");
  });

  it("aborts a render whose tiles all left, frees its picture and does not mark it failed", async () => {
    const { s, pending, revoked } = harness(1);
    const a = s.request("a", "A");
    a.release();
    expect(pending[0].signal.aborted).toBe(true);
    pending[0].resolve("blob:late");
    await expect(a.promise).rejects.toBeInstanceOf(ThumbSkipped);
    expect(revoked).toEqual(["blob:late"]);
    expect(s.peek("a")).toBeUndefined();
  });

  it("does not try a failed file again in the same visit", async () => {
    const { s, pending } = harness(1);
    const a = s.request("a", "A");
    pending[0].reject(new Error("not a PDF"));
    await expect(a.promise).rejects.toThrow("not a PDF");
    expect(s.peek("a")).toBe("failed");
    await expect(s.request("a", "A").promise).rejects.toThrow();
    expect(pending).toHaveLength(1);
  });

  it("tries a file again after a failure that is not for good (a network error, a timeout)", async () => {
    const pending: Pending[] = [];
    const s = createThumbScheduler<string>({
      concurrency: 1,
      maxCached: 3,
      render: (input, signal) => new Promise<string>((resolve, reject) => { pending.push({ input, signal, resolve, reject }); }),
      revoke: () => {},
      isPermanent: (e) => e instanceof Error && e.name === "InvalidPDFException",
    });
    const first = s.request("a", "A");
    pending[0].reject(new Error("offline"));
    await expect(first.promise).rejects.toThrow("offline");
    expect(s.peek("a")).toBeUndefined();
    const second = s.request("a", "A");
    await tick();
    expect(pending).toHaveLength(2);
    const bad = new Error("not a PDF"); bad.name = "InvalidPDFException";
    pending[1].reject(bad);
    await expect(second.promise).rejects.toThrow("not a PDF");
    expect(s.peek("a")).toBe("failed");
  });

  it("keeps at most `maxCached` pictures, dropping and freeing the least recently used", async () => {
    const { s, pending, revoked } = harness(4, 2);
    s.request("a", "A"); s.request("b", "B");
    pending[0].resolve("blob:a"); pending[1].resolve("blob:b");
    await tick();
    // Using "a" again makes "b" the oldest.
    await s.request("a", "A").promise;
    s.request("c", "C");
    pending[2].resolve("blob:c");
    await tick();
    expect(revoked).toEqual(["blob:b"]);
    expect(s.peek("a")).toBe("blob:a");
    expect(s.peek("b")).toBeUndefined();
    expect(s.peek("c")).toBe("blob:c");
  });
});
