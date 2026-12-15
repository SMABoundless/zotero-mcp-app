// Showing things in the Zotero program: the piece that hands a link to the
// computer, with the `open` command replaced, then the two tools through the
// real server with Zotero's replies canned. Nothing here opens anything.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isKey, isZoteroLink, systemOpener, type Opener } from "../desktop.js";
import { collectionLink, openLink, selectLink } from "../notes.js";
import type { ShownResult } from "../server.js";
import { startHarness, jsonOf, on, type Call, type Route } from "./helpers/harness.js";

const ME = { type: "user" as const, id: "111" };
const GROUP = { type: "group" as const, id: "222" };

test("only the links this app makes are links into Zotero", () => {
  for (const link of [
    selectLink(ME, "ITEM0001"), selectLink(GROUP, "ITEM0001"), collectionLink(ME, "COLL0001"), collectionLink(GROUP, "COLL0001"),
    openLink(ME, "PDF00001"), openLink(GROUP, "PDF00001", { page: 3 }), openLink(ME, "PDF00001", { annotation: "ANNO0001" }), openLink(ME, "PDF00001", { page: 12, annotation: "ANNO0001" }),
  ]) assert.ok(isZoteroLink(link), link);
  assert.equal(collectionLink(GROUP, "COLL0001"), "zotero://select/groups/222/collections/COLL0001");
  for (const link of [
    "https://example.org", "file:///etc/passwd", "zotero://select/library/items/short", "zotero://select/library/items/ITEM0001 -a Calculator",
    "zotero://select/library/items/ITEM0001\nzotero://x", "zotero://open-pdf/library/items/PDF00001?page=3&x=1", "zotero://attachment/1", " zotero://select/library/items/ITEM0001", "-a",
  ]) assert.equal(isZoteroLink(link), false, link);
  assert.deepEqual(["ITEM0001", "item0001", "ITEM001", "ITEM00011", "../ITEM1", ""].map(isKey), [true, false, false, false, false, false]);
});

test("on a Mac a link is handed to `open` as one argument, in front or behind; elsewhere there is no way to open one", async () => {
  const ran: Array<{ file: string; args: string[] }> = [];
  const open = systemOpener("darwin", (file, args, _options, done) => { ran.push({ file, args }); done(null); })!;
  await open("zotero://select/library/items/ITEM0001", { focus: true });
  await open("zotero://open-pdf/library/items/PDF00001?page=3", { focus: false });
  assert.deepEqual(ran, [
    { file: "/usr/bin/open", args: ["zotero://select/library/items/ITEM0001"] },
    { file: "/usr/bin/open", args: ["-g", "zotero://open-pdf/library/items/PDF00001?page=3"] },
  ]);
  await assert.rejects(open("https://example.org", { focus: true }), /Only links into Zotero are opened/);
  assert.equal(ran.length, 2, "anything else is refused before the command is run");

  const failing = systemOpener("darwin", (_file, _args, _options, done) => done(new Error("No application knows how to open URL")))!;
  await assert.rejects(failing("zotero://select/library/items/ITEM0001", { focus: true }), /No application knows how to open URL/);
  assert.equal(systemOpener("linux"), undefined);
  assert.equal(systemOpener("win32"), undefined);
});

// ── Through the server ────────────────────────────────────────────────────────

const record = (key: string, data: Record<string, unknown>) => ({ key, version: 5, data: { key, ...data }, meta: {} });
const article = record("ITEM0001", { itemType: "journalArticle", title: "Carbon in Soils" });
const pdf = record("PDF00001", { itemType: "attachment", parentItem: "ITEM0001", title: "Field 2021.pdf", contentType: "application/pdf", linkMode: "imported_file" });
const snapshot = record("SNAP0001", { itemType: "attachment", parentItem: "ITEM0001", title: "Snapshot", contentType: "text/html", linkMode: "imported_url" });
const webLink = record("LINK0001", { itemType: "attachment", parentItem: "ITEM0001", title: "Publisher's page", contentType: "", linkMode: "linked_url", url: "https://example.org" });
const note = record("NOTE0001", { itemType: "note", parentItem: "ITEM0001", note: "<p>Key points</p>" });
const mark = record("ANNO0001", { itemType: "annotation", parentItem: "PDF00001", annotationType: "highlight", annotationPosition: JSON.stringify({ pageIndex: 6 }) });
const book = record("ITEM0002", { itemType: "book", title: "A Book of Peat" });
const epub = record("EPUB0001", { itemType: "attachment", parentItem: "ITEM0002", title: "Peat.epub", contentType: "application/epub+zip", linkMode: "imported_file" });
const image = record("IMG00001", { itemType: "attachment", parentItem: "ITEM0002", title: "Cover.png", contentType: "image/png", linkMode: "imported_file" });
const bare = record("ITEM0003", { itemType: "report", title: "A Report with No File" });
const otherMark = record("ANNO0002", { itemType: "annotation", parentItem: "PDF00009", annotationType: "note", annotationPosition: JSON.stringify({ pageIndex: 0 }) });
const everything = [article, pdf, snapshot, webLink, note, mark, book, epub, image, bare, otherMark];
const children: Record<string, object[]> = { ITEM0001: [note, webLink, snapshot, pdf], ITEM0002: [image, epub], ITEM0003: [] };

