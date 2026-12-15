// Moving items and collections to Zotero's trash and restoring them, undoing
// each, and listing what is in the trash: through the real server, with Zotero
// replaced by a stand-in that remembers what is written to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { Change } from "../changes.js";
import type { TrashResult } from "../server.js";
import { startHarness, jsonOf, type Harness } from "./helpers/harness.js";
import { fakeLibrary, type FakeLibrary, type StartCollection } from "./helpers/fake-library.js";

interface Undo { ok: boolean; message: string; changeId?: string; reversed: string[]; unchanged: string[]; not_undone: { itemKey: string; what: string; reason: string }[] }
type Result = TrashResult & { isError?: boolean; error?: string };
type Call = <T>(name: string, args?: Record<string, unknown>) => Promise<T & { isError?: boolean }>;

const ITEMS = [
  { key: "ITEM0001", version: 11, data: { itemType: "journalArticle", title: "On trees", collections: ["PARENT01"] } },
  { key: "ITEM0002", version: 12, data: { itemType: "book", title: "On rivers", collections: [] } },
  { key: "NOTE0001", version: 13, data: { itemType: "note", note: "<p>A thought about trees</p>", parentItem: "ITEM0001" } },
  { key: "GONE0001", version: 14, data: { itemType: "book", title: "Thrown away", deleted: 1 } },
  { key: "GONE0002", version: 15, data: { itemType: "attachment", title: "scan.pdf", parentItem: "GONE0001", deleted: 1 } },
  { key: "ANNO0001", version: 16, data: { itemType: "annotation", annotationText: "a highlight", parentItem: "GONE0002" } },
];
const COLLECTIONS: StartCollection[] = [
  { key: "PARENT01", name: "Projects", version: 3 },
  { key: "CHILD001", name: "Thesis", parentCollection: "PARENT01", version: 4, relations: { "owl:sameAs": "http://zotero.org/groups/1/collections/AAAA1111" } },
  { key: "GRAND001", name: "Chapter 2", parentCollection: "CHILD001", version: 5 },
  { key: "OTHER001", name: "Reading list", version: 6 },
  { key: "TRASH001", name: "Old ideas", deleted: true, version: 7 },
  { key: "TRASH002", name: "Older ideas", parentCollection: "TRASH001", deleted: true, version: 8 },
];
const library = (prefix?: string): FakeLibrary => fakeLibrary(ITEMS, { collections: COLLECTIONS, prefix });

