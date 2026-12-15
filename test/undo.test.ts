// End-to-end tests of the change log and undo: a real MCP client makes changes
// through the real server, undoes them, and the library is read back. Zotero is
// replaced by a stand-in that remembers what is written to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startHarness, jsonOf, type Harness } from "./helpers/harness.js";
import { fakeLibrary, type FakeLibrary } from "./helpers/fake-library.js";

const TEMPLATE = { itemType: "journalArticle", title: "", creators: [], abstractNote: "", publicationTitle: "", volume: "", date: "", DOI: "", url: "", extra: "", tags: [], collections: [] };

const article = (over: Record<string, unknown> = {}) => ({
  itemType: "journalArticle", title: "Old title", date: "2019", volume: "",
  creators: [{ creatorType: "author", firstName: "Ada", lastName: "Lovelace" }],
  tags: [{ tag: "keep" }, { tag: "Humans", type: 1 }], collections: ["COLL0001"], ...over,
});

interface Undo {
  ok: boolean; message: string; changeId?: string; preview?: boolean;
  undid?: { changeId: string; summary: string; library: string };
  reversed: string[]; unchanged: string[]; not_undone: { itemKey: string; what: string; reason: string }[];
}
interface Listed { ok: boolean; message?: string; total: number; covers: string; changes: { changeId: string; tool: string; library: string; summary: string; status: string; undoes?: string; what: string[] }[] }

