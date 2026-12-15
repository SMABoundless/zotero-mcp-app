// Finding likely duplicates: first the rules for comparing items, then the
// tool through the real server, with Zotero replaced by a stand-in library.
import { test } from "node:test";
import assert from "node:assert/strict";
import { candidate, cleanDoi, findDuplicates, isbn13, normalise, type RawItem } from "../duplicates.js";
import { listDuplicates, type DuplicateScans, type DuplicatesResult } from "../server.js";
import { startHarness, jsonOf, type Harness } from "./helpers/harness.js";
import { fakeLibrary, type FakeLibrary } from "./helpers/fake-library.js";

let made = 0;
/** An item as Zotero gives it; each one is added a day after the last */
function raw(key: string, data: Record<string, unknown>, meta: RawItem["meta"] = {}): RawItem {
  const dateAdded = new Date(Date.UTC(2020, 0, 1 + made++)).toISOString().replace(".000", "");
  const year = /\d{4}/.exec(String(data.date ?? ""))?.[0];
  return { key, data: { itemType: "journalArticle", dateAdded, ...data }, meta: { ...(year ? { parsedDate: year } : {}), ...meta } };
}
const by = (lastName: string, firstName = "") => ({ creatorType: "author", lastName, firstName });
const sets = (items: RawItem[]) => findDuplicates(items.map(candidate)).map(s => [s.keys.join(" "), s.matchedOn.join("+")]);

test("text is compared without accents, punctuation or capitals", () => {
  assert.equal(normalise("  The “Analytical” Engine: Notes—on a Sketch!  "), "the analytical engine notes on a sketch");
  assert.equal(normalise("Über die Maße — Łódź, Ærø & Cœur"), "uber die masse lodz aero coeur");
  assert.equal(normalise("Foo-Bar's"), "foo bar s", "punctuation becomes a space, as in Zotero");
  assert.equal(normalise("…?!"), "");
  assert.equal(normalise(undefined), "");
});

test("an ISBN is read with or without hyphens, checked, and made an ISBN-13", () => {
  assert.equal(isbn13("978-0-306-40615-7"), "9780306406157");
  assert.equal(isbn13("0-306-40615-2"), "9780306406157", "an ISBN-10 becomes the ISBN-13 of the same book");
  assert.equal(isbn13("080442957X (pbk.)"), "9780804429573");
  assert.equal(isbn13("9780306406158"), "", "a wrong check digit is not an ISBN");
  assert.equal(isbn13("ISBN 1234, then 978-0-306-40615-7"), "9780306406157", "the first valid one in the text is taken");
  assert.equal(isbn13(""), "");
});

test("a DOI is compared without a link or prefix in front, whatever its capitals", () => {
  assert.equal(cleanDoi(" 10.1000/AbC.1 "), "10.1000/ABC.1");
  assert.equal(cleanDoi("https://doi.org/10.1000/abc.1"), "10.1000/ABC.1");
  assert.equal(cleanDoi("doi:10.1000/abc.1"), "10.1000/ABC.1");
  assert.equal(cleanDoi("see the publisher"), "");
});

test("what is kept of an item: its title under whatever name, its year as Zotero parsed it, an ISBN only on a book", () => {
  const book = candidate({ key: "BOOK0001", data: { itemType: "book", title: " Sketch of the Engine ", ISBN: "0-306-40615-2", DOI: "", dateAdded: "2020-01-01T00:00:00Z", creators: [by("Lovelace", "Ada"), { creatorType: "editor", name: "Royal Society" }] }, meta: { parsedDate: "1843-10", numChildren: 3 } });
  assert.deepEqual(book, {
    key: "BOOK0001", itemType: "book", title: "Sketch of the Engine", creators: ["Ada Lovelace", "Royal Society"], year: "1843", doi: "", isbn: "9780306406157",
    dateAdded: "2020-01-01T00:00:00Z", numChildren: 3, sameTitle: "sketch of the engine", sameCreators: ["lovelace a", "royal society "],
  });
  assert.equal(candidate({ key: "CASE0001", data: { itemType: "case", caseName: "Roe v. Wade" } }).title, "Roe v. Wade");
  assert.equal(candidate({ key: "ARTI0001", data: { itemType: "journalArticle", ISBN: "978-0-306-40615-7", date: "in press" } }).isbn, "", "only a book is matched by ISBN");
  assert.equal(candidate({ key: "ARTI0002", data: { itemType: "journalArticle", date: "in press" } }).year, "", "a date Zotero could not read has no year");
});

