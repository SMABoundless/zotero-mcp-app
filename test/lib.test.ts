import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ancestorKeys, bareDoi, buildTree, collectionPath, creatorsLine, filterCollections, isWebUrl, noteToHtml, parseCreators, parseTags,
  rangeText, trimUrl, typeLabel, type Collection,
} from "../src/lib.js";

const col = (key: string, name: string, parent: string | null = null): Collection =>
  ({ key, name, parentCollection: parent, numItems: 0, numCollections: 0 });

test("collections are nested under their parents and sorted by name", () => {
  const tree = buildTree([col("B", "beta"), col("A", "Alpha"), col("A2", "Chapter 10", "A"), col("A1", "Chapter 2", "A")]);
  assert.deepEqual(tree.map(n => n.name), ["Alpha", "beta"]);
  assert.deepEqual(tree[0].children.map(n => n.name), ["Chapter 2", "Chapter 10"]);
});

test("a collection whose parent is missing is kept at the top", () => {
  const tree = buildTree([col("X", "Orphan", "GONE"), col("S", "Self", "S")]);
  assert.deepEqual(tree.map(n => n.name), ["Orphan", "Self"]);
});

test("the path to a collection runs from the top down, and survives a loop", () => {
  const cols = [col("A", "Thesis"), col("B", "Chapter 2", "A"), col("C", "Sources", "B")];
  assert.deepEqual(collectionPath(cols, "C"), ["Thesis", "Chapter 2", "Sources"]);
  assert.deepEqual(collectionPath(cols, null), []);
  assert.deepEqual(collectionPath([col("L1", "One", "L2"), col("L2", "Two", "L1")], "L1"), ["Two", "One"]);
});

test("authors are read as Last, First or First Last, and single names are kept whole", () => {
  assert.deepEqual(parseCreators("Adams, Steven M.\nAda  Lovelace; UNESCO\n\n"), [
    { creatorType: "author", firstName: "Steven M.", lastName: "Adams" },
    { creatorType: "author", firstName: "Ada", lastName: "Lovelace" },
    { creatorType: "author", name: "UNESCO" },
  ]);
  assert.deepEqual(parseCreators("World Health Organization,"), [{ creatorType: "author", name: "World Health Organization" }]);
  assert.deepEqual(parseCreators("  \n ; "), []);
});

test("tags are split on commas and lines, trimmed, and listed once", () => {
  assert.deepEqual(parseTags("to read, methods\n to read ,,"), ["to read", "methods"]);
});

test("a typed note becomes paragraphs with nothing read as markup", () => {
  assert.equal(noteToHtml("R&D <b>notes</b>\n\nsecond > first"), "<p>R&amp;D &lt;b&gt;notes&lt;/b&gt;</p><p>second &gt; first</p>");
  assert.equal(noteToHtml("  \n "), "");
});

test("item types, authors, addresses and DOIs are shown in a readable form", () => {
  assert.equal(typeLabel("journalArticle"), "Journal article");
  assert.equal(typeLabel("book"), "Book");
  assert.equal(creatorsLine(["A", "B", "C"]), "A, B, C");
  assert.equal(creatorsLine(["A", "B", "C", "D"]), "A, B, C et al.");
  assert.equal(trimUrl("https://www.example.org/"), "example.org");
  assert.equal(trimUrl("https://example.org/a/very/long/path/that/keeps/going/and/going/on"), "example.org/a/very/long/path/that/keeps/going/a…");
  assert.equal(trimUrl("not a url"), "not a url");
  assert.equal(bareDoi(" https://doi.org/10.1000/xyz "), "10.1000/xyz");
  assert.equal(bareDoi("doi: 10.1000/xyz"), "10.1000/xyz");
});

test("only web addresses are opened", () => {
  assert.equal(isWebUrl("https://example.org"), true);
  assert.equal(isWebUrl("javascript:alert(1)"), false);
  assert.equal(isWebUrl("zotero://select/items/ABCD1234"), false);
});

test("the count line says which items are shown", () => {
  assert.equal(rangeText(0, 0, 0), "0 items");
  assert.equal(rangeText(0, 1, 1), "1 item");
  assert.equal(rangeText(0, 12, 12), "12 items");
  assert.equal(rangeText(25, 25, 1312), "26–50 of 1,312");
});

