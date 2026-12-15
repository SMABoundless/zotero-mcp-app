import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appendChange, changeLogPath, checkWritable, describeStep, describeSteps, lastUndoable, newChangeId, planUndo, readChanges, sameValue, statuses,
  type Change, type Step,
} from "../changes.js";

const change = (id: string, over: Partial<Change> = {}): Change =>
  ({ id, at: "2026-12-15T10:00:00.000Z", tool: "zotero_update_item", library: { type: "user", id: "111" }, summary: `change ${id}`, steps: [], ...over });

test("the record is kept beside the app's settings unless another place is set, and can be switched off", () => {
  assert.equal(changeLogPath({}, "/app"), path.join("/app", "changes.jsonl"));
  assert.equal(changeLogPath({ ZOTERO_CHANGE_LOG: "  " }, "/app"), path.join("/app", "changes.jsonl"));
  assert.equal(changeLogPath({ ZOTERO_CHANGE_LOG: "/data/zotero/log.jsonl" }, "/app"), path.resolve("/data/zotero/log.jsonl"));
  assert.equal(changeLogPath({ ZOTERO_CHANGE_LOG: "data/log.jsonl" }, "/app"), path.resolve("/app", "data/log.jsonl"), "a relative path starts at the app's folder, not wherever the server was started");
  assert.equal(changeLogPath({ ZOTERO_CHANGE_LOG: "~/zotero/log.jsonl", HOME: "/home/me" }, "/app"), path.resolve("/home/me/zotero/log.jsonl"));
  for (const off of ["off", "OFF", " none ", "false", "0"]) assert.equal(changeLogPath({ ZOTERO_CHANGE_LOG: off }, "/app"), null, off);
});

