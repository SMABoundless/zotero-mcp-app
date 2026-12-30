// Keeping to the pace Zotero asks of its clients. Every request to the Web API
// goes through one pacer, which follows the four rules in Zotero's
// documentation (Web API basics, "Rate Limiting"):
//
//   1. No more than 4 requests at a time.
//   2. A `Backoff: <seconds>` header, on any reply, means: send nothing more
//      for that long.
//   3. `429 Too Many Requests` means: wait `Retry-After` seconds (or longer and
//      longer, when it gives none), try again, and ask more slowly from then on.
//   4. `503` with `Retry-After` means the server is under maintenance: wait
//      and try again.
//
// A tool call cannot wait for ever, so the waiting for one request has a
// limit. Past it the request fails with a message that says how long Zotero
// asked for, and later requests fail the same way until that time is up,
// without being sent. Nothing here knows what a request is for.

/** The most requests Zotero wants from one client at the same time */
export const MAX_CONCURRENT = 4;
/** The most objects Zotero accepts in one write */
export const MAX_PER_WRITE = 50;
/** How often a refused request is sent again */
export const MAX_RETRIES = 3;
/** The longest one request waits, in all, before it gives up */
export const MAX_WAIT_MS = 20_000;
/** How long Zotero has to answer one request, the whole reply included. Its slowest answers take a few seconds. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** After a 429, requests go one at a time for this long */
export const SLOW_FOR_MS = 60_000;

/** A list cut into pieces Zotero accepts in one write. */
export function inBatches<T>(list: T[], size = MAX_PER_WRITE): T[][] {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));
}

/** Zotero asked for a longer wait than a tool call can sit through, or kept refusing. */
export class ZoteroBusy extends Error {
  constructor(message: string, /** How long to wait before trying again, in seconds */ readonly waitSeconds: number) {
    super(message);
    this.name = "ZoteroBusy";
  }
}

/**
 * The seconds in a `Backoff` or `Retry-After` header. `Retry-After` may also be
 * a date. Null when the header is missing or cannot be read.
 */
export function headerSeconds(value: string | null, now: number): number | null {
  if (value === null || value.trim() === "") return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, (date - now) / 1000);
}

export interface PacerOptions {
  /** Sends one request. Looked up at each call, so a test can replace it. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxConcurrent?: number;
  maxRetries?: number;
  maxWaitMs?: number;
}

export interface Pacer {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Forgets every wait Zotero asked for. For tests. */
  reset: () => void;
}

const inWords = (seconds: number): string => {
  const whole = Math.max(1, Math.ceil(seconds));
  return whole < 120 ? `${whole} ${whole === 1 ? "second" : "seconds"}` : `${Math.ceil(whole / 60)} minutes`;
};

export function createPacer(options: PacerOptions = {}): Pacer {
  const send = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT;
  const maxRetries = options.maxRetries ?? MAX_RETRIES;
  const maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS;

  /** No request is sent before this time */
  let resumeAt = 0;
  /** Until this time, requests go one at a time */
  let slowUntil = 0;
  let running = 0;
  const waiting: Array<() => void> = [];

  const room = (): boolean => running < (now() < slowUntil ? 1 : maxConcurrent);
  const takeTurn = async (): Promise<void> => {
    // Checked again after each wake-up: the limit may have dropped while this request waited
    while (!room()) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
  };
  const endTurn = (): void => {
    running--;
    // Everyone waiting looks again; those there is no room for wait on
    for (const wake of waiting.splice(0)) wake();
  };

  /** Waits until Zotero's requested pause is over, or refuses if that is too long to sit through. */
  const holdOff = async (waited: { ms: number }, sent: boolean): Promise<void> => {
    for (let wait = resumeAt - now(); wait > 0; wait = resumeAt - now()) {
      if (waited.ms + wait > maxWaitMs) {
        throw new ZoteroBusy(
          `Zotero asked this app to wait ${inWords(wait / 1000)} before its next request, because its servers are busy or the app has asked too much too fast. ` +
          `${sent ? "This request was refused and was not carried out" : "This request was not sent"}. Try again in about ${inWords(wait / 1000)}.`,
          Math.ceil(wait / 1000),
        );
      }
      waited.ms += wait;
      await sleep(wait);
    }
  };

  const paced = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? "GET").toUpperCase();
    const waited = { ms: 0 };
    await takeTurn();
    try {
      for (let attempt = 0; ; attempt++) {
        await holdOff(waited, attempt > 0);
        // Each try has its own time limit, which starts here: time spent waiting for a turn, or because Zotero asked, does not count
        const res = await send(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        const backoff = headerSeconds(res.headers.get("Backoff"), now());
        if (backoff) resumeAt = Math.max(resumeAt, now() + backoff * 1000);

        const retryAfter = headerSeconds(res.headers.get("Retry-After"), now());
        // A 503 is only sent again when Zotero says when, or when sending it twice can do no harm
        const refused = res.status === 429 || (res.status === 503 && (retryAfter !== null || method === "GET"));
        if (!refused) return res;
        if (res.status === 429) slowUntil = now() + SLOW_FOR_MS;
        if (attempt >= maxRetries) {
          throw new ZoteroBusy(
            `Zotero refused this request ${attempt + 1} times (${res.status === 429 ? "too many requests" : "its servers are unavailable"}), so it was not carried out. Wait a minute and try again.`,
            60,
          );
        }
        // With no time given, each wait is twice the last: 1, 2, 4 seconds
        const pause = retryAfter ?? 2 ** attempt;
        resumeAt = Math.max(resumeAt, now() + pause * 1000);
      }
    } finally {
      endTurn();
    }
  };

  return {
    fetch: paced,
    reset: () => { resumeAt = 0; slowUntil = 0; },
  };
}
