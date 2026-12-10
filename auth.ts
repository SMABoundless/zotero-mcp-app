// Who may use the server when it is reached over the network.
//
// The server can read and change a Zotero library, so over HTTP it must not be
// open to anyone who finds its address. With MCP_AUTH_TOKEN set, every request
// has to carry that secret. Without it, the server listens only on this
// computer.
import { timingSafeEqual } from "node:crypto";

export interface AccessSettings {
  /** The shared secret, or null when none is set */
  token: string | null;
  /** The address to listen on: every network interface with a secret, this computer only without */
  host: "0.0.0.0" | "127.0.0.1";
  /** Set when the settings cannot be used safely; the server should not start */
  problem: string | null;
}

export function accessSettings(env: Record<string, string | undefined>): AccessSettings {
  const token = env.MCP_AUTH_TOKEN?.trim() || null;
  if (token && token.length < 16) {
    return { token, host: "127.0.0.1", problem: "MCP_AUTH_TOKEN is too short. Use at least 16 characters." };
  }
  // RENDER is set by Render on its servers, which are reachable by anyone
  if (!token && env.RENDER) {
    return {
      token: null,
      host: "127.0.0.1",
      problem: "MCP_AUTH_TOKEN is not set. On a public host the server would let anyone read and change the library, so it will not start without one.",
    };
  }
  return { token, host: token ? "0.0.0.0" : "127.0.0.1", problem: null };
}

/** The secret a request carries: "Authorization: Bearer <secret>", or "?key=<secret>" in the address. */
export function presentedToken(authorization: string | undefined, key: unknown): string | null {
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization?.trim() ?? "");
  if (bearer) return bearer[1].trim();
  return typeof key === "string" && key.length > 0 ? key : null;
}

/** True when no secret is required, or the one presented matches. */
export function isAllowed(token: string | null, presented: string | null): boolean {
  if (!token) return true;
  if (!presented) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
}
