// The queue behind PDF page-1 pictures in a drive's grid (PdfThumb).
//
// A folder can hold hundreds of PDFs, and each picture costs a download and a
// render. So: at most `concurrency` render at once; one file is rendered once
// however many tiles ask (the same key shares one job); a tile that scrolls
// away or unmounts before its turn takes its job out of the queue, and one
// that leaves mid-render aborts it; a picture is kept for the visit, the
// oldest dropped (and its object URL freed) past `maxCached`; a file that
// failed for good (`isPermanent`: not a readable PDF, over the cap) is not
// tried again in the same visit, while a network error or a timeout is.
//
// Pure: the renderer and the URL release are injected, so a unit test drives
// it with fakes (thumb-scheduler.test.ts).

export interface ThumbScheduler<I> {
  /** A picture for `key`: from the cache, from the job already running, or a new queued job. */
  request(key: string, input: I): { promise: Promise<string>; release: () => void };
  /** What is known without asking: the picture, "failed", or undefined. */
  peek(key: string): string | "failed" | undefined;
}

type Entry = {
  wanted: number;
  started: boolean;
  controller: AbortController;
  promise: Promise<string>;
  resolve: (url: string) => void;
  reject: (e: unknown) => void;
  input: unknown;
};

export class ThumbSkipped extends Error {
  constructor() { super("thumbnail no longer wanted"); this.name = "ThumbSkipped"; }
}

export function createThumbScheduler<I>(opts: {
  concurrency: number;
  maxCached: number;
  render: (input: I, signal: AbortSignal) => Promise<string>;
  revoke: (url: string) => void;
  /** Whether a failure is for good. Default: every failure is. */
  isPermanent?: (err: unknown) => boolean;
}): ThumbScheduler<I> {
  const permanent = opts.isPermanent ?? (() => true);
  const cache = new Map<string, string>();
  const failed = new Set<string>();
  const inflight = new Map<string, Entry>();
  const queue: string[] = [];
  let active = 0;

  const remember = (key: string, url: string) => {
    cache.delete(key);
    cache.set(key, url);
    while (cache.size > opts.maxCached) {
      const oldest = cache.keys().next().value as string;
      const old = cache.get(oldest);
      cache.delete(oldest);
      if (old) opts.revoke(old);
    }
  };

  const pump = () => {
    while (active < opts.concurrency && queue.length > 0) {
      const key = queue.shift()!;
      const e = inflight.get(key);
      if (!e || e.started) continue;
      e.started = true;
      active += 1;
      opts.render(e.input as I, e.controller.signal)
        .then((url) => {
          if (e.controller.signal.aborted) { opts.revoke(url); e.reject(new ThumbSkipped()); return; }
          remember(key, url);
          e.resolve(url);
        })
        .catch((err: unknown) => {
          if (!e.controller.signal.aborted && permanent(err)) failed.add(key);
          e.reject(e.controller.signal.aborted ? new ThumbSkipped() : err);
        })
        .finally(() => {
          active -= 1;
          if (inflight.get(key) === e) inflight.delete(key);
          pump();
        });
    }
  };

  return {
    peek(key) {
      const url = cache.get(key);
      if (url) return url;
      return failed.has(key) ? "failed" : undefined;
    },
    request(key, input) {
      const hit = cache.get(key);
      if (hit) {
        remember(key, hit);
        return { promise: Promise.resolve(hit), release: () => {} };
      }
      if (failed.has(key)) return { promise: Promise.reject(new Error("thumbnail failed earlier")), release: () => {} };
      let e = inflight.get(key);
      if (e) {
        e.wanted += 1;
      } else {
        let resolve!: (url: string) => void;
        let reject!: (err: unknown) => void;
        const promise = new Promise<string>((res, rej) => { resolve = res; reject = rej; });
        // Nobody may be listening by the time a skipped job settles.
        promise.catch(() => {});
        e = { wanted: 1, started: false, controller: new AbortController(), promise, resolve, reject, input };
        inflight.set(key, e);
        queue.push(key);
        pump();
      }
      const entry = e;
      let released = false;
      return {
        promise: entry.promise,
        release: () => {
          if (released) return;
          released = true;
          entry.wanted -= 1;
          if (entry.wanted > 0) return;
          if (inflight.get(key) === entry) inflight.delete(key);
          if (!entry.started) {
            const i = queue.indexOf(key);
            if (i >= 0) queue.splice(i, 1);
            entry.reject(new ThumbSkipped());
          } else {
            entry.controller.abort();
          }
        },
      };
    },
  };
}
