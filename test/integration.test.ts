// End-to-end tests: a real MCP client calls the real server, and Zotero is
// replaced by canned replies. They check what a host would see.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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

test("the server lists its thirty-three tools and the view's own switch, says which only read, and registers the view", async () => {
  await withServer([], async ({ client }) => {
    const all = (await client.listTools()).tools;
    // One tool is marked for the view only, so a host does not offer it to the model: the switch for what may be changed
    const forModel = (t: (typeof all)[number]): boolean => (t._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility?.includes("model") !== false;
    assert.deepEqual(all.filter(t => !forModel(t)).map(t => t.name), ["zotero_allow"]);
    const tools = all.filter(forModel);
    assert.deepEqual(tools.map(t => t.name).sort(), [
      "zotero_add_by_identifier", "zotero_add_collection", "zotero_add_items", "zotero_add_note", "zotero_add_tags", "zotero_cite", "zotero_create_item", "zotero_delete_tags", "zotero_edit_note", "zotero_export", "zotero_get_fulltext", "zotero_get_item", "zotero_get_notes",
      "zotero_get_template", "zotero_list_changes", "zotero_list_collections", "zotero_list_duplicates", "zotero_list_libraries", "zotero_list_tags", "zotero_move_items", "zotero_open",
      "zotero_remove_tags", "zotero_rename_tags", "zotero_restore_from_trash", "zotero_search", "zotero_search_fulltext", "zotero_select", "zotero_status", "zotero_trash", "zotero_undo", "zotero_update_collection", "zotero_update_item", "zotero_view",
    ]);
    // Two tools change nothing in the library but act on the user's screen, so they are not marked as only reading
    const shows = tools.filter(t => t.annotations?.readOnlyHint === false && t.annotations.idempotentHint).map(t => t.name).sort();
    assert.deepEqual(shows, ["zotero_open", "zotero_select"]);
    const writes = tools.filter(t => t.annotations?.readOnlyHint === false && !t.annotations.idempotentHint).map(t => t.name).sort();
    assert.deepEqual(writes, ["zotero_add_by_identifier", "zotero_add_collection", "zotero_add_items", "zotero_add_note", "zotero_add_tags", "zotero_create_item", "zotero_delete_tags", "zotero_edit_note", "zotero_move_items", "zotero_remove_tags", "zotero_rename_tags", "zotero_restore_from_trash", "zotero_trash", "zotero_undo", "zotero_update_collection", "zotero_update_item"]);
    // The tools that alter what is already in the library say so; the rest only read or add
    const changing = tools.filter(t => t.annotations?.destructiveHint).map(t => t.name).sort();
    assert.deepEqual(changing, ["zotero_delete_tags", "zotero_edit_note", "zotero_move_items", "zotero_remove_tags", "zotero_rename_tags", "zotero_trash", "zotero_undo", "zotero_update_collection", "zotero_update_item"]);

    const viewTool = tools.find(t => t.name === "zotero_view")!;
    const view = (viewTool._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri;
    const { resources } = await client.listResources();
    assert.ok(view && resources.some(r => r.uri === view), "zotero_view points at a registered view");

    const search = tools.find(t => t.name === "zotero_search")!;
    const fields = Object.keys((search.inputSchema as { properties?: object }).properties ?? {});
    assert.deepEqual(fields.sort(), ["collectionKey", "direction", "inTrash", "itemType", "library", "limit", "qmode", "query", "sort", "start", "tag"]);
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
    const { changeId, ...said } = jsonOf<{ changeId: string }>(result);
    assert.deepEqual(said, { ok: true, added: ["to read"], allTags: ["methods", "to read"] });
    assert.match(changeId, /^c[0-9a-z]+$/, "the answer carries the id that undoes it");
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

const TEMPLATE = { itemType: "journalArticle", title: "", creators: [], abstractNote: "", publicationTitle: "", volume: "", issue: "", pages: "", date: "", DOI: "", ISSN: "", url: "", language: "", journalAbbreviation: "", extra: "", tags: [], collections: [] };
const CSL = {
  source: "Crossref", type: "journal-article", title: "Nanometre-scale thermometry in a living cell", "container-title": "Nature",
  volume: "500", page: "54-58", issued: { "date-parts": [[2013, 7, 31]] }, publisher: "Springer", DOI: "10.1038/nature12373",
  author: [{ given: "G.", family: "Kucsko" }],
};
const lookupRoutes = (library: unknown[]): Route[] => [
  { match: on("GET", "/10.1038/nature12373"), reply: CSL },
  { match: on("GET", "/works/10.1038%2Fnature12373"), reply: { message: { abstract: "<jats:p>Cells are warm.</jats:p>" } } },
  { match: on("GET", "/items/new"), reply: TEMPLATE },
  { match: on("GET", "/users/111/items/top"), reply: library },
  { match: on("POST", "/users/111/items"), reply: (call: Call) => ({ successful: { "0": record("NEW00009", (call.body as Record<string, unknown>[])[0]) }, failed: {}, unchanged: {} }) },
];

test("adding by DOI looks the work up, checks it is not already there, and saves it with its details", async () => {
  await withServer(lookupRoutes([]), async ({ client, calls, changeLog }) => {
    const result = await client.callTool({ name: "zotero_add_by_identifier", arguments: { identifier: "https://doi.org/10.1038/nature12373", collections: ["COLL0001"], tags: ["new"] } });
    assert.ok(!result.isError);
    const data = jsonOf<{ status: string; source: string; item: { key: string; title: string; year: string }; left_out: string[]; changeId: string }>(result);
    assert.deepEqual([data.status, data.source, data.item.key, data.item.year], ["created", "Crossref", "NEW00009", "2013"]);
    const recorded = JSON.parse(fs.readFileSync(changeLog, "utf-8").trim()) as { id: string; tool: string; summary: string; steps: unknown[] };
    assert.deepEqual([recorded.id, recorded.tool, recorded.summary], [data.changeId, "zotero_add_by_identifier", "Added “Nanometre-scale thermometry in a living cell” from Crossref"]);
    assert.deepEqual(recorded.steps, [{ kind: "created", itemKey: "NEW00009", title: "Nanometre-scale thermometry in a living cell" }], "so undo can move it to the trash");
    assert.deepEqual(data.left_out, ["publisher"], "a journal article has no publisher field");
    const lookedUp = calls.find(c => c.url.hostname === "doi.org")!;
    assert.equal(lookedUp.headers.get("Accept"), "application/vnd.citationstyles.csl+json");
    assert.equal(lookedUp.headers.get("Zotero-API-Key"), null, "the Zotero key is never sent to another service");
    assert.equal(calls.find(c => c.url.pathname === "/users/111/items/top")!.url.searchParams.get("q"), "Nanometre-scale thermometry in a living cell");
    assert.deepEqual(calls.find(c => c.method === "POST")!.body, [{
      itemType: "journalArticle", title: "Nanometre-scale thermometry in a living cell", abstractNote: "Cells are warm.",
      date: "2013-07-31", DOI: "10.1038/nature12373", volume: "500", pages: "54-58", publicationTitle: "Nature",
      creators: [{ creatorType: "author", firstName: "G.", lastName: "Kucsko" }],
      tags: [{ tag: "new" }], collections: ["COLL0001"],
    }]);
  });
});

test("a preview saves nothing", async () => {
  await withServer(lookupRoutes([]), async ({ client, calls }) => {
    const result = await client.callTool({ name: "zotero_add_by_identifier", arguments: { identifier: "10.1038/nature12373", preview: true } });
    const data = jsonOf<{ status: string; item: { title: string; creators: string[] } }>(result);
    assert.deepEqual([data.status, data.item.creators], ["preview", ["G. Kucsko"]]);
    assert.equal(calls.some(c => c.method === "POST"), false);
  });
});

test("a work already in the library is not added again unless asked", async () => {
  const there = [record("OLD00001", { itemType: "journalArticle", title: "Nanometre-scale thermometry in a living cell", DOI: "10.1038/NATURE12373" })];
  await withServer(lookupRoutes(there), async ({ client, calls }) => {
    const first = await client.callTool({ name: "zotero_add_by_identifier", arguments: { identifier: "10.1038/nature12373" } });
    assert.ok(!first.isError, "already there is an answer, not a failure");
    const data = jsonOf<{ status: string; existing: { key: string }[]; message: string }>(first);
    assert.deepEqual([data.status, data.existing.map(e => e.key)], ["duplicate", ["OLD00001"]]);
    assert.match(data.message, /already in the library \(item OLD00001\)/);
    assert.equal(calls.some(c => c.method === "POST"), false);
    const second = jsonOf<{ status: string }>(await client.callTool({ name: "zotero_add_by_identifier", arguments: { identifier: "10.1038/nature12373", allowDuplicate: true } }));
    assert.equal(second.status, "created");
  });
});

test("an identifier that is not one, or names nothing, is an error that says what to do", async () => {
  const routes: Route[] = [
    { match: on("GET", "/10.5555/nothing-here"), reply: "Not found", status: 404 },
    { match: on("GET", "/api/ctxp/v1/pubmed/"), reply: [] },
    { match: on("GET", "/api/books"), reply: {} },
  ];
  await withServer(routes, async ({ client, calls }) => {
    const bad = await client.callTool({ name: "zotero_add_by_identifier", arguments: { identifier: "kelp forests" } });
    assert.equal(bad.isError, true);
    assert.match(jsonOf<{ message: string }>(bad).message, /is not a DOI, an ISBN or a PubMed ID/);
    assert.equal(calls.length, 0, "nothing is asked of any service");
    for (const [identifier, where] of [["10.5555/nothing-here", "the DOI system"], ["99999999", "PubMed"], ["9780262033848", "Open Library"]]) {
      const missing = await client.callTool({ name: "zotero_add_by_identifier", arguments: { identifier } });
      assert.equal(missing.isError, true);
      const data = jsonOf<{ status: string; message: string }>(missing);
      assert.equal(data.status, "not_found");
      assert.ok(data.message.includes(where), data.message);
    }
    assert.equal(calls.some(c => c.url.hostname === "api.zotero.org"), false, "the library is not touched");
  });
});

test("a lookup service that refuses or fails is reported as a failure, not as nothing found", async () => {
  const routes: Route[] = [
    { match: on("GET", "/api/ctxp/v1/pubmed/"), reply: "Not Acceptable", status: 406 },
    { match: on("GET", "/10.1038/nature12373"), reply: "Bad gateway", status: 502 },
  ];
  await withServer(routes, async ({ client, calls }) => {
    for (const [identifier, said] of [["23903748", "PubMed answered 406"], ["10.1038/nature12373", "The DOI service answered 502"]]) {
      const result = await client.callTool({ name: "zotero_add_by_identifier", arguments: { identifier } });
      assert.equal(result.isError, true);
      const text = JSON.stringify(result.content);
      assert.ok(text.includes(said), text);
      assert.ok(!text.includes("not_found"), text);
    }
    assert.equal(calls.find(c => c.url.pathname === "/api/ctxp/v1/pubmed/")!.headers.get("Accept"), "*/*", "PubMed refuses a request for JSON by name");
  });
});

const BIB = `<?xml version="1.0"?>
<div class="csl-bib-body" style="line-height: 2;">
  <div class="csl-entry">Able, A. (2001). First. <i>Journal</i>, <i>1</i>, 1&#x2013;2.</div>
  <div class="csl-entry">Zed, Z. (2013). Second. <i onclick="x()">Nature</i>.</div>
</div>`;
const one = (entry: string) => `<div class="csl-bib-body"><div class="csl-entry">${entry}</div></div>`;
const html = { "content-type": "text/html; charset=UTF-8" };
const asked = (path: string, format: string | null) => (call: Call): boolean =>
  on("GET", path)(call) && call.url.searchParams.get("format") === format;

test("citing chosen items returns the bibliography in the style's order and each item's own citation", async () => {
  const routes: Route[] = [
    { match: asked("/users/111/items", "bib"), reply: BIB, headers: html },
    { match: asked("/users/111/items", null), reply: [
      { key: "ZZZZ0002", citation: "<span>(Zed, 2013)</span>", bib: one("Zed, Z. (2013). Second. <i>Nature</i>.") },
      { key: "AAAA0001", citation: "<span>(Able, 2001)</span>", bib: one("Able, A. (2001). First. <i>Journal</i>, <i>1</i>, 1&#x2013;2.") },
    ] },
  ];
  await withServer(routes, async ({ client, calls }) => {
    const result = await client.callTool({ name: "zotero_cite", arguments: { itemKeys: ["ZZZZ0002", "AAAA0001", "ZZZZ0002", "GONE0003"], style: "Chicago-Author-Date", locale: "en-GB" } });
    assert.ok(!result.isError);
    const data = jsonOf<{ style: string; count: number; bibliography: string; entries: { html: string }[]; items: { key: string; citation: string; reference: string }[]; not_found: string[]; message: string }>(result);
    assert.equal(data.style, "chicago-author-date");
    assert.equal(data.bibliography, "Able, A. (2001). First. Journal, 1, 1–2.\nZed, Z. (2013). Second. Nature.");
    assert.deepEqual(data.entries.map(e => e.html), ["Able, A. (2001). First. <i>Journal</i>, <i>1</i>, 1–2.", "Zed, Z. (2013). Second. <i>Nature</i>."]);
    assert.deepEqual(data.items, [
      { key: "ZZZZ0002", citation: "(Zed, 2013)", reference: "Zed, Z. (2013). Second. Nature." },
      { key: "AAAA0001", citation: "(Able, 2001)", reference: "Able, A. (2001). First. Journal, 1, 1–2." },
    ]);
    assert.deepEqual(data.not_found, ["GONE0003"]);
    assert.match(data.message, /GONE0003/);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.method, "GET", "citing only reads");
      assert.equal(call.url.searchParams.get("itemKey"), "ZZZZ0002,AAAA0001,GONE0003");
      assert.equal(call.url.searchParams.get("style"), "chicago-author-date");
      assert.equal(call.url.searchParams.get("locale"), "en-GB");
    }
    assert.equal(calls.find(c => !c.url.searchParams.get("format"))!.url.searchParams.get("include"), "citation,bib");
  });
});

test("a whole collection can be cited, in APA unless another style is asked for", async () => {
  await withServer([{ match: asked("/users/111/collections/COLL0001/items/top", "bib"), reply: BIB, headers: html }], async ({ client, calls }) => {
    const data = jsonOf<{ ok: boolean; style: string; count: number; items?: unknown }>(await client.callTool({ name: "zotero_cite", arguments: { collectionKey: "COLL0001" } }));
    assert.deepEqual([data.ok, data.style, data.count, data.items], [true, "apa", 2, undefined]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.searchParams.get("itemType"), "-attachment");
  });
});

test("what cannot be cited is an error that says what to do", async () => {
  const routes: Route[] = [
    { match: asked("/users/111/collections/BIG00001/items/top", "bib"), reply: "Cannot generate bibliography with more than 150 items", status: 413, headers: html },
    { match: (call: Call) => call.url.searchParams.get("style") === "no-such-style", reply: "An error occurred", status: 500, headers: html },
    { match: asked("/users/111/items", "bib"), reply: "", headers: html },
    { match: asked("/users/111/items", null), reply: [] },
  ];
  await withServer(routes, async ({ client, calls }) => {
    const said = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: "zotero_cite", arguments: args });
      assert.equal(result.isError, true, JSON.stringify(args));
      return jsonOf<{ message: string }>(result).message;
    };
    assert.match(await said({ collectionKey: "BIG00001" }), /more than 150 items.*Choose the items you want instead/);
    assert.match(await said({ itemKeys: ["AAAA0001"], style: "no-such-style" }), /could not format this in the style “no-such-style”.*zotero\.org\/styles/);
    assert.match(await said({ itemKeys: ["GONE0003"] }), /None of these items is in the library/);
    const before = calls.length;
    assert.match(await said({}), /Give the keys of the items to cite, or the key of a collection/);
    assert.match(await said({ itemKeys: ["AAAA0001"], style: "apa&format=json" }), /is not a style ID/);
    assert.equal(calls.length, before, "nothing is asked of Zotero for a request that cannot be right");
  });
});

const ris = (title: string) => `TY  - JOUR\nTI  - ${title}\nER  - \n`;
const risType = { "content-type": "application/x-research-info-systems" };

test("exporting chosen items returns the file Zotero wrote, and names the keys it does not have", async () => {
  const routes: Route[] = [
    { match: asked("/users/111/items", "ris"), reply: ris("First") + "\n" + ris("Second"), headers: risType },
    { match: asked("/users/111/items", "keys"), reply: "AAAA0001\nZZZZ0002\n", headers: { "content-type": "text/plain" } },
  ];
  await withServer(routes, async ({ client, calls }) => {
    const result = await client.callTool({ name: "zotero_export", arguments: { itemKeys: ["AAAA0001", "ZZZZ0002", "GONE0003"], label: "My reading" } });
    assert.ok(!result.isError);
    const data = jsonOf<{ format: string; count: number; total: number; filename: string; mime_type: string; content: string; not_found: string[] }>(result);
    assert.deepEqual([data.format, data.count, data.total, data.filename, data.mime_type], ["ris", 2, 3, "zotero-my-reading.ris", "application/x-research-info-systems"]);
    assert.equal(data.content, ris("First") + "\n" + ris("Second"));
    assert.deepEqual(data.not_found, ["GONE0003"]);
    assert.ok(calls.every(c => c.method === "GET"), "exporting only reads");
    assert.equal(calls[0].url.searchParams.get("itemKey"), "AAAA0001,ZZZZ0002,GONE0003");
  });
});

test("a collection is exported page by page into one file, in the format asked for", async () => {
  const page = (call: Call) => {
    const start = Number(call.url.searchParams.get("start") ?? 0);
    return Array.from({ length: start === 0 ? 100 : 20 }, (_, i) => `\n@article{k${start + i},\n\ttitle = {T},\n}\n`).join("");
  };
  const routes: Route[] = [{ match: asked("/users/111/collections/COLL0001/items/top", "bibtex"), reply: page, headers: { "content-type": "application/x-bibtex", "Total-Results": "120" } }];
  await withServer(routes, async ({ client, calls }) => {
    const data = jsonOf<{ ok: boolean; count: number; total: number; filename: string; content: string; message?: string }>(
      await client.callTool({ name: "zotero_export", arguments: { collectionKey: "COLL0001", format: "BibTeX", label: "Thesis" } }));
    assert.deepEqual([data.ok, data.count, data.total, data.filename, data.message], [true, 120, 120, "zotero-thesis.bib", undefined]);
    assert.ok(data.content.includes("@article{k0,") && data.content.includes("@article{k119,"));
    assert.deepEqual(calls.map(c => c.url.searchParams.get("start")), ["0", "100"]);
    assert.equal(calls[0].url.searchParams.get("itemType"), "-attachment");
  });
});

test("CSL JSON, which Zotero sends as JSON, is still returned as the file's text", async () => {
  const routes: Route[] = [{ match: asked("/users/111/items", "csljson"), reply: { items: [{ id: "1", title: "First" }] }, headers: { "content-type": "application/vnd.citationstyles.csl+json" } }];
  await withServer(routes, async ({ client }) => {
    const data = jsonOf<{ count: number; filename: string; content: string }>(await client.callTool({ name: "zotero_export", arguments: { itemKeys: ["AAAA0001"], format: "json" } }));
    assert.deepEqual([data.count, data.filename], [1, "zotero-aaaa0001.json"]);
    assert.deepEqual(JSON.parse(data.content), { items: [{ id: "1", title: "First" }] });
  });
});

test("what cannot be exported is an error that says what to do", async () => {
  const routes: Route[] = [
    { match: asked("/users/111/items", "ris"), reply: "", headers: risType },
    { match: asked("/users/111/items", "keys"), reply: "", headers: { "content-type": "text/plain" } },
    { match: asked("/users/111/collections/EMPTY001/items/top", "ris"), reply: "", headers: { ...risType, "Total-Results": "0" } },
  ];
  await withServer(routes, async ({ client, calls }) => {
    const said = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: "zotero_export", arguments: args });
      assert.equal(result.isError, true, JSON.stringify(args));
      return jsonOf<{ message: string }>(result).message;
    };
    assert.match(await said({ itemKeys: ["GONE0003"] }), /None of these items is in the library/);
    assert.match(await said({ collectionKey: "EMPTY001" }), /no items to export/);
    const before = calls.length;
    assert.match(await said({ itemKeys: ["AAAA0001"], format: "pdf" }), /is not an export format.*ris, bibtex, biblatex, csljson, csv/);
    assert.match(await said({}), /Give the keys of the items to export, or the key of a collection/);
    assert.equal(calls.length, before);
  });
});

