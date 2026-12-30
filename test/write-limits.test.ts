// What the app may change. Adding is on when the server starts, and changing
// or removing what is already there is off until the user switches it on for a
// library in the view. Settings draw the outer limits: a list of libraries, and
// a switch that makes the server read only. The settings are read on their own,
// and then through the real server with Zotero replaced.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addTags, setOpenToOtherComputers } from "../server.js";
import { switchesFor, withinLimits, writeLimits } from "../write-limits.js";
import { startHarness, jsonOf, on, type Harness, type Route } from "./helpers/harness.js";
import { fakeLibrary } from "./helpers/fake-library.js";

type Answer = { ok?: boolean; error?: string; message?: string; changeId?: string } & Record<string, unknown>;
type Call = (name: string, args?: Record<string, unknown>) => Promise<Answer & { isError: boolean }>;
type Env = Parameters<typeof startHarness>[1];

async function withServer(routes: Route[], env: Env, run: (h: Harness & { call: Call }) => Promise<void>): Promise<void> {
  const harness = await startHarness(routes, env);
  const call: Call = async (name, args = {}) => {
    const result = await harness.client.callTool({ name, arguments: args });
    return { ...jsonOf<Answer>(result), isError: result.isError === true };
  };
  try {
    await run({ ...harness, call });
    assert.equal(harness.calls.some(c => c.method === "DELETE"), false, "nothing is ever deleted");
  } finally {
    await harness.close();
  }
}
const writes = (h: Harness) => h.calls.filter(c => c.method !== "GET");
/** A server as it starts with nothing set: adding on, changing and removing off */
const AS_IT_STARTS: Env = { ZOTERO_ALLOW_CHANGES: undefined };

// The tools that only add, with arguments they would accept
const ADDING: [string, Record<string, unknown>][] = [
  ["zotero_create_item", { itemType: "book", title: "A book" }],
  ["zotero_add_by_identifier", { identifier: "10.1000/example" }],
  ["zotero_add_by_identifier", { identifier: "10.1000/example", preview: true }],
  ["zotero_add_items", { items: [{ identifier: "10.1000/example" }, { itemType: "book", title: "A book" }] }],
  ["zotero_add_items", { items: [{ identifier: "10.1000/example" }], preview: true }],
  ["zotero_add_note", { parentItemKey: "ITEM0001", note: "A note" }],
  ["zotero_edit_note", { itemKey: "NOTE0001", note: "More" }],
  ["zotero_add_tags", { itemKey: "ITEM0001", tags: ["new"] }],
  ["zotero_move_items", { itemKeys: ["ITEM0001"], addTo: ["COLL0001"] }],
  ["zotero_add_collection", { name: "New" }],
  ["zotero_restore_from_trash", { itemKeys: ["ITEM0001"] }],
];
// The tools that change or remove what is already there
const CHANGING: [string, Record<string, unknown>][] = [
  ["zotero_edit_note", { itemKey: "NOTE0001", note: "Instead", mode: "replace", version: 3 }],
  ["zotero_remove_tags", { itemKey: "ITEM0001", tags: ["methods"] }],
  ["zotero_rename_tags", { tags: ["methods"], newName: "m" }],
  ["zotero_rename_tags", { tags: ["methods"], newName: "m", preview: true }],
  ["zotero_delete_tags", { tags: ["methods"] }],
  ["zotero_delete_tags", { tags: ["methods"], preview: true }],
  ["zotero_update_item", { itemKey: "ITEM0001", fields: { title: "Changed" } }],
  ["zotero_move_items", { itemKeys: ["ITEM0001"], removeFrom: ["COLL0001"] }],
  ["zotero_move_items", { itemKeys: ["ITEM0001"], addTo: ["COLL0002"], removeFrom: ["COLL0001"] }],
  ["zotero_update_collection", { collectionKey: "COLL0001", name: "Renamed" }],
  ["zotero_trash", { itemKeys: ["ITEM0001"] }],
];
const WRITING = [...ADDING, ...CHANGING];
const START = [{ key: "ITEM0001", version: 11, data: { itemType: "book", title: "On trees", dateAdded: "2021-01-01T00:00:00Z", tags: [{ tag: "methods" }], collections: ["COLL0001"] } }];
const COLLECTIONS = [{ key: "COLL0001", name: "First", version: 2 }, { key: "COLL0002", name: "Second", version: 3 }];
const SWITCHED_OFF = (library: string, adding = "Adding is still allowed.") =>
  `Nothing was changed. Changing or removing what is already there is switched off for ${library}. ${adding} ` +
  "Only the user can switch it on, with the “Changes and removals” switch in the Zotero view (zotero_view shows it); it stays on until the server starts again. " +
  "Where no view is shown, ZOTERO_ALLOW_CHANGES=1 in the server's settings starts the server with it on.";