const library = (prefix = "/users/111"): Route[] => [
  ...everything.map(item => ({ match: on("GET", `${prefix}/items/${item.key}`), reply: item })),
  ...Object.entries(children).map(([key, reply]) => ({ match: on("GET", `${prefix}/items/${key}/children`), reply })),
  { match: on("GET", `${prefix}/collections/COLL0001`), reply: { key: "COLL0001", version: 2, data: { key: "COLL0001", name: "Thesis", parentCollection: false } } },
  { match: (c: Call) => c.method === "GET" && /\/(items|collections)\/[A-Z0-9]{8}$/.test(c.url.pathname), reply: "Not found", status: 404 },
];

interface Opened { link: string; focus: boolean }
async function withServer(run: (h: Awaited<ReturnType<typeof startHarness>>, opened: Opened[]) => Promise<void>, how: { open?: Opener | "none"; prefix?: string } = {}): Promise<void> {
  const opened: Opened[] = [];
  const open: Opener | undefined = how.open === "none" ? undefined : how.open ?? (async (link, { focus }) => { opened.push({ link, focus }); });
  const harness = await startHarness(library(how.prefix), {}, open);
  try {
    await run(harness, opened);
    assert.deepEqual(harness.unmatched.map(c => `${c.method} ${c.url.pathname}${c.url.search}`), [], "requests with no canned reply");
    assert.ok(harness.calls.every(c => c.method === "GET"), "showing something in Zotero changes nothing in the library");
  } finally {
    await harness.close();
  }
}
type Client = Awaited<ReturnType<typeof startHarness>>["client"];
const call = async (client: Client, name: "zotero_select" | "zotero_open", args: Record<string, unknown>) => {
  const result = await client.callTool({ name, arguments: args });
  return { isError: result.isError === true, data: jsonOf<ShownResult & { error?: string }>(result) };
};
const UNSEEN = "Zotero does not answer back, so this app cannot see the result: if nothing changed, check that Zotero has synced.";

test("an item is selected in Zotero's window, in front unless asked otherwise", async () => {
  await withServer(async ({ client, calls }, opened) => {
    const { isError, data } = await call(client, "zotero_select", { itemKey: "ITEM0001" });
    assert.equal(isError, false);
    assert.deepEqual(data, { ok: true, opened: true, link: "zotero://select/library/items/ITEM0001", key: "ITEM0001", title: "Carbon in Soils", message: `Asked Zotero to select “Carbon in Soils”. ${UNSEEN}` });
    assert.deepEqual(calls.map(c => c.url.pathname), ["/users/111/items/ITEM0001"], "the item is looked up first, so that only what exists is shown");

    const behind = (await call(client, "zotero_select", { itemKey: " NOTE0001 ", focus: false })).data;
    assert.deepEqual([behind.ok, behind.link, behind.title], [true, "zotero://select/library/items/NOTE0001", "Key points"]);
    assert.deepEqual(opened, [{ link: "zotero://select/library/items/ITEM0001", focus: true }, { link: "zotero://select/library/items/NOTE0001", focus: false }]);
  });
});

test("a collection is shown, and a group library gives its own links", async () => {
  await withServer(async ({ client }, opened) => {
    const { data } = await call(client, "zotero_select", { collectionKey: "COLL0001", library: "222" });
    assert.deepEqual(data, { ok: true, opened: true, link: "zotero://select/groups/222/collections/COLL0001", key: "COLL0001", title: "Thesis", message: `Asked Zotero to show the collection “Thesis”. ${UNSEEN}` });
    const file = (await call(client, "zotero_open", { itemKey: "PDF00001", page: 2, library: "222" })).data;
    assert.equal(file.link, "zotero://open-pdf/groups/222/items/PDF00001?page=2");
    assert.equal(opened.length, 2);
  }, { prefix: "/groups/222" });
});