test("items carry a full-text link when they have a DOI", async () => {
  await withServer([{ match: on("GET", "/users/111/items/top"), reply: [record("AAAA0001", { itemType: "journalArticle", title: "With", DOI: "10.1000/xyz" }), record("BBBB0002", { itemType: "book", title: "Without" })] }], async ({ client }) => {
    const data = jsonOf<{ items: { full_text: { url: string; via: string } | null }[] }>(await client.callTool({ name: "zotero_search", arguments: {} }));
    assert.deepEqual(data.items.map(i => i.full_text), [{ url: "https://libkey.io/10.1000/xyz", via: "LibKey" }, null]);
  });
});

test("a collection of more than 500 items is exported up to 500, and says so", async () => {
  const page = (call: Call) => Array.from({ length: 100 }, (_, i) => ris(`T${Number(call.url.searchParams.get("start")) + i}`)).join("\n");
  await withServer([{ match: asked("/users/111/collections/BIG00001/items/top", "ris"), reply: page, headers: { ...risType, "Total-Results": "620" } }], async ({ client, calls }) => {
    const result = await client.callTool({ name: "zotero_export", arguments: { collectionKey: "BIG00001" } });
    assert.ok(!result.isError);
    const data = jsonOf<{ count: number; total: number; message: string }>(result);
    assert.deepEqual([data.count, data.total, calls.length], [500, 620, 5]);
    assert.match(data.message, /has 620 items; the first 500 \(by title\) are in the file/);
  });
});