test("the settings are read with care: what cannot be understood falls on the careful side", () => {
  const at = { hosted: false };
  assert.deepEqual(writeLimits({}, at), { readOnly: false, readOnlyBecause: undefined, libraries: "all", byDefault: true, changesAtStart: false, problems: [] },
    "nothing set: every library may be added to, and changing waits for the user");
  assert.deepEqual([writeLimits({ ZOTERO_WRITE_LIBRARIES: "  " }, at).libraries, writeLimits({ ZOTERO_WRITE_LIBRARIES: "  " }, at).byDefault], ["all", true], "an empty setting is no setting");
  assert.deepEqual(writeLimits({ ZOTERO_WRITE_LIBRARIES: " user , 222,222, 333 " }, at).libraries, ["user", "222", "333"]);
  assert.deepEqual(writeLimits({ ZOTERO_WRITE_LIBRARIES: "111,222", ZOTERO_USER_ID: "111" }, at).libraries, ["user", "222"], "the personal library may be named by the user's number");
  assert.equal(writeLimits({ ZOTERO_WRITE_LIBRARIES: "222, ALL" }, at).libraries, "all");
  assert.equal(writeLimits({ ZOTERO_WRITE_LIBRARIES: "*" }, at).libraries, "all");

  const odd = writeLimits({ ZOTERO_WRITE_LIBRARIES: "user, Reading Group, 22a" }, at);
  assert.deepEqual([odd.libraries, odd.byDefault], [["user"], false]);
  assert.deepEqual(odd.problems, [
    "ZOTERO_WRITE_LIBRARIES names “Reading Group”, which is not \"user\", \"all\" or a group's number. It was left out.",
    "ZOTERO_WRITE_LIBRARIES names “22a”, which is not \"user\", \"all\" or a group's number. It was left out.",
  ]);
  assert.deepEqual(writeLimits({ ZOTERO_WRITE_LIBRARIES: "everything" }, at).libraries, [], "a list with nothing usable in it allows nothing, not everything");

  for (const on of ["1", "true", "YES", " on "]) assert.deepEqual([writeLimits({ ZOTERO_READ_ONLY: on }, at).readOnly, writeLimits({ ZOTERO_READ_ONLY: on }, at).readOnlyBecause], [true, "setting"], on);
  for (const off of ["0", "false", "No", "off", "", undefined]) assert.equal(writeLimits({ ZOTERO_READ_ONLY: off }, at).readOnly, false, String(off));
  const unclear = writeLimits({ ZOTERO_READ_ONLY: "maybe" }, at);
  assert.deepEqual([unclear.readOnly, unclear.readOnlyBecause, unclear.problems], [true, "unclear", ["ZOTERO_READ_ONLY is “maybe”, which is neither on nor off. Until it is 1 or 0, the app changes nothing."]]);

  for (const on of ["1", "true", "YES", " on "]) assert.equal(writeLimits({ ZOTERO_ALLOW_CHANGES: on }, at).changesAtStart, true, on);
  for (const off of ["0", "false", "No", "off", "", undefined]) assert.deepEqual([writeLimits({ ZOTERO_ALLOW_CHANGES: off }, at).changesAtStart, writeLimits({ ZOTERO_ALLOW_CHANGES: off }, at).problems], [false, []], String(off));
  const perhaps = writeLimits({ ZOTERO_ALLOW_CHANGES: "perhaps" }, at);
  assert.deepEqual([perhaps.changesAtStart, perhaps.problems], [false, ["ZOTERO_ALLOW_CHANGES is “perhaps”, which is neither on nor off. Until it is 1 or 0, changes and removals start switched off."]]);

  const hosted = { hosted: true };
  assert.deepEqual([writeLimits({}, hosted).readOnly, writeLimits({}, hosted).readOnlyBecause], [true, "hosted"], "a server other computers can reach is read only unless told otherwise");
  assert.equal(writeLimits({ ZOTERO_READ_ONLY: "0" }, hosted).readOnly, false);

  const some = writeLimits({ ZOTERO_WRITE_LIBRARIES: "user,222" }, at);
  assert.deepEqual([withinLimits(some, "user"), withinLimits(some, "222"), withinLimits(some, "333")], [true, true, false]);
  assert.equal(withinLimits(writeLimits({ ZOTERO_WRITE_LIBRARIES: "all", ZOTERO_READ_ONLY: "1" }, at), "user"), false, "read only comes before the list");

  assert.deepEqual(switchesFor(some, "222", undefined), { additions: true, changes: false }, "as the server starts");
  assert.deepEqual(switchesFor(some, "222", { changes: true }), { additions: true, changes: true });
  assert.deepEqual(switchesFor(some, "222", { additions: false }), { additions: false, changes: false });
  assert.deepEqual(switchesFor(some, "333", { additions: true, changes: true }), { additions: false, changes: false }, "nothing can be switched on outside the limits");
  assert.deepEqual(switchesFor(writeLimits({ ZOTERO_ALLOW_CHANGES: "1" }, at), "user", undefined), { additions: true, changes: true });
  assert.deepEqual(switchesFor(writeLimits({ ZOTERO_ALLOW_CHANGES: "1" }, at), "user", { changes: false }), { additions: true, changes: false });
});

