// Renaming a tag across a library and merging several into one: through the
// real server, with Zotero replaced by a stand-in that remembers what is
// written to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { Change } from "../changes.js";
import { MAX_ITEMS_PER_RENAME, renameTags, type RenameTagsResult } from "../server.js";
import { startHarness, jsonOf, type Harness } from "./helpers/harness.js";
import { fakeLibrary, type FakeLibrary } from "./helpers/fake-library.js";

interface Undo { ok: boolean; message: string; changeId?: string; reversed: string[]; unchanged: string[]; not_undone: { itemKey: string; what: string; reason: string }[] }
type Result = RenameTagsResult & { isError?: boolean; error?: string };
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
    assert.equal(harness.calls.some(c => c.method === "DELETE"), false, "nothing is ever deleted");
  } finally {
    await harness.close();
  }
}
const writes = (h: Harness) => h.calls.filter(c => c.method !== "GET");
const record = (h: Harness): Change[] => (fs.existsSync(h.changeLog) ? fs.readFileSync(h.changeLog, "utf-8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as Change) : []);

test("a preview says what would change and changes nothing", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    const preview = await h.call<Result>("zotero_rename_tags", { tags: ["methods"], newName: "methodology", preview: true });
    assert.equal(preview.isError, false);
    assert.deepEqual({ ...preview, isError: undefined }, {
      ok: true, preview: true, newName: "methodology", tags: [{ tag: "methods", items: 4 }], changed: 4, alreadyHadNewName: 1,
      examples: ["On trees", "On rivers", "A tagged note", "Thrown away"], failed: [], not_found: [], more: false, isError: undefined,
      message: "Would rename the tag “methods” to “methodology” on 4 items. 1 of them already has “methodology”, so there the old tag would only be taken off. Nothing was changed.",
    });
    assert.equal(writes(h).length, 0);
    assert.equal(record(h).length, 0);
    assert.deepEqual(tagsOf(lib, "ITEM0001"), [{ tag: "methods" }, { tag: "to read" }]);
  });
});

test("a tag is renamed on every item that carries exactly that name, the trash and notes included, and undo puts it back", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    const renamed = await h.call<Result>("zotero_rename_tags", { tags: [" methods "], newName: " research methods " });
    assert.equal(renamed.isError, false);
    assert.deepEqual([renamed.ok, renamed.changed, renamed.alreadyHadNewName, renamed.tags, renamed.failed, renamed.more], [true, 4, 0, [{ tag: "methods", items: 4 }], [], false]);
    assert.equal(renamed.message, "Renamed the tag “methods” to “research methods” on 4 items. zotero_undo puts the old tags back.");
    assert.deepEqual(writes(h).map(c => [c.method, c.url.pathname, c.body]), [["POST", "/users/111/items", [
      { key: "ITEM0001", version: 11, tags: [{ tag: "to read" }, { tag: "research methods" }] },
      { key: "ITEM0002", version: 12, tags: [{ tag: "research methods", type: 1 }] },
      { key: "NOTE0001", version: 14, tags: [{ tag: "research methods" }] },
      { key: "GONE0001", version: 15, tags: [{ tag: "methodology", type: 1 }, { tag: "research methods" }] },
    ]]], "one write: each item's tags, at the version it was read at; a tag Zotero made from keywords stays that kind");
    assert.deepEqual(tagsOf(lib, "ITEM0003"), [{ tag: "Methods" }, { tag: "methodology" }], "the same word with a capital is another tag, and is left alone");
    assert.equal(lib.item("GONE0001").data.deleted, 1, "an item in the trash stays there");
    assert.equal(lib.item("ITEM0001").data.title, "On trees");

    const [line] = record(h);
    assert.deepEqual([line.id, line.tool, line.summary], [renamed.changeId, "zotero_rename_tags", "Renamed the tag “methods” to “research methods” on 4 items"]);
    assert.deepEqual(line.steps[1], { kind: "tags", itemKey: "ITEM0002", title: "On rivers", added: [{ tag: "research methods", type: 1 }], removed: [{ tag: "methods", type: 1 }] });

    const undo = await h.call<Undo>("zotero_undo");
    assert.equal(undo.isError, false);
    assert.match(undo.message, /^Undid: Renamed the tag “methods” to “research methods” on 4 items\./);
    assert.equal(undo.reversed.length, 4);
    assert.deepEqual([tagsOf(lib, "ITEM0001"), tagsOf(lib, "ITEM0002"), tagsOf(lib, "NOTE0001"), tagsOf(lib, "GONE0001")],
      [[{ tag: "to read" }, { tag: "methods" }], [{ tag: "methods", type: 1 }], [{ tag: "methods" }], [{ tag: "methodology", type: 1 }, { tag: "methods" }]]);

    const redo = await h.call<Undo>("zotero_undo", { changeId: undo.changeId });
    assert.match(redo.message, /^Redid: Renamed the tag/);
    assert.deepEqual(tagsOf(lib, "ITEM0002"), [{ tag: "research methods", type: 1 }]);
  });
});

