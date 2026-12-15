// Deleting tags from a whole library, by taking them off every item that
// carries them: through the real server, with Zotero replaced by a stand-in
// that remembers what is written to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { Change } from "../changes.js";
import { MAX_ITEMS_PER_RENAME, deleteTags, type DeleteTagsResult } from "../server.js";
import { startHarness, jsonOf, type Harness } from "./helpers/harness.js";
import { fakeLibrary, type FakeLibrary } from "./helpers/fake-library.js";

interface Undo { ok: boolean; message: string; changeId?: string; reversed: string[]; unchanged: string[]; not_undone: { itemKey: string; what: string; reason: string }[] }
type Result = DeleteTagsResult & { isError?: boolean; error?: string };
type Call = <T>(name: string, args?: Record<string, unknown>) => Promise<T & { isError?: boolean }>;

const day = (n: number) => new Date(Date.UTC(2021, 0, n)).toISOString().replace(".000", "");
const START = [
  { key: "ITEM0001", version: 11, data: { itemType: "journalArticle", title: "On trees", dateAdded: day(1), tags: [{ tag: "methods" }, { tag: "to read" }] } },
  { key: "ITEM0002", version: 12, data: { itemType: "book", title: "On rivers", dateAdded: day(2), tags: [{ tag: "methods", type: 1 }] } },
  { key: "ITEM0003", version: 13, data: { itemType: "book", title: "On hills", dateAdded: day(3), tags: [{ tag: "Methods" }, { tag: "methodology" }] } },
  { key: "NOTE0001", version: 14, data: { itemType: "note", note: "<p>A tagged note</p>", parentItem: "ITEM0001", dateAdded: day(4), tags: [{ tag: "methods" }] } },
  { key: "GONE0001", version: 15, data: { itemType: "book", title: "Thrown away", dateAdded: day(5), deleted: 1, tags: [{ tag: "methods" }, { tag: "methodology", type: 1 }] } },
  { key: "ITEM0004", version: 16, data: { itemType: "report", title: "Untagged", dateAdded: day(6), tags: [] } },
];
const tagsOf = (lib: FakeLibrary, key: string) => lib.item(key).data.tags;

async function withLibrary(lib: FakeLibrary, run: (h: Harness & { call: Call }) => Promise<void>, env: Parameters<typeof startHarness>[1] = {}): Promise<void> {
  const harness = await startHarness(lib.routes, env);
  const call: Call = async <T>(name: string, args: Record<string, unknown> = {}) => {
    const result = await harness.client.callTool({ name, arguments: args });
    return { ...jsonOf<T>(result), isError: result.isError === true } as T & { isError?: boolean };
  };
  try {
    await run({ ...harness, call });
    assert.deepEqual(harness.unmatched.map(c => `${c.method} ${c.url.pathname}${c.url.search}`), [], "requests with no canned reply");
    assert.equal(harness.calls.some(c => c.method === "DELETE"), false, "Zotero's own request for deleting is never used");
  } finally {
    await harness.close();
  }
}
const writes = (h: Harness) => h.calls.filter(c => c.method !== "GET");
const record = (h: Harness): Change[] => (fs.existsSync(h.changeLog) ? fs.readFileSync(h.changeLog, "utf-8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as Change) : []);

test("a preview says what deleting a tag would change and changes nothing", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    const preview = await h.call<Result>("zotero_delete_tags", { tags: ["methods"], preview: true });
    assert.deepEqual({ ...preview }, {
      ok: true, preview: true, tags: [{ tag: "methods", items: 4 }], changed: 4,
      examples: ["On trees", "On rivers", "A tagged note", "Thrown away"], failed: [], not_found: [], more: false, isError: false,
      message: "Would remove the tag “methods” from 4 items, after which no item carries it and the tag is gone. The items themselves stay. Nothing was changed.",
    });
    assert.equal(writes(h).length, 0);
    assert.equal(record(h).length, 0);
    assert.deepEqual(tagsOf(lib, "ITEM0001"), [{ tag: "methods" }, { tag: "to read" }]);
  });
});

