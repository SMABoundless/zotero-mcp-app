// Notes and reader annotations: the pure helpers, then the tool through the
// real server with Zotero's replies canned.
import { test } from "node:test";
import assert from "node:assert/strict";
import { annotationPage, inReadingOrder, MAX_NOTE_CHARS, openLink, selectLink, simplifyAnnotation, type Annotation, type Note, type RawAnnotation } from "../notes.js";
import { startHarness, jsonOf, on, type Call, type Route } from "./helpers/harness.js";

const ME = { type: "user" as const, id: "111" };
const GROUP = { type: "group" as const, id: "222" };

const annotation = (key: string, over: Record<string, unknown> = {}, parentItem = "PDF00001") => ({
  key, version: 9, meta: {},
  data: {
    key, itemType: "annotation", parentItem, annotationType: "highlight", annotationText: "marked words", annotationComment: "",
    annotationColor: "#ffd400", annotationPageLabel: "117", annotationSortIndex: "00000|000100|00100",
    annotationPosition: JSON.stringify({ pageIndex: 0, rects: [[1, 2, 3, 4]] }), tags: [], dateModified: "2026-11-02T10:00:00Z", ...over,
  },
});

test("links open the item or the file in the Zotero program, in the right library", () => {
  assert.equal(selectLink(ME, "ITEM0001"), "zotero://select/library/items/ITEM0001");
  assert.equal(selectLink(GROUP, "ITEM0001"), "zotero://select/groups/222/items/ITEM0001");
  assert.equal(openLink(ME, "PDF00001"), "zotero://open-pdf/library/items/PDF00001");
  assert.equal(openLink(GROUP, "PDF00001", { page: 3, annotation: "ANNO0001" }), "zotero://open-pdf/groups/222/items/PDF00001?page=3&annotation=ANNO0001");
});

test("an annotation's page is counted from 1, whatever is printed on the page", () => {
  assert.equal(annotationPage(JSON.stringify({ pageIndex: 0 })), 1);
  assert.equal(annotationPage(JSON.stringify({ pageIndex: 41, rects: [] })), 42);
  for (const none of [undefined, "", "not json", "{}", JSON.stringify({ pageIndex: -1 }), JSON.stringify({ pageIndex: "3" })]) assert.equal(annotationPage(none), undefined);
});

test("an annotation is reduced to what has a value, with its colour named", () => {
  const simple = simplifyAnnotation(annotation("ANNO0001", { annotationComment: " why this matters ", annotationColor: "#FF6666", tags: [{ tag: "key point" }] }) as RawAnnotation, ME);
  assert.deepEqual(simple, {
    key: "ANNO0001", parentItem: "PDF00001", annotationType: "highlight", annotationText: "marked words", annotationComment: "why this matters",
    annotationColor: "#ff6666", colorName: "red", page: 1, pageLabel: "117", tags: ["key point"], dateModified: "2026-11-02T10:00:00Z",
    link: "zotero://open-pdf/library/items/PDF00001?page=1&annotation=ANNO0001",
  });
  const drawing = simplifyAnnotation(annotation("ANNO0002", { annotationType: "ink", annotationText: "", annotationColor: "#123456", annotationPageLabel: "", annotationPosition: "" }) as RawAnnotation, GROUP);
  assert.deepEqual(Object.keys(drawing), ["key", "parentItem", "annotationType", "annotationColor", "tags", "dateModified", "link"], "no text, no comment, no page, and no name for a colour that is not the reader's");
  assert.equal(drawing.link, "zotero://open-pdf/groups/222/items/PDF00001?annotation=ANNO0002");
});

test("annotations are put in reading order, file by file", () => {
  const raws = [
    annotation("B2", { annotationSortIndex: "00004|000100|00100" }, "PDF00002"),
    annotation("A3", { annotationSortIndex: "00010|000100|00100" }),
    annotation("B1", { annotationSortIndex: "00000|000900|00100" }, "PDF00002"),
    annotation("A1", { annotationSortIndex: "00000|000100|00100" }),
    annotation("A2", { annotationSortIndex: "00000|000100|00500" }),
  ] as RawAnnotation[];
  assert.deepEqual(inReadingOrder(raws).map(r => r.key), ["B1", "B2", "A1", "A2", "A3"]);
});

// ── Through the server ────────────────────────────────────────────────────────

interface Notes { ok: boolean; message?: string; notes: Note[]; annotations: Annotation[]; missing?: string[]; nextItemKeys?: string[] }

