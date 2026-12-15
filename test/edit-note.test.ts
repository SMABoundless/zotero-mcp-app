// Adding to a note and replacing it: first how the note's HTML is put
// together, then the tool through the real server, with Zotero replaced by a
// stand-in that remembers what is written to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { describeStep, type Change } from "../changes.js";
import { appendToNote, embedded, MAX_NOTE_LENGTH, noteHtml, replaceNote, splitWrapper } from "../notes.js";
import type { NoteEditResult } from "../server.js";
import { startHarness, jsonOf, type Harness } from "./helpers/harness.js";
import { fakeLibrary, type FakeLibrary } from "./helpers/fake-library.js";

const OPEN = `<div data-schema-version="9" data-citation-items="%5B%7B%22uris%22%3A%5B%22x%22%5D%7D%5D">`;
const IMAGE = `<p><img data-attachment-key="IMAG0001" width="200" height="100"></p>`;
const CITATION = `<p><span class="citation" data-citation="%7B%22citationItems%22%3A%5B%5D%7D">(Lovelace, 1843)</span></p>`;
const HIGHLIGHT = `<p><span class="highlight" data-annotation="%7B%22attachmentURI%22%3A%22x%22%7D">“the engine weaves”</span></p>`;

test("plain text becomes paragraphs, and HTML is kept as it is", () => {
  assert.equal(noteHtml("  First thought.\n\nSecond, on\ntwo lines.\n\n\n"), "<p>First thought.</p><p>Second, on<br>two lines.</p>");
  assert.equal(noteHtml("R&D: p < 0.05 & x > 3"), "<p>R&amp;D: p &lt; 0.05 &amp; x &gt; 3</p>", "signs that are not tags are made safe");
  assert.equal(noteHtml("Smith &amp; Jones &#8212; caf&eacute;"), "<p>Smith &amp; Jones &#8212; caf&eacute;</p>", "an entity already written is not escaped twice");
  assert.equal(noteHtml(" <p>One</p>\n<p>Two &amp; three</p> "), "<p>One</p>\n<p>Two &amp; three</p>");
  assert.equal(noteHtml("See <b>this</b>\n\nand that"), "See <b>this</b>\n\nand that", "text with a tag in it is taken as HTML");
  assert.equal(noteHtml("Compare with <Lovelace> and <p-values>"), "<p>Compare with &lt;Lovelace&gt; and &lt;p-values&gt;</p>", "words in angle brackets are not tags");
  assert.equal(noteHtml("  \n "), "");
});

test("the editor's wrapper is found only when the whole note sits inside it", () => {
  assert.deepEqual(splitWrapper(`${OPEN}<p>One</p><div><p>inner</p></div></div>\n`), { open: OPEN, inner: "<p>One</p><div><p>inner</p></div>", close: "</div>" });
  assert.deepEqual(splitWrapper(`<div class="zotero-note znv1"><p>Old style</p></div>`)?.open, `<div class="zotero-note znv1">`);
  assert.equal(splitWrapper("<p>No wrapper</p>"), null);
  assert.equal(splitWrapper("<div><p>A plain div is part of the text</p></div>"), null);
  assert.equal(splitWrapper(`${OPEN}<p>One</p></div><div><p>Two</p></div>`), null, "two divs side by side are not one wrapper");
  assert.equal(splitWrapper(`${OPEN}<div><p>never closed</p></div>`), null);
});

test("text is added inside the wrapper, and a replacement keeps it", () => {
  assert.equal(appendToNote(`${OPEN}<p>One</p></div>`, "<p>Two</p>"), `${OPEN}<p>One</p><p>Two</p></div>`);
  assert.equal(appendToNote("<p>One</p>", "<p>Two</p>"), "<p>One</p><p>Two</p>");
  assert.equal(appendToNote(`${OPEN}<p>One</p></div>`, `<div data-schema-version="9"><p>Two</p></div>`), `${OPEN}<p>One</p><p>Two</p></div>`, "a wrapper around what is added is not nested");
  assert.equal(replaceNote(`${OPEN}<p>One</p></div>`, "<p>New</p>"), `${OPEN}<p>New</p></div>`);
  assert.equal(replaceNote(`${OPEN}<p>One</p></div>`, `<div data-schema-version="10"><p>New</p></div>`), `<div data-schema-version="10"><p>New</p></div>`, "a wrapper that comes with the new text is used");
  assert.equal(replaceNote("<p>One</p>", "<p>New</p>"), "<p>New</p>");
});