test("a tag is taken off every item that carries exactly that name, the trash and notes included, and undo puts it back", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    const deleted = await h.call<Result>("zotero_delete_tags", { tags: [" methods ", "methods"] });
    assert.equal(deleted.isError, false);
    assert.deepEqual([deleted.ok, deleted.changed, deleted.tags, deleted.failed, deleted.more], [true, 4, [{ tag: "methods", items: 4 }], [], false]);
    assert.equal(deleted.message, "Removed the tag “methods” from 4 items. No item carries it now, so the tag is gone from the library. zotero_undo puts it back.");
    assert.deepEqual(writes(h).map(c => [c.method, c.url.pathname, c.body]), [["POST", "/users/111/items", [
      { key: "ITEM0001", version: 11, tags: [{ tag: "to read" }] },
      { key: "ITEM0002", version: 12, tags: [] },
      { key: "NOTE0001", version: 14, tags: [] },
      { key: "GONE0001", version: 15, tags: [{ tag: "methodology", type: 1 }] },
    ]]], "one write: each item's remaining tags, at the version it was read at");
    assert.deepEqual(tagsOf(lib, "ITEM0003"), [{ tag: "Methods" }, { tag: "methodology" }], "the same word with a capital is another tag, and is left alone");
    assert.equal(lib.item("GONE0001").data.deleted, 1, "an item in the trash stays there");
    assert.equal(lib.item("ITEM0001").data.title, "On trees", "the items themselves stay");

    assert.equal(START.some(i => (tagsOf(lib, i.key) as { tag: string }[]).some(t => t.tag === "methods")), false, "no item carries the tag any more");

    const [line] = record(h);
    assert.deepEqual([line.id, line.tool, line.summary], [deleted.changeId, "zotero_delete_tags", "Removed the tag “methods” from 4 items"]);
    assert.deepEqual(line.steps[1], { kind: "tags", itemKey: "ITEM0002", title: "On rivers", added: [], removed: [{ tag: "methods", type: 1 }] });

    const undo = await h.call<Undo>("zotero_undo");
    assert.equal(undo.isError, false);
    assert.match(undo.message, /^Undid: Removed the tag “methods” from 4 items\./);
    assert.equal(undo.reversed.length, 4);
    assert.deepEqual([tagsOf(lib, "ITEM0001"), tagsOf(lib, "ITEM0002"), tagsOf(lib, "NOTE0001"), tagsOf(lib, "GONE0001")],
      [[{ tag: "to read" }, { tag: "methods" }], [{ tag: "methods", type: 1 }], [{ tag: "methods" }], [{ tag: "methodology", type: 1 }, { tag: "methods" }]],
      "a tag Zotero made from keywords comes back as that kind");

    const redo = await h.call<Undo>("zotero_undo", { changeId: undo.changeId });
    assert.match(redo.message, /^Redid: Removed the tag/);
    assert.deepEqual(tagsOf(lib, "ITEM0002"), []);
  });
});

test("several tags are deleted in one call, an item with two of them is changed once, and one undo gives each item back what it had", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    const deleted = await h.call<Result>("zotero_delete_tags", { tags: ["methods", "methodology", "nobody has this"] });
    assert.equal(deleted.isError, false);
    assert.deepEqual([deleted.changed, deleted.tags, deleted.not_found],
      [5, [{ tag: "methods", items: 4 }, { tag: "methodology", items: 2 }, { tag: "nobody has this", items: 0 }], ["nobody has this"]]);
    assert.equal(deleted.message, "Removed the tags “methods”, “methodology”, “nobody has this” from 5 items. No item carries them now, so the tags are gone from the library. " +
      "zotero_undo puts them back. No item carries “nobody has this”.");
    assert.equal(writes(h).length, 1);
    assert.deepEqual([tagsOf(lib, "ITEM0001"), tagsOf(lib, "ITEM0003"), tagsOf(lib, "GONE0001")], [[{ tag: "to read" }], [{ tag: "Methods" }], []]);
    assert.deepEqual(record(h)[0].steps.find(s => s.itemKey === "GONE0001"),
      { kind: "tags", itemKey: "GONE0001", title: "Thrown away", added: [], removed: [{ tag: "methods" }, { tag: "methodology", type: 1 }] });

    await h.call<Undo>("zotero_undo");
    assert.deepEqual([tagsOf(lib, "ITEM0003"), tagsOf(lib, "GONE0001")],
      [[{ tag: "Methods" }, { tag: "methodology" }], [{ tag: "methods" }, { tag: "methodology", type: 1 }]]);
  });
});