test("a search can be put in order and narrowed by type and by several tags at once", async () => {
  await withServer([{ match: on("GET", "/users/111/items/top"), reply: [] }], async ({ client, calls }) => {
    await client.callTool({ name: "zotero_search", arguments: { tag: ["methods", "to read"], itemType: "book", sort: "title" } });
    const q = calls[0].url.searchParams;
    assert.deepEqual(q.getAll("tag"), ["methods", "to read"], "each tag is sent on its own, which means all of them");
    assert.deepEqual([q.get("itemType"), q.get("sort"), q.get("direction")], ["book", "title", "asc"]);

    await client.callTool({ name: "zotero_search", arguments: { tag: "one tag", sort: "date", direction: "asc" } });
    const q2 = calls[1].url.searchParams;
    assert.deepEqual([q2.getAll("tag"), q2.get("itemType"), q2.get("sort"), q2.get("direction")], [["one tag"], "-attachment", "date", "asc"]);

    await client.callTool({ name: "zotero_search", arguments: {} });
    const q3 = calls[2].url.searchParams;
    assert.deepEqual([q3.getAll("tag"), q3.get("sort"), q3.get("direction")], [[], "dateModified", "desc"]);

    const bad = await client.callTool({ name: "zotero_search", arguments: { sort: "colour" } });
    assert.equal(bad.isError, true, "an order Zotero does not have is refused");
    assert.equal(calls.length, 3);
  });
});