test("a note's images, citations and highlights are counted, and the wrapper's list of sources is not taken for a citation", () => {
  assert.deepEqual(embedded(`${OPEN}${IMAGE}${IMAGE}${CITATION}${CITATION}${HIGHLIGHT}<p><img data-attachment-key='IMAG0002'></p></div>`), { images: ["IMAG0001", "IMAG0002"], citations: 2, highlights: 1 });
  assert.deepEqual(embedded(`${OPEN}<p>Words</p></div>`), { images: [], citations: 0, highlights: 0 });
});

test("a change to a note's text is said by its length, not by quoting it", () => {
  assert.equal(describeStep({ kind: "fields", itemKey: "NOTE0001", title: "Key points", changes: [{ field: "note", from: "<p>One</p>", to: `<p>One</p>${"<p>More</p>".repeat(200)}` }] }),
    "NOTE0001 “Key points”: text changed, from 10 to 2,210 characters");
});

// ── Through the server ────────────────────────────────────────────────────────

interface Undo { ok: boolean; message: string; changeId?: string; reversed: string[]; unchanged: string[]; not_undone: { itemKey: string; what: string; reason: string }[] }
type Result = NoteEditResult & { isError?: boolean; error?: string };
type Call = <T>(name: string, args?: Record<string, unknown>) => Promise<T & { isError?: boolean }>;

const WRAPPED = `${OPEN}<h1>Key points</h1><p>First.</p></div>`;
const RICH = `${OPEN}<h1>With pictures</h1>${IMAGE}${CITATION}${HIGHLIGHT}</div>`;
const library = (prefix?: string): FakeLibrary => fakeLibrary([
  { key: "ITEM0001", version: 10, data: { itemType: "journalArticle", title: "On trees" } },
  { key: "NOTE0001", version: 11, data: { itemType: "note", parentItem: "ITEM0001", note: WRAPPED, tags: [{ tag: "summary" }], dateModified: "2026-11-01T09:00:00Z" } },
  { key: "NOTE0002", version: 12, data: { itemType: "note", note: "<p>Stands alone</p>", collections: ["COLL0001"] } },
  { key: "NOTE0003", version: 13, data: { itemType: "note", parentItem: "ITEM0001", note: RICH } },
  { key: "NOTE0004", version: 14, data: { itemType: "note", parentItem: "ITEM0001", note: "<p>Thrown away</p>", deleted: 1 } },
], { prefix });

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

test("text is added to the end of a note, inside its wrapper, recorded, and taken off again by undo", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    const added = await h.call<Result>("zotero_edit_note", { itemKey: " NOTE0001 ", note: "A later thought.\n\nAnd one more." });
    assert.equal(added.isError, false);
    const now = `${OPEN}<h1>Key points</h1><p>First.</p><p>A later thought.</p><p>And one more.</p></div>`;
    assert.equal(lib.item("NOTE0001").data.note, now);
    assert.deepEqual({ ...added, changeId: undefined, isError: undefined }, {
      ok: true, key: "NOTE0001", parentItem: "ITEM0001", link: "zotero://select/library/items/NOTE0001", title: "Key points First. A later thought. And one more.",
      version: lib.item("NOTE0001").version, dateModified: "2026-11-01T09:00:00Z", length: { before: WRAPPED.length, after: now.length },
      message: "Added to the end of the note “Key points First.”.", changeId: undefined, isError: undefined,
    });
    const [write] = writes(h);
    assert.deepEqual([write.method, write.url.pathname, write.body, write.headers.get("If-Unmodified-Since-Version")], ["PATCH", "/users/111/items/NOTE0001", { note: now }, "11"],
      "only the note's text is sent, and only if the note is still at the version it was read at");
    assert.deepEqual(lib.item("NOTE0001").data.tags, [{ tag: "summary" }], "nothing else about the note changes");
    const [line] = record(h);
    assert.deepEqual([line.id, line.tool, line.summary, line.steps], [added.changeId, "zotero_edit_note", "Added to the note “Key points First.”",
      [{ kind: "fields", itemKey: "NOTE0001", title: "Key points First.", changes: [{ field: "note", from: WRAPPED, to: now }] }]]);

    const undo = await h.call<Undo>("zotero_undo");
    assert.equal(undo.isError, false);
    assert.match(undo.message, /^Undid: Added to the note “Key points First\.”\./);
    assert.deepEqual(undo.reversed, [`NOTE0001 “Key points First.”: text changed, from ${now.length} to ${WRAPPED.length} characters`]);
    assert.equal(lib.item("NOTE0001").data.note, WRAPPED);

    const redo = await h.call<Undo>("zotero_undo", { changeId: undo.changeId });
    assert.match(redo.message, /^Redid: Added to the note/);
    assert.equal(lib.item("NOTE0001").data.note, now);
  });
});