async function withLibrary(lib: FakeLibrary, run: (h: Harness & { call: Call }) => Promise<void>, env: Parameters<typeof startHarness>[1] = {}): Promise<void> {
  const harness = await startHarness(lib.routes, env);
  const call: Call = async <T>(name: string, args: Record<string, unknown> = {}) => {
    const result = await harness.client.callTool({ name, arguments: args });
    return { ...jsonOf<T>(result), isError: result.isError === true } as T & { isError?: boolean };
  };
  try {
    await run({ ...harness, call });
    assert.deepEqual(harness.unmatched.map(c => `${c.method} ${c.url.pathname}${c.url.search}`), [], "requests with no canned reply");
    assert.equal(harness.calls.some(c => c.method === "DELETE"), false, "nothing is ever deleted");
  } finally {
    await harness.close();
  }
}
const writes = (h: Harness) => h.calls.filter(c => c.method !== "GET");
const record = (h: Harness): Change[] => (fs.existsSync(h.changeLog) ? fs.readFileSync(h.changeLog, "utf-8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as Change) : []);

test("items are moved to the trash by marking them, recorded, and brought back by undo", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    const moved = await h.call<Result>("zotero_trash", { itemKeys: ["ITEM0001", " ITEM0002 ", "ITEM0001"] });
    assert.equal(moved.isError, false);
    assert.deepEqual([moved.ok, moved.items, moved.collections, moved.unchanged, moved.not_found, moved.failed],
      [true, [{ key: "ITEM0001", title: "On trees" }, { key: "ITEM0002", title: "On rivers" }], [], [], [], []]);
    assert.equal(moved.message, "Moved 2 items to Zotero's trash. Nothing is deleted: zotero_restore_from_trash or zotero_undo brings them back, " +
      "for as long as Zotero keeps them in the trash (its own setting empties the trash after 30 days unless changed). An item's notes and files go with it.");
    assert.deepEqual(writes(h).map(c => [c.method, c.url.pathname, c.body]), [["POST", "/users/111/items", [{ key: "ITEM0001", version: 11, deleted: 1 }, { key: "ITEM0002", version: 12, deleted: 1 }]]],
      "one write, only the mark, each item at the version it was read at");
    assert.deepEqual([lib.item("ITEM0001").data.deleted, lib.item("ITEM0002").data.deleted, lib.item("NOTE0001").data.deleted], [1, 1, undefined], "the note is not marked itself");
    assert.deepEqual(lib.item("ITEM0001").data.collections, ["PARENT01"], "nothing else about the item changes");

    const [line] = record(h);
    assert.deepEqual([line.id, line.tool, line.summary, line.steps], [moved.changeId, "zotero_trash", "Moved 2 items to the trash",
      [{ kind: "trashed", itemKey: "ITEM0001", title: "On trees" }, { kind: "trashed", itemKey: "ITEM0002", title: "On rivers" }]]);

    const undo = await h.call<Undo>("zotero_undo");
    assert.equal(undo.isError, false);
    assert.match(undo.message, /^Undid: Moved 2 items to the trash\./);
    assert.deepEqual(undo.reversed, ["ITEM0001 “On trees”: restored from the trash", "ITEM0002 “On rivers”: restored from the trash"]);
    assert.deepEqual([lib.item("ITEM0001").data.deleted, lib.item("ITEM0002").data.deleted], [undefined, undefined]);

    const redo = await h.call<Undo>("zotero_undo", { changeId: undo.changeId });
    assert.match(redo.message, /^Redid: Moved 2 items to the trash\./);
    assert.deepEqual([lib.item("ITEM0001").data.deleted, lib.item("ITEM0002").data.deleted], [1, 1]);
  });
});

test("one item is named in the answer, and what is already in the trash, missing or not fit for it is said and left alone", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    const moved = await h.call<Result>("zotero_trash", { itemKeys: ["NOTE0001", "GONE0001", "NOPE0001", "../trash", "ANNO0001"] });
    assert.equal(moved.isError, true, "an annotation could not be moved, so the answer is marked as a failure");
    assert.deepEqual([moved.ok, moved.items, moved.unchanged, moved.not_found, moved.failed], [false, [{ key: "NOTE0001", title: "A thought about trees" }], ["GONE0001"], ["NOPE0001", "../trash"],
      [{ key: "ANNO0001", message: "an annotation has no place in the trash: it is removed in Zotero's reader" }]]);
    assert.match(moved.message, /^Moved “A thought about trees” to Zotero's trash\. Nothing is deleted: zotero_restore_from_trash or zotero_undo brings it back, for as long as Zotero keeps it in the trash/);
    assert.match(moved.message, /Already in the trash: GONE0001\. Not changed: ANNO0001 \(an annotation has no place in the trash: it is removed in Zotero's reader\)\. Not in the library: NOPE0001, \.\.\/trash\.$/);
    assert.deepEqual(writes(h).map(c => c.body), [[{ key: "NOTE0001", version: 13, deleted: 1 }]]);
    assert.equal(h.calls.some(c => c.url.search.includes("..")), false, "a key that is not a key is never sent to Zotero");
    assert.equal(record(h).length, 1);

    const again = await h.call<Result>("zotero_trash", { itemKeys: ["NOTE0001", "GONE0001"] });
    assert.deepEqual([again.isError, again.ok, again.items, again.unchanged, again.changeId], [false, true, [], ["NOTE0001", "GONE0001"], undefined]);
    assert.equal(again.message, "Nothing needed changing: NOTE0001, GONE0001 are already in the trash.");
    assert.equal(writes(h).length, 1, "nothing is written or recorded when nothing changes");
    assert.equal(record(h).length, 1);

    const none = await h.call<Result>("zotero_trash", { itemKeys: ["NOPE0001"] });
    assert.deepEqual([none.isError, none.ok, none.message], [true, false, "Nothing needed changing: not in the library: NOPE0001."]);
    const empty = await h.call<Result>("zotero_trash", { itemKeys: [], collectionKeys: [" "] });
    assert.deepEqual([empty.isError, empty.message], [true, "Give the keys of the items (itemKeys) or collections (collectionKeys) to move to the trash."]);
    const noneToRestore = await h.call<Result>("zotero_restore_from_trash", {});
    assert.deepEqual([noneToRestore.isError, noneToRestore.message], [true, "Give the keys of the items (itemKeys) or collections (collectionKeys) to restore."]);
  });
});