test("tags are listed most used first, for a library or a collection, and can be narrowed", async () => {
  const tags = [{ tag: "methods", meta: { type: 0, numItems: 12 } }, { tag: "Humans", meta: { type: 1, numItems: 7 } }];
  const routes: Route[] = [
    { match: on("GET", "/users/111/items/top/tags"), reply: tags },
    { match: on("GET", "/users/111/collections/COLL0001/items/top/tags"), reply: (call: Call) => Array.from({ length: Number(call.url.searchParams.get("limit")) }, (_, i) => ({ tag: `t${i}`, meta: { type: 0, numItems: 1 } })) },
  ];
  await withServer(routes, async ({ client, calls }) => {
    const data = jsonOf<{ tags: unknown[]; hasMore: boolean }>(await client.callTool({ name: "zotero_list_tags", arguments: { query: " meth ", withTags: ["to read", "x"] } }));
    assert.deepEqual(data, { tags: [{ tag: "methods", numItems: 12, automatic: false }, { tag: "Humans", numItems: 7, automatic: true }], hasMore: false });
    const q = calls[0].url.searchParams;
    assert.deepEqual([q.get("q"), q.get("qmode"), q.getAll("itemTag"), q.get("sort"), q.get("direction"), q.get("limit"), q.get("start")],
      ["meth", "contains", ["to read", "x"], "numItems", "desc", "60", "0"]);

    const page = jsonOf<{ tags: unknown[]; hasMore: boolean }>(await client.callTool({ name: "zotero_list_tags", arguments: { collectionKey: "COLL0001", limit: 5, start: 5 } }));
    assert.deepEqual([page.tags.length, page.hasMore], [5, true], "a full page means there may be more");
    assert.equal(calls[1].url.searchParams.get("start"), "5");
    assert.ok(calls.every(c => c.method === "GET"));
  });
});