test("the same DOI makes a set, and so does the same ISBN on books, whatever else differs", () => {
  made = 0;
  assert.deepEqual(sets([
    raw("AAAA0001", { title: "Preprint of a thing", DOI: "10.1/x", date: "2019" }),
    raw("AAAA0002", { title: "A thing, published", DOI: "https://doi.org/10.1/X", date: "2023" }),
    raw("AAAA0003", { title: "Unrelated", DOI: "10.1/y" }),
    raw("BOOK0001", { itemType: "book", title: "On Rivers", ISBN: "0-306-40615-2" }),
    raw("BOOK0002", { itemType: "book", title: "On rivers, 2nd printing", ISBN: "9780306406157" }),
    raw("ARTI0009", { title: "A review of On Rivers", ISBN: "9780306406157" }),
  ]), [["BOOK0001 BOOK0002", "ISBN"], ["AAAA0001 AAAA0002", "DOI"]], "in order of the first item's title: on rivers, then preprint");
});

test("the same title makes a set only when nothing speaks against it", () => {
  made = 0;
  const title = "Notes on the Analytical Engine";
  assert.deepEqual(sets([
    raw("SAME0001", { title, date: "1843", creators: [by("Lovelace", "Ada")] }),
    raw("SAME0002", { title: "NOTES on the analytical engine.", date: "1844", creators: [by("Menabrea", "Luigi"), by("Lovelace", "A. A.")] }),
    raw("YEAR0001", { title, date: "1846", creators: [by("Lovelace", "Ada")] }),
    raw("NAME0001", { title, date: "1843", creators: [by("Lovelace", "Byron")] }),
    raw("NONE0001", { title, date: "1843" }),
    raw("DOIS0001", { title: "Engines", DOI: "10.1/a", creators: [by("Babbage", "Charles")] }),
    raw("DOIS0002", { title: "Engines", DOI: "10.1/b", creators: [by("Babbage", "Charles")] }),
    raw("ISBN0001", { itemType: "book", title: "Looms", ISBN: "978-0-306-40615-7" }),
    raw("ISBN0002", { itemType: "book", title: "Looms", ISBN: "080442957X" }),
  ]), [["SAME0001 SAME0002", "title"]], "years two apart, a different first initial, authors on one side only, different DOIs and different ISBNs each keep items apart");
});

test("items with no authors at all match on title; a name in one piece matches the same name; types need not agree", () => {
  made = 0;
  assert.deepEqual(sets([
    raw("ANON0001", { itemType: "webpage", title: "Style guide" }),
    raw("ANON0002", { itemType: "document", title: "Style Guide" }),
    raw("CORP0001", { itemType: "report", title: "Annual report", date: "2020", creators: [{ creatorType: "author", name: "World Health Organization" }] }),
    raw("CORP0002", { itemType: "book", title: "Annual Report", date: "2021", creators: [{ creatorType: "author", name: "World Health Organization" }] }),
    raw("CORP0003", { itemType: "report", title: "Annual report", date: "2020", creators: [by("World Health Organization")] }),
    raw("EMPT0001", { title: "" }),
    raw("EMPT0002", { title: "?!" }),
  ]), [["CORP0001 CORP0002 CORP0003", "title"], ["ANON0001 ANON0002", "title"]], "sets come in order of title, and items without a title are never matched");
});

