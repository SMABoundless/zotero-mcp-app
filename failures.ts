// What to say when a service cannot be reached, or its reply cannot be read.
// Node's own messages for these are "fetch failed", "terminated" and a JSON
// parser's complaint. A request that changes the library needs more care: when
// the connection fails after it was sent, the change may have been made.

/** Codes that mean the connection was never made, so the request was not sent */
const NEVER_SENT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

const PERHAPS_CHANGED = "so the change may or may not have been made. Check the library before trying again.";

export interface Sent {
  /** The service asked, as the user knows it */
  service: string;
  /** True when the request changes something */
  changes: boolean;
}

/** What was sent to Zotero, as these messages need it. */
export const toZotero = (method = "GET"): Sent => ({ service: "Zotero", changes: method.toUpperCase() !== "GET" });

const causeCode = (e: unknown): string | undefined => {
  const code = e instanceof Error ? (e.cause as { code?: unknown } | undefined)?.code : undefined;
  return typeof code === "string" ? code : undefined;
};

/** The error to throw when `fetch` failed, or the connection closed partway through the reply. */
function connectionError(e: unknown, { service, changes }: Sent, replyBegun: boolean): Error {
  const code = causeCode(e);
  const why = code ? ` (${code})` : "";
  if (changes && (replyBegun || !code || !NEVER_SENT.has(code))) {
    return new Error(`The connection to ${service} failed${why} before the change was confirmed, ${PERHAPS_CHANGED}`, { cause: e });
  }
  if (replyBegun) return new Error(`The connection to ${service} closed before the whole reply arrived. Try again shortly.`, { cause: e });
  return new Error(`Could not reach ${service}${why}${changes ? ", so this request was not carried out" : ""}. Check the network connection and try again.`, { cause: e });
}

/** Errors that already say what happened: a time limit reached, or a refusal by the pacer (rate-limit.ts). */
const alreadyClear = (e: unknown): boolean => e instanceof Error && (e.name === "TimeoutError" || !(e instanceof TypeError));

/** Waits for a request, and explains a connection that failed. */
export async function reached(request: Promise<Response>, sent: Sent): Promise<Response> {
  try {
    return await request;
  } catch (e) {
    throw alreadyClear(e) ? e : connectionError(e, sent, false);
  }
}

/** The whole text of a reply. */
export async function replyText(res: Response, sent: Sent): Promise<string> {
  try {
    return await res.text();
  } catch (e) {
    throw alreadyClear(e) ? e : connectionError(e, sent, true);
  }
}

/** The error to throw when a reply that reports success is not what was asked for, such as a web page. */
export function unreadable({ service, changes }: Sent): Error {
  return new Error(changes
    ? `${service} sent a reply that could not be read, ${PERHAPS_CHANGED}`
    : `${service} sent a reply that could not be read. It may be down for maintenance; try again shortly.`);
}

/** The JSON in a reply that reports success. */
export function replyJson(text: string, sent: Sent): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw unreadable(sent);
  }
}
