// Creating, renaming and moving collections, and undoing each: first how the
// record reverses a step done to a collection, then the tools through the
// real server, with Zotero replaced by a stand-in that remembers what is
// written to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { describeStep, planUndo, type Change, type Step } from "../changes.js";
import type { CollectionResult } from "../server.js";
import { startHarness, jsonOf, type Harness } from "./helpers/harness.js";
import { fakeLibrary, type FakeLibrary, type StartCollection } from "./helpers/fake-library.js";

const created: Step = { kind: "created", object: "collection", itemKey: "COLL0001", title: "Thesis" };
const moved: Step = { kind: "fields", object: "collection", itemKey: "COLL0001", title: "Thesis", changes: [{ field: "name", from: "Thesis", to: "Dissertation" }, { field: "parentCollection", from: "PARENT01", to: false }] };

test("a collection that was created is reversed by the trash, which Zotero marks with true, and a trashing by a restore", () => {
  assert.deepEqual(planUndo(created, { name: "Thesis", parentCollection: false }), {
    patch: { deleted: true }, done: { kind: "trashed", object: "collection", itemKey: "COLL0001", title: "Thesis" }, already: [], skipped: [],
  });
  assert.deepEqual(planUndo(created, { name: "Thesis", deleted: true }).already, ["already in the trash"]);
  const trashed: Step = { kind: "trashed", object: "collection", itemKey: "COLL0001", title: "Thesis" };
  assert.deepEqual(planUndo(trashed, { name: "Thesis", deleted: true }), {
    patch: { deleted: false }, done: { kind: "restored", object: "collection", itemKey: "COLL0001", title: "Thesis" }, already: [], skipped: [],
  });
  assert.deepEqual(planUndo({ kind: "created", itemKey: "ITEM0001", title: "An item" }, {}).patch, { deleted: 1 }, "an item is still marked with 1");
});

test("a collection's name and place are put back only where they are as the change left them, and only inside a collection that is still there", () => {
  const now = { name: "Dissertation", parentCollection: false };
  const plan = planUndo(moved, now, new Set(["PARENT01"]));
  assert.deepEqual(plan.patch, { name: "Thesis", parentCollection: "PARENT01" });
  assert.deepEqual(plan.done, { kind: "fields", object: "collection", itemKey: "COLL0001", title: "Dissertation", changes: [{ field: "name", from: "Dissertation", to: "Thesis" }, { field: "parentCollection", from: false, to: "PARENT01" }] },
    "the undo's own record names the collection as it was called when the undo was made");

  const gone = planUndo(moved, now, new Set());
  assert.deepEqual([gone.patch, gone.skipped], [{ name: "Thesis" }, [{ what: "where it sits", reason: "the collection it was in (PARENT01) no longer exists, so it was left where it is" }]]);
  const renamedSince = planUndo(moved, { name: "PhD", parentCollection: false }, new Set(["PARENT01"]));
  assert.deepEqual([renamedSince.patch, renamedSince.skipped], [{ parentCollection: "PARENT01" }, [{ what: "name", reason: "it has been changed again since, so it was left as it is" }]]);
  const backAlready = planUndo(moved, { name: "Thesis", parentCollection: "PARENT01" }, new Set(["PARENT01"]));
  assert.deepEqual([backAlready.patch, backAlready.done, backAlready.already], [{}, null, ["name is already as it was", "where it sits is already as it was"]]);
});

test("a step done to a collection is said in words", () => {
  assert.equal(describeStep(created), "collection COLL0001 “Thesis”: created");
  assert.equal(describeStep(moved), "collection COLL0001 “Thesis”: name “Thesis” → “Dissertation”; moved from inside PARENT01 to the top level");
  assert.equal(describeStep({ kind: "trashed", object: "collection", itemKey: "COLL0001", title: "Thesis" }), "collection COLL0001 “Thesis”: moved to the trash");
  assert.equal(describeStep({ kind: "created", itemKey: "ITEM0001", title: "An item" }), "ITEM0001 “An item”: added to the library", "an item is said as before");
});