test("changes are added one line at a time and read back oldest first", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zotero-changes-test-"));
  const file = path.join(dir, "deeper", "changes.jsonl");
  try {
    assert.deepEqual(await readChanges(file), { changes: [], unreadable: 0 }, "no record yet is not an error");
    await checkWritable(file);
    assert.equal(fs.readFileSync(file, "utf-8"), "", "checking makes the folder and an empty record, and writes nothing");
    await appendChange(file, change("c1"));
    fs.appendFileSync(file, "\nnot json\n{\"id\":\"no steps\"}\n");
    await appendChange(file, change("c2", { summary: "line\nbreak" }));
    const read = await readChanges(file);
    assert.deepEqual(read.changes.map(c => c.id), ["c1", "c2"]);
    assert.equal(read.changes[1].summary, "line\nbreak", "a line break inside a value does not split the line");
    assert.equal(read.unreadable, 2);
    await assert.rejects(checkWritable(path.join(file, "under-a-file.jsonl")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ids are short and sort in the order the changes were made", () => {
  const a = newChangeId(1_800_000_000_000, 0.5);
  const b = newChangeId(1_800_000_000_001, 0.1);
  assert.match(a, /^c[0-9a-z]{8,12}$/);
  assert.ok(a < b);
  assert.notEqual(newChangeId(1_800_000_000_000, 0.1), newChangeId(1_800_000_000_000, 0.9));
});

test("a change is undone while an undo of it stands; undoing the undo puts it back", () => {
  const log = [change("a"), change("b"), change("u1", { undoes: "b" })];
  assert.deepEqual([...statuses(log)], [["u1", "in effect"], ["b", "undone"], ["a", "in effect"]]);
  assert.equal(lastUndoable(log)?.id, "a", "a plain undo skips what is already undone, and never picks an undo");

  const redone = [...log, change("u2", { undoes: "u1" })];
  assert.deepEqual([statuses(redone).get("u1"), statuses(redone).get("b")], ["undone", "in effect"]);
  assert.equal(lastUndoable(redone)?.id, "b");

  const partly = [change("a"), change("u1", { undoes: "a", partial: true })];
  assert.equal(statuses(partly).get("a"), "partly undone");
  assert.equal(lastUndoable(partly), undefined);
  assert.equal(statuses([...partly, change("u2", { undoes: "a" })]).get("a"), "undone", "a later undo that finishes the job settles it");
  assert.equal(lastUndoable([]), undefined);
});

test("values are compared as Zotero stores them, whatever order their parts come in", () => {
  assert.ok(sameValue([{ creatorType: "author", lastName: "L", firstName: "A" }], [{ firstName: "A", lastName: "L", creatorType: "author" }]));
  assert.ok(sameValue(undefined, ""));
  assert.ok(!sameValue("2019", "2019 "));
  assert.ok(!sameValue([{ name: "A" }, { name: "B" }], [{ name: "B" }, { name: "A" }]), "the order of creators matters");
});

const ITEM = { itemType: "book", title: "New", date: "2021", tags: [{ tag: "keep" }, { tag: "added" }], collections: ["TO", "STAY"] };

test("a field is put back only where it is still as the change left it", () => {
  const step: Step = { kind: "fields", itemKey: "K", title: "Old", changes: [
    { field: "title", from: "Old", to: "New" }, { field: "date", from: "2019", to: "2020" }, { field: "volume", from: "", to: "3" }, { field: "pages", from: "", to: "" },
  ] };
  const plan = planUndo(step, { ...ITEM, volume: "", pages: "9" });
  assert.deepEqual(plan.patch, { title: "Old" });
  assert.deepEqual(plan.done, { kind: "fields", itemKey: "K", title: "Old", changes: [{ field: "title", from: "New", to: "Old" }] });
  assert.deepEqual(plan.skipped.map(s => s.what), ["date", "pages"], "edited since: left alone");
  assert.deepEqual(plan.already, ["volume is already as it was"]);
});

test("tags and collections are put back without disturbing the others", () => {
  const tags = planUndo({ kind: "tags", itemKey: "K", title: "T", added: [{ tag: "added" }, { tag: "gone already" }], removed: [{ tag: "auto", type: 1 }, { tag: "keep" }] }, ITEM);
  assert.deepEqual(tags.patch, { tags: [{ tag: "keep" }, { tag: "auto", type: 1 }] });
  assert.deepEqual(tags.done, { kind: "tags", itemKey: "K", title: "T", added: [{ tag: "auto", type: 1 }], removed: [{ tag: "added" }] });

  const step: Step = { kind: "collections", itemKey: "K", title: "T", added: ["TO"], removed: ["FROM", "LOST"] };
  const cols = planUndo(step, ITEM, new Set(["FROM", "TO", "STAY"]));
  assert.deepEqual(cols.patch, { collections: ["STAY", "FROM"] });
  assert.deepEqual(cols.done, { kind: "collections", itemKey: "K", title: "T", added: ["FROM"], removed: ["TO"] });
  assert.deepEqual(cols.skipped.map(s => s.what), ["collection LOST"]);
  assert.deepEqual(planUndo(step, ITEM).patch, { collections: ["STAY", "FROM", "LOST"] }, "when it is not known which collections exist, all are tried");

  const nothing = planUndo(step, { collections: ["FROM", "LOST"] });
  assert.deepEqual([nothing.patch, nothing.done, nothing.already], [{}, null, ["its collections are already as they were"]]);
  assert.deepEqual(planUndo({ kind: "tags", itemKey: "K", title: "T", added: [{ tag: "x" }], removed: [] }, ITEM).already, ["its tags are already as they were"]);
});

test("an addition is reversed by the trash and a trashing by a restore, never by deleting", () => {
  const created: Step = { kind: "created", itemKey: "K", title: "T" };
  assert.deepEqual(planUndo(created, ITEM), { patch: { deleted: 1 }, done: { kind: "trashed", itemKey: "K", title: "T" }, already: [], skipped: [] });
  assert.deepEqual(planUndo(created, { ...ITEM, deleted: 1 }).already, ["already in the trash"]);
  assert.deepEqual(planUndo({ kind: "trashed", itemKey: "K", title: "T" }, { ...ITEM, deleted: 1 }), { patch: { deleted: 0 }, done: { kind: "restored", itemKey: "K", title: "T" }, already: [], skipped: [] });
  assert.deepEqual(planUndo({ kind: "trashed", itemKey: "K", title: "T" }, ITEM).already, ["already out of the trash"]);
  assert.deepEqual(planUndo({ kind: "restored", itemKey: "K", title: "T" }, ITEM).patch, { deleted: 1 });
});

test("a step is said in words, with long values cut short", () => {
  assert.equal(describeStep({ kind: "created", itemKey: "K", title: "A Book" }), "K “A Book”: added to the library");
  assert.equal(describeStep({ kind: "tags", itemKey: "K", title: "T", added: [{ tag: "a" }, { tag: "b" }], removed: [{ tag: "c" }] }), "K “T”: tags added: a, b; tags removed: c");
  const long = describeStep({ kind: "fields", itemKey: "K", title: "T", changes: [{ field: "abstractNote", from: "", to: "word ".repeat(40) }] });
  assert.match(long, /^K “T”: abstractNote \(empty\) → “word word .*…”$/);
  assert.ok(long.length < 110);
  const many = Array.from({ length: 12 }, (_, i): Step => ({ kind: "trashed", itemKey: `K${i}`, title: "T" }));
  assert.deepEqual(describeSteps(many).slice(-2), ["K9 “T”: moved to the trash", "and 2 more"]);
});
