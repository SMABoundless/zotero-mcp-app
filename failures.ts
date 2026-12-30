// What to say when a service cannot be reached, or its reply cannot be read.
// Node's own messages for these are "fetch failed", "terminated" and a JSON
// parser's complaint. A request that changes the library needs more care: when
// the connection fails after it was sent, or no answer comes in time, the change
// may have been made.
import { REQUEST_TIMEOUT_MS } from "./rate-limit.js";

/** Codes that mean the connection was never made, so the request was not sent */
const NEVER_SENT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

const PERHAPS_CHANGED = "so the change may or may not have been made. Check the library before trying again.";

export interface Sent {
  /** The service asked, as the user knows it */
  service: string;
  /** True when the request changes something */
  changes: boolean;
  /** How long the service had to answer */
  limitMs: number;
}

/** What was sent to Zotero, as these messages need it. */
export const toZotero = (method = "GET"): Sent => ({ service: "Zotero", changes: method.toUpperCase() !== "GET", limitMs: REQUEST_TIMEOUT_MS });

/**
 * A change was sent, and whether it was made is not known. It has to be told
 * apart from a change that was refused or never sent: this one may need undoing.
 */
export class Unconfirmed extends Error {
  constructor(/** What went wrong, without the advice that follows it in the message */ readonly what: string, options?: ErrorOptions) {
    super(`${what}, ${PERHAPS_CHANGED}`, options);
    this.name = "Unconfirmed";
  }
}

const causeCode = (e: unknown): string | undefined => {
  const code = e instanceof Error ? (e.cause as { code?: unknown } | undefined)?.code : undefined;
  return typeof code === "string" ? code : undefined;
};

/** The error to throw when `fetch` failed, the connection closed partway through the reply, or time ran out. */
function explain(e: unknown, { service, changes, limitMs }: Sent, replyBegun: boolean): unknown {
  if (e instanceof Error && e.name === "TimeoutError") {
    const what = `${service} did not answer within ${limitMs / 1000} seconds`;
    return changes ? new Unconfirmed(what, { cause: e }) : new Error(`${what}. Try again shortly.`, { cause: e });
  }
  // Not from the connection: a refusal by the pacer (rate-limit.ts), which already says what happened
  if (!(e instanceof TypeError)) return e;
  const code = causeCode(e);
  const why = code ? ` (${code})` : "";
  if (changes && (replyBegun || !code || !NEVER_SENT.has(code))) {
    return new Unconfirmed(`The connection to ${service} failed${why} before the change was confirmed`, { cause: e });
  }
  if (replyBegun) return new Error(`The connection to ${service} closed before the whole reply arrived. Try again shortly.`, { cause: e });
  return new Error(`Could not reach ${service}${why}${changes ? ", so this request was not carried out" : ""}. Check the network connection and try again.`, { cause: e });
}

/** Waits for a request, and explains one that failed or ran out of time. */
export async function reached(request: Promise<Response>, sent: Sent): Promise<Response> {
  try {
    return await request;
  } catch (e) {
    throw explain(e, sent, false);
  }
}

/** The whole text of a reply. */
export async function replyText(res: Response, sent: Sent): Promise<string> {
  try {
    return await res.text();
  } catch (e) {
    throw explain(e, sent, true);
  }
}

/** The error to throw when a reply that reports success is not what was asked for, such as a web page. */
export function unreadable({ service, changes }: Sent): Error {
  const what = `${service} sent a reply that could not be read`;
  return changes ? new Unconfirmed(what) : new Error(`${what}. It may be down for maintenance; try again shortly.`);
}

/** The JSON in a reply that reports success. */
export function replyJson(text: string, sent: Sent): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw unreadable(sent);
  }
}