test("as the server starts, every tool that changes or removes is refused in every library, before asking Zotero anything", async () => {
  await withServer([{ match: on("GET", "/groups/222"), reply: { id: 222, data: { name: "Reading Group" } } }], AS_IT_STARTS, async (h) => {
    for (const [name, args] of CHANGING) {
      const mine = await h.call(name, args);
      assert.deepEqual([mine.isError, mine.error], [true, SWITCHED_OFF("“My Library”")], name);
      const theirs = await h.call(name, { ...args, library: "222" });
      assert.deepEqual([theirs.isError, theirs.error], [true, SWITCHED_OFF("group 222")], name);
    }
    assert.equal(h.calls.length, 0, "a preview is refused too: it would promise a change that cannot be made yet");

    const instructions = h.client.getInstructions() ?? "";
    assert.match(instructions, /What is switched on: adding is allowed from the start/);
    assert.match(instructions, /You cannot switch it on yourself\. When a tool answers that it is switched off, tell the user, and offer to show the view so they can switch it on\./);
    const view = await h.client.callTool({ name: "zotero_view", arguments: {} });
    assert.match((view.content as { text: string }[])[0].text, /This server may add to every library the key allows\. Changing or removing what is already there is off until the user switches it on for a library in the Zotero view, and goes off again when the server starts again\.$/);
  });
});