test("items linked through one another are one set, the first added in front, with every reason named", () => {
  made = 0;
  assert.deepEqual(sets([
    raw("LINK0003", { title: "Third copy", DOI: "10.1/z" }),
    raw("LINK0001", { title: "A study of looms", DOI: "10.1/z", creators: [by("Jacquard", "J")] }),
    raw("LINK0002", { title: "A Study of Looms", creators: [by("Jacquard", "Joseph")] }),
  ]), [["LINK0003 LINK0001 LINK0002", "DOI+title"]]);
});

// ── Through the server ────────────────────────────────────────────────────────

type Result = DuplicatesResult & { isError?: boolean; error?: string };
const day = (n: number) => new Date(Date.UTC(2021, 0, n)).toISOString().replace(".000", "");
const START = [
  { key: "DUPA0001", data: { itemType: "journalArticle", title: "On trees", DOI: "10.1/trees", date: "2019", dateAdded: day(1), creators: [by("Hopper", "Grace")] } },
  { key: "DUPA0002", data: { itemType: "journalArticle", title: "On Trees.", DOI: "10.1/TREES", date: "2019", dateAdded: day(2), creators: [by("Hopper", "G."), by("Lovelace", "Ada"), by("Babbage", "C"), by("Turing", "A"), by("Hamilton", "M")] } },
  { key: "BOOK0001", data: { itemType: "book", title: "Rivers", ISBN: "0-306-40615-2", dateAdded: day(3) } },
  { key: "BOOK0002", data: { itemType: "book", title: "Rivers", ISBN: "978-0-306-40615-7", dateAdded: day(4) } },
  { key: "ONLY0001", data: { itemType: "report", title: "Alone", dateAdded: day(5) } },
  { key: "NOTE0001", data: { itemType: "note", note: "<p>On trees</p>", dateAdded: day(6) } },
  { key: "FILE0001", data: { itemType: "attachment", title: "On trees", dateAdded: day(7) } },
  { key: "CHLD0001", data: { itemType: "note", note: "<p>Rivers</p>", parentItem: "BOOK0001", dateAdded: day(8) } },
  { key: "GONE0001", data: { itemType: "report", title: "Alone", deleted: 1, dateAdded: day(9) } },
];

async function withLibrary(lib: FakeLibrary, run: (h: Harness & { list: (args?: Record<string, unknown>) => Promise<Result> }) => Promise<void>): Promise<void> {
  const harness = await startHarness(lib.routes);
  const list = async (args: Record<string, unknown> = {}): Promise<Result> => {
    const result = await harness.client.callTool({ name: "zotero_list_duplicates", arguments: args });
    return { ...jsonOf<Result>(result), isError: result.isError === true };
  };
  try {
    await run({ ...harness, list });
    assert.deepEqual(harness.unmatched.map(c => `${c.method} ${c.url.pathname}${c.url.search}`), [], "requests with no canned reply");
    assert.equal(harness.calls.some(c => c.method !== "GET"), false, "the tool only reads");
  } finally {
    await harness.close();
  }
}
const asked = (h: Harness, from = 0) => h.calls.slice(from).map(c => `${c.url.pathname.replace("/users/111", "")}${c.url.search}`);

test("the tool lists the sets, each with what linked it and its items oldest first; notes, files and the trash are left out", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    const found = await h.list();
    assert.equal(found.isError, false);
    assert.deepEqual([found.ok, found.total, found.start, found.hasMore, found.scanned], [true, 2, 0, false, { items: 5, how: "the whole library was read" }]);
    assert.deepEqual(found.sets, [
      { matchedOn: ["DOI", "title"], items: [
        { key: "DUPA0001", itemType: "journalArticle", title: "On trees", creators: ["Grace Hopper"], year: "2019", DOI: "10.1/TREES", dateAdded: day(1), numChildren: 0, link: "zotero://select/library/items/DUPA0001" },
        { key: "DUPA0002", itemType: "journalArticle", title: "On Trees.", creators: ["G. Hopper", "Ada Lovelace", "C Babbage", "and 2 more"], year: "2019", DOI: "10.1/TREES", dateAdded: day(2), numChildren: 0, link: "zotero://select/library/items/DUPA0002" },
      ] },
      { matchedOn: ["ISBN", "title"], items: [
        { key: "BOOK0001", itemType: "book", title: "Rivers", creators: [], ISBN: "9780306406157", dateAdded: day(3), numChildren: 0, link: "zotero://select/library/items/BOOK0001" },
        { key: "BOOK0002", itemType: "book", title: "Rivers", creators: [], ISBN: "9780306406157", dateAdded: day(4), numChildren: 0, link: "zotero://select/library/items/BOOK0002" },
      ] },
    ]);
    assert.equal(found.message, "Found 2 sets of likely duplicates among 5 items. In each set the item added first comes first. " +
      "Check that a set is one work, and not for example a preprint and its published article, before treating it as duplicates.");
    assert.deepEqual(asked(h), ["/items/top?itemType=-attachment&limit=100&start=0&sort=dateAdded&direction=asc"], "a small library is read in one request");
  });
});

