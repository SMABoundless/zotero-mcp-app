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