const EDIT_TEMPLATE = { itemType: "journalArticle", title: "", creators: [], abstractNote: "", publicationTitle: "", volume: "", date: "", DOI: "", url: "", extra: "", tags: [], collections: [] };
const stored = (over: Record<string, unknown> = {}, version = 7) =>
  record("ITEM0001", { itemType: "journalArticle", title: "Old title", date: "2019", volume: "", creators: [{ creatorType: "author", firstName: "Ada", lastName: "Lovelace" }], tags: [{ tag: "keep" }, { tag: "drop" }], collections: ["COLL0001"], ...over }, version);

test("changing an item sends only what differs, guarded by the item's version, and reports before and after", async () => {
  let saved = false;
  const routes: Route[] = [
    { match: on("GET", "/items/new"), reply: EDIT_TEMPLATE },
    { match: on("GET", "/users/111/items/ITEM0001"), reply: () => (saved ? stored({ title: "New title", volume: "12" }, 8) : stored()) },
    { match: on("PATCH", "/users/111/items/ITEM0001"), reply: () => { saved = true; return ""; }, status: 204 },
  ];
  await withServer(routes, async ({ client, calls }) => {
    const result = await client.callTool({ name: "zotero_update_item", arguments: { itemKey: "ITEM0001", fields: { title: "New title", volume: "12", date: "2019", publisher: "Nope" }, version: 7 } });
    assert.ok(!result.isError);
    const data = jsonOf<{ ok: boolean; message: string; changed: unknown[]; rejected: { field: string }[]; item: { title: string; version: number } }>(result);
    assert.deepEqual(data.changed, [{ field: "title", from: "Old title", to: "New title" }, { field: "volume", from: "", to: "12" }]);
    assert.deepEqual(data.rejected.map(r => r.field), ["publisher"]);
    assert.deepEqual([data.item.title, data.item.version], ["New title", 8]);
    assert.match(data.message, /Changed title, volume\. Not changed: publisher/);
    const patch = calls.find(c => c.method === "PATCH")!;
    assert.deepEqual(patch.body, { title: "New title", volume: "12" }, "nothing else is sent, so nothing else can be overwritten");
    assert.equal(patch.headers.get("If-Unmodified-Since-Version"), "7");
  });
});