const record = (key: string, data: Record<string, unknown>, numChildren = 0) => ({ key, version: 5, data: { key, ...data }, meta: { numChildren } });
const article = record("ITEM0001", { itemType: "journalArticle", title: "An Article" }, 3);
const note = record("NOTE0001", { itemType: "note", parentItem: "ITEM0001", note: "<h1>Key points</h1><p>First &amp; foremost.</p><p>Second.</p>", tags: [{ tag: "summary" }], dateModified: "2026-11-01T09:00:00Z" });
const pdf = record("PDF00001", { itemType: "attachment", parentItem: "ITEM0001", title: "Full text PDF", contentType: "application/pdf" }, 3);
const snapshot = record("SNAP0001", { itemType: "attachment", parentItem: "ITEM0001", title: "Snapshot", contentType: "text/html" }, 0);
const marks = [
  annotation("ANNO0003", { annotationType: "note", annotationText: "", annotationComment: "Check this against the 2019 data", annotationColor: "#2ea8e5", annotationPageLabel: "119", annotationSortIndex: "00002|000100|00100", annotationPosition: JSON.stringify({ pageIndex: 2 }) }),
  annotation("ANNO0001"),
  annotation("ANNO0002", { annotationType: "underline", annotationText: "a second passage", annotationSortIndex: "00001|000100|00100", annotationPageLabel: "118", annotationPosition: JSON.stringify({ pageIndex: 1 }) }),
];
const itemsByKey = (all: ReturnType<typeof record>[]) => (call: Call) => (call.url.searchParams.get("itemKey") ?? "").split(",").map(k => all.find(i => i.key === k)).filter(Boolean);

const library = (prefix = "/users/111"): Route[] => [
  { match: on("GET", `${prefix}/items`), reply: itemsByKey([article, note, pdf, snapshot, ...marks] as ReturnType<typeof record>[]) },
  { match: on("GET", `${prefix}/items/ITEM0001/children`), reply: [note, pdf, snapshot] },
  { match: on("GET", `${prefix}/items/PDF00001/children`), reply: marks },
];

async function withServer(routes: Route[], run: (h: Awaited<ReturnType<typeof startHarness>>) => Promise<void>, env: Parameters<typeof startHarness>[1] = {}): Promise<void> {
  const harness = await startHarness(routes, env);
  try {
    await run(harness);
    assert.deepEqual(harness.unmatched.map(c => `${c.method} ${c.url.pathname}${c.url.search}`), [], "requests with no canned reply");
    assert.ok(harness.calls.every(c => c.method === "GET"), "reading notes changes nothing");
  } finally {
    await harness.close();
  }
}

test("an article gives its notes in full and the annotations on its files, in reading order", async () => {
  await withServer(library(), async ({ client, calls }) => {
    const result = await client.callTool({ name: "zotero_get_notes", arguments: { itemKeys: ["ITEM0001"] } });
    assert.ok(!result.isError);
    const data = jsonOf<Notes>(result);
    assert.deepEqual(data.notes, [{
      key: "NOTE0001", parentItem: "ITEM0001", title: "Key points First & foremost. Second.", tags: ["summary"], dateModified: "2026-11-01T09:00:00Z", version: 5,
      content: "Key points\nFirst & foremost.\nSecond.", link: "zotero://select/library/items/NOTE0001",
    }]);
    assert.deepEqual(data.annotations.map(a => [a.key, a.annotationType, a.page, a.pageLabel, a.colorName]), [
      ["ANNO0001", "highlight", 1, "117", "yellow"], ["ANNO0002", "underline", 2, "118", "yellow"], ["ANNO0003", "note", 3, "119", "blue"],
    ]);
    assert.deepEqual([data.annotations[2].annotationText, data.annotations[2].annotationComment], [undefined, "Check this against the 2019 data"]);
    assert.deepEqual([data.missing, data.nextItemKeys, data.message], [undefined, undefined, undefined]);
    assert.deepEqual(calls.map(c => c.url.pathname), ["/users/111/items", "/users/111/items/ITEM0001/children", "/users/111/items/PDF00001/children"],
      "a file with no annotations is not asked for them");
  });
});