test("a collection goes to the trash with every collection inside it, each sent whole, and undo restores exactly those", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    const moved = await h.call<Result>("zotero_trash", { collectionKeys: ["PARENT01"] });
    assert.equal(moved.isError, false);
    assert.deepEqual(moved.collections, [{ key: "PARENT01", name: "Projects" }, { key: "CHILD001", name: "Thesis" }, { key: "GRAND001", name: "Chapter 2" }]);
    assert.match(moved.message, /^Moved 1 collection with 2 subcollections to Zotero's trash\. Nothing is deleted: .* The items that were in a trashed collection stay in the library\.$/);
    assert.deepEqual(writes(h).map(c => [c.method, c.url.pathname, c.body]), [["POST", "/users/111/collections", [
      { key: "PARENT01", version: 3, name: "Projects", parentCollection: false, deleted: true },
      { key: "CHILD001", version: 4, name: "Thesis", parentCollection: "PARENT01", relations: { "owl:sameAs": "http://zotero.org/groups/1/collections/AAAA1111" }, deleted: true },
      { key: "GRAND001", version: 5, name: "Chapter 2", parentCollection: "CHILD001", deleted: true },
    ]]]);
    assert.deepEqual(["PARENT01", "CHILD001", "GRAND001", "OTHER001"].map(k => lib.collection(k).data.deleted), [true, true, true, undefined]);
    assert.equal(lib.item("ITEM0001").data.deleted, undefined, "the item that was in the collection stays in the library");
    assert.deepEqual(lib.item("ITEM0001").data.collections, ["PARENT01"]);
    assert.deepEqual(record(h)[0].steps, [
      { kind: "trashed", object: "collection", itemKey: "PARENT01", title: "Projects" },
      { kind: "trashed", object: "collection", itemKey: "CHILD001", title: "Thesis" },
      { kind: "trashed", object: "collection", itemKey: "GRAND001", title: "Chapter 2" },
    ]);
    assert.equal(record(h)[0].summary, "Moved 1 collection with 2 subcollections to the trash");

    const listed = await h.call<{ collections: { key: string }[] }>("zotero_list_collections");
    assert.deepEqual(listed.collections.map(c => c.key), ["OTHER001"]);
    const inTrash = await h.call<{ collections: { key: string; parentCollection: string | null }[] }>("zotero_list_collections", { inTrash: true });
    assert.deepEqual(inTrash.collections.map(c => [c.key, c.parentCollection]), [["PARENT01", null], ["CHILD001", "PARENT01"], ["GRAND001", "CHILD001"], ["TRASH001", null], ["TRASH002", "TRASH001"]]);

    const undo = await h.call<Undo>("zotero_undo");
    assert.equal(undo.isError, false);
    assert.deepEqual(undo.reversed, ["collection PARENT01 “Projects”: restored from the trash", "collection CHILD001 “Thesis”: restored from the trash", "collection GRAND001 “Chapter 2”: restored from the trash"]);
    assert.deepEqual(["PARENT01", "CHILD001", "GRAND001", "TRASH001"].map(k => lib.collection(k).data.deleted), [undefined, undefined, undefined, true], "what was in the trash before stays there");
    assert.deepEqual(lib.collection("CHILD001").data.relations, { "owl:sameAs": "http://zotero.org/groups/1/collections/AAAA1111" });
  });
});

