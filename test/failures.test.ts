// What the tools say when the connection fails, or the reply cannot be read.
import assert from "node:assert/strict";
import { test } from "node:test";
import { reached } from "../failures.js";
import { lookup } from "../lookup.js";
import { jsonOf, startHarness } from "./helpers/harness.js";

type Fetch = typeof fetch;

/** The connection fails before any reply, as Node reports it. */
const drops = (code: string): Fetch => (async () => {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
}) as Fetch;

/** The connection closes partway through the reply. */
const cutOff: Fetch = (async () => new Response(new ReadableStream({
  start: controller => controller.enqueue(new TextEncoder().encode('{"a":[')),
  pull: controller => controller.error(new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) })),
}, { highWaterMark: 0 }), { headers: { "content-type": "application/json" } })) as Fetch;

/** A web page, with a status that says all is well. */
const page: Fetch = (async () => new Response("<html><body>Down for maintenance</body></html>", { headers: { "content-type": "text/html" } })) as Fetch;

type Result = { error?: string; message?: string };
const UNSURE = "so the change may or may not have been made. Check the library before trying again.";
const UNREADABLE = "Zotero sent a reply that could not be read";

/** The error from a tool when Zotero answers with `replacement`. */
async function errorOf(replacement: Fetch, name: string, args: Record<string, unknown>): Promise<string | undefined> {
  const h = await startHarness([]);
  // The harness puts the real fetch back when it closes
  globalThis.fetch = replacement;
  try {
    const result = await h.client.callTool({ name, arguments: args });
    assert.equal(result.isError, true);
    return jsonOf<Result>(result).error;
  } finally {
    await h.close();
  }
}

test("a failed read is explained", async () => {
  const search = (f: Fetch) => errorOf(f, "zotero_search", { query: "cats" });
  assert.equal(await search(drops("ECONNRESET")), "Could not reach Zotero (ECONNRESET). Check the network connection and try again.");
  assert.equal(await search(cutOff), "The connection to Zotero closed before the whole reply arrived. Try again shortly.");
  assert.equal(await search(page), `${UNREADABLE}. It may be down for maintenance; try again shortly.`);
});

test("the list of item types and a template are explained the same way", async () => {
  for (const args of [{ itemType: "book" }, {}]) {
    assert.equal(await errorOf(page, "zotero_get_template", args), `${UNREADABLE}. It may be down for maintenance; try again shortly.`);
    assert.equal(await errorOf(drops("ENOTFOUND"), "zotero_get_template", args), "Could not reach Zotero (ENOTFOUND). Check the network connection and try again.");
  }
});

test("a failed change says whether it may have been made", async () => {
  const add = (f: Fetch) => errorOf(f, "zotero_add_collection", { name: "Cats" });
  assert.equal(await add(drops("ENOTFOUND")), "Could not reach Zotero (ENOTFOUND), so this request was not carried out. Check the network connection and try again.");
  assert.equal(await add(drops("ECONNRESET")), `The connection to Zotero failed (ECONNRESET) before the change was confirmed, ${UNSURE}`);
  assert.equal(await add(cutOff), `The connection to Zotero failed (UND_ERR_SOCKET) before the change was confirmed, ${UNSURE}`);
  assert.equal(await add(page), `${UNREADABLE}, ${UNSURE}`);
});

test("an error that already says what happened is left as it is", async () => {
  const busy = new Error("Zotero asked this app to wait");
  await assert.rejects(reached(Promise.reject(busy), { service: "Zotero", changes: true }), e => e === busy);
});

test("a lookup names the site that failed", async t => {
  const saved = globalThis.fetch;
  t.after(() => { globalThis.fetch = saved; });
  const doi = { kind: "doi", value: "10.1234/x" } as const;
  globalThis.fetch = drops("ECONNRESET");
  await assert.rejects(lookup(doi), { message: "Could not reach doi.org (ECONNRESET). Check the network connection and try again." });
  globalThis.fetch = (async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }) as Fetch;
  await assert.rejects(lookup(doi), { message: "doi.org did not answer within 15 seconds. Try again shortly." });
});