test("several tags are merged into one that may already exist, and undo gives each item back exactly what it had", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    const merged = await h.call<Result>("zotero_rename_tags", { tags: ["methods", "Methods", "methodology", "nobody has this"], newName: "methodology" });
    assert.equal(merged.isError, false);
    assert.deepEqual([merged.changed, merged.alreadyHadNewName, merged.tags, merged.not_found],
      [5, 2, [{ tag: "methods", items: 4 }, { tag: "Methods", items: 1 }, { tag: "nobody has this", items: 0 }], ["nobody has this"]]);
    assert.equal(merged.message, "Merged the tags “methods”, “Methods”, “nobody has this” into “methodology” on 5 items. 2 of them already had “methodology”, so there the old tag was only taken off. " +
      "zotero_undo puts the old tags back. No item carries “nobody has this”.");
    assert.deepEqual([tagsOf(lib, "ITEM0001"), tagsOf(lib, "ITEM0002"), tagsOf(lib, "ITEM0003"), tagsOf(lib, "GONE0001")],
      [[{ tag: "to read" }, { tag: "methodology" }], [{ tag: "methodology", type: 1 }], [{ tag: "methodology" }], [{ tag: "methodology", type: 1 }]]);
    assert.deepEqual(record(h)[0].steps.find(s => s.itemKey === "ITEM0003"), { kind: "tags", itemKey: "ITEM0003", title: "On hills", added: [], removed: [{ tag: "Methods" }] });

    await h.call<Undo>("zotero_undo");
    assert.deepEqual([tagsOf(lib, "ITEM0003"), tagsOf(lib, "GONE0001"), tagsOf(lib, "ITEM0002")],
      [[{ tag: "methodology" }, { tag: "Methods" }], [{ tag: "methodology", type: 1 }, { tag: "methods" }], [{ tag: "methods", type: 1 }]], "the tag an item had before the merge is not taken off by undo");
  });
});

test("names that match nothing, or say nothing, are refused before anything is written", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    for (const [args, message] of [
      [{ tags: ["METHODS"], newName: "x" }, "No item carries the tag “METHODS”. Names must match exactly, capitals included: zotero_list_tags shows them."],
      [{ tags: ["methods"], newName: "   " }, "Give the new name for the tag."],
      [{ tags: ["methods", " methods "], newName: "methods" }, "Give the tags to rename, by their exact names (zotero_list_tags shows them). A tag that already has the new name needs no change."],
    ] as const) {
      const refused = await h.call<Result>("zotero_rename_tags", args);
      assert.deepEqual([refused.isError, refused.ok ?? false, refused.message ?? refused.error], [true, false, message]);
    }
    const tooLong = await h.client.callTool({ name: "zotero_rename_tags", arguments: { tags: ["methods"], newName: "x".repeat(256) } });
    assert.equal(tooLong.isError, true, "a name longer than a tag can be is refused");
    assert.equal(writes(h).length, 0);
  });
});