test("a later call reads only what changed: an edit, an addition, the trash and a deletion each show", async () => {
  const lib = fakeLibrary(START);
  await withLibrary(lib, async (h) => {
    await h.list();
    let from = h.calls.length;
    const same = await h.list();
    assert.deepEqual([same.total, same.scanned], [2, { items: 5, how: "nothing had changed since the last call" }]);
    assert.deepEqual(asked(h, from), ["/items/top?since=100&includeTrashed=1&limit=100&start=0&sort=dateAdded&direction=asc"], "one request, and none for deletions when the library's version has not moved");

    lib.edit("ONLY0001", { title: "Rivers" });                                                                    // now shares a title with the two books
    lib.add({ key: "NEWW0001", data: { itemType: "report", title: "Alone", dateAdded: day(20) } });
    lib.add({ key: "NEWW0002", data: { itemType: "report", title: "alone", dateAdded: day(21) } });           // a new pair
    lib.edit("DUPA0002", { deleted: 1 });                                                                         // one of a pair goes to the trash
    from = h.calls.length;
    const changed = await h.list();
    assert.equal(changed.scanned?.how, "only what changed since the last call was read");
    assert.deepEqual(changed.sets.map(s => [s.items.map(i => i.key).join(" "), s.matchedOn.join("+")]), [["NEWW0001 NEWW0002", "title"], ["BOOK0001 BOOK0002 ONLY0001", "ISBN+title"]]);
    assert.equal(changed.scanned?.items, 6);
    assert.deepEqual(asked(h, from).map(u => u.split("?")[0]), ["/items/top", "/deleted"]);

    lib.purge("NEWW0002");                                                                                        // deleted for good, in Zotero itself
    const after = await h.list();
    assert.deepEqual(after.sets.map(s => s.items.map(i => i.key).join(" ")), ["BOOK0001 BOOK0002 ONLY0001"]);

    lib.edit("DUPA0002", { deleted: 0 });                                                                         // restored
    assert.equal((await h.list()).total, 2);

    from = h.calls.length;
    const again = await h.list({ rescan: true });
    assert.deepEqual([again.total, again.scanned?.how], [2, "the whole library was read"]);
    assert.match(asked(h, from)[0], /^\/items\/top\?itemType=-attachment/);
  });
});

test("a large library is read a hundred at a time, and the sets are given in pages", async () => {
  // 130 pairs: each title twice, with no authors
  const many = Array.from({ length: 260 }, (_, n) => ({ key: `P${String(n).padStart(7, "0")}`, data: { itemType: "report", title: `Report ${String(Math.floor(n / 2)).padStart(3, "0")}`, dateAdded: day(n + 1) } }));
  const lib = fakeLibrary(many);
  await withLibrary(lib, async (h) => {
    const first = await h.list();
    assert.deepEqual([first.total, first.sets.length, first.hasMore, first.scanned?.items], [130, 20, true, 260]);
    assert.equal(first.message.split(". ")[0], "Found 130 sets of likely duplicates among 260 items; sets 1 to 20 are listed");
    assert.deepEqual(asked(h).map(u => new URLSearchParams(u.split("?")[1]).get("start")).sort(), ["0", "100", "200"]);
    assert.deepEqual(first.sets[0].items.map(i => i.key), ["P0000000", "P0000001"]);

    const last = await h.list({ start: 120, limit: 50 });
    assert.deepEqual([last.sets.length, last.hasMore, last.start, last.sets.at(-1)!.items[0].title], [10, false, 120, "Report 129"]);
    const past = await h.list({ start: 500 });
    assert.deepEqual([past.sets.length, past.hasMore, past.message.split(". ")[0]], [0, false, "Found 130 sets of likely duplicates among 260 items; none from number 501 on"]);
  });
});