test("an item changed elsewhere is not overwritten", async () => {
  const routes: Route[] = [
    { match: on("GET", "/items/new"), reply: EDIT_TEMPLATE },
    { match: on("GET", "/users/111/items/ITEM0001"), reply: stored({}, 9) },
    { match: on("PATCH", "/users/111/items/ITEM0001"), reply: "Precondition Failed", status: 412 },
  ];
  await withServer(routes, async ({ client, calls }) => {
    // The view read version 7; the item is now at 9
    const stale = await client.callTool({ name: "zotero_update_item", arguments: { itemKey: "ITEM0001", fields: { title: "Mine" }, version: 7 } });
    assert.equal(stale.isError, true);
    assert.match(jsonOf<{ message: string }>(stale).message, /changed somewhere else.*nothing was saved/);
    assert.equal(calls.some(c => c.method === "PATCH"), false, "the change is not even sent");
    // It changes between being read and being written
    const raced = await client.callTool({ name: "zotero_update_item", arguments: { itemKey: "ITEM0001", fields: { title: "Mine" } } });
    assert.equal(raced.isError, true);
    assert.deepEqual(jsonOf<{ changed: unknown[] }>(raced).changed, []);
    assert.match(jsonOf<{ message: string }>(raced).message, /changed somewhere else/);
  });
});