async function withLibrary(
  lib: FakeLibrary,
  run: (h: Harness & { call: <T>(name: string, args?: Record<string, unknown>) => Promise<T & { isError?: boolean }> }) => Promise<void>,
  env: Parameters<typeof startHarness>[1] = {},
): Promise<void> {
  const harness = await startHarness(lib.routes, env);
  const call = async <T>(name: string, args: Record<string, unknown> = {}) => {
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

test("an edit is put back by undo, and the undo can itself be undone", async () => {
  const lib = fakeLibrary([{ key: "ITEM0001", version: 7, data: article() }], { template: TEMPLATE });
  await withLibrary(lib, async ({ call, calls }) => {
    const edit = await call<{ ok: boolean; changeId: string }>("zotero_update_item", {
      itemKey: "ITEM0001", fields: { title: "New title", volume: "12" }, creators: [{ lastName: "Hopper", firstName: "Grace" }],
    });
    assert.ok(edit.ok && edit.changeId);
    assert.equal(lib.item("ITEM0001").data.title, "New title");
    const versionAfterEdit = lib.item("ITEM0001").version;

    const undo = await call<Undo>("zotero_undo");
    assert.equal(undo.isError, false);
    assert.equal(undo.undid?.changeId, edit.changeId, "with no id, the latest change is the one reversed");
    assert.match(undo.message, /^Undid: Changed title, volume, creators of “Old title”\./);
    const after = lib.item("ITEM0001").data;
    assert.deepEqual([after.title, after.volume, after.creators], ["Old title", "", [{ creatorType: "author", firstName: "Ada", lastName: "Lovelace" }]]);
    assert.deepEqual(after.tags, article().tags, "what the change did not touch is not sent");

    const write = calls.filter(c => c.method === "POST").at(-1)!;
    const sent = (write.body as Record<string, unknown>[])[0];
    assert.deepEqual(Object.keys(sent).sort(), ["creators", "key", "title", "version", "volume"], "only the fields the change touched are written");
    assert.equal(sent.version, versionAfterEdit, "guarded by the version the item was just read at");

    // Undoing the undo puts the change back
    const redo = await call<Undo>("zotero_undo", { changeId: undo.changeId });
    assert.equal(redo.isError, false);
    assert.match(redo.message, /^Redid: Changed title, volume, creators of “Old title”\./, "undoing an undo is said as putting the change back");
    assert.deepEqual([lib.item("ITEM0001").data.title, lib.item("ITEM0001").data.volume], ["New title", "12"]);

    const listed = await call<Listed>("zotero_list_changes");
    assert.deepEqual(listed.changes.map(c => [c.tool, c.status, c.summary.split(":")[0]]), [
      ["zotero_undo", "in effect", "Redid"],
      ["zotero_undo", "undone", "Undid"],
      ["zotero_update_item", "in effect", "Changed title, volume, creators of “Old title”"],
    ]);
    assert.deepEqual(listed.changes[2].what, ["ITEM0001 “Old title”: title “Old title” → “New title”; volume (empty) → “12”; creators “Ada Lovelace” → “Grace Hopper”"]);
    assert.equal(listed.changes[2].library, "My Library");
    assert.match(listed.covers, /Only changes made through this app on this computer/);
  });
});

test("a field edited again since the change is left alone, and the rest is put back", async () => {
  const lib = fakeLibrary([{ key: "ITEM0001", data: article() }], { template: TEMPLATE });
  await withLibrary(lib, async ({ call }) => {
    const edit = await call<{ changeId: string }>("zotero_update_item", { itemKey: "ITEM0001", fields: { title: "New title", date: "2021" } });
    lib.edit("ITEM0001", { title: "Edited in Zotero" });

    const undo = await call<Undo>("zotero_undo");
    assert.equal(undo.isError, true, "a partial undo is flagged so it is read");
    assert.deepEqual(undo.not_undone, [{ itemKey: "ITEM0001", what: "title", reason: "it has been changed again since, so it was left as it is" }]);
    assert.deepEqual(undo.reversed, ["ITEM0001 “Old title”: date “2021” → “2019”"]);
    assert.deepEqual([lib.item("ITEM0001").data.title, lib.item("ITEM0001").data.date], ["Edited in Zotero", "2019"], "the newer edit is not overwritten");

    const listed = await call<Listed>("zotero_list_changes", { itemKey: "ITEM0001" });
    assert.equal(listed.changes.find(c => c.changeId === edit.changeId)!.status, "partly undone");
    // The date is back already, so undoing again finds nothing it may change
    const again = await call<Undo>("zotero_undo", { changeId: edit.changeId });
    assert.equal(again.isError, true);
    assert.match(again.message, /^Nothing was undone\. ITEM0001 title: it has been changed again since/);
    assert.deepEqual(again.unchanged, ["ITEM0001: date is already as it was"]);
    assert.equal((await call<Listed>("zotero_list_changes")).total, 2, "an undo that did nothing is not recorded");
  });
});

test("undoing an addition moves the item to the trash, and undoing that restores it", async () => {
  const lib = fakeLibrary([{ key: "ITEM0001", data: article() }]);
  await withLibrary(lib, async ({ call, calls }) => {
    const made = await call<{ key: string; changeId: string }>("zotero_create_item", { itemType: "book", title: "A Book Added By Mistake" });
    const note = await call<{ key: string; changeId: string }>("zotero_add_note", { parentItemKey: "ITEM0001", note: "<p>A note added by mistake</p>" });
    assert.ok(made.changeId && note.changeId);

    const undoNote = await call<Undo>("zotero_undo");
    assert.equal(undoNote.undid?.summary, "Added a note to item ITEM0001");
    assert.equal(lib.item(note.key).data.deleted, 1);
    assert.match(undoNote.message, /The item is now in Zotero's trash, and can be restored from there\./);

    const undoBook = await call<Undo>("zotero_undo");
    assert.equal(undoBook.undid?.summary, "Added “A Book Added By Mistake”", "a second undo goes one change further back");
    assert.equal(lib.item(made.key).data.deleted, 1);
    assert.deepEqual(undoBook.reversed, [`${made.key} “A Book Added By Mistake”: moved to the trash`]);

    const nothingLeft = await call<Undo>("zotero_undo");
    assert.equal(nothingLeft.isError, true);
    assert.match(nothingLeft.message, /There is nothing left to undo/);

    // The item is in the trash now, so it is only found because the trash is asked for too
    const restore = await call<Undo>("zotero_undo", { changeId: undoBook.changeId });
    assert.equal(restore.isError, false);
    assert.equal(lib.item(made.key).data.deleted, undefined);
    assert.deepEqual(restore.reversed, [`${made.key} “A Book Added By Mistake”: restored from the trash`]);
    assert.ok(calls.filter(c => c.method === "GET" && c.url.pathname === "/users/111/items").every(c => c.url.searchParams.get("includeTrashed") === "1"));

    const twice = await call<Undo>("zotero_undo", { changeId: undoBook.changeId });
    assert.equal(twice.isError, true);
    assert.match(twice.message, new RegExp(`already been undone \\(by ${restore.changeId}\\)`));
  });
});

test("tags come back as they were, and a tag Zotero added from keywords stays that kind", async () => {
  const lib = fakeLibrary([{ key: "ITEM0001", data: article() }]);
  await withLibrary(lib, async ({ call }) => {
    await call("zotero_add_tags", { itemKey: "ITEM0001", tags: ["to read"] });
    assert.deepEqual(lib.item("ITEM0001").data.tags, [{ tag: "keep" }, { tag: "Humans", type: 1 }, { tag: "to read" }], "adding a tag leaves the others as Zotero stores them");
    const removed = await call<{ removed: string[]; changeId: string }>("zotero_remove_tags", { itemKey: "ITEM0001", tags: ["Humans", "keep"] });
    assert.deepEqual(removed.removed, ["keep", "Humans"]);
    assert.deepEqual(lib.item("ITEM0001").data.tags, [{ tag: "to read" }]);

    const undoRemove = await call<Undo>("zotero_undo");
    assert.deepEqual(undoRemove.reversed, ["ITEM0001 “Old title”: tags added: keep, Humans"]);
    assert.deepEqual(lib.item("ITEM0001").data.tags, [{ tag: "to read" }, { tag: "keep" }, { tag: "Humans", type: 1 }]);

    const undoAdd = await call<Undo>("zotero_undo");
    assert.deepEqual(undoAdd.reversed, ["ITEM0001 “Old title”: tags removed: to read"]);
    assert.deepEqual(lib.item("ITEM0001").data.tags, [{ tag: "keep" }, { tag: "Humans", type: 1 }]);
  });
});

test("a move is undone item by item; a collection that is gone, an item that is gone and an edit at the same moment are reported", async () => {
  const lib = fakeLibrary([
    { key: "AAAA0001", data: { itemType: "book", title: "First", collections: ["FROM0001"] } },
    { key: "BBBB0002", data: { itemType: "book", title: "Second", collections: ["FROM0001", "OTHER003"] } },
    { key: "CCCC0003", data: { itemType: "book", title: "Third", collections: ["GONE0009"] } },
    { key: "DDDD0004", data: { itemType: "book", title: "Fourth", collections: ["FROM0001"] } },
    { key: "EEEE0005", data: { itemType: "book", title: "Fifth", collections: ["FROM0001"] } },
  ], { collections: ["FROM0001", "TO000002", "OTHER003"] });
  await withLibrary(lib, async ({ call }) => {
    const move = await call<{ ok: boolean; changeId: string }>("zotero_move_items", { itemKeys: ["AAAA0001", "BBBB0002", "CCCC0003", "DDDD0004", "EEEE0005"], addTo: ["TO000002"], removeFrom: ["FROM0001", "GONE0009"] });
    assert.ok(move.ok && move.changeId);
    assert.deepEqual(lib.item("CCCC0003").data.collections, ["TO000002"]);
    lib.purge("DDDD0004");
    lib.refuseNext("EEEE0005");

    const preview = await call<Undo>("zotero_undo", { preview: true });
    assert.deepEqual([preview.preview, preview.changeId], [true, undefined]);
    assert.match(preview.message, /^Nothing has been changed yet\. Undoing “Changed the collections of 5 items” would reverse 4 of its 5 parts\./);
    assert.deepEqual(lib.item("AAAA0001").data.collections, ["TO000002"], "a preview writes nothing");

    lib.refuseNext("EEEE0005");
    const undo = await call<Undo>("zotero_undo");
    assert.equal(undo.isError, true);
    assert.deepEqual(lib.item("AAAA0001").data.collections, ["FROM0001"]);
    assert.deepEqual(lib.item("BBBB0002").data.collections, ["OTHER003", "FROM0001"]);
    assert.deepEqual(lib.item("CCCC0003").data.collections, [], "taken out of where it was put, but not put back in a collection that is gone");
    assert.deepEqual(lib.item("EEEE0005").data.collections, ["TO000002"]);
    assert.deepEqual(undo.not_undone.map(n => [n.itemKey, n.what]), [["CCCC0003", "collection GONE0009"], ["DDDD0004", "item"], ["EEEE0005", "item"]]);
    assert.match(undo.not_undone[0].reason, /no longer exists/);
    assert.match(undo.not_undone[1].reason, /no longer in the library/);
    assert.match(undo.not_undone[2].reason, /changed somewhere else at the same moment/);
    assert.deepEqual(undo.reversed, [
      "AAAA0001 “First”: added to FROM0001; taken out of TO000002",
      "BBBB0002 “Second”: added to FROM0001; taken out of TO000002",
      "CCCC0003 “Third”: taken out of TO000002",
    ]);

    // What could not be undone the first time can be tried again
    const retry = await call<Undo>("zotero_undo", { changeId: move.changeId });
    assert.deepEqual(lib.item("EEEE0005").data.collections, ["FROM0001"]);
    assert.deepEqual(retry.reversed, ["EEEE0005 “Fifth”: added to FROM0001; taken out of TO000002"]);
  });
});

test("a change already put right by hand is marked undone without writing anything", async () => {
  const lib = fakeLibrary([{ key: "ITEM0001", data: article() }], { template: TEMPLATE });
  await withLibrary(lib, async ({ call, calls }) => {
    const first = await call<{ changeId: string }>("zotero_update_item", { itemKey: "ITEM0001", fields: { date: "2020" } });
    await call("zotero_update_item", { itemKey: "ITEM0001", fields: { title: "New title" } });
    lib.edit("ITEM0001", { title: "Old title" });
    const writes = calls.filter(c => c.method !== "GET").length;

    const undo = await call<Undo>("zotero_undo");
    assert.equal(undo.isError, false);
    assert.match(undo.message, /^Nothing needed changing/);
    assert.deepEqual(undo.unchanged, ["ITEM0001: title is already as it was"]);
    assert.equal(calls.filter(c => c.method !== "GET").length, writes);

    const next = await call<Undo>("zotero_undo");
    assert.equal(next.undid?.changeId, first.changeId, "so the next undo moves on to the change before it");
    assert.equal(lib.item("ITEM0001").data.date, "2019");
  });
});

test("an id that names no change, and an empty record, are errors that say what to do", async () => {
  await withLibrary(fakeLibrary([]), async ({ call, calls, changeLog }) => {
    assert.match((await call<Undo>("zotero_undo")).message, /nothing to undo: no changes have been recorded yet/);
    const unknown = await call<Undo>("zotero_undo", { changeId: "cnope" });
    assert.equal(unknown.isError, true);
    assert.match(unknown.message, /No recorded change has the id cnope\. Use zotero_list_changes/);
    const listed = await call<Listed>("zotero_list_changes");
    assert.deepEqual([listed.isError, listed.total, listed.message], [false, 0, "No changes have been recorded yet."]);
    assert.equal(calls.length, 0, "none of this asks Zotero anything");
    assert.equal(fs.existsSync(changeLog), false, "reading does not create the record");
  });
});

test("the record is one line per change, readable only by its owner, and survives a damaged line", async () => {
  const lib = fakeLibrary([{ key: "ITEM0001", data: article() }]);
  await withLibrary(lib, async ({ call, changeLog }) => {
    await call("zotero_add_tags", { itemKey: "ITEM0001", tags: ["one"] });
    fs.appendFileSync(changeLog, "{ this line was cut short\n");
    await call("zotero_add_tags", { itemKey: "ITEM0001", tags: ["two"] });

    const lines = fs.readFileSync(changeLog, "utf-8").trim().split("\n");
    assert.equal(lines.length, 3);
    const first = JSON.parse(lines[0]) as Record<string, unknown>;
    assert.deepEqual(Object.keys(first), ["id", "at", "tool", "library", "summary", "steps"]);
    assert.deepEqual([first.tool, first.library, first.summary], ["zotero_add_tags", { type: "user", id: "111" }, "Added the tag one to “Old title”"]);
    assert.equal(lines.join("\n").includes("test-key-not-real"), false, "the API key is never written to the record");
    if (process.platform !== "win32") assert.equal(fs.statSync(changeLog).mode & 0o777, 0o600);

    const listed = await call<Listed>("zotero_list_changes", { limit: 1 });
    assert.deepEqual([listed.changes.length, listed.total], [1, 2]);
    assert.match(listed.message ?? "", /1 line of the change log could not be read and was left out/);
    assert.match((await call<Listed>("zotero_list_changes", { itemKey: "OTHER999" })).message ?? "", /^No recorded change touched the item or collection OTHER999\./);

    const undo = await call<Undo>("zotero_undo");
    assert.equal(undo.isError, false);
    assert.deepEqual(lib.item("ITEM0001").data.tags, [{ tag: "keep" }, { tag: "Humans", type: 1 }, { tag: "one" }]);
  });
});

test("when the record cannot be written, nothing is changed", async () => {
  const lib = fakeLibrary([{ key: "ITEM0001", data: article() }], { template: TEMPLATE });
  // A file where a folder is needed: the record cannot be made there
  const blocked = `${import.meta.filename}/changes.jsonl`;
  await withLibrary(lib, async ({ call, calls }) => {
    for (const [tool, args] of [
      ["zotero_update_item", { itemKey: "ITEM0001", fields: { title: "New title" } }],
      ["zotero_add_tags", { itemKey: "ITEM0001", tags: ["x"] }],
      ["zotero_remove_tags", { itemKey: "ITEM0001", tags: ["keep"] }],
      ["zotero_move_items", { itemKeys: ["ITEM0001"], removeFrom: ["COLL0001"] }],
      ["zotero_create_item", { itemType: "book", title: "T" }],
      ["zotero_add_note", { parentItemKey: "ITEM0001", note: "<p>n</p>" }],
    ] as const) {
      const result = await call<{ error: string }>(tool, args);
      assert.equal(result.isError, true, tool);
      assert.match(result.error, /^Nothing was changed, because the change could not be recorded for undo: the change log at .*changes\.jsonl cannot be written/, tool);
      assert.match(result.error, /or to "off" to make changes without undo/);
    }
    assert.ok(calls.every(c => c.method === "GET"), "nothing was sent to Zotero but reads");
    assert.deepEqual(lib.item("ITEM0001").data, { key: "ITEM0001", ...article() });
  }, { ZOTERO_CHANGE_LOG: blocked });
});

test("with the record switched off, changes are made without an id and undo says why it cannot help", async () => {
  const lib = fakeLibrary([{ key: "ITEM0001", data: article() }]);
  await withLibrary(lib, async ({ call }) => {
    const added = await call<{ ok: boolean; added: string[]; changeId?: string }>("zotero_add_tags", { itemKey: "ITEM0001", tags: ["x"] });
    assert.deepEqual([added.ok, added.added, added.changeId], [true, ["x"], undefined]);
    const undo = await call<Undo>("zotero_undo");
    assert.equal(undo.isError, true);
    assert.match(undo.message, /change log is switched off \(ZOTERO_CHANGE_LOG=off\)/);
    assert.equal((await call<Listed>("zotero_list_changes")).isError, true);
  }, { ZOTERO_CHANGE_LOG: "off" });
});

test("a change in a group library is undone in that library, whichever is the default", async () => {
  const lib = fakeLibrary([{ key: "ITEM0001", data: article() }], { prefix: "/groups/222" });
  const routes = [{ match: (c: { method: string; url: URL }) => c.method === "GET" && c.url.pathname === "/groups/222", reply: { id: 222, data: { name: "Reading Group" } } }, ...lib.routes];
  await withLibrary({ ...lib, routes }, async ({ call, calls }) => {
    await call("zotero_add_tags", { itemKey: "ITEM0001", tags: ["x"], library: "222" });
    const undo = await call<Undo>("zotero_undo");
    assert.equal(undo.isError, false);
    assert.equal(undo.undid?.library, "Reading Group (group 222)");
    assert.deepEqual(lib.item("ITEM0001").data.tags, article().tags);
    assert.ok(calls.every(c => c.url.pathname.startsWith("/groups/222")), "the personal library is never touched");
  }, { ZOTERO_GROUP_IDS: "222" });
});

test("changes made in the same millisecond still get ids of their own", async () => {
  // An id is the time and a random part: with the random part held still, only the time tells two changes apart
  const realRandom = Math.random;
  Math.random = () => 0.5;
  try {
    const lib = fakeLibrary([{ key: "ITEM0001", version: 7, data: article() }], { template: TEMPLATE });
    await withLibrary(lib, async ({ call }) => {
      const ids: string[] = [];
      for (const title of ["One", "Two", "Three", "Four", "Five", "Six"]) {
        const edit = await call<{ ok: boolean; changeId: string }>("zotero_update_item", { itemKey: "ITEM0001", fields: { title } });
        ids.push(edit.changeId);
      }
      assert.equal(new Set(ids).size, ids.length, "no id is given twice");
      const undo = await call<Undo>("zotero_undo");
      assert.equal(undo.undid?.changeId, ids.at(-1), "the latest change is the one reversed");
      assert.equal(lib.item("ITEM0001").data.title, "Five");
    });
  } finally {
    Math.random = realRandom;
  }
});
