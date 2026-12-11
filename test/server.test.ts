import { test } from "node:test";
import assert from "node:assert/strict";
import { accessSettings, isAllowed, presentedToken } from "../auth.js";
import { defaultLibraryId, listConfiguredLibraries, mergeTags, noteSnippet, noteText, simplifyItem } from "../server.js";

const SECRET = "a-long-enough-secret-value";

test("without a secret the server listens on this computer only", () => {
  assert.deepEqual(accessSettings({}), { token: null, host: "127.0.0.1", problem: null });
});

test("with a secret the server may be reached from elsewhere", () => {
  assert.deepEqual(accessSettings({ MCP_AUTH_TOKEN: ` ${SECRET} ` }), { token: SECRET, host: "0.0.0.0", problem: null });
});

test("a short secret, or none on a public host, stops the server from starting", () => {
  assert.match(accessSettings({ MCP_AUTH_TOKEN: "short" }).problem ?? "", /too short/);
  assert.match(accessSettings({ RENDER: "true" }).problem ?? "", /not set/);
  assert.equal(accessSettings({ RENDER: "true", MCP_AUTH_TOKEN: SECRET }).problem, null);
});

test("the secret is read from the header first, then the address", () => {
  assert.equal(presentedToken(`Bearer ${SECRET}`, undefined), SECRET);
  assert.equal(presentedToken("bearer  abc ", "other"), "abc");
  assert.equal(presentedToken(undefined, "from-address"), "from-address");
  assert.equal(presentedToken("Basic abc", undefined), null);
  assert.equal(presentedToken(undefined, ["a", "b"]), null);
});

test("only the right secret is let in", () => {
  assert.equal(isAllowed(null, null), true);
  assert.equal(isAllowed(SECRET, SECRET), true);
  assert.equal(isAllowed(SECRET, null), false);
  assert.equal(isAllowed(SECRET, `${SECRET}x`), false);
  assert.equal(isAllowed(SECRET, SECRET.replace("a", "b")), false);
});

test("a Zotero record is reduced to the fields the view shows", () => {
  const item = simplifyItem({
    key: "ABCD1234", version: 7,
    data: {
      itemType: "journalArticle", title: "On Examples",
      creators: [{ creatorType: "author", firstName: "Ada", lastName: "Example" }, { creatorType: "author", name: "Sample Group" }],
      date: "March 2019", publicationTitle: "Journal of Samples", DOI: "10.1000/xyz",
      tags: [{ tag: "methods" }], collections: ["COLL0001"],
    },
    meta: { numChildren: 2 },
  });
  assert.deepEqual(
    { title: item.title, creators: item.creators, year: item.year, doi: item.doi, tags: item.tags, numChildren: item.numChildren },
    { title: "On Examples", creators: ["Ada Example", "Sample Group"], year: "2019", doi: "10.1000/xyz", tags: ["methods"], numChildren: 2 },
  );
});

test("a note with no title is named by its first words", () => {
  const note = simplifyItem({ key: "NOTE0001", version: 1, data: { itemType: "note", note: "<p>First  line</p><p>second</p>" } });
  assert.equal(note.title, "First line second");
  assert.equal(noteSnippet(""), "(empty note)");
});

test("a note's HTML is read as plain text with its lines kept", () => {
  assert.equal(noteText("<p>R&amp;D &lt;draft&gt;</p><p>second<br>third</p>"), "R&D <draft>\nsecond\nthird");
  assert.equal(noteText("<p>abcdef</p>", 4), "abc…");
});

test("the libraries and the one opened first come from the settings", () => {
  const saved = { ...process.env };
  try {
    process.env.ZOTERO_USER_ID = "111";
    process.env.ZOTERO_GROUP_IDS = "222, 333";
    delete process.env.ZOTERO_DEFAULT_LIBRARY;
    assert.deepEqual(listConfiguredLibraries().map(l => `${l.type}:${l.id}`), ["user:111", "group:222", "group:333"]);
    assert.equal(defaultLibraryId(), "user");
    process.env.ZOTERO_DEFAULT_LIBRARY = "333";
    assert.equal(defaultLibraryId(), "333");
    delete process.env.ZOTERO_DEFAULT_LIBRARY;
    delete process.env.ZOTERO_USER_ID;
    assert.equal(defaultLibraryId(), "222");
  } finally {
    process.env = saved;
  }
});

test("an item with an empty title is shown as untitled, so it can still be opened", () => {
  assert.equal(simplifyItem({ key: "BOOK0001", version: 1, data: { itemType: "book", title: "" } }).title, "(untitled)");
  assert.equal(simplifyItem({ key: "BOOK0002", version: 1, data: { itemType: "book", title: "   " } }).title, "(untitled)");
  assert.equal(simplifyItem({ key: "BOOK0003", version: 1, data: { itemType: "book" } }).title, "(untitled)");
});

test("a tag listed twice by Zotero appears once, and the most used tag comes first", () => {
  const tags = mergeTags([
    { tag: "methods", meta: { type: 0, numItems: 5 } },
    { tag: "Humans", meta: { type: 1, numItems: 9 } },
    { tag: "methods", meta: { type: 1, numItems: 7 } },
    { tag: "bare" },
  ]);
  assert.deepEqual(tags, [
    { tag: "methods", numItems: 12, automatic: false },
    { tag: "Humans", numItems: 9, automatic: true },
    { tag: "bare", numItems: 0, automatic: false },
  ]);
});