test("names that match nothing, or say nothing, are refused before anything is written", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    for (const [args, message] of [
      [{ tags: ["METHODS"] }, "No item carries the tag “METHODS”. Names must match exactly, capitals included: zotero_list_tags shows them."],
      [{ tags: ["METHODS", "nope"], preview: true }, "No item carries the tags “METHODS”, “nope”. Names must match exactly, capitals included: zotero_list_tags shows them."],
      [{ tags: ["   "] }, "Give the tags to delete, by their exact names (zotero_list_tags shows them)."],
    ] as const) {
      const refused = await h.call<Result>("zotero_delete_tags", args);
      assert.deepEqual([refused.isError, refused.ok ?? false, refused.message ?? refused.error], [true, false, message]);
    }
    const tooMany = await h.client.callTool({ name: "zotero_delete_tags", arguments: { tags: Array.from({ length: 51 }, (_, n) => `t${n}`) } });
    assert.equal(tooMany.isError, true, "more than fifty tags are refused");
    const noTags = await h.client.callTool({ name: "zotero_delete_tags", arguments: { tags: [] } });
    assert.equal(noTags.isError, true, "a call that names no tag is refused: there is no way to ask for every tag");
    assert.equal(writes(h).length, 0);
  });
});

test("an item changed somewhere else at the same moment is reported, the rest lose the tag, and the answer does not say the tag is gone", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    lib.refuseNext("ITEM0002");
    const deleted = await h.call<Result>("zotero_delete_tags", { tags: ["methods"] });
    assert.equal(deleted.isError, true);
    assert.deepEqual([deleted.ok, deleted.changed, deleted.failed], [false, 3, [{ key: "ITEM0002", message: "it was changed somewhere else at the same moment; try again" }]]);
    assert.equal(deleted.message, "Removed the tag “methods” from 3 items. zotero_undo puts it back. Not changed: ITEM0002 (it was changed somewhere else at the same moment; try again).");
    assert.deepEqual(tagsOf(lib, "ITEM0002"), [{ tag: "methods", type: 1 }]);
    assert.deepEqual(record(h)[0].steps.map(s => s.itemKey), ["ITEM0001", "NOTE0001", "GONE0001"]);

    const second = await h.call<Result>("zotero_delete_tags", { tags: ["methods"] });
    assert.deepEqual([second.isError, second.changed], [false, 1], "calling again takes up the one that was left");
    assert.match(second.message, /No item carries it now, so the tag is gone from the library\./);
  });
});

test("a tag with a colour is deleted with a word about the colour, which stays in Zotero's settings", async () => {
  const lib = fakeLibrary(START, { tagColors: [{ name: "methods", color: "#FF6666" }, { name: "other", color: "#5FB236" }] });
  await withLibrary(lib, async (h) => {
    const preview = await h.call<Result>("zotero_delete_tags", { tags: ["methods"], preview: true });
    assert.match(preview.message, /“methods” has a colour in Zotero, which would stay in its settings: Zotero goes on listing a coloured tag until its colour is removed there\. Nothing was changed\.$/);
    const deleted = await h.call<Result>("zotero_delete_tags", { tags: ["methods"] });
    assert.match(deleted.message, /“methods” has a colour in Zotero, which stays in its settings: Zotero goes on listing a coloured tag until its colour is removed there\.$/);
    assert.equal(writes(h).every(c => c.url.pathname === "/users/111/items"), true, "the setting is read, never written");
  });
});

test("a tag that begins with a minus is deleted by its name, in a group library as in a personal one", async () => {
  const lib = fakeLibrary([
    { key: "ITEM0001", data: { itemType: "book", title: "Odd", dateAdded: day(1), tags: [{ tag: "-draft" }, { tag: "draft" }] } },
    { key: "ITEM0002", data: { itemType: "book", title: "Even", dateAdded: day(2), tags: [{ tag: "draft" }] } },
  ], { prefix: "/groups/222" });
  await withLibrary(lib, async (h) => {
    const deleted = await h.call<Result>("zotero_delete_tags", { tags: ["-draft"], library: "222" });
    assert.deepEqual([deleted.changed, record(h)[0].library.id], [1, "222"]);
    assert.equal(h.calls.find(c => c.url.searchParams.has("tag"))!.url.searchParams.get("tag"), "\\-draft");
    assert.deepEqual([tagsOf(lib, "ITEM0001"), tagsOf(lib, "ITEM0002")], [[{ tag: "draft" }], [{ tag: "draft" }]]);
  });
});