test("a file gives its annotations, and a note or an annotation gives itself, each once", async () => {
  await withServer(library("/groups/222"), async ({ client, calls }) => {
    const data = jsonOf<Notes>(await client.callTool({ name: "zotero_get_notes", arguments: { itemKeys: ["PDF00001", "ANNO0002", "NOTE0001", "GONE0009", " NOTE0001 "], format: "html", library: "222" } }));
    assert.deepEqual(data.annotations.map(a => a.key), ["ANNO0001", "ANNO0002", "ANNO0003"], "an annotation asked for twice is listed once");
    assert.equal(data.annotations[1].link, "zotero://open-pdf/groups/222/items/PDF00001?page=2&annotation=ANNO0002");
    assert.equal(data.notes.length, 1);
    assert.equal(data.notes[0].content, "<h1>Key points</h1><p>First &amp; foremost.</p><p>Second.</p>", "as HTML when asked");
    assert.deepEqual(data.missing, ["GONE0009"]);
    assert.equal(data.message, "Not in the library, and left out: GONE0009.");
    assert.deepEqual(calls.map(c => c.url.pathname), ["/groups/222/items", "/groups/222/items/PDF00001/children"]);
  });
});

test("what does not fit in one answer is named, to be asked for again", async () => {
  const long = (key: string) => record(key, { itemType: "note", note: `<p>${"word ".repeat(6000)}</p>` });
  const huge = record("HUGE0001", { itemType: "note", note: `<p>${"x".repeat(MAX_NOTE_CHARS + 500)}</p>` });
  const all = [long("NOTE000A"), long("NOTE000B"), long("NOTE000C"), huge];
  await withServer([{ match: on("GET", "/users/111/items"), reply: itemsByKey(all) }], async ({ client }) => {
    const first = jsonOf<Notes>(await client.callTool({ name: "zotero_get_notes", arguments: { itemKeys: ["NOTE000A", "NOTE000B", "NOTE000C"] } }));
    assert.deepEqual([first.notes.map(n => n.key), first.nextItemKeys], [["NOTE000A"], ["NOTE000B", "NOTE000C"]]);
    assert.match(first.message ?? "", /This answer is full\. Ask again with nextItemKeys for the other 2 items\./);
    assert.equal(first.notes[0].content.length, 29_999, "the note itself is whole");

    const big = jsonOf<Notes>(await client.callTool({ name: "zotero_get_notes", arguments: { itemKeys: ["HUGE0001", "NOTE000A"] } }));
    assert.deepEqual([big.notes.map(n => n.key), big.nextItemKeys], [["HUGE0001"], ["NOTE000A"]], "the first item asked for is always answered");
    assert.match(big.notes[0].content, /… \[cut: this note is 50,500 characters long\]$/);
  });
});

test("items with nothing to show, and keys that name nothing, say so", async () => {
  const bare = record("BARE0001", { itemType: "book", title: "No notes" });
  const routes: Route[] = [
    { match: on("GET", "/users/111/items"), reply: itemsByKey([bare]) },
    { match: on("GET", "/users/111/items/BARE0001/children"), reply: [] },
  ];
  await withServer(routes, async ({ client, calls }) => {
    const empty = await client.callTool({ name: "zotero_get_notes", arguments: { itemKeys: ["BARE0001"] } });
    assert.ok(!empty.isError);
    assert.deepEqual(jsonOf<Notes>(empty), { ok: true, notes: [], annotations: [], message: "These items have no notes and no annotations." });

    const gone = await client.callTool({ name: "zotero_get_notes", arguments: { itemKeys: ["GONE0009"] } });
    assert.equal(gone.isError, true);
    assert.equal(jsonOf<Notes>(gone).message, "None of these items is in the library. Check the keys.");

    const before = calls.length;
    assert.equal((await client.callTool({ name: "zotero_get_notes", arguments: { itemKeys: [] } })).isError, true, "no keys is refused before Zotero is asked");
    assert.equal(calls.length, before);
  });
});

test("an item's files say how many annotations they have", async () => {
  const routes: Route[] = [
    { match: on("GET", "/users/111/items/ITEM0001"), reply: article },
    { match: on("GET", "/users/111/items/ITEM0001/children"), reply: [note, pdf, snapshot] },
  ];
  await withServer(routes, async ({ client }) => {
    const data = jsonOf<{ attachments: { key: string; annotations: number }[] }>(await client.callTool({ name: "zotero_get_item", arguments: { itemKey: "ITEM0001" } }));
    assert.deepEqual(data.attachments.map(a => [a.key, a.annotations]), [["PDF00001", 3], ["SNAP0001", 0]]);
  });
});