test("a note is replaced only at the version it was read at, and undo puts the earlier text back", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    const read = await h.call<{ notes: { key: string; version: number }[] }>("zotero_get_notes", { itemKeys: ["NOTE0002"] });
    assert.deepEqual(read.notes.map(n => [n.key, n.version]), [["NOTE0002", 12]], "zotero_get_notes gives the version to pass");

    const noVersion = await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0002", note: "<p>New</p>", mode: "replace" });
    assert.deepEqual([noVersion.isError, noVersion.ok], [true, false]);
    assert.match(noVersion.message, /^To replace a note, give the version that zotero_get_notes returned for it, so that an edit made after it was read is not overwritten\./);

    lib.edit("NOTE0002", { note: "<p>Stands alone, and was edited in Zotero</p>" });
    const stale = await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0002", note: "<p>New</p>", mode: "replace", version: 12 });
    assert.equal(stale.isError, true);
    assert.equal(stale.message, `The note “Stands alone, and was edited in Zotero” has been changed since it was read (it is at version ${lib.item("NOTE0002").version}, not 12), so nothing was saved. Read it again with zotero_get_notes and repeat the change.`);
    assert.equal(writes(h).length, 0);
    assert.equal(lib.item("NOTE0002").data.note, "<p>Stands alone, and was edited in Zotero</p>", "the edit made in Zotero is not overwritten");

    const version = lib.item("NOTE0002").version;
    const replaced = await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0002", note: "<p>New text</p>", mode: "replace", version });
    assert.equal(replaced.isError, false);
    assert.deepEqual([replaced.title, replaced.parentItem, replaced.link, replaced.version], ["New text", undefined, "zotero://select/library/items/NOTE0002", lib.item("NOTE0002").version]);
    assert.equal(replaced.message, "Replaced the text of the note “Stands alone, and was edited in Zotero”. zotero_undo puts the earlier text back.");
    assert.equal(lib.item("NOTE0002").data.note, "<p>New text</p>");
    assert.deepEqual(lib.item("NOTE0002").data.collections, ["COLL0001"]);

    const same = await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0002", note: "<p>New text</p>", mode: "replace", version: replaced.version });
    assert.deepEqual([same.isError, same.ok, same.message, same.changeId], [false, true, "Nothing to change: the note already has this text.", undefined]);
    assert.equal(writes(h).length, 1);

    const undo = await h.call<Undo>("zotero_undo");
    assert.equal(lib.item("NOTE0002").data.note, "<p>Stands alone, and was edited in Zotero</p>");
    assert.match(undo.message, /^Undid: Replaced the text of the note/);
  });
});

test("a version given with an addition is checked too, in a group library as in a personal one", async () => {
  const lib = library("/groups/222");
  await withLibrary(lib, async (h) => {
    const stale = await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0001", note: "More", version: 9, library: "222" });
    assert.deepEqual([stale.isError, /has been changed since it was read \(it is at version 11, not 9\)/.test(stale.message)], [true, true]);
    const right = await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0001", note: "More", version: 11, library: "222" });
    assert.deepEqual([right.ok, right.link, record(h)[0].library.id], [true, "zotero://select/groups/222/items/NOTE0001", "222"]);
    assert.equal(lib.item("NOTE0001").data.note, `${OPEN}<h1>Key points</h1><p>First.</p><p>More</p></div>`);
  });
});