test("finding a collection matches every word typed and shows where each one sits", () => {
  const cols = [col("A", "Thesis"), col("B", "Methods chapter", "A"), col("C", "Chapter notes", "B"), col("D", "Reading")];
  assert.deepEqual(filterCollections(cols, "chap"), [
    { key: "C", name: "Chapter notes", within: "Thesis › Methods chapter", numItems: 0 },
    { key: "B", name: "Methods chapter", within: "Thesis", numItems: 0 },
  ]);
  assert.deepEqual(filterCollections(cols, "chapter METH").map(m => m.key), ["B"]);
  assert.deepEqual(filterCollections(cols, "  "), []);
  assert.deepEqual(filterCollections(cols, "zzz"), []);
});

test("the branches above a collection are the ones to open", () => {
  const cols = [col("A", "Thesis"), col("B", "Chapter 2", "A"), col("C", "Sources", "B")];
  assert.deepEqual(ancestorKeys(cols, "C"), ["B", "A"]);
  assert.deepEqual(ancestorKeys(cols, "A"), []);
  assert.deepEqual(ancestorKeys(cols, null), []);
  assert.deepEqual(ancestorKeys([col("L1", "One", "L2"), col("L2", "Two", "L1")], "L1"), ["L2", "L1"]);
});

import { filterSummary, isFiltered, NO_FILTERS, searchArgs, SORTS, toggleTag, TYPE_FILTERS } from "../src/lib.js";

test("the filters become what the search tool is asked for", () => {
  assert.deepEqual(searchArgs(NO_FILTERS), { sort: "dateModified", direction: "desc" });
  assert.deepEqual(searchArgs({ sort: "oldest", itemType: "book", tags: ["methods", "to read"] }),
    { sort: "date", direction: "asc", itemType: "book", tag: ["methods", "to read"] });
  assert.deepEqual(searchArgs({ sort: "no such order", itemType: "", tags: [] }), { sort: "dateModified", direction: "desc" });
  assert.equal(new Set(SORTS.map(s => s.id)).size, SORTS.length);
  assert.ok(TYPE_FILTERS.includes("journalArticle"));
});

test("a list is filtered by a type or by tags, not by its order", () => {
  assert.equal(isFiltered(NO_FILTERS), false);
  assert.equal(isFiltered({ ...NO_FILTERS, sort: "title" }), false);
  assert.equal(isFiltered({ ...NO_FILTERS, itemType: "book" }), true);
  assert.equal(isFiltered({ ...NO_FILTERS, tags: ["x"] }), true);
});

test("a tag is switched on and off, and the filters are said in words", () => {
  assert.deepEqual(toggleTag(["a"], "b"), ["a", "b"]);
  assert.deepEqual(toggleTag(["a", "b"], "a"), ["b"]);
  assert.equal(filterSummary(NO_FILTERS), "");
  assert.equal(filterSummary({ sort: "title", itemType: "journalArticle", tags: ["methods", "to read"] }), "type: journal article, tagged “methods” and “to read”");
  assert.equal(filterSummary({ ...NO_FILTERS, tags: ["x"] }), "tagged “x”");
});

import { changedFields, creatorsToText, EDIT_FIELDS, textToCreators } from "../src/lib.js";

test("creators become editable text and come back unchanged", () => {
  const creators = [
    { creatorType: "author", firstName: "Ada", lastName: "Lovelace" },
    { creatorType: "author", name: "The Royal Society" },
    { creatorType: "editor", firstName: "Mary Ann", lastName: "de la Cruz" },
    { creatorType: "translator", name: "Plato" },
  ];
  const text = creatorsToText(creators);
  assert.equal(text, "Lovelace, Ada\nThe Royal Society\nde la Cruz, Mary Ann (editor)\nPlato (translator)");
  assert.deepEqual(textToCreators(text), creators);
});

test("typed creators are read as Last, First; a line without a comma is kept whole", () => {
  assert.deepEqual(textToCreators("  Curie,  Marie \n\nWorld Health Organization\nSolo,\n(editor)"), [
    { creatorType: "author", firstName: "Marie", lastName: "Curie" },
    { creatorType: "author", name: "World Health Organization" },
    { creatorType: "author", name: "Solo" },
  ], "a role with no name is dropped");
  assert.deepEqual(textToCreators(""), []);
});

test("only the fields that were edited are sent", () => {
  const raw = { title: "Old", date: "2019", abstractNote: "Line one\nLine two", volume: "" };
  assert.deepEqual(changedFields(raw, { title: "Old ", date: "2020", abstractNote: "Line one\r\nLine two", volume: "" }), { date: "2020" });
  assert.deepEqual(changedFields(raw, { title: "", volume: "3" }), { title: "", volume: "3" });
  assert.equal(new Set(EDIT_FIELDS.map(f => f.field)).size, EDIT_FIELDS.length);
});