test("a change that changes nothing, or asks for what cannot be changed, writes nothing", async () => {
  const routes: Route[] = [{ match: on("GET", "/items/new"), reply: EDIT_TEMPLATE }, { match: on("GET", "/users/111/items/ITEM0001"), reply: stored() }];
  await withServer(routes, async ({ client, calls }) => {
    const same = await client.callTool({ name: "zotero_update_item", arguments: { itemKey: "ITEM0001", fields: { title: "Old title" } } });
    assert.ok(!same.isError);
    assert.match(jsonOf<{ message: string }>(same).message, /Nothing to change/);
    const refused = await client.callTool({ name: "zotero_update_item", arguments: { itemKey: "ITEM0001", fields: { itemType: "book", tags: "x" } } });
    assert.equal(refused.isError, true);
    assert.match(jsonOf<{ message: string }>(refused).message, /Nothing was changed.*itemType.*tags/);
    const empty = await client.callTool({ name: "zotero_update_item", arguments: { itemKey: "ITEM0001" } });
    assert.equal(empty.isError, true);
    assert.ok(calls.every(c => c.method === "GET"));
  });
});

test("items are added to one collection and taken out of another, each guarded by its version", async () => {
  const items = [
    record("AAAA0001", { itemType: "book", title: "First", collections: ["FROM0001"] }, 3),
    record("BBBB0002", { itemType: "book", title: "Second", collections: ["FROM0001", "TO000002"] }, 4),
    record("CCCC0003", { itemType: "book", title: "Third", collections: ["TO000002"] }, 5),
    record("NOTE0004", { itemType: "note", note: "<p>n</p>", parentItem: "AAAA0001", collections: [] }, 6),
  ];
  const routes: Route[] = [
    { match: on("GET", "/users/111/collections"), reply: [{ key: "TO000002", version: 1, data: { key: "TO000002", name: "To", parentCollection: false } }] },
    { match: on("GET", "/users/111/items"), reply: items },
    { match: on("POST", "/users/111/items"), reply: { successful: { "0": {} }, unchanged: {}, failed: { "1": { code: 412, message: "Precondition Failed" } } } },
  ];
  await withServer(routes, async ({ client, calls }) => {
    const result = await client.callTool({ name: "zotero_move_items", arguments: { itemKeys: ["AAAA0001", "BBBB0002", "CCCC0003", "NOTE0004", "GONE0005"], addTo: ["TO000002"], removeFrom: ["FROM0001"] } });
    const data = jsonOf<{ ok: boolean; moved: unknown[]; unchanged: string[]; failed: { key: string; message: string }[]; not_found: string[] }>(result);
    assert.deepEqual(calls.find(c => c.method === "POST")!.body, [
      { key: "AAAA0001", version: 3, collections: ["TO000002"] },
      { key: "BBBB0002", version: 4, collections: ["TO000002"] },
    ], "only items whose collections change are written, and only their collections");
    assert.deepEqual(data.moved, [{ key: "AAAA0001", title: "First", added: ["TO000002"], removed: ["FROM0001"] }]);
    assert.deepEqual(data.unchanged, ["CCCC0003"]);
    assert.deepEqual(data.failed.map(f => f.key), ["NOTE0004", "BBBB0002"]);
    assert.match(data.failed[1].message, /changed somewhere else/);
    assert.deepEqual(data.not_found, ["GONE0005"]);
    assert.equal(result.isError, true, "a partial result is flagged so it is read");
    assert.equal(calls.some(c => c.method === "DELETE"), false, "nothing is ever deleted");
  });
});