test("what cannot be selected is refused, and nothing is opened", async () => {
  await withServer(async ({ client, calls }, opened) => {
    for (const args of [{}, { itemKey: "ITEM0001", collectionKey: "COLL0001" }, { itemKey: "  " }]) {
      const { isError, data } = await call(client, "zotero_select", args);
      assert.deepEqual([isError, data.ok, data.opened, data.message], [true, false, false, "Give itemKey to show an item, or collectionKey to show a collection: one of them."]);
    }
    for (const itemKey of ["../../keys", "item0001", "ITEM0001?x=1"]) {
      assert.equal((await call(client, "zotero_select", { itemKey })).data.message, `No item has the key ${itemKey} in this library.`);
    }
    assert.equal(calls.length, 0, "a key that is not a key is never sent to Zotero");

    assert.deepEqual((await call(client, "zotero_select", { itemKey: "GONE0009" })).data, { ok: false, opened: false, message: "No item has the key GONE0009 in this library." });
    assert.equal((await call(client, "zotero_select", { collectionKey: "GONE0009" })).data.message, "No collection has the key GONE0009 in this library. zotero_list_collections gives the keys.");
    assert.equal((await call(client, "zotero_select", { itemKey: "ANNO0001" })).data.message, "An annotation is shown in its file, not in the list of items: use zotero_open with this key as annotationKey.");
    assert.deepEqual(opened, []);
  });
});

test("a file is opened by its own key, at a page when one is given", async () => {
  await withServer(async ({ client, calls }, opened) => {
    const { isError, data } = await call(client, "zotero_open", { itemKey: "PDF00001", page: 3 });
    assert.equal(isError, false);
    assert.deepEqual(data, {
      ok: true, opened: true, link: "zotero://open-pdf/library/items/PDF00001?page=3", key: "PDF00001", title: "Carbon in Soils", page: 3,
      message: `Asked Zotero to open the file of “Carbon in Soils”, at page 3. ${UNSEEN}`,
    });
    assert.deepEqual(calls.map(c => c.url.pathname), ["/users/111/items/PDF00001", "/users/111/items/ITEM0001"], "the article is read for its title");
    const plain = (await call(client, "zotero_open", { itemKey: "PDF00001", focus: false })).data;
    assert.deepEqual([plain.link, plain.page, plain.message], ["zotero://open-pdf/library/items/PDF00001", undefined, `Asked Zotero to open the file of “Carbon in Soils”. ${UNSEEN}`]);
    assert.deepEqual(opened, [{ link: "zotero://open-pdf/library/items/PDF00001?page=3", focus: true }, { link: "zotero://open-pdf/library/items/PDF00001", focus: false }]);
  });
});

test("an item opens its best file: a PDF before a saved page, an EPUB when that is what it has", async () => {
  await withServer(async ({ client, calls }, opened) => {
    const viaArticle = (await call(client, "zotero_open", { itemKey: "ITEM0001", page: 5 })).data;
    assert.deepEqual([viaArticle.ok, viaArticle.key, viaArticle.title, viaArticle.link], [true, "PDF00001", "Carbon in Soils", "zotero://open-pdf/library/items/PDF00001?page=5"]);
    assert.deepEqual(calls.map(c => c.url.pathname), ["/users/111/items/ITEM0001", "/users/111/items/ITEM0001/children"]);

    const viaBook = (await call(client, "zotero_open", { itemKey: "ITEM0002", page: 40 })).data;
    assert.deepEqual([viaBook.ok, viaBook.key, viaBook.link, viaBook.page], [true, "EPUB0001", "zotero://open-pdf/library/items/EPUB0001", undefined]);
    assert.equal(viaBook.message, `Asked Zotero to open the file of “A Book of Peat”. ${UNSEEN} Only a PDF can be opened at a page, so the file was opened where it was last read.`);
    assert.equal(opened.length, 2);

    assert.equal((await call(client, "zotero_open", { itemKey: "ITEM0003" })).data.message, "This item has no PDF, EPUB or saved web page to open. zotero_select shows the item itself.");
    assert.equal((await call(client, "zotero_open", { itemKey: "LINK0001" })).data.message, "This attachment is a link to a web page, not a file, so Zotero's reader cannot open it.");
    assert.equal((await call(client, "zotero_open", { itemKey: "IMG00001" })).data.message, "Zotero's reader opens PDFs, EPUBs and saved web pages; this file is none of those.");
    assert.equal((await call(client, "zotero_open", { itemKey: "GONE0009" })).data.message, "No item has the key GONE0009 in this library.");
    assert.equal(opened.length, 2, "nothing more was opened");
  });
});

