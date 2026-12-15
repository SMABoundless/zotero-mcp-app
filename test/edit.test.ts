import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanCreator, creatorText, planCollections, planEdit } from "../edit.js";

const ITEM = {
  itemType: "journalArticle", title: "Old title", date: "2019", volume: "", DOI: "10.1000/x",
  creators: [{ creatorType: "author", firstName: "Ada", lastName: "Lovelace" }],
  tags: [{ tag: "t" }], collections: ["C1"],
};
const TEMPLATE = ["itemType", "title", "creators", "date", "volume", "DOI", "abstractNote", "tags", "collections"];

test("only fields that really change are sent, with their values before and after", () => {
  const plan = planEdit(ITEM, TEMPLATE, { fields: { title: "  New title ", date: "2019", volume: "12", DOI: "" } });
  assert.deepEqual(plan.patch, { title: "New title", volume: "12", DOI: "" });
  assert.deepEqual(plan.changed, [
    { field: "title", from: "Old title", to: "New title" },
    { field: "volume", from: "", to: "12" },
    { field: "DOI", from: "10.1000/x", to: "" },
  ]);
  assert.deepEqual(plan.rejected, []);
  assert.deepEqual(planEdit(ITEM, TEMPLATE, { fields: { title: "Old title" } }), { patch: {}, changed: [], rejected: [] });
});

test("fields the type lacks, and fields changed another way, are refused with a reason", () => {
  const plan = planEdit(ITEM, TEMPLATE, { fields: { publisher: "X", itemType: "book", tags: "a", collections: "C2", key: "K", title: "T" } });
  assert.deepEqual(Object.keys(plan.patch), ["title"]);
  assert.deepEqual(plan.rejected.map(r => r.field), ["publisher", "itemType", "tags", "collections", "key"]);
  assert.match(plan.rejected[0].reason, /a journalArticle has no field called publisher/);
  assert.match(plan.rejected[2].reason, /zotero_add_tags or zotero_remove_tags/);
  assert.match(plan.rejected[3].reason, /zotero_move_items/);
  // With no template to go by, the item's own fields are the guide
  assert.deepEqual(planEdit(ITEM, null, { fields: { publisher: "X", volume: "3" } }).rejected.map(r => r.field), ["publisher"]);
  assert.deepEqual(planEdit(ITEM, TEMPLATE, { fields: { title: { a: 1 } } }).rejected, [{ field: "title", reason: "the value must be text" }]);
});

test("creators are replaced as a list, and only when they differ", () => {
  const same = planEdit(ITEM, TEMPLATE, { creators: [{ creatorType: "author", firstName: " Ada ", lastName: "Lovelace" }] });
  assert.deepEqual(same.changed, []);
  const plan = planEdit(ITEM, TEMPLATE, { creators: [
    { creatorType: "author", firstName: "Ada", lastName: "Lovelace" },
    { creatorType: "editor", name: "The Royal Society" },
    { creatorType: "author", firstName: "", lastName: "" },
  ] });
  assert.deepEqual(plan.patch.creators, [
    { creatorType: "author", firstName: "Ada", lastName: "Lovelace" },
    { creatorType: "editor", name: "The Royal Society" },
  ]);
  assert.deepEqual(plan.changed, [{ field: "creators", from: "Ada Lovelace", to: "Ada Lovelace; The Royal Society (editor)" }]);
  assert.deepEqual(planEdit({ itemType: "note" }, ["itemType", "note"], { creators: [{ creatorType: "author", name: "X" }] }).rejected.map(r => r.field), ["creators"]);
});

test("a creator is tidied, and half a name is kept whole", () => {
  assert.deepEqual(cleanCreator({ creatorType: "", lastName: "Lovelace" }), { creatorType: "author", name: "Lovelace" });
  assert.deepEqual(cleanCreator({ creatorType: "editor", firstName: "Ada", lastName: "Lovelace", name: "ignored" }), { creatorType: "editor", firstName: "Ada", lastName: "Lovelace" });
  assert.equal(cleanCreator({ creatorType: "author", name: "  " }), null);
  assert.equal(creatorText({ creatorType: "translator", firstName: "A", lastName: "B" }), "A B (translator)");
});

test("an item's collections after adding and taking out", () => {
  assert.deepEqual(planCollections(["C1", "C2"], ["C3", "C1", "C3"], ["C2"]), { next: ["C1", "C3"], added: ["C3"], removed: ["C2"] });
  assert.deepEqual(planCollections(["C1"], ["C1"], ["C9"]), { next: ["C1"], added: [], removed: [] });
  assert.deepEqual(planCollections(["C1"], ["C2"], ["C2"]), { next: ["C1"], added: [], removed: [] }, "taking out wins over adding");
  assert.deepEqual(planCollections([], [], []), { next: [], added: [], removed: [] });
});