test("as the server starts, things can be added to every library, and what is there is left as it was", async () => {
  const mine = fakeLibrary(START, { collections: COLLECTIONS });
  const theirs = fakeLibrary([{ key: "THEIR001", data: { itemType: "book", title: "Theirs", dateAdded: "2021-01-01T00:00:00Z", tags: [{ tag: "kept" }], collections: [] } }], { prefix: "/groups/222", collections: COLLECTIONS });
  await withServer([...mine.routes, ...theirs.routes], AS_IT_STARTS, async (h) => {
    const tagged = await h.call("zotero_add_tags", { itemKey: "ITEM0001", tags: ["new"] });
    assert.deepEqual([tagged.isError, tagged.ok], [false, true]);
    assert.deepEqual(mine.item("ITEM0001").data.tags, [{ tag: "methods" }, { tag: "new" }]);

    const shared = await h.call("zotero_add_tags", { itemKey: "THEIR001", tags: ["new"], library: "222" });
    assert.equal(shared.isError, false, "a group library can be added to as well");
    assert.deepEqual(theirs.item("THEIR001").data.tags, [{ tag: "kept" }, { tag: "new" }]);

    const made = await h.call("zotero_add_collection", { name: "Third" });
    assert.equal(made.isError, false);
    const put = await h.call("zotero_move_items", { itemKeys: ["ITEM0001"], addTo: ["COLL0002"] });
    assert.equal(put.isError, false, "putting an item into a collection adds, and takes it out of none");
    assert.deepEqual(mine.item("ITEM0001").data.collections, ["COLL0001", "COLL0002"]);

    const before = writes(h).length;
    const moved = await h.call("zotero_move_items", { itemKeys: ["ITEM0001"], addTo: ["COLL0002"], removeFrom: ["COLL0001"] });
    assert.equal(moved.error, SWITCHED_OFF("“My Library”"), "a move takes the item out of a collection, so it waits for the switch, and neither half is done");
    const trashed = await h.call("zotero_trash", { itemKeys: ["ITEM0001"] });
    assert.equal(trashed.error, SWITCHED_OFF("“My Library”"));
    assert.equal(writes(h).length, before);
    assert.equal(mine.item("ITEM0001").data.deleted, undefined);
  });
});

test("a note can be added to as the server starts, but not replaced", async () => {
  const lib = fakeLibrary([{ key: "NOTE0001", version: 3, data: { itemType: "note", note: "<p>First.</p>" } }]);
  await withServer(lib.routes, AS_IT_STARTS, async (h) => {
    const more = await h.call("zotero_edit_note", { itemKey: "NOTE0001", note: "Second." });
    assert.equal(more.isError, false);
    assert.match(String(lib.item("NOTE0001").data.note), /First\..*Second\./s);
    const instead = await h.call("zotero_edit_note", { itemKey: "NOTE0001", note: "Instead.", mode: "replace", version: lib.item("NOTE0001").version });
    assert.equal(instead.error, SWITCHED_OFF("“My Library”"));
    assert.match(String(lib.item("NOTE0001").data.note), /First\./);
  });
});