test("an item changed somewhere else at the same moment is reported, the rest are renamed, and only those are recorded", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    lib.refuseNext("ITEM0002");
    const renamed = await h.call<Result>("zotero_rename_tags", { tags: ["methods"], newName: "m" });
    assert.equal(renamed.isError, true);
    assert.deepEqual([renamed.ok, renamed.changed, renamed.failed], [false, 3, [{ key: "ITEM0002", message: "it was changed somewhere else at the same moment; try again" }]]);
    assert.match(renamed.message, /^Renamed the tag “methods” to “m” on 3 items\. zotero_undo puts the old tags back\. Not changed: ITEM0002 \(it was changed/);
    assert.deepEqual(tagsOf(lib, "ITEM0002"), [{ tag: "methods", type: 1 }]);
    assert.deepEqual(record(h)[0].steps.map(s => s.itemKey), ["ITEM0001", "NOTE0001", "GONE0001"]);

    const second = await h.call<Result>("zotero_rename_tags", { tags: ["methods"], newName: "m" });
    assert.deepEqual([second.isError, second.changed], [false, 1], "calling again takes up the one that was left");
  });
});

test("a tag with a colour is renamed with a word about the colour, which stays with the old name", async () => {
  const lib = fakeLibrary(START, { tagColors: [{ name: "methods", color: "#FF6666" }, { name: "other", color: "#5FB236" }] });
  await withLibrary(lib, async (h) => {
    const preview = await h.call<Result>("zotero_rename_tags", { tags: ["methods"], newName: "m", preview: true });
    assert.match(preview.message, /“methods” has a colour in Zotero, which would stay with the old name: set it for “m” in Zotero\. Nothing was changed\.$/);
    const renamed = await h.call<Result>("zotero_rename_tags", { tags: ["methods"], newName: "m" });
    assert.match(renamed.message, /“methods” has a colour in Zotero, which stays with the old name: set it for “m” in Zotero\.$/);
    assert.equal(writes(h).every(c => c.url.pathname === "/users/111/items"), true, "the setting is read, never written");
  });
});

test("a tag that begins with a minus is asked for as a name, not as 'without this tag'", async () => {
  const lib = fakeLibrary([{ key: "ITEM0001", data: { itemType: "book", title: "Odd", dateAdded: day(1), tags: [{ tag: "-draft" }] } }], { prefix: "/groups/222" });
  await withLibrary(lib, async (h) => {
    const renamed = await h.call<Result>("zotero_rename_tags", { tags: ["-draft"], newName: "draft", library: "222" });
    assert.deepEqual([renamed.changed, record(h)[0].library.id], [1, "222"], "in a group library as in a personal one");
    assert.equal(h.calls.find(c => c.url.searchParams.has("tag"))!.url.searchParams.get("tag"), "\\-draft");
    assert.deepEqual(tagsOf(lib, "ITEM0001"), [{ tag: "draft" }]);
  });
});