test("a collection already in the trash is left alone, one named with its own subcollection is counted once, and items go in the same call", async () => {
  const lib = library("/groups/222");
  await withLibrary(lib, async (h) => {
    const moved = await h.call<Result>("zotero_trash", { itemKeys: ["ITEM0002"], collectionKeys: ["CHILD001", "GRAND001", "TRASH001", "NOPE0001"], library: "222" });
    assert.equal(moved.isError, false, "what could be found was moved");
    assert.deepEqual([moved.ok, moved.items, moved.collections, moved.unchanged, moved.not_found],
      [true, [{ key: "ITEM0002", title: "On rivers" }], [{ key: "CHILD001", name: "Thesis" }, { key: "GRAND001", name: "Chapter 2" }], ["TRASH001"], ["NOPE0001"]]);
    assert.match(moved.message, /^Moved “On rivers” and 2 collections to Zotero's trash\./);
    assert.deepEqual(writes(h).map(c => [c.method, c.url.pathname]), [["POST", "/groups/222/items"], ["POST", "/groups/222/collections"]]);
    assert.equal(record(h)[0].library.id, "222");
    assert.equal(record(h)[0].steps.length, 3);
    assert.equal(lib.collection("PARENT01").data.deleted, undefined, "the collection above is not touched");
  });
});

test("items and collections are restored from the trash, a collection with those inside it, and undo sends them back", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    const restored = await h.call<Result>("zotero_restore_from_trash", { itemKeys: ["GONE0001", "ITEM0001"], collectionKeys: ["TRASH001"] });
    assert.equal(restored.isError, false);
    assert.deepEqual([restored.items, restored.collections, restored.unchanged], [[{ key: "GONE0001", title: "Thrown away" }], [{ key: "TRASH001", name: "Old ideas" }, { key: "TRASH002", name: "Older ideas" }], ["ITEM0001"]]);
    assert.equal(restored.message, "Restored “Thrown away” and 1 collection with 1 subcollection from Zotero's trash. Already out of the trash: ITEM0001.");
    assert.deepEqual(writes(h).map(c => [c.url.pathname, c.body]), [
      ["/users/111/items", [{ key: "GONE0001", version: 14, deleted: 0 }]],
      ["/users/111/collections", [{ key: "TRASH001", version: 7, name: "Old ideas", parentCollection: false, deleted: false }, { key: "TRASH002", version: 8, name: "Older ideas", parentCollection: "TRASH001", deleted: false }]],
    ]);
    assert.deepEqual([lib.item("GONE0001").data.deleted, lib.collection("TRASH001").data.deleted, lib.collection("TRASH002").data.deleted], [undefined, undefined, undefined]);
    assert.equal(lib.item("GONE0002").data.deleted, 1, "a file that was moved to the trash on its own stays there until it is named");
    const [line] = record(h);
    assert.deepEqual([line.tool, line.summary, line.steps], ["zotero_restore_from_trash", "Restored “Thrown away” and 1 collection with 1 subcollection from the trash", [
      { kind: "restored", itemKey: "GONE0001", title: "Thrown away" },
      { kind: "restored", object: "collection", itemKey: "TRASH001", title: "Old ideas" },
      { kind: "restored", object: "collection", itemKey: "TRASH002", title: "Older ideas" },
    ]]);

    const undo = await h.call<Undo>("zotero_undo", { changeId: restored.changeId });
    assert.equal(undo.isError, false);
    assert.deepEqual(undo.reversed, ["GONE0001 “Thrown away”: moved to the trash", "collection TRASH001 “Old ideas”: moved to the trash", "collection TRASH002 “Older ideas”: moved to the trash"]);
    assert.deepEqual([lib.item("GONE0001").data.deleted, lib.collection("TRASH001").data.deleted, lib.collection("TRASH002").data.deleted], [1, true, true]);
  });
});