test("a replacement that would leave out an image is refused; one that keeps it goes through, and says which links to sources went", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    const refused = await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0003", note: "<p>Just words</p>", mode: "replace", version: 13 });
    assert.equal(refused.isError, true);
    assert.equal(refused.message, "The note “With pictures (Lovelace, 1843) “the engine weaves”” holds 1 image that the new text leaves out, and Zotero's program erases for good an image its note no longer shows, which undo could not bring back. " +
      "Nothing was saved. Add to the note instead (mode \"append\"), or keep its <img> elements in the new text: zotero_get_notes with format \"html\" shows them.");
    assert.equal(writes(h).length, 0);
    assert.equal(lib.item("NOTE0003").data.note, RICH);

    const kept = await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0003", note: `<h1>Rewritten</h1>${IMAGE}`, mode: "replace", version: 13 });
    assert.equal(kept.isError, false);
    assert.equal(lib.item("NOTE0003").data.note, `${OPEN}<h1>Rewritten</h1>${IMAGE}</div>`, "the wrapper is kept around the new text");
    assert.match(kept.message, /zotero_undo puts the earlier text back\. The earlier text had 1 citation and 1 highlight leading back to their sources that the new text does not have\.$/);

    const more = await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0003", note: "<p>And a line.</p>" });
    assert.equal(more.message, "Added to the end of the note “Rewritten”.", "adding never leaves anything out");
    assert.equal(lib.item("NOTE0003").data.note, `${OPEN}<h1>Rewritten</h1>${IMAGE}<p>And a line.</p></div>`);
  });
});

test("only a note that is in the library and out of the trash is changed, and never with empty or overlong text", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    for (const [args, message] of [
      [{ itemKey: "ITEM0001", note: "x" }, "ITEM0001 is not a note (it is of the type journalArticle). zotero_get_notes gives the keys of an item's notes, and zotero_add_note adds a new one."],
      [{ itemKey: "NOPE0001", note: "x" }, "No item has the key NOPE0001 in this library. zotero_get_notes gives the keys of an item's notes."],
      [{ itemKey: "../items", note: "x" }, "No item has the key ../items in this library. zotero_get_notes gives the keys of an item's notes."],
      [{ itemKey: "NOTE0004", note: "x" }, "The note “Thrown away” is in the trash. Restore it with zotero_restore_from_trash before changing it."],
      [{ itemKey: "NOTE0001", note: "  \n " }, "Give the text to add to the note."],
      [{ itemKey: "NOTE0001", note: " ", mode: "replace", version: 11 }, "Give the note's new text. To remove a note, move it to the trash with zotero_trash."],
      [{ itemKey: "NOTE0001", note: `<p>${"a".repeat(MAX_NOTE_LENGTH)}</p>` }, `The note would be ${(WRAPPED.length + MAX_NOTE_LENGTH + 7).toLocaleString("en-US")} characters long, and Zotero takes at most 500,000. Nothing was saved.`],
    ] as const) {
      const refused = await h.call<Result>("zotero_edit_note", args);
      assert.deepEqual([refused.isError, refused.ok, refused.message], [true, false, message]);
    }
    assert.equal(writes(h).length, 0);
    assert.equal(h.calls.some(c => `${c.url.pathname}${c.url.search}`.includes("..")), false, "a key that is not a key is never sent to Zotero");
    assert.equal(record(h).length, 0);
  });
});

test("a note changed somewhere else at the same moment is not overwritten", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    lib.refuseNext("NOTE0001");
    const refused = await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0001", note: "More" });
    assert.deepEqual([refused.isError, refused.message], [true, "The note “Key points First.” was changed somewhere else at the same moment, so nothing was saved. Read it again with zotero_get_notes and repeat the change."]);
    assert.equal(lib.item("NOTE0001").data.note, WRAPPED);
    assert.equal(record(h).length, 0);
  });
});