test("the view's switch turns changing on for one library, and it is off again once the server has started again", async () => {
  const mine = fakeLibrary(START, { collections: COLLECTIONS });
  await withServer(mine.routes, AS_IT_STARTS, async (h) => {
    const { tools } = await h.client.listTools();
    const allow = tools.find(t => t.name === "zotero_allow");
    assert.deepEqual((allow?._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility, ["app"], "the switch is marked for the view only, so a host does not offer it to the model");
    assert.equal(tools.filter(t => (t._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility?.includes("app") && t.name !== "zotero_allow").length, 0);
    assert.equal(tools.length, 34, "33 tools for the model, and the switch for the view");

    const empty = await h.call("zotero_allow", {});
    assert.deepEqual([empty.isError, empty.message], [true, "Nothing was switched: say what to switch, additions or changes."]);

    const switched = await h.call("zotero_allow", { changes: true });
    assert.deepEqual(switched, { ok: true, library: "user", additions: true, changes: true, message: "Changes and removals are on for “My Library”, until the server starts again.", isError: false });
    assert.equal(h.calls.length, 0, "switching asks nothing of Zotero");

    const removed = await h.call("zotero_remove_tags", { itemKey: "ITEM0001", tags: ["methods"] });
    assert.equal(removed.isError, false);
    assert.deepEqual(mine.item("ITEM0001").data.tags, []);
    const elsewhere = await h.call("zotero_remove_tags", { itemKey: "ITEM0001", tags: ["methods"], library: "222" });
    assert.equal(elsewhere.error, SWITCHED_OFF("group 222"), "each library has its own switch");

    const off = await h.call("zotero_allow", { changes: false });
    assert.equal(off.message, "Changes and removals are off for “My Library”, until the server starts again.");
    assert.equal((await h.call("zotero_trash", { itemKeys: ["ITEM0001"] })).error, SWITCHED_OFF("“My Library”"));
    await h.call("zotero_allow", { changes: true });
  });
  // The next server is a fresh start (the harness forgets what was switched, as a restart does)
  await withServer(mine.routes, AS_IT_STARTS, async (h) => {
    assert.equal((await h.call("zotero_trash", { itemKeys: ["ITEM0001"] })).error, SWITCHED_OFF("“My Library”"));
  });
});

test("additions can be switched off for a library, and then nothing is added there", async () => {
  const mine = fakeLibrary(START, { collections: COLLECTIONS });
  await withServer(mine.routes, AS_IT_STARTS, async (h) => {
    const off = await h.call("zotero_allow", { additions: false });
    assert.deepEqual([off.additions, off.changes, off.message], [false, false, "Additions are off for “My Library”, until the server starts again."]);
    for (const [name, args] of ADDING) {
      const refused = await h.call(name, args);
      assert.deepEqual([refused.isError, refused.error], [true, "Nothing was added. The user has switched additions off for “My Library”. Only they can switch them on again, with the “Additions” switch in the Zotero view (zotero_view shows it)."], name);
    }
    assert.equal((await h.call("zotero_trash", { itemKeys: ["ITEM0001"] })).error, SWITCHED_OFF("“My Library”", "Adding is switched off too."));
    assert.equal(h.calls.length, 0);

    const both = await h.call("zotero_allow", { additions: true, changes: true });
    assert.equal(both.message, "Additions are on and changes and removals are on for “My Library”, until the server starts again.");
    assert.equal((await h.call("zotero_add_tags", { itemKey: "ITEM0001", tags: ["new"] })).isError, false);
  });
});

test("with ZOTERO_ALLOW_CHANGES=1 everything starts switched on, and the user can still switch it off", async () => {
  const mine = fakeLibrary(START);
  await withServer(mine.routes, { ZOTERO_ALLOW_CHANGES: "1" }, async (h) => {
    assert.match(h.client.getInstructions() ?? "", /What is switched on: adding, changing and removing are all allowed from the start\./);
    assert.equal((await h.call("zotero_remove_tags", { itemKey: "ITEM0001", tags: ["methods"] })).isError, false);
    await h.call("zotero_allow", { changes: false });
    assert.equal((await h.call("zotero_update_item", { itemKey: "ITEM0001", fields: { title: "Changed" } })).error, SWITCHED_OFF("“My Library”"));
    assert.equal(mine.item("ITEM0001").data.title, "On trees");
  });
});

test("undo works whatever is switched off; making a change again needs its switch", async () => {
  const mine = fakeLibrary(START);
  await withServer(mine.routes, AS_IT_STARTS, async (h) => {
    const added = await h.call("zotero_add_tags", { itemKey: "ITEM0001", tags: ["new"] });
    const undone = await h.call("zotero_undo");
    assert.equal(undone.isError, false, "undoing an addition takes it away again, and that is allowed while removing is off");
    assert.deepEqual(mine.item("ITEM0001").data.tags, [{ tag: "methods" }]);
    const redone = await h.call("zotero_undo", { changeId: undone.changeId });
    assert.equal(redone.isError, false, "adding it again is an addition");
    assert.deepEqual(mine.item("ITEM0001").data.tags, [{ tag: "methods" }, { tag: "new" }]);
    assert.ok(added.changeId);

    await h.call("zotero_allow", { changes: true });
    const removed = await h.call("zotero_remove_tags", { itemKey: "ITEM0001", tags: ["methods"] });
    assert.equal(removed.isError, false);
    await h.call("zotero_allow", { changes: false, additions: false });
    const back = await h.call("zotero_undo", { changeId: removed.changeId });
    assert.equal(back.isError, false, "what the app removed can be put back with everything switched off");
    assert.deepEqual(mine.item("ITEM0001").data.tags, [{ tag: "new" }, { tag: "methods" }]);
    const again = await h.call("zotero_undo", { changeId: back.changeId });
    assert.equal(again.error, SWITCHED_OFF("“My Library”", "Adding is switched off too."), "removing it again is a removal");
    assert.deepEqual(mine.item("ITEM0001").data.tags, [{ tag: "new" }, { tag: "methods" }]);
  });
});

test("a list names the only libraries that may be changed, and a library off it is refused by name and cannot be switched on", async () => {
  const group = fakeLibrary([{ key: "ITEM0001", data: { itemType: "book", title: "Shared", dateAdded: "2021-01-01T00:00:00Z", tags: [] } }], { prefix: "/groups/222" });
  await withServer(group.routes, { ZOTERO_WRITE_LIBRARIES: "222", ZOTERO_ALLOW_CHANGES: undefined }, async (h) => {
    const added = await h.call("zotero_add_tags", { itemKey: "ITEM0001", tags: ["new"], library: "222" });
    assert.equal(added.isError, false);
    assert.deepEqual(group.item("ITEM0001").data.tags, [{ tag: "new" }]);
    assert.match(h.client.getInstructions() ?? "", /Only some libraries may be changed through this server at all: zotero_status says which\./);

    const before = h.calls.length;
    for (const [name, args] of WRITING) {
      const other = await h.call(name, { ...args, library: "333" });
      assert.equal(other.error, "Nothing was changed. The server's settings do not let it change group 333: ZOTERO_WRITE_LIBRARIES names only group 222. " +
        "To allow it, the user adds 333 to ZOTERO_WRITE_LIBRARIES in the server's settings and starts the server again.", name);
    }
    const personal = await h.call("zotero_add_tags", { itemKey: "ITEM0001", tags: ["new"] });
    assert.match(personal.error ?? "", /do not let it change “My Library”: ZOTERO_WRITE_LIBRARIES names only group 222\. To allow it, the user adds user to ZOTERO_WRITE_LIBRARIES/, "the personal library is left out unless the list names it");
    const switched = await h.call("zotero_allow", { changes: true, library: "333" });
    assert.deepEqual([switched.isError, switched.changes, switched.message], [true, false, "Nothing was switched. The server's settings do not let it change group 333 (ZOTERO_WRITE_LIBRARIES)."]);
    assert.equal((await h.call("zotero_trash", { itemKeys: ["ITEM0001"], library: "333" })).isError, true);
    assert.equal(h.calls.length, before);
  });
});

test("undo is allowed in a library that may no longer be changed, because it only puts things back; making the change again is not", async () => {
  const group = fakeLibrary([{ key: "ITEM0001", data: { itemType: "book", title: "Shared", dateAdded: "2021-01-01T00:00:00Z", tags: [{ tag: "old" }] } }], { prefix: "/groups/222" });
  await withServer([...group.routes, { match: on("GET", "/groups/222"), reply: { id: 222, data: { name: "Reading Group" } } }], { ZOTERO_WRITE_LIBRARIES: "user,222" }, async (h) => {
    const removed = await h.call("zotero_delete_tags", { tags: ["old"], library: "222" });
    assert.equal(removed.isError, false);
    assert.deepEqual(group.item("ITEM0001").data.tags, []);

    // The user takes the group off the list
    process.env.ZOTERO_WRITE_LIBRARIES = "user";
    const again = await h.call("zotero_delete_tags", { tags: ["old"], library: "222" });
    assert.match(again.error ?? "", /^Nothing was changed\. The server's settings do not let it change group 222: ZOTERO_WRITE_LIBRARIES names only “My Library”\./);

    const undo = await h.call("zotero_undo");
    assert.equal(undo.isError, false, "what the app did there can still be put back");
    assert.deepEqual(group.item("ITEM0001").data.tags, [{ tag: "old" }]);

    const redo = await h.call("zotero_undo", { changeId: undo.changeId });
    assert.equal(redo.isError, true, "undoing the undo would make the change again");
    assert.match(redo.error ?? "", /To allow it, the user adds 222 to ZOTERO_WRITE_LIBRARIES/);
    assert.deepEqual(group.item("ITEM0001").data.tags, [{ tag: "old" }]);

    process.env.ZOTERO_WRITE_LIBRARIES = "user,222";
    const allowed = await h.call("zotero_undo", { changeId: undo.changeId });
    assert.equal(allowed.isError, false);
    assert.deepEqual(group.item("ITEM0001").data.tags, []);
    // Undoing that puts the tag back, which is allowed whatever the list says
    process.env.ZOTERO_WRITE_LIBRARIES = "user";
    const back = await h.call("zotero_undo", { changeId: allowed.changeId });
    assert.equal(back.isError, false);
    assert.deepEqual(group.item("ITEM0001").data.tags, [{ tag: "old" }]);
  });
});

test("a read-only server offers no tool that changes a library, and says so", async () => {
  const mine = fakeLibrary(START);
  await withServer(mine.routes, { ZOTERO_READ_ONLY: "1" }, async (h) => {
    const { tools } = await h.client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), [
      "zotero_cite", "zotero_export", "zotero_get_fulltext", "zotero_get_item", "zotero_get_notes", "zotero_get_template", "zotero_list_changes", "zotero_list_collections",
      "zotero_list_duplicates", "zotero_list_libraries", "zotero_list_tags", "zotero_open", "zotero_search", "zotero_search_fulltext", "zotero_select", "zotero_status", "zotero_view",
    ], "the fifteen tools that write are gone, and so is the view's switch; those that read, and the two that show things in Zotero, stay");
    assert.equal(tools.every(t => t.annotations?.destructiveHint !== true), true);

    const instructions = h.client.getInstructions() ?? "";
    assert.match(instructions, /Changing things: this server is read only\. It has no tools that change the library\./);
    assert.doesNotMatch(instructions, /zotero_undo|zotero_trash moves|titles begin with Add/);

    const view = await h.client.callTool({ name: "zotero_view", arguments: {} });
    const said = (view.content as { text: string }[])[0].text;
    assert.doesNotMatch(said, /zotero_add_|zotero_update_|zotero_trash|zotero_undo|zotero_rename_tags|zotero_delete_tags|zotero_move_items|zotero_edit_note|zotero_create_item|zotero_remove_tags|zotero_restore/);
    assert.match(said, /zotero_search {12}— /);
    assert.match(said, /This server is set to read only \(ZOTERO_READ_ONLY=1\), so it changes nothing in Zotero\.$/);

    const missing = await h.client.callTool({ name: "zotero_add_tags", arguments: { itemKey: "ITEM0001", tags: ["new"] } }).then(r => r.isError === true, () => true);
    assert.equal(missing, true, "a tool that is not offered cannot be called");
    // A second guard, for anything that reaches the code another way
    await assert.rejects(addTags(undefined, "ITEM0001", ["new"]), /^Error: Nothing was changed\. This server is set to read only \(ZOTERO_READ_ONLY=1\), so it changes nothing in Zotero\. Only the user can change that, in the server's settings\.$/);

    const read = await h.call("zotero_get_item", { itemKey: "ITEM0001", withChildren: false });
    assert.equal(read.isError, false);
    assert.equal(writes(h).length, 0);
    assert.deepEqual(mine.item("ITEM0001").data.tags, [{ tag: "methods" }]);
  });
});

test("a server that other computers can reach is read only unless its settings say it may write", async () => {
  setOpenToOtherComputers(true);
  try {
    await withServer([], {}, async (h) => {
      assert.equal((await h.client.listTools()).tools.length, 17);
      await assert.rejects(addTags(undefined, "ITEM0001", ["new"]), /This server can be reached from other computers, so it is read only and changes nothing in Zotero, unless ZOTERO_READ_ONLY=0 is set\./);
    });
    await withServer([], { ZOTERO_READ_ONLY: "0" }, async (h) => {
      assert.equal((await h.client.listTools()).tools.length, 34);
    });
  } finally {
    setOpenToOtherComputers(false);
  }
  await withServer([], {}, async (h) => {
    assert.equal((await h.client.listTools()).tools.length, 34, "on this computer only, nothing changes unless the switch is set");
  });
});

test("a switch that cannot be understood makes the server read only, and status says why", async () => {
  const routes: Route[] = [
    { match: on("GET", "/keys/current"), reply: { userID: 111, username: "ada", access: { user: { library: true, write: true }, groups: {} } } },
    { match: on("GET", "/users/111/groups"), reply: [] },
  ];
  await withServer(routes, { ZOTERO_READ_ONLY: "maybe" }, async (h) => {
    assert.equal((await h.client.listTools()).tools.length, 17);
    const status = await h.call("zotero_status");
    assert.equal(status.ok, false);
    assert.deepEqual(status.problems, ["ZOTERO_READ_ONLY is “maybe”, which is neither on nor off. Until it is 1 or 0, the app changes nothing."]);
    assert.deepEqual(status.writing, { readOnly: true, libraries: [], changesAtStart: true, said: "ZOTERO_READ_ONLY is set to something that is neither on nor off, so this server changes nothing in Zotero until it is 1 or 0." });
  });
});

test("the list of libraries tells the view what is switched on in each", async () => {
  const group = { match: on("GET", "/groups/222"), reply: { id: 222, data: { name: "Reading Group" } } };
  await withServer([group], { ZOTERO_GROUP_IDS: "222", ZOTERO_ALLOW_CHANGES: undefined }, async (h) => {
    assert.deepEqual(await h.call("zotero_list_libraries"), {
      libraries: [
        { type: "user", id: "111", label: "My Library", withinLimits: true, additions: true, changes: false },
        { type: "group", id: "222", label: "Reading Group", withinLimits: true, additions: true, changes: false },
      ],
      defaultLibrary: "user", readOnly: false, isError: false,
    });
    await h.call("zotero_allow", { changes: true, library: "222" });
    await h.call("zotero_allow", { additions: false });
    const listed = await h.call("zotero_list_libraries");
    assert.deepEqual((listed.libraries as { additions: boolean; changes: boolean }[]).map(l => [l.additions, l.changes]), [[false, false], [true, true]]);
  });
  await withServer([group], { ZOTERO_GROUP_IDS: "222", ZOTERO_WRITE_LIBRARIES: "user" }, async (h) => {
    const listed = await h.call("zotero_list_libraries");
    assert.deepEqual((listed.libraries as { withinLimits: boolean; additions: boolean; changes: boolean }[]).map(l => [l.withinLimits, l.additions, l.changes]), [[true, true, true], [false, false, false]],
      "a library the settings leave out has nothing switched on");
  });
  await withServer([group], { ZOTERO_GROUP_IDS: "222", ZOTERO_READ_ONLY: "yes" }, async (h) => {
    const listed = await h.call("zotero_list_libraries");
    assert.deepEqual([(listed.libraries as { withinLimits: boolean; additions: boolean }[]).map(l => [l.withinLimits, l.additions]), listed.readOnly], [[[false, false], [false, false]], true]);
  });
});