test("something restored while what holds it is still in the trash is said to be out of sight", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    const file = await h.call<Result>("zotero_restore_from_trash", { itemKeys: ["GONE0002"] });
    assert.equal(file.isError, false);
    assert.equal(file.message, "Restored “scan.pdf” from Zotero's trash. What was restored stays out of sight until the item it belongs to is restored too: GONE0001.");
    assert.equal(lib.item("GONE0002").data.deleted, undefined);

    const inner = await h.call<Result>("zotero_restore_from_trash", { collectionKeys: ["TRASH002"] });
    assert.deepEqual(inner.collections, [{ key: "TRASH002", name: "Older ideas" }]);
    assert.equal(inner.message, "Restored the collection “Older ideas” from Zotero's trash. A collection stays out of sight while the collection it is inside is in the trash; restore that one too: TRASH001.");
    assert.deepEqual([lib.collection("TRASH002").data.deleted, lib.collection("TRASH001").data.deleted], [undefined, true], "only what was named is restored, not what is above it");

    const again = await h.call<Result>("zotero_restore_from_trash", { collectionKeys: ["TRASH002"] });
    assert.deepEqual([again.ok, again.unchanged], [true, ["TRASH002"]]);
  });
});

test("an item or collection changed somewhere else at the same moment is reported, and the rest still goes", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    lib.refuseNext("ITEM0002");
    lib.refuseNext("CHILD001");
    const moved = await h.call<Result>("zotero_trash", { itemKeys: ["ITEM0001", "ITEM0002"], collectionKeys: ["CHILD001"] });
    assert.equal(moved.isError, true);
    assert.deepEqual([moved.ok, moved.items.map(i => i.key), moved.collections.map(c => c.key)], [false, ["ITEM0001"], ["GRAND001"]]);
    assert.deepEqual(moved.failed, [
      { key: "ITEM0002", message: "it was changed somewhere else at the same moment; try again" },
      { key: "CHILD001", message: "it was changed somewhere else at the same moment; try again" },
    ]);
    assert.match(moved.message, /Not changed: ITEM0002 \(it was changed somewhere else at the same moment; try again\); CHILD001 \(it was changed/);
    assert.deepEqual([lib.item("ITEM0002").data.deleted, lib.collection("CHILD001").data.deleted, lib.collection("GRAND001").data.deleted], [undefined, undefined, true]);
    assert.deepEqual(record(h)[0].steps.map(s => s.itemKey), ["ITEM0001", "GRAND001"], "only what was moved is recorded, so undo restores only that");

    const second = await h.call<Result>("zotero_trash", { itemKeys: ["ITEM0002"], collectionKeys: ["CHILD001"] });
    assert.deepEqual([second.isError, second.items.map(i => i.key), second.collections.map(c => c.key)], [false, ["ITEM0002"], ["CHILD001"]]);
  });
});