test("an annotation opens its file at the annotation, however it is named", async () => {
  await withServer(async ({ client }, opened) => {
    const link = "zotero://open-pdf/library/items/PDF00001?page=7&annotation=ANNO0001";
    const message = `Asked Zotero to open the file of “Carbon in Soils”, at the annotation on page 7. ${UNSEEN}`;
    for (const args of [{ itemKey: "PDF00001", annotationKey: "ANNO0001" }, { itemKey: "ITEM0001", annotationKey: "ANNO0001" }, { itemKey: "ANNO0001" }]) {
      const { data } = await call(client, "zotero_open", args);
      assert.deepEqual(data, { ok: true, opened: true, link, key: "PDF00001", title: "Carbon in Soils", page: 7, message }, JSON.stringify(args));
    }
    assert.deepEqual(opened.map(o => o.link), [link, link, link]);

    assert.equal((await call(client, "zotero_open", { itemKey: "ITEM0002", annotationKey: "ANNO0001" })).data.message, "The annotation ANNO0001 is not on a file of the item ITEM0002.");
    assert.equal((await call(client, "zotero_open", { itemKey: "PDF00001", annotationKey: "NOTE0001" })).data.message, "No annotation has the key NOTE0001 in this library. zotero_get_notes gives the keys.");
    assert.equal((await call(client, "zotero_open", { itemKey: "ANNO0002" })).data.message, "The file this annotation is on is not in the library.");
    assert.equal((await call(client, "zotero_open", { itemKey: "PDF00001", annotationKey: "ANNO0001", page: 2 })).data.message, "Give page or annotationKey, not both: an annotation is on a page of its own.");
    assert.equal(opened.length, 3);
  });
});

test("a note is selected in the window, since it is not opened on its own", async () => {
  await withServer(async ({ client }, opened) => {
    const { data } = await call(client, "zotero_open", { itemKey: "NOTE0001" });
    assert.deepEqual([data.ok, data.link], [true, "zotero://select/library/items/NOTE0001"]);
    assert.equal(data.message, `A note is not opened on its own, so it was selected in Zotero's window instead. Asked Zotero to select “Key points”. ${UNSEEN}`);
    assert.deepEqual(opened, [{ link: "zotero://select/library/items/NOTE0001", focus: true }]);
  });
});

test("where the server cannot reach the Zotero program, the tools answer with the link to follow", async () => {
  await withServer(async ({ client }) => {
    const where = "This server is not running where it can reach the Zotero program: that needs a desktop app to start it on a Mac that has Zotero.";
    const shown = await call(client, "zotero_select", { itemKey: "ITEM0001" });
    assert.equal(shown.isError, true);
    assert.deepEqual(shown.data, {
      ok: false, opened: false, link: "zotero://select/library/items/ITEM0001", key: "ITEM0001", title: "Carbon in Soils",
      message: `${where} The user can follow this link themselves on a computer with Zotero: zotero://select/library/items/ITEM0001`,
    });
    const file = await call(client, "zotero_open", { itemKey: "ITEM0001", annotationKey: "ANNO0001" });
    assert.deepEqual([file.isError, file.data.opened, file.data.link, file.data.page], [true, false, "zotero://open-pdf/library/items/PDF00001?page=7&annotation=ANNO0001", 7]);
  }, { open: "none" });
});

test("when the computer cannot open the link, the tool says so and gives the link", async () => {
  await withServer(async ({ client }) => {
    const { isError, data } = await call(client, "zotero_select", { itemKey: "ITEM0001" });
    assert.equal(isError, true);
    assert.deepEqual([data.ok, data.opened, data.link], [false, false, "zotero://select/library/items/ITEM0001"]);
    assert.equal(data.message, "This computer could not open the link (No application knows how to open URL). Check that Zotero is installed. The link is zotero://select/library/items/ITEM0001");
  }, { open: async () => { throw new Error("No application knows how to open URL"); } });
});

test("the tools say they act outside the library without changing it", async () => {
  await withServer(async ({ client }) => {
    const { tools } = await client.listTools();
    for (const [name, title] of [["zotero_select", "Show an item in Zotero"], ["zotero_open", "Open a file in Zotero"]]) {
      const tool = tools.find(t => t.name === name)!;
      assert.equal(tool.title, title);
      assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }, name);
    }
  });
});