test("a tag on many items is read a hundred at a time and written fifty at a time, and one undo puts them all back", async () => {
  const many = Array.from({ length: 230 }, (_, n) => ({ key: `M${String(n).padStart(7, "0")}`, version: 5, data: { itemType: "report", title: `Report ${n}`, dateAdded: day(n + 1), tags: [{ tag: n % 2 ? "Draft" : "draft" }, { tag: "kept" }] } }));
  const lib = fakeLibrary(many);
  await withLibrary(lib, async (h) => {
    const renamed = await h.call<Result>("zotero_rename_tags", { tags: ["draft"], newName: "first draft" });
    assert.deepEqual([renamed.changed, renamed.tags, renamed.more, renamed.examples.length], [115, [{ tag: "draft", items: 115 }], false, 5]);
    const reads = h.calls.filter(c => c.method === "GET" && c.url.searchParams.has("tag"));
    assert.deepEqual(reads.map(c => c.url.searchParams.get("start")).sort(), ["0", "100", "200"], "Zotero ignores capitals, so all 230 are read and half of them kept");
    assert.deepEqual(writes(h).map(c => (c.body as unknown[]).length), [50, 50, 15]);
    assert.equal(record(h)[0].steps.length, 115);
    assert.deepEqual(tagsOf(lib, "M0000001"), [{ tag: "Draft" }, { tag: "kept" }]);

    const undo = await h.call<Undo>("zotero_undo");
    assert.equal(undo.isError, false);
    assert.deepEqual([tagsOf(lib, "M0000000"), tagsOf(lib, "M0000228")], [[{ tag: "kept" }, { tag: "draft" }], [{ tag: "kept" }, { tag: "draft" }]]);
    assert.equal(many.every(m => (tagsOf(lib, m.key) as { tag: string }[]).every(t => t.tag !== "first draft")), true);
  });
});

test("one call changes at most five hundred items and says there are more; the next call takes up the rest", async () => {
  const many = Array.from({ length: MAX_ITEMS_PER_RENAME + 30 }, (_, n) => ({ key: `B${String(n).padStart(7, "0")}`, data: { itemType: "report", title: `Report ${n}`, dateAdded: day(n + 1), tags: [{ tag: "big" }] } }));
  const lib = fakeLibrary(many);
  await withLibrary(lib, async (h) => {
    const preview = await h.call<Result>("zotero_rename_tags", { tags: ["big"], newName: "large", preview: true });
    assert.deepEqual([preview.changed, preview.more], [500, true]);
    assert.match(preview.message, /More items carry this tag than one call changes \(500\): call again for the rest\. Nothing was changed\.$/);
    const first = await h.call<Result>("zotero_rename_tags", { tags: ["big"], newName: "large" });
    assert.deepEqual([first.ok, first.changed, first.more], [true, 500, true]);
    const second = await h.call<Result>("zotero_rename_tags", { tags: ["big"], newName: "large" });
    assert.deepEqual([second.changed, second.more], [30, false]);
    assert.equal(many.every(m => (tagsOf(lib, m.key) as { tag: string }[])[0].tag === "large"), true);
    assert.equal(record(h).length, 2, "each call is a change of its own to undo");
  });
});

test("when the time one call has runs out, what was not reached is said and left for the next call", async () => {
  const many = Array.from({ length: 120 }, (_, n) => ({ key: `T${String(n).padStart(7, "0")}`, data: { itemType: "report", title: `Report ${n}`, dateAdded: day(n + 1), tags: [{ tag: "slow" }] } }));
  const lib = fakeLibrary(many);
  const harness = await startHarness(lib.routes);
  try {
    // No time at all: the first fifty are still written, so that a call always moves forward
    const first = await renameTags(undefined, { tags: ["slow"], newName: "quick" }, -1);
    assert.deepEqual([first.ok, first.changed, first.more], [true, 50, true]);
    assert.equal(first.message, "Renamed the tag “slow” to “quick” on 50 items. zotero_undo puts the old tags back. 70 items not reached in the time one call has: call again for the rest.");
    const second = await renameTags(undefined, { tags: ["slow"], newName: "quick" });
    assert.deepEqual([second.changed, second.more], [70, false]);
  } finally {
    await harness.close();
  }
});

test("when the record cannot be written, no tag is renamed; a preview still works", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    const preview = await h.call<Result>("zotero_rename_tags", { tags: ["methods"], newName: "m", preview: true });
    assert.equal(preview.changed, 4);
    const result = await h.call<Result>("zotero_rename_tags", { tags: ["methods"], newName: "m" });
    assert.equal(result.isError, true);
    assert.match(result.error ?? "", /^Nothing was changed, because the change could not be recorded for undo/);
    assert.equal(writes(h).length, 0);
  }, { ZOTERO_CHANGE_LOG: `${import.meta.filename}/changes.jsonl` });
});