test("a library with no duplicates says so, and each library is read on its own", async () => {
  const personal = fakeLibrary([START[0], START[4]]);
  const group = fakeLibrary(START.slice(0, 2), { prefix: "/groups/222" });
  const harness = await startHarness([...personal.routes, ...group.routes]);
  try {
    const call = async (args: Record<string, unknown>) => jsonOf<Result>(await harness.client.callTool({ name: "zotero_list_duplicates", arguments: args }));
    const none = await call({});
    assert.deepEqual([none.ok, none.total, none.sets, none.message], [true, 0, [], "No likely duplicates among 2 items."]);
    const inGroup = await call({ library: "222" });
    assert.deepEqual([inGroup.total, inGroup.sets[0].items[0].link], [1, "zotero://select/groups/222/items/DUPA0001"]);
    assert.equal((await call({})).total, 0, "the group's items are not mixed into the personal library's");
    assert.deepEqual(harness.unmatched, []);
  } finally {
    await harness.close();
  }
});

test("a first reading that takes long answers with how far it has come, goes on, and is there for the next call", async () => {
  const many = Array.from({ length: 250 }, (_, n) => ({ key: `S${String(n).padStart(7, "0")}`, data: { itemType: "report", title: n < 2 ? "Twice" : `Single ${n}`, dateAdded: day(n + 1) } }));
  const lib = fakeLibrary(many);
  const harness = await startHarness(lib.routes);
  try {
    // The pages after the first wait until the test lets them through
    const canned = globalThis.fetch;
    let release: () => void = () => {};
    const gate = new Promise<void>((open) => { release = open; });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (/[?&]start=[1-9]/.test(String(input))) await gate;
      return canned(input, init);
    }) as typeof fetch;

    const scans: DuplicateScans = new Map();
    const waiting = await listDuplicates(undefined, {}, scans, 30);
    assert.deepEqual([waiting.ok, waiting.scanning, waiting.total, waiting.sets], [true, true, 0, []]);
    assert.equal(waiting.message, "Still reading the library: 100 of 250 items so far. The reading goes on meanwhile; ask again in a little while for the duplicates.");
    const requests = harness.calls.length;
    const still = await listDuplicates(undefined, {}, scans, 30);
    assert.equal(still.scanning, true);
    assert.equal(harness.calls.length, requests, "asking again does not start a second reading");

    release();
    const done = await listDuplicates(undefined, {}, scans, 5_000);
    assert.deepEqual([done.scanning, done.total, done.scanned, done.sets[0].items.map(i => i.key)], [undefined, 1, { items: 250, how: "the whole library was read" }, ["S0000000", "S0000001"]]);
  } finally {
    await harness.close();
  }
});

test("a reading that fails is reported, and the next call starts again", async () => {
  const lib = fakeLibrary(START);
  let failing = true;
  const harness = await startHarness([{ match: c => failing && c.url.pathname.endsWith("/items/top"), reply: "Internal error", status: 500 }, ...lib.routes]);
  try {
    const call = async () => { const r = await harness.client.callTool({ name: "zotero_list_duplicates", arguments: {} }); return { ...jsonOf<Result>(r), isError: r.isError === true }; };
    const failed = await call();
    assert.equal(failed.isError, true);
    assert.match(failed.error ?? "", /Zotero API 500/);
    failing = false;
    const worked = await call();
    assert.deepEqual([worked.isError, worked.total], [false, 2]);
  } finally {
    await harness.close();
  }
});