test("more than fifty keys of a kind are refused before anything is read, and fifty are written in one request", async () => {
  const many = Array.from({ length: 51 }, (_, n) => ({ key: `MANY${String(n).padStart(4, "0")}`, data: { itemType: "book", title: `Book ${n}` } }));
  const lib = fakeLibrary(many);
  await withLibrary(lib, async (h) => {
    const tooMany = await h.client.callTool({ name: "zotero_trash", arguments: { itemKeys: many.map(i => i.key) } });
    assert.equal(tooMany.isError, true, "the tool takes at most fifty");
    assert.equal(h.calls.length, 0);

    const fifty = await h.call<Result>("zotero_trash", { itemKeys: many.slice(0, 50).map(i => i.key) });
    assert.equal(fifty.items.length, 50);
    assert.match(fifty.message, /^Moved 50 items to Zotero's trash\./);
    assert.deepEqual(writes(h).map(c => (c.body as unknown[]).length), [50]);
  });
});

test("the trash is searched and listed through zotero_search, files and notes among the rest", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    const all = await h.call<{ items: { key: string; itemType: string; parentItem?: string }[]; totalResults: number }>("zotero_search", { inTrash: true });
    assert.deepEqual(all.items.map(i => [i.key, i.itemType, i.parentItem]), [["GONE0002", "attachment", "GONE0001"], ["GONE0001", "book", undefined]]);
    const asked = h.calls.at(-1)!;
    assert.equal(asked.url.pathname, "/users/111/items/trash");
    assert.equal(asked.url.searchParams.get("itemType"), null, "files are not left out of the trash's list");

    const found = await h.call<{ items: { key: string }[] }>("zotero_search", { inTrash: true, query: "thrown", itemType: "book" });
    assert.deepEqual(found.items.map(i => i.key), ["GONE0001"]);
    assert.deepEqual([h.calls.at(-1)!.url.searchParams.get("q"), h.calls.at(-1)!.url.searchParams.get("itemType")], ["thrown", "book"]);

    const both = await h.call<{ error?: string }>("zotero_search", { inTrash: true, collectionKey: "PARENT01" });
    assert.deepEqual([both.isError, both.error], [true, "The trash is searched as a whole: leave out collectionKey when inTrash is set."]);

    await h.call<Result>("zotero_trash", { itemKeys: ["ITEM0002"] });
    const after = await h.call<{ items: { key: string }[] }>("zotero_search", { inTrash: true });
    assert.deepEqual(after.items.map(i => i.key), ["ITEM0002", "GONE0002", "GONE0001"], "what was just moved is there");
  });
});

test("when the record cannot be written, nothing is moved to the trash or restored", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    for (const [tool, args] of [["zotero_trash", { itemKeys: ["ITEM0001"], collectionKeys: ["OTHER001"] }], ["zotero_restore_from_trash", { itemKeys: ["GONE0001"], collectionKeys: ["TRASH001"] }]] as const) {
      const result = await h.call<Result>(tool, args);
      assert.equal(result.isError, true, tool);
      assert.match(result.error ?? "", /^Nothing was changed, because the change could not be recorded for undo/, tool);
    }
    assert.equal(writes(h).length, 0);
    assert.deepEqual([lib.item("ITEM0001").data.deleted, lib.collection("OTHER001").data.deleted, lib.item("GONE0001").data.deleted, lib.collection("TRASH001").data.deleted], [undefined, undefined, 1, true]);
  }, { ZOTERO_CHANGE_LOG: `${import.meta.filename}/changes.jsonl` });
});

test("with the record switched off the trash still works, and does not promise undo", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    const moved = await h.call<Result>("zotero_trash", { itemKeys: ["ITEM0001"] });
    assert.deepEqual([moved.isError, moved.ok, moved.changeId], [false, true, undefined]);
    assert.equal(lib.item("ITEM0001").data.deleted, 1);
    assert.match(moved.message, /^Moved “On trees” to Zotero's trash\. Nothing is deleted: zotero_restore_from_trash brings it back,/, "undo is not promised when nothing is recorded");
    const back = await h.call<Result>("zotero_restore_from_trash", { itemKeys: ["ITEM0001"] });
    assert.equal(back.ok, true);
    assert.equal(lib.item("ITEM0001").data.deleted, undefined);
  }, { ZOTERO_CHANGE_LOG: "off" });
});