test("a tag on many items is read a hundred at a time and taken off fifty at a time, and one undo puts it back on all of them", async () => {
  const many = Array.from({ length: 230 }, (_, n) => ({ key: `M${String(n).padStart(7, "0")}`, version: 5, data: { itemType: "report", title: `Report ${n}`, dateAdded: day(n + 1), tags: [{ tag: n % 2 ? "Draft" : "draft" }, { tag: "kept" }] } }));
  const lib = fakeLibrary(many);
  await withLibrary(lib, async (h) => {
    const deleted = await h.call<Result>("zotero_delete_tags", { tags: ["draft"] });
    assert.deepEqual([deleted.changed, deleted.tags, deleted.more, deleted.examples.length], [115, [{ tag: "draft", items: 115 }], false, 5]);
    assert.deepEqual(writes(h).map(c => (c.body as unknown[]).length), [50, 50, 15]);
    assert.equal(record(h)[0].steps.length, 115);
    assert.deepEqual([tagsOf(lib, "M0000000"), tagsOf(lib, "M0000001")], [[{ tag: "kept" }], [{ tag: "Draft" }, { tag: "kept" }]]);

    const undo = await h.call<Undo>("zotero_undo");
    assert.equal(undo.isError, false);
    assert.deepEqual([tagsOf(lib, "M0000000"), tagsOf(lib, "M0000228")], [[{ tag: "kept" }, { tag: "draft" }], [{ tag: "kept" }, { tag: "draft" }]]);
  });
});

test("one call changes at most five hundred items and does not say the tag is gone; the next call finishes", async () => {
  const many = Array.from({ length: MAX_ITEMS_PER_RENAME + 30 }, (_, n) => ({ key: `B${String(n).padStart(7, "0")}`, data: { itemType: "report", title: `Report ${n}`, dateAdded: day(n + 1), tags: [{ tag: "big" }] } }));
  const lib = fakeLibrary(many);
  await withLibrary(lib, async (h) => {
    const preview = await h.call<Result>("zotero_delete_tags", { tags: ["big"], preview: true });
    assert.deepEqual([preview.changed, preview.more], [500, true]);
    assert.equal(preview.message, "Would remove the tag “big” from 500 items. More items carry this tag than one call changes (500): call again for the rest. Nothing was changed.");
    const first = await h.call<Result>("zotero_delete_tags", { tags: ["big"] });
    assert.deepEqual([first.ok, first.changed, first.more], [true, 500, true]);
    assert.equal(first.message, "Removed the tag “big” from 500 items. zotero_undo puts it back. More items carry this tag than one call changes (500): call again for the rest.");
    const second = await h.call<Result>("zotero_delete_tags", { tags: ["big"] });
    assert.deepEqual([second.changed, second.more], [30, false]);
    assert.equal(many.every(m => (tagsOf(lib, m.key) as unknown[]).length === 0), true);
    assert.equal(record(h).length, 2, "each call is a change of its own to undo");
  });
});

test("when the time one call has runs out, what was not reached is said and left for the next call", async () => {
  const many = Array.from({ length: 120 }, (_, n) => ({ key: `T${String(n).padStart(7, "0")}`, data: { itemType: "report", title: `Report ${n}`, dateAdded: day(n + 1), tags: [{ tag: "slow" }] } }));
  const lib = fakeLibrary(many);
  const harness = await startHarness(lib.routes);
  try {
    // No time at all: the first fifty are still written, so that a call always moves forward
    const first = await deleteTags(undefined, { tags: ["slow"] }, -1);
    assert.deepEqual([first.ok, first.changed, first.more], [true, 50, true]);
    assert.equal(first.message, "Removed the tag “slow” from 50 items. zotero_undo puts it back. 70 items not reached in the time one call has: call again for the rest.");
    const second = await deleteTags(undefined, { tags: ["slow"] });
    assert.deepEqual([second.changed, second.more], [70, false]);
    assert.equal(harness.calls.some(c => c.method === "DELETE"), false);
  } finally {
    await harness.close();
  }
});

test("when the record cannot be written, no tag is deleted; a preview still works", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    const preview = await h.call<Result>("zotero_delete_tags", { tags: ["methods"], preview: true });
    assert.equal(preview.changed, 4);
    const result = await h.call<Result>("zotero_delete_tags", { tags: ["methods"] });
    assert.equal(result.isError, true);
    assert.match(result.error ?? "", /^Nothing was changed, because the change could not be recorded for undo/);
    assert.equal(writes(h).length, 0);
  }, { ZOTERO_CHANGE_LOG: `${import.meta.filename}/changes.jsonl` });
});

test("with the record switched off a tag is still deleted, and the answer does not promise undo", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    const deleted = await h.call<Result>("zotero_delete_tags", { tags: ["methods"] });
    assert.deepEqual([deleted.isError, deleted.changed, deleted.changeId], [false, 4, undefined]);
    assert.equal(deleted.message, "Removed the tag “methods” from 4 items. No item carries it now, so the tag is gone from the library.");
  }, { ZOTERO_CHANGE_LOG: "off" });
});