test("a move to a collection that does not exist, or with nothing to do, writes nothing", async () => {
  await withServer([{ match: on("GET", "/users/111/collections"), reply: [] }], async ({ client, calls }) => {
    const unknown = await client.callTool({ name: "zotero_move_items", arguments: { itemKeys: ["AAAA0001"], addTo: ["NOPE0001"] } });
    assert.equal(unknown.isError, true);
    assert.match(jsonOf<{ message: string }>(unknown).message, /No collection has the key NOPE0001/);
    const nothing = await client.callTool({ name: "zotero_move_items", arguments: { itemKeys: ["AAAA0001"] } });
    assert.match(jsonOf<{ message: string }>(nothing).message, /Say which collection/);
    assert.ok(calls.every(c => c.method === "GET"));
  });
});

test("tags are taken off an item, leaving the others", async () => {
  const routes: Route[] = [
    { match: on("GET", "/users/111/items/ITEM0001"), reply: stored() },
    { match: on("PATCH", "/users/111/items/ITEM0001"), reply: "", status: 204 },
  ];
  await withServer(routes, async ({ client, calls }) => {
    const { changeId, ...data } = jsonOf<{ removed: string[]; allTags: string[]; changeId: string }>(await client.callTool({ name: "zotero_remove_tags", arguments: { itemKey: "ITEM0001", tags: ["drop", "never had"] } }));
    assert.deepEqual(data, { ok: true, removed: ["drop"], allTags: ["keep"] } as unknown as typeof data);
    assert.ok(changeId);
    const patch = calls.find(c => c.method === "PATCH")!;
    assert.deepEqual(patch.body, { tags: [{ tag: "keep" }] });
    assert.equal(patch.headers.get("If-Unmodified-Since-Version"), "7");
    const none = jsonOf<{ removed: string[] }>(await client.callTool({ name: "zotero_remove_tags", arguments: { itemKey: "ITEM0001", tags: ["never had"] } }));
    assert.deepEqual(none.removed, []);
    assert.equal(calls.filter(c => c.method === "PATCH").length, 1);
  });
});
