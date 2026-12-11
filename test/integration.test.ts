// End-to-end tests: a real MCP client calls the real server, and Zotero is
// replaced by canned replies. They check what a host would see.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startHarness, jsonOf, on, type Call, type Route } from "./helpers/harness.js";

async function withServer(
  routes: Route[],
  run: (h: Awaited<ReturnType<typeof startHarness>>) => Promise<void>,
  env: Parameters<typeof startHarness>[1] = {},
): Promise<void> {
  const harness = await startHarness(routes, env);
  try {
    await run(harness);
    assert.deepEqual(harness.unmatched.map(c => `${c.method} ${c.url.pathname}${c.url.search}`), [], "requests with no canned reply");
  } finally {
    await harness.close();
  }
}

const record = (key: string, data: Record<string, unknown>, version = 5) => ({ key, version, data: { key, ...data }, meta: { numChildren: 0 } });

test("the server lists its ten tools, says which only read, and registers the view", async () => {
  await withServer([], async ({ client }) => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), [
      "zotero_add_note", "zotero_add_tags", "zotero_create_item", "zotero_get_fulltext", "zotero_get_item",
      "zotero_get_template", "zotero_list_collections", "zotero_list_libraries", "zotero_open", "zotero_search",
    ]);
    const writes = tools.filter(t => t.annotations?.readOnlyHint === false).map(t => t.name).sort();
    assert.deepEqual(writes, ["zotero_add_note", "zotero_add_tags", "zotero_create_item"]);
    for (const tool of tools) assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} never deletes`);

    const open = tools.find(t => t.name === "zotero_open")!;
    const view = (open._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri;
    const { resources } = await client.listResources();
    assert.ok(view && resources.some(r => r.uri === view), "zotero_open points at a registered view");

    const search = tools.find(t => t.name === "zotero_search")!;
    const fields = Object.keys((search.inputSchema as { properties?: object }).properties ?? {});
    assert.deepEqual(fields.sort(), ["collectionKey", "itemType", "library", "limit", "qmode", "query", "start", "tag"]);
  });
});

test("search sends the key and the query to the right library and returns simplified items", async () => {
  const routes: Route[] = [{
    match: on("GET", "/users/111/collections/COLL0001/items/top"),
    reply: [record("ITEM0001", { itemType: "book", title: "", creators: [{ creatorType: "author", name: "Sample Group" }], date: "2019" })],
    headers: { "Total-Results": "37" },
  }];
  await withServer(routes, async ({ client, calls }) => {
    const result = await client.callTool({ name: "zotero_search", arguments: { query: "kelp", collectionKey: "COLL0001", limit: 1 } });
    assert.ok(!result.isError);
    const sent = calls[0];
    assert.equal(sent.headers.get("Zotero-API-Key"), "test-key-not-real");
    assert.equal(sent.headers.get("Zotero-API-Version"), "3");
    assert.equal(sent.url.searchParams.get("q"), "kelp");
    assert.equal(sent.url.searchParams.get("limit"), "1");
    assert.equal(sent.url.searchParams.get("start"), "0", "the default start is applied");
    assert.equal(sent.url.searchParams.get("itemType"), "-attachment");
    const data = jsonOf<{ items: { title: string; year: string; creators: string[] }[]; totalResults: number; hasMore: boolean }>(result);
    assert.deepEqual(data.items, data.items.slice(0, 1));
    assert.equal(data.items[0].title, "(untitled)");
    assert.deepEqual([data.items[0].year, data.items[0].creators, data.totalResults, data.hasMore], ["2019", ["Sample Group"], 37, true]);
  });
});

test("a group library is addressed by its number and shown by its name", async () => {
  const routes: Route[] = [
    { match: on("GET", "/groups/222"), reply: { id: 222, data: { name: "Example Research Group" } } },
    { match: on("GET", "/groups/222/collections"), reply: [{ key: "C1", version: 1, data: { key: "C1", name: "Shared", parentCollection: false }, meta: { numItems: 4 } }] },
  ];
  await withServer(routes, async ({ client }) => {
    const libs = jsonOf<{ libraries: { type: string; id: string; label: string }[]; defaultLibrary: string }>(
      await client.callTool({ name: "zotero_list_libraries", arguments: {} }));
    assert.deepEqual(libs.libraries.map(l => l.label), ["My Library", "Example Research Group"]);
    assert.equal(libs.defaultLibrary, "222");
    const cols = jsonOf<{ collections: { name: string; parentCollection: string | null; numItems: number }[] }>(
      await client.callTool({ name: "zotero_list_collections", arguments: { library: "222" } }));
    assert.deepEqual(cols.collections, [{ key: "C1", name: "Shared", parentCollection: null, numItems: 4, numCollections: 0 }]);
  }, { ZOTERO_GROUP_IDS: "222", ZOTERO_DEFAULT_LIBRARY: "222" });
});

test("an item comes back with its notes in full and its attachments", async () => {
  const routes: Route[] = [
    { match: on("GET", "/users/111/items/ITEM0001"), reply: record("ITEM0001", { itemType: "journalArticle", title: "On Examples", DOI: "10.1000/xyz" }) },
    { match: on("GET", "/users/111/items/ITEM0001/children"), reply: [
      record("NOTE0001", { itemType: "note", note: "<p>First &amp; foremost</p><p>second line</p>" }),
      record("ATCH0001", { itemType: "attachment", title: "Full text PDF", url: "" }),
    ] },
  ];
  await withServer(routes, async ({ client }) => {
    const data = jsonOf<{ item: { title: string; doi: string }; notes: { text: string }[]; attachments: { title: string }[] }>(
      await client.callTool({ name: "zotero_get_item", arguments: { itemKey: "ITEM0001" } }));
    assert.equal(data.item.doi, "10.1000/xyz");
    assert.deepEqual(data.notes.map(n => n.text), ["First & foremost\nsecond line"]);
    assert.deepEqual(data.attachments.map(a => a.title), ["Full text PDF"]);
  });
});

test("adding tags keeps the existing ones and guards against a concurrent edit", async () => {
  const routes: Route[] = [
    { match: on("GET", "/users/111/items/ITEM0001"), reply: record("ITEM0001", { itemType: "book", title: "A Book", tags: [{ tag: "methods" }] }, 42) },
    { match: on("PATCH", "/users/111/items/ITEM0001"), reply: "", status: 204 },
  ];
  await withServer(routes, async ({ client, calls }) => {
    const result = await client.callTool({ name: "zotero_add_tags", arguments: { itemKey: "ITEM0001", tags: ["to read", "methods"] } });
    assert.deepEqual(jsonOf(result), { ok: true, added: ["to read"], allTags: ["methods", "to read"] });
    const patch = calls.find(c => c.method === "PATCH")!;
    assert.equal(patch.headers.get("If-Unmodified-Since-Version"), "42");
    assert.deepEqual(patch.body, { tags: [{ tag: "methods" }, { tag: "to read" }] });
  });
});

test("creating an item sends its fields to Zotero and reports the new key", async () => {
  const routes: Route[] = [{
    match: on("POST", "/users/111/items"),
    reply: (call: Call) => ({ successful: { "0": record("NEW00001", (call.body as Record<string, unknown>[])[0]) }, failed: {}, unchanged: {} }),
  }];
  await withServer(routes, async ({ client, calls }) => {
    const result = await client.callTool({ name: "zotero_create_item", arguments: {
      itemType: "journalArticle", title: "A New Article", creators: [{ firstName: "Ada", lastName: "Example" }],
      tags: ["new"], collections: ["COLL0001"], extraFields: { volume: "12" },
    } });
    const data = jsonOf<{ ok: boolean; key: string; item: { title: string; creators: string[] } }>(result);
    assert.deepEqual([data.ok, data.key, data.item.title, data.item.creators], [true, "NEW00001", "A New Article", ["Ada Example"]]);
    assert.deepEqual(calls[0].body, [{
      itemType: "journalArticle", title: "A New Article",
      creators: [{ creatorType: "author", firstName: "Ada", lastName: "Example" }],
      tags: [{ tag: "new" }], collections: ["COLL0001"], volume: "12",
    }]);
  });
});

test("a refusal from Zotero is returned as an error the model can read", async () => {
  const routes: Route[] = [{ match: on("GET", "/users/111/items/MISSING1"), reply: "Item not found", status: 404 }];
  await withServer(routes, async ({ client }) => {
    const result = await client.callTool({ name: "zotero_get_item", arguments: { itemKey: "MISSING1", withChildren: false } });
    assert.equal(result.isError, true);
    assert.match(jsonOf<{ error: string }>(result).error, /Zotero API 404/);
  });
});

test("input that does not fit a tool's fields is refused before Zotero is asked", async () => {
  await withServer([], async ({ client, calls }) => {
    const result = await client.callTool({ name: "zotero_search", arguments: { limit: 5000 } }).catch((e: unknown) => ({ isError: true, thrown: String(e) }));
    assert.equal(result.isError, true);
    assert.equal(calls.length, 0);
  });
});