test("undo leaves a note alone when it was edited again after the change", async () => {
  const lib = library();
  await withLibrary(lib, async (h) => {
    await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0002", note: "<p>Added here</p>" });
    lib.edit("NOTE0002", { note: "<p>Stands alone</p><p>Added here</p><p>and then more, in Zotero</p>" });
    const undo = await h.call<Undo>("zotero_undo");
    assert.deepEqual(undo.not_undone, [{ itemKey: "NOTE0002", what: "note", reason: "it has been changed again since, so it was left as it is" }]);
    assert.equal(lib.item("NOTE0002").data.note, "<p>Stands alone</p><p>Added here</p><p>and then more, in Zotero</p>");
  });
});

test("when the record cannot be written, the note is not changed; with the record off it is, and undo is not promised", async () => {
  const blocked = library();
  await withLibrary(blocked, async (h) => {
    const result = await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0001", note: "More" });
    assert.equal(result.isError, true);
    assert.match(result.error ?? "", /^Nothing was changed, because the change could not be recorded for undo/);
    assert.equal(writes(h).length, 0);
  }, { ZOTERO_CHANGE_LOG: `${import.meta.filename}/changes.jsonl` });

  const off = library();
  await withLibrary(off, async (h) => {
    const replaced = await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0002", note: "<p>New</p>", mode: "replace", version: 12 });
    assert.deepEqual([replaced.ok, replaced.changeId, replaced.message], [true, undefined, "Replaced the text of the note “Stands alone”."]);
    assert.equal(off.item("NOTE0002").data.note, "<p>New</p>");
  }, { ZOTERO_CHANGE_LOG: "off" });
});

test("a new note written as plain text is saved as paragraphs", async () => {
  const lib = fakeLibrary([{ key: "ITEM0001", data: { itemType: "book", title: "On rivers" } }]);
  await withLibrary(lib, async (h) => {
    const made = await h.call<{ ok: boolean; key: string }>("zotero_add_note", { parentItemKey: "ITEM0001", note: "Read chapter 2 & 3.\n\nCompare with <Lovelace>." });
    assert.equal(made.ok, true);
    assert.equal(lib.item(made.key).data.note, "<p>Read chapter 2 &amp; 3.</p><p>Compare with &lt;Lovelace&gt;.</p>");
    const html = await h.call<{ ok: boolean; key: string }>("zotero_add_note", { parentItemKey: "ITEM0001", note: "<p>Already <b>HTML</b></p>" });
    assert.equal(lib.item(html.key).data.note, "<p>Already <b>HTML</b></p>");
  });
});

test("a note's text is not changed through zotero_update_item, which points to this tool", async () => {
  const lib = fakeLibrary([{ key: "NOTE0001", version: 11, data: { itemType: "note", note: RICH } }], { template: { itemType: "note", note: "", tags: [], collections: [], relations: {} } });
  await withLibrary(lib, async (h) => {
    const refused = await h.call<{ ok: boolean; message: string }>("zotero_update_item", { itemKey: "NOTE0001", fields: { note: "<p>Just words</p>" } });
    assert.deepEqual([refused.ok, refused.message], [false, "Nothing was changed. note: use zotero_edit_note, which keeps what a note holds besides its words."]);
    assert.equal(lib.item("NOTE0001").data.note, RICH);
    assert.equal(writes(h).length, 0);
  });
});

test("a note whose item is in the trash is not changed, though the note carries no mark of its own", async () => {
  const lib = fakeLibrary([
    { key: "ITEM0009", version: 10, data: { itemType: "book", title: "Thrown away", deleted: 1 } },
    { key: "NOTE0009", version: 11, data: { itemType: "note", parentItem: "ITEM0009", note: "<p>Went with it</p>" } },
  ]);
  await withLibrary(lib, async (h) => {
    const refused = await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0009", note: "More" });
    assert.deepEqual([refused.isError, refused.message], [true, "The note “Went with it” belongs to an item that is in the trash (ITEM0009). Restore that item with zotero_restore_from_trash before changing the note."]);
    assert.equal(writes(h).length, 0);
    lib.edit("ITEM0009", { deleted: 0 });
    assert.equal((await h.call<Result>("zotero_edit_note", { itemKey: "NOTE0009", note: "More" })).ok, true, "once the item is restored the note can be changed");
  });
});
