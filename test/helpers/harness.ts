// A real MCP client connected to the real server in memory, with Zotero replaced.
//
// Every request the server makes goes through `globalThis.fetch`, so swapping
// that for a table of canned replies exercises the whole path a host uses:
// tool lookup, input checking, the handler and the result. Nothing here
// touches the network or a real library.
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Opener } from "../../desktop.js";
import { createServer, forgetSwitches, zoteroPacer } from "../../server.js";

export interface Call {
  method: string;
  url: URL;
  headers: Headers;
  /** Parsed JSON body of a POST or PATCH; undefined otherwise */
  body?: unknown;
}

export interface Route {
  match: (call: Call) => boolean;
  /** The JSON to reply with, or a function of the request */
  reply: unknown | ((call: Call) => unknown);
  status?: number;
  /** Headers of the reply, or a function of the request for those that depend on it */
  headers?: Record<string, string> | ((call: Call) => Record<string, string>);
}

export interface Harness {
  client: Client;
  /** Every request the server made, in order */
  calls: Call[];
  /** Requests no route matched. A test should end with none. */
  unmatched: Call[];
  /** The file this server records its changes in: a scratch file, never the app's own */
  changeLog: string;
  close: () => Promise<void>;
}

const SETTINGS = ["ZOTERO_API_KEY", "ZOTERO_USER_ID", "ZOTERO_GROUP_IDS", "ZOTERO_DEFAULT_LIBRARY", "ZOTERO_CHANGE_LOG", "ZOTERO_WRITE_LIBRARIES", "ZOTERO_READ_ONLY", "ZOTERO_ALLOW_CHANGES"] as const;

/**
 * Starts a server and client with made-up settings, and `fetch` answering from `routes` (first match wins).
 * The server can open nothing on this computer unless a test passes its own stand-in as `open`.
 */
export async function startHarness(routes: Route[], env: Partial<Record<(typeof SETTINGS)[number], string>> = {}, open?: Opener): Promise<Harness> {
  const calls: Call[] = [];
  const unmatched: Call[] = [];
  const realFetch = globalThis.fetch;
  const saved = Object.fromEntries(SETTINGS.map(k => [k, process.env[k]]));
  // Each server gets its own empty change log, so a test never writes to the app's real one
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "zotero-changes-"));
  const changeLog = path.join(scratch, "changes.jsonl");
  // Unless a test says otherwise, changing and removing start switched on, as they were before there were limits (write-limits.ts)
  const settings = { ZOTERO_API_KEY: "test-key-not-real", ZOTERO_USER_ID: "111", ZOTERO_CHANGE_LOG: changeLog, ZOTERO_ALLOW_CHANGES: "1", ...env };
  for (const k of SETTINGS) {
    if (settings[k] === undefined) delete process.env[k];
    else process.env[k] = settings[k];
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const call: Call = { method: init?.method ?? "GET", url, headers: new Headers(init?.headers), body };
    calls.push(call);
    const route = routes.find(r => r.match(call));
    if (!route) {
      unmatched.push(call);
      return new Response(JSON.stringify({ error: "no canned reply for this request" }), { status: 599 });
    }
    const payload = typeof route.reply === "function" ? (route.reply as (c: Call) => unknown)(call) : route.reply;
    const status = route.status ?? 200;
    // A reply with no content may not carry a body
    const text = status === 204 ? null : typeof payload === "string" ? payload : JSON.stringify(payload);
    return new Response(text, {
      status,
      headers: { "content-type": "application/json", ...(typeof route.headers === "function" ? route.headers(call) : route.headers) },
    });
  }) as typeof fetch;

  // A wait one test's replies asked for must not hold up the next test
  zoteroPacer.reset();
  // Nor may what one test switched carry over: each server starts as a restarted one does
  forgetSwitches();
  const server = createServer({ open });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

  return {
    client,
    calls,
    unmatched,
    changeLog,
    close: async () => {
      await client.close();
      await server.close();
      globalThis.fetch = realFetch;
      fs.rmSync(scratch, { recursive: true, force: true });
      for (const k of SETTINGS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    },
  };
}

/** The JSON a tool returned as its text. */
export function jsonOf<T = Record<string, unknown>>(result: { content?: unknown }): T {
  const content = (result.content ?? []) as { type: string; text?: string }[];
  return JSON.parse(content.find(c => c.type === "text")?.text ?? "null") as T;
}

/** Matches a request by method and path, e.g. on("GET", "/users/111/items/top"). */
export const on = (method: string, path: string) => (call: Call): boolean =>
  call.method === method && call.url.pathname === path;