// ── Through the server ────────────────────────────────────────────────────────

interface Undo { ok: boolean; message: string; changeId?: string; reversed: string[]; unchanged: string[]; not_undone: { itemKey: string; what: string; reason: string }[] }
type Result = CollectionResult & { isError?: boolean; error?: string };
type Call = <T>(name: string, args?: Record<string, unknown>) => Promise<T & { isError?: boolean }>;

const START: StartCollection[] = [
  { key: "PARENT01", name: "Projects", version: 3 },
  { key: "CHILD001", name: "Thesis", parentCollection: "PARENT01", version: 4, relations: { "owl:sameAs": "http://zotero.org/groups/1/collections/AAAA1111" } },
  { key: "GRAND001", name: "Chapter 2", parentCollection: "CHILD001", version: 5 },
  { key: "OTHER001", name: "Reading list", version: 6 },
  { key: "TRASH001", name: "Old ideas", deleted: true, version: 7 },
];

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

test("a collection is created at the top level, recorded, and undone into the trash and back", async () => {
  const lib = fakeLibrary([], { collections: START });
  await withLibrary(lib, async (h) => {
    const made = await h.call<Result>("zotero_add_collection", { name: "  New project  " });
    assert.equal(made.isError, false);
    assert.deepEqual({ ...made, changeId: undefined, isError: undefined }, {
      ok: true, key: "NEWC0001", name: "New project", parentCollection: null, link: "zotero://select/library/collections/NEWC0001", changeId: undefined, isError: undefined,
      message: "Created the collection “New project” at the top level. It is empty: zotero_move_items puts items in it.",
    });
    assert.deepEqual(writes(h).map(c => [c.method, c.url.pathname, c.body]), [["POST", "/users/111/collections", [{ name: "New project", parentCollection: false }]]]);
    assert.deepEqual(lib.collection("NEWC0001").data, { key: "NEWC0001", name: "New project", parentCollection: false });
    const [line] = record(h);
    assert.deepEqual([line.id, line.tool, line.summary, line.steps], [made.changeId, "zotero_add_collection", "Created the collection “New project”", [{ kind: "created", object: "collection", itemKey: "NEWC0001", title: "New project" }]]);

    const undo = await h.call<Undo>("zotero_undo");
    assert.equal(undo.isError, false);
    assert.equal(lib.collection("NEWC0001").data.deleted, true);
    assert.deepEqual(undo.reversed, ["collection NEWC0001 “New project”: moved to the trash"]);
    assert.match(undo.message, /^Undid: Created the collection “New project”\. The collection is now in Zotero's trash, and can be restored from there; the items that were in it stay in the library\./);
    assert.deepEqual(writes(h).at(-1)!.body, [{ key: "NEWC0001", version: lib.collection("NEWC0001").version - 1, name: "New project", parentCollection: false, deleted: true }], "the collection is sent whole, with the version it was read at");

    const redo = await h.call<Undo>("zotero_undo", { changeId: undo.changeId });
    assert.match(redo.message, /^Redid: Created the collection “New project”\./);
    assert.equal(lib.collection("NEWC0001").data.deleted, undefined, "undoing the undo restores it");
    assert.deepEqual(redo.reversed, ["collection NEWC0001 “New project”: restored from the trash"]);

    const listed = await h.call<{ changes: { summary: string; status: string; what: string[] }[]; total: number }>("zotero_list_changes", { itemKey: "NEWC0001" });
    assert.deepEqual(listed.changes.map(c => [c.summary, c.status]), [["Redid: Created the collection “New project”", "in effect"], ["Undid: Created the collection “New project”", "undone"], ["Created the collection “New project”", "in effect"]]);
    assert.deepEqual(listed.changes[2].what, ["collection NEWC0001 “New project”: created"]);
  });
});

test("a collection is created inside another, in a group library too, and only inside one that is there", async () => {
  const lib = fakeLibrary([], { collections: START, prefix: "/groups/222" });
  await withLibrary(lib, async (h) => {
    const made = await h.call<Result>("zotero_add_collection", { name: "Chapter 3", parentCollection: "CHILD001", library: "222" });
    assert.deepEqual([made.ok, made.key, made.parentCollection, made.link], [true, "NEWC0001", "CHILD001", "zotero://select/groups/222/collections/NEWC0001"]);
    assert.equal(made.message, "Created the collection “Chapter 3” inside CHILD001. It is empty: zotero_move_items puts items in it.");
    assert.equal(lib.collection("NEWC0001").data.parentCollection, "CHILD001");
    assert.equal(record(h)[0].library.id, "222");

    const sent = writes(h).length;
    for (const [args, message] of [
      [{ name: "X", parentCollection: "GONE0009" }, "No collection has the key GONE0009 in this library. zotero_list_collections gives the keys."],
      [{ name: "X", parentCollection: "TRASH001" }, "The collection “Old ideas” is in the trash, so nothing can be put inside it."],
      [{ name: "X", parentCollection: "../items" }, "No collection has the key ../items in this library. zotero_list_collections gives the keys."],
      [{ name: "   " }, "Give the new collection a name."],
    ] as const) {
      const refused = await h.call<Result>("zotero_add_collection", { ...args, library: "222" });
      assert.deepEqual([refused.isError, refused.ok, refused.message], [true, false, message]);
    }
    assert.equal(writes(h).length, sent, "nothing was sent to be written");
    assert.equal(record(h).length, 1);
  });
});

test("a collection is renamed, with the values before and after, and the rename is undone", async () => {
  const lib = fakeLibrary([], { collections: START });
  await withLibrary(lib, async (h) => {
    const renamed = await h.call<Result>("zotero_update_collection", { collectionKey: "CHILD001", name: "Dissertation" });
    assert.equal(renamed.isError, false);
    assert.deepEqual([renamed.key, renamed.name, renamed.parentCollection, renamed.changed], ["CHILD001", "Dissertation", "PARENT01", [{ field: "name", from: "Thesis", to: "Dissertation" }]]);
    assert.equal(renamed.message, "Renamed the collection “Thesis” to “Dissertation”. Its items and subcollections stay in it.");
    assert.deepEqual(writes(h)[0].body, [{ key: "CHILD001", version: 4, name: "Dissertation", parentCollection: "PARENT01", relations: { "owl:sameAs": "http://zotero.org/groups/1/collections/AAAA1111" } }],
      "the collection is sent whole, so its relations are never lost, with the version it was read at");
    assert.deepEqual(record(h)[0].steps, [{ kind: "fields", object: "collection", itemKey: "CHILD001", title: "Thesis", changes: [{ field: "name", from: "Thesis", to: "Dissertation" }] }]);

    const undo = await h.call<Undo>("zotero_undo");
    assert.match(undo.message, /^Undid: Renamed the collection “Thesis” to “Dissertation”\./);
    assert.deepEqual(undo.reversed, ["collection CHILD001 “Dissertation”: name “Dissertation” → “Thesis”"]);
    assert.deepEqual([lib.collection("CHILD001").data.name, lib.collection("CHILD001").data.relations], ["Thesis", { "owl:sameAs": "http://zotero.org/groups/1/collections/AAAA1111" }]);
  });
});

test("a collection is moved inside another or to the top level, renamed at the same time if asked, and put back by undo", async () => {
  const lib = fakeLibrary([], { collections: START });
  await withLibrary(lib, async (h) => {
    const up = await h.call<Result>("zotero_update_collection", { collectionKey: "CHILD001", parentCollection: null });
    assert.deepEqual([up.ok, up.parentCollection, up.changed], [true, null, [{ field: "parentCollection", from: "PARENT01", to: null }]]);
    assert.equal(up.message, "Moved the collection “Thesis” to the top level. Its items and subcollections stay in it.");
    assert.equal(lib.collection("CHILD001").data.parentCollection, false);
    assert.deepEqual(record(h)[0].steps[0], { kind: "fields", object: "collection", itemKey: "CHILD001", title: "Thesis", changes: [{ field: "parentCollection", from: "PARENT01", to: false }] }, "the record keeps the top level as Zotero stores it");

    const both = await h.call<Result>("zotero_update_collection", { collectionKey: "CHILD001", name: "PhD", parentCollection: "OTHER001" });
    assert.equal(both.message, "Renamed the collection “Thesis” to “PhD” and moved it inside OTHER001. Its items and subcollections stay in it.");
    assert.deepEqual([lib.collection("CHILD001").data.name, lib.collection("CHILD001").data.parentCollection], ["PhD", "OTHER001"]);

    const undoBoth = await h.call<Undo>("zotero_undo");
    assert.deepEqual(undoBoth.reversed, ["collection CHILD001 “PhD”: name “PhD” → “Thesis”; moved from inside OTHER001 to the top level"]);
    const undoUp = await h.call<Undo>("zotero_undo");
    assert.deepEqual(undoUp.reversed, ["collection CHILD001 “Thesis”: moved from the top level to inside PARENT01"]);
    assert.deepEqual([lib.collection("CHILD001").data.name, lib.collection("CHILD001").data.parentCollection], ["Thesis", "PARENT01"]);
  });
});

test("a change that cannot be made is refused before anything is written", async () => {
  const lib = fakeLibrary([], { collections: START });
  await withLibrary(lib, async (h) => {
    for (const [args, message] of [
      [{ collectionKey: "GONE0009", name: "X" }, "No collection has the key GONE0009 in this library. zotero_list_collections gives the keys."],
      [{ collectionKey: "TRASH001", name: "X" }, "The collection “Old ideas” is in the trash. Restore it before changing it."],
      [{ collectionKey: "CHILD001" }, "Say what to change: name to rename the collection, parentCollection to move it (null for the top level)."],
      [{ collectionKey: "CHILD001", parentCollection: "CHILD001" }, "A collection cannot be put inside itself."],
      [{ collectionKey: "PARENT01", parentCollection: "GRAND001" }, "“Chapter 2” is inside the collection being moved, and a collection cannot be put inside one of its own subcollections."],
      [{ collectionKey: "PARENT01", parentCollection: "CHILD001" }, "“Thesis” is inside the collection being moved, and a collection cannot be put inside one of its own subcollections."],
      [{ collectionKey: "CHILD001", parentCollection: "TRASH001" }, "The collection “Old ideas” is in the trash, so nothing can be put inside it."],
      [{ collectionKey: "CHILD001", parentCollection: "GONE0009" }, "No collection has the key GONE0009 in this library. zotero_list_collections gives the keys."],
    ] as const) {
      const refused = await h.call<Result>("zotero_update_collection", args);
      assert.deepEqual([refused.isError, refused.ok, refused.message], [true, false, message], JSON.stringify(args));
    }
    const same = await h.call<Result>("zotero_update_collection", { collectionKey: "CHILD001", name: " Thesis ", parentCollection: "PARENT01" });
    assert.deepEqual([same.isError, same.ok, same.changed, same.changeId, same.message], [false, true, [], undefined, "Nothing needed changing: the collection “Thesis” is already so."]);
    assert.deepEqual(writes(h), []);
    assert.deepEqual(record(h), []);
    // Moving a subcollection up to its grandparent, or across, is allowed
    assert.equal((await h.call<Result>("zotero_update_collection", { collectionKey: "GRAND001", parentCollection: "PARENT01" })).ok, true);
  });
});

test("a collection changed somewhere else at the same moment is not overwritten", async () => {
  const lib = fakeLibrary([], { collections: START });
  await withLibrary(lib, async (h) => {
    lib.refuseNext("CHILD001");
    const refused = await h.call<Result>("zotero_update_collection", { collectionKey: "CHILD001", name: "Dissertation" });
    assert.deepEqual([refused.isError, refused.message], [true, "This collection was changed somewhere else since it was read, so nothing was saved. Try again."]);
    assert.equal(lib.collection("CHILD001").data.name, "Thesis");
    assert.deepEqual(record(h), [], "a change that was not made is not recorded");
  });
});

test("undo leaves alone a name changed again since, and a collection whose old place is gone", async () => {
  const lib = fakeLibrary([], { collections: START });
  await withLibrary(lib, async (h) => {
    await h.call<Result>("zotero_update_collection", { collectionKey: "GRAND001", name: "Chapter two", parentCollection: null });
    lib.editCollection("GRAND001", { name: "Ch. 2" });
    lib.purgeCollection("CHILD001");

    const preview = await h.call<Undo & { preview?: boolean }>("zotero_undo", { preview: true });
    assert.deepEqual([preview.preview, preview.reversed], [true, []]);
    const sent = writes(h).length;
    const undo = await h.call<Undo>("zotero_undo");
    assert.equal(undo.isError, true);
    assert.deepEqual(undo.not_undone, [
      { itemKey: "GRAND001", what: "name", reason: "it has been changed again since, so it was left as it is" },
      { itemKey: "GRAND001", what: "where it sits", reason: "the collection it was in (CHILD001) no longer exists, so it was left where it is" },
    ]);
    assert.match(undo.message, /^Nothing was undone\./);
    assert.equal(writes(h).length, sent, "nothing was written");
    assert.deepEqual([lib.collection("GRAND001").data.name, lib.collection("GRAND001").data.parentCollection], ["Ch. 2", false]);

    // A collection that is gone altogether is reported, not an error in the tool
    const made = await h.call<Result>("zotero_add_collection", { name: "Short-lived" });
    lib.purgeCollection(made.key!);
    const gone = await h.call<Undo>("zotero_undo");
    assert.deepEqual(gone.not_undone, [{ itemKey: made.key, what: "collection", reason: "it is no longer in the library" }]);
  });
});

test("collections in the trash are left out of the list, and take no items", async () => {
  const lib = fakeLibrary([{ key: "ITEM0001", data: { itemType: "book", title: "A book", collections: [] } }],
    { collections: [...START, { key: "TRASH002", name: "Inside old ideas", parentCollection: "TRASH001" }, { key: "TRASH003", name: "Was in Reading list", parentCollection: "OTHER001", deleted: true }] });
  await withLibrary(lib, async (h) => {
    const listed = await h.call<{ collections: { key: string; name: string; parentCollection: string | null; numCollections: number }[] }>("zotero_list_collections");
    assert.deepEqual(listed.collections.map(c => c.key), ["PARENT01", "CHILD001", "GRAND001", "OTHER001"], "nor is a collection inside one that is in the trash");
    assert.deepEqual(listed.collections.map(c => [c.key, c.numCollections]), [["PARENT01", 1], ["CHILD001", 1], ["GRAND001", 0], ["OTHER001", 0]], "subcollections are counted without the trash");
    const refused = await h.call<{ ok: boolean; message: string }>("zotero_move_items", { itemKeys: ["ITEM0001"], addTo: ["TRASH001"] });
    assert.deepEqual([refused.isError, refused.message], [true, "The collection TRASH001 is in the trash, so items cannot be added to it."]);
    assert.deepEqual(writes(h), []);
  });
});

test("when the record cannot be written, no collection is created or changed", async () => {
  const lib = fakeLibrary([], { collections: START });
  // A file where a folder is needed: the record cannot be made there
  await withLibrary(lib, async (h) => {
    for (const [tool, args] of [["zotero_add_collection", { name: "X" }], ["zotero_update_collection", { collectionKey: "CHILD001", name: "X" }]] as const) {
      const result = await h.call<{ error: string }>(tool, args);
      assert.equal(result.isError, true, tool);
      assert.match(result.error, /^Nothing was changed, because the change could not be recorded for undo/, tool);
    }
    assert.deepEqual(writes(h), []);
  }, { ZOTERO_CHANGE_LOG: `${import.meta.filename}/changes.jsonl` });
});
