// Searching inside files: the passage finder on its own, then the two tools
// through the real server with Zotero's replies canned.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONTEXT, findPassages, fold, MAX_PASSAGE, parseQuery, termText } from "../passages.js";
import type { FileHit, FullText, FullTextSearchResult } from "../server.js";
import { startHarness, jsonOf, on, type Call, type Route } from "./helpers/harness.js";

const terms = (query: string) => parseQuery(query);
/** Filler that holds none of the words the tests look for. */
const filler = (words: number): string => Array.from({ length: words }, (_, i) => `lorem${i % 7}`).join(" ");

test("folding removes capitals and accents and keeps every position", () => {
  assert.equal(fold("Émile ZOLA, naïve café"), "emile zola, naive cafe");
  for (const text of ["Straße ǆ ﬁn İstanbul 北京 😀 é", ""]) assert.equal(fold(text).length, text.length);
});

test("a query is read as words and quoted phrases, each once", () => {
  assert.deepEqual(terms('Carbon "Soil Organic Matter" carbon'), [{ words: ["carbon"], phrase: false }, { words: ["soil", "organic", "matter"], phrase: true }]);
  assert.deepEqual(terms("meta-analysis Müller's"), [{ words: ["meta", "analysis"], phrase: true }, { words: ["muller", "s"], phrase: true }], "a word with punctuation inside is its parts, in order");
  assert.deepEqual(terms('"single"'), [{ words: ["single"], phrase: false }], "one word in quotes is a word");
  assert.deepEqual(terms(' "" -- ... '), []);
  assert.deepEqual(terms('carbon "soil organic matter"').map(termText), ["carbon", '"soil organic matter"']);
});

test("only whole words match, whatever their capitals and accents", () => {
  const text = "Carbon and CARBON; carbonate is not it, nor is biocarbon. Decarbonisation neither. But carbón is.";
  const found = findPassages(text, terms("carbon"));
  assert.equal(found.matchCount, 3);
  assert.equal(found.termsFound, 1);
  assert.equal(findPassages(text, terms("arbon")).matchCount, 0, "the end of a word is not the word");
  assert.equal(findPassages(text, terms("carbo")).matchCount, 4, "a term that is nowhere as a whole word is looked for as the start of one, as Zotero's index does");
  assert.equal(findPassages(text, terms('"is bio"')).matchCount, 1, "and so is the last word of a phrase");
  assert.equal(findPassages(text, terms('"carb is"')).matchCount, 0, "but not its other words");
});

test("a phrase needs its words together and in order, across line breaks and punctuation", () => {
  const text = "The soil organic\nmatter was high. Organic soil matter is something else. Soil, organic matter and so on. Soil-organic-matter too.";
  assert.equal(findPassages(text, terms('"soil organic matter"')).matchCount, 3);
  assert.equal(findPassages(text, terms("soil organic matter")).matchCount, 12, "without quotes each word counts wherever it is");
  assert.equal(findPassages("A meta-analysis, a meta analysis and a meta\nanalysis; an analysis of meta.", terms("meta-analysis")).matchCount, 3);
});

test("a passage is cut around the match at word breaks, and says where it starts", () => {
  const before = filler(60);
  const text = `${before} the needle here ${filler(60)}`;
  const { passages } = findPassages(text, terms("needle"));
  assert.equal(passages.length, 1);
  const [passage] = passages;
  assert.match(passage.text, /^…lorem\d .* the needle here .* lorem\d…$/, "whole words at both ends, and a mark where it was cut");
  assert.ok(passage.text.length <= 2 * (CONTEXT + 30) + "needle".length + 2);
  const inner = passage.text.slice(1, -1);
  assert.equal(text.slice(passage.offset, passage.offset + inner.length), inner, "the offset is the passage's place in the text");
  assert.ok(passage.offset < before.length && passage.offset > before.length - CONTEXT - 30);

  const short = findPassages("Line one has the needle\n\n  and line two.", terms("needle")).passages[0];
  assert.deepEqual(short, { text: "Line one has the needle and line two.", offset: 0 }, "a short text is given whole, with no marks, and its line breaks made spaces");
});

test("matches near each other share a passage, and the passages with the most terms come first", () => {
  const text = [
    `Only alpha is here. ${filler(80)}`,
    `Here alpha meets beta, and beta again. ${filler(80)}`,
    `Only beta is here. ${filler(80)}`,
    "At the end alpha, beta and gamma stand together.",
  ].join(" ");
  const found = findPassages(text, terms("alpha beta gamma"), 3);
  assert.equal(found.matchCount, 8);
  assert.equal(found.termsFound, 3);
  assert.equal(found.passages.length, 3);
  assert.match(found.passages[0].text, /alpha, beta and gamma stand together\.$/, "all three terms");
  assert.match(found.passages[1].text, /Here alpha meets beta, and beta again/, "two terms, three matches");
  assert.match(found.passages[2].text, /^Only alpha is here/, "then in the order of the text");
  assert.equal(findPassages(text, terms("alpha beta gamma"), 1).passages.length, 1);
  assert.deepEqual(findPassages(text, terms("delta")), { matchCount: 0, termsFound: 0, passages: [] });
  assert.equal(findPassages(text, terms("alpha delta")).termsFound, 1);
});

test("a passage never grows past its longest, however many matches crowd together", () => {
  const text = `${filler(40)} ${Array.from({ length: 200 }, () => "needle and").join(" ")} ${filler(40)}`;
  const found = findPassages(text, terms("needle"), 10);
  assert.equal(found.matchCount, 200);
  for (const p of found.passages) assert.ok(p.text.length <= MAX_PASSAGE + 62, `${p.text.length} characters`);
  assert.ok(found.passages.length > 1, "a long run of matches is split into several passages");
});

// ── Through the server ────────────────────────────────────────────────────────

const record = (key: string, data: Record<string, unknown>) => ({ key, version: 5, data: { key, ...data }, meta: {} });
const article = record("ITEM0001", { itemType: "journalArticle", title: "Carbon in Soils", date: "2021-03-04", creators: [{ creatorType: "author", firstName: "Ada", lastName: "Field" }] });
const book = record("ITEM0002", { itemType: "book", title: "A Book of Peat", date: "1998", creators: [{ creatorType: "author", name: "Peat Society" }] });
const pdf = record("PDF00001", { itemType: "attachment", parentItem: "ITEM0001", title: "Field 2021.pdf", contentType: "application/pdf" });
const snapshot = record("SNAP0001", { itemType: "attachment", parentItem: "ITEM0001", title: "Snapshot", contentType: "text/html" });
const bookPdf = record("PDF00002", { itemType: "attachment", parentItem: "ITEM0002", title: "Peat.pdf", contentType: "application/pdf" });
const loose = record("PDF00003", { itemType: "attachment", title: "carbon notes.pdf", contentType: "application/pdf" });
const note = record("NOTE0001", { itemType: "note", parentItem: "ITEM0001", note: "<p>carbon</p>" });
const everything = [article, book, pdf, snapshot, bookPdf, loose, note];

const pdfText = `${filler(50)} Soil carbon was measured at each site. ${filler(15)} The carbon stock in peat soils is large. ${filler(50)}`;
const texts: Record<string, object> = {
  PDF00001: { content: pdfText, indexedPages: 12, totalPages: 12 },
  SNAP0001: { content: "A page about peat only.", indexedChars: 23, totalChars: 23 },
  PDF00002: { content: `Peat holds carbon. ${filler(30)}`, indexedPages: 10, totalPages: 340 },
};
const fullTextRoutes = (prefix: string): Route[] => [
  ...Object.entries(texts).map(([key, reply]) => ({ match: on("GET", `${prefix}/items/${key}/fulltext`), reply })),
  { match: (c: Call) => c.method === "GET" && c.url.pathname.endsWith("/fulltext"), reply: "Not found", status: 404 },
];
const byKey = (call: Call) => (call.url.searchParams.get("itemKey") ?? "").split(",").map(k => everything.find(i => i.key === k)).filter(Boolean);
const isSearch = (path: string) => (c: Call): boolean => on("GET", path)(c) && c.url.searchParams.has("q");
const isLookup = (path: string) => (c: Call): boolean => on("GET", path)(c) && c.url.searchParams.has("itemKey");

async function withServer(routes: Route[], run: (h: Awaited<ReturnType<typeof startHarness>>) => Promise<void>): Promise<void> {
  const harness = await startHarness(routes);
  try {
    await run(harness);
    assert.deepEqual(harness.unmatched.map(c => `${c.method} ${c.url.pathname}${c.url.search}`), [], "requests with no canned reply");
    assert.ok(harness.calls.every(c => c.method === "GET"), "searching changes nothing");
  } finally {
    await harness.close();
  }
}
const search = async (client: Awaited<ReturnType<typeof startHarness>>["client"], args: Record<string, unknown>) => {
  const result = await client.callTool({ name: "zotero_search_fulltext", arguments: args });
  return { result, data: jsonOf<FullTextSearchResult>(result) };
};

test("a search of the library gives each matching file with its article and its passages", async () => {
  const routes: Route[] = [
    { match: isSearch("/users/111/items"), reply: [pdf, bookPdf, loose], headers: { "Total-Results": "3" } },
    { match: isLookup("/users/111/items"), reply: byKey },
    ...fullTextRoutes("/users/111"),
  ];
  await withServer(routes, async ({ client, calls }) => {
    const { result, data } = await search(client, { query: "Carbon" });
    assert.ok(!result.isError);
    assert.deepEqual([data.ok, data.terms, data.total, data.nextStart, data.missing, data.message], [true, ["carbon"], 3, undefined, undefined, undefined]);

    const asked = calls[0].url.searchParams;
    assert.deepEqual(
      [asked.get("q"), asked.get("qmode"), asked.get("itemType"), asked.get("limit"), asked.get("start"), asked.get("sort"), asked.get("direction")],
      ["carbon", "everything", "attachment", "10", "0", "dateModified", "desc"],
    );
    assert.equal(calls.filter(c => c.url.searchParams.has("itemKey")).length, 1, "the articles are read in one request");
    assert.equal(calls.find(c => c.url.searchParams.has("itemKey"))!.url.searchParams.get("itemKey"), "ITEM0001,ITEM0002");

    const [first, second, third] = data.files;
    assert.deepEqual({ ...first, passages: undefined }, {
      key: "PDF00001", parentItem: "ITEM0001", title: "Carbon in Soils", creators: ["Ada Field"], year: "2021", contentType: "application/pdf",
      matchCount: 2, passages: undefined, link: "zotero://open-pdf/library/items/PDF00001",
    });
    assert.equal(first.passages.length, 1, "two matches close together share a passage");
    assert.match(first.passages[0].text, /Soil carbon was measured at each site\..*The carbon stock in peat soils is large\./);
    const inner = first.passages[0].text.replace(/^…|…$/g, "");
    assert.equal(pdfText.slice(first.passages[0].offset, first.passages[0].offset + inner.length), inner);

    assert.deepEqual([second.key, second.title, second.creators, second.year, second.matchCount], ["PDF00002", "A Book of Peat", ["Peat Society"], "1998", 1]);
    assert.equal(second.note, "Zotero has indexed only the first 10 of this file's 340 pages.");
    assert.deepEqual([third.key, third.parentItem, third.title, third.creators, third.matchCount, third.passages], ["PDF00003", undefined, "carbon notes.pdf", undefined, 0, []]);
    assert.equal(third.note, "Zotero matched this file by its name or details; it has no indexed text.");
  });
});

test("phrases go to Zotero in quotes, a collection is searched by its key, and a group gives its own links", async () => {
  const routes: Route[] = [
    { match: isSearch("/groups/222/collections/COLL0001/items"), reply: [pdf], headers: { "Total-Results": "1" } },
    { match: isSearch("/groups/222/items"), reply: [pdf], headers: { "Total-Results": "1" } },
    { match: isLookup("/groups/222/items"), reply: byKey },
    ...fullTextRoutes("/groups/222"),
  ];
  await withServer(routes, async ({ client, calls }) => {
    const { data } = await search(client, { query: '"carbon stock" peat-soils measured', collectionKey: "COLL0001", library: "222", passagesPerFile: 1, limit: 5 });
    assert.deepEqual(data.terms, ['"carbon stock"', '"peat soils"', "measured"]);
    assert.equal(calls[0].url.searchParams.get("q"), '"carbon stock" "peat soils" measured');
    assert.equal(calls[0].url.searchParams.get("limit"), "5");
    assert.deepEqual(calls.slice(1, 4).map(c => `${c.url.pathname} ${c.url.searchParams.get("q")}`), ['/groups/222/items "carbon stock"', '/groups/222/items "peat soils"', "/groups/222/items measured"], "each term is counted over the library");
    assert.deepEqual([data.total, data.files.length, data.files[0].matchCount, data.files[0].link, data.files[0].note], [1, 1, 3, "zotero://open-pdf/groups/222/items/PDF00001", undefined]);
  });
});

test("when the words are not in the text as written, the file is still listed and says so", async () => {
  const routes: Route[] = [
    { match: isSearch("/users/111/items"), reply: [snapshot, pdf], headers: { "Total-Results": "2" } },
    { match: isLookup("/users/111/items"), reply: byKey },
    ...fullTextRoutes("/users/111"),
  ];
  await withServer(routes, async ({ client }) => {
    const { data } = await search(client, { query: "peat bogland" });
    const [page, file] = data.files;
    assert.deepEqual([page.key, page.matchCount, page.passages.length], ["SNAP0001", 1, 1]);
    assert.equal(page.note, "Not every term was found in the text as written; the passages show those that were.");
    assert.equal(file.note, "Not every term was found in the text as written; the passages show those that were.");

    const none = (await search(client, { query: "bogland" })).data.files[0];
    assert.deepEqual([none.matchCount, none.passages], [0, []]);
    assert.match(none.note!, /^Zotero's index matched this file, but the words were not found in its text as written/);
  });
});

test("kept to chosen items, their files are read and only those with every term are given", async () => {
  const routes: Route[] = [
    { match: isLookup("/users/111/items"), reply: byKey },
    { match: on("GET", "/users/111/items/ITEM0001/children"), reply: [note, pdf, snapshot] },
    { match: on("GET", "/users/111/items/ITEM0002/children"), reply: [bookPdf] },
    ...fullTextRoutes("/users/111"),
  ];
  await withServer(routes, async ({ client, calls }) => {
    const { result, data } = await search(client, { query: "carbon peat", itemKeys: ["ITEM0001", "PDF00002", " ITEM0002 ", "GONE0009", "NOTE0001"] });
    assert.ok(!result.isError);
    assert.deepEqual(data.files.map(f => [f.key, f.title, f.matchCount]), [["PDF00001", "Carbon in Soils", 3], ["PDF00002", "A Book of Peat", 2]], "the web page has only one of the two words; the book's file is counted once");
    assert.deepEqual([data.ok, data.total, data.missing, data.message], [true, 2, ["GONE0009"], "Not in the library, and left out: GONE0009."]);
    assert.ok(calls.every(c => !c.url.searchParams.has("q")), "Zotero's search is not asked");
    assert.deepEqual(calls.filter(c => c.url.pathname.endsWith("/fulltext")).map(c => c.url.pathname.split("/")[4]).sort(), ["PDF00001", "PDF00002", "SNAP0001"]);

    const second = (await search(client, { query: "carbon peat", itemKeys: ["ITEM0001", "ITEM0002"], limit: 1, start: 1 })).data;
    assert.deepEqual([second.files.map(f => f.key), second.total, second.nextStart], [["PDF00002"], 2, undefined]);
    const first = (await search(client, { query: "carbon peat", itemKeys: ["ITEM0001", "ITEM0002"], limit: 1 })).data;
    assert.deepEqual([first.files.map(f => f.key), first.nextStart, first.message], [["PDF00001"], 1, "There are more files: ask again with start 1."]);

    const nothing = (await search(client, { query: "bogland", itemKeys: ["ITEM0001"] })).data;
    assert.deepEqual([nothing.ok, nothing.total, nothing.files, nothing.message], [true, 0, [], "None of these items' files has every term in its indexed text."]);

    const gone = await search(client, { query: "carbon", itemKeys: ["GONE0009"] });
    assert.equal(gone.result.isError, true);
    assert.deepEqual([gone.data.ok, gone.data.missing, gone.data.message], [false, ["GONE0009"], "None of these items is in the library. Check the keys."]);
  });
});

test("nothing found says what full-text search can and cannot find, and more files say where to go on", async () => {
  const many = Array.from({ length: 10 }, () => pdf);
  const routes: Route[] = [
    { match: (c: Call) => isSearch("/users/111/items")(c) && c.url.searchParams.get("q") === "nowhere", reply: [], headers: { "Total-Results": "0" } },
    { match: isSearch("/users/111/items"), reply: many, headers: { "Total-Results": "37" } },
    { match: isLookup("/users/111/items"), reply: byKey },
    ...fullTextRoutes("/users/111"),
  ];
  await withServer(routes, async ({ client, calls }) => {
    const empty = (await search(client, { query: "nowhere" })).data;
    assert.deepEqual([empty.ok, empty.total, empty.files], [true, 0, []]);
    assert.equal(empty.message, "No file's indexed text has this term. Only files Zotero has indexed and synced can be found. Use whole words: the start of a word is matched only sometimes.");
    assert.equal(calls.length, 1, "with no files, nothing more is asked");

    const page = (await search(client, { query: "carbon", start: 20 })).data;
    assert.deepEqual([page.total, page.files.length, page.nextStart, page.message], [37, 10, 30, "There are more files: ask again with start 30."]);
    assert.equal(calls.at(-12)!.url.searchParams.get("start"), "20");
  });
});

test("a term in too many files for Zotero's index is named, since files may then be missing", async () => {
  const totalFor = (q: string, total: string, scope = "/users/111/items"): Route =>
    ({ match: (c: Call) => on("GET", scope)(c) && c.url.searchParams.get("q") === q, reply: [pdf], headers: { "Total-Results": total } });
  const routes: Route[] = [
    totalFor("carbon", "302"), totalFor("peat", "41"), totalFor("carbon peat", "17"), totalFor('"carbon stock"', "9"), totalFor("carbon stock", "140"), totalFor("stock", "300"),
    totalFor("peat", "12", "/users/111/collections/COLL0001/items"), totalFor("carbon", "25", "/users/111/collections/COLL0001/items"),
    { match: isLookup("/users/111/items"), reply: byKey },
    ...fullTextRoutes("/users/111"),
  ];
  const requests = (calls: Call[]) => calls.filter(c => c.url.searchParams.has("q")).map(c => `${c.url.pathname.includes("/collections/") ? "collection " : ""}${c.url.searchParams.get("q")} ${c.url.searchParams.get("limit")}`);
  await withServer(routes, async ({ client, calls }) => {
    const common = (await search(client, { query: "carbon" })).data;
    assert.deepEqual([common.total, common.mayBeIncomplete], [302, true]);
    assert.equal(common.message, "Files may be missing from this answer: Zotero's index names at most 300 files for a term, and carbon is in at least that many. " +
      "A rarer word or a phrase in its place avoids this. To be sure of particular items, give them as itemKeys: their files are then read and searched directly. There are more files: ask again with start 1.");
    assert.deepEqual(requests(calls), ["carbon 10"], "one term over the library is judged by its own count");

    calls.length = 0;
    const two = (await search(client, { query: "carbon peat" })).data;
    assert.deepEqual([two.total, two.mayBeIncomplete], [17, true], "few files have both, but the list for one of the terms was cut short");
    assert.match(two.message!, /and carbon is in at least that many\./);
    assert.deepEqual(requests(calls), ["carbon peat 10", "carbon 1", "peat 1"], "each term is counted on its own");

    const both = (await search(client, { query: "carbon stock" })).data;
    assert.match(both.message!, /and carbon, stock are each in at least that many\./);
    const phrase = (await search(client, { query: '"carbon stock"' })).data;
    assert.deepEqual([phrase.total, phrase.mayBeIncomplete], [9, undefined], "a phrase is one term, with its own count");

    calls.length = 0;
    const rare = (await search(client, { query: "peat", collectionKey: "COLL0001" })).data;
    assert.deepEqual([rare.total, rare.mayBeIncomplete], [12, undefined]);
    assert.deepEqual(requests(calls), ["collection peat 10", "peat 1"], "a collection is cut from the library's list, so the term is counted over the library");
    const inCollection = (await search(client, { query: "carbon", collectionKey: "COLL0001" })).data;
    assert.deepEqual([inCollection.total, inCollection.mayBeIncomplete], [25, true]);
  });
});

test("an answer stops before its passages grow too long, and says where the next file is", async () => {
  // Each file has ten matches far apart, so ten passages of about 300 characters
  const long = Array.from({ length: 10 }, () => `needle ${filler(90)}`).join(" ");
  const files = Array.from({ length: 25 }, (_, i) => record(`BIG${String(i).padStart(5, "0")}`, { itemType: "attachment", title: `File ${i}`, contentType: "application/pdf" }));
  const routes: Route[] = [
    { match: isSearch("/users/111/items"), reply: files, headers: { "Total-Results": "25" } },
    { match: (c: Call) => c.url.pathname.endsWith("/fulltext"), reply: { content: long, indexedPages: 3, totalPages: 3 } },
  ];
  await withServer(routes, async ({ client }) => {
    const { data } = await search(client, { query: "needle", limit: 25, passagesPerFile: 10 });
    const size = data.files.reduce((n, f: FileHit) => n + f.passages.reduce((m, p) => m + p.text.length, 0), 0);
    assert.ok(size <= 50_000, `${size} characters of passages`);
    assert.ok(data.files.length < 25 && data.files.length > 10);
    assert.deepEqual([data.total, data.nextStart, data.files[0].passages.length], [25, data.files.length, 10]);
    assert.equal(data.message, `There are more files: ask again with start ${data.files.length}.`);
  });
});

test("a search with nothing to look for, or with two scopes, is refused before Zotero is asked", async () => {
  await withServer([], async ({ client, calls }) => {
    const blank = await search(client, { query: '"" -- ...' });
    assert.equal(blank.result.isError, true);
    assert.deepEqual([blank.data.ok, blank.data.message], [false, "Give at least one word to look for."]);
    const both = await search(client, { query: "carbon", itemKeys: ["ITEM0001"], collectionKey: "COLL0001" });
    assert.equal(both.result.isError, true);
    assert.equal(both.data.message, "Give itemKeys or collectionKey, not both.");
    assert.equal((await client.callTool({ name: "zotero_search_fulltext", arguments: { query: "carbon", limit: 26 } })).isError, true, "more than 25 files a call is refused");
    assert.equal(calls.length, 0);
  });
});

test("a file's text can be read whole, or a part of it from a passage's place", async () => {
  await withServer(fullTextRoutes("/users/111"), async ({ client }) => {
    const read = async (args: Record<string, unknown>) => jsonOf<FullText>(await client.callTool({ name: "zotero_get_fulltext", arguments: args }));
    const whole = await read({ itemKey: "PDF00001" });
    assert.deepEqual(whole, { content: pdfText, indexedPages: 12, totalPages: 12 }, "as before, when no part is asked for");

    const at = pdfText.indexOf("Soil carbon");
    const part = await read({ itemKey: "PDF00001", offset: at, maxChars: 200 });
    assert.deepEqual(part, { content: pdfText.slice(at, at + 200), indexedPages: 12, totalPages: 12, offset: at, length: pdfText.length, nextOffset: at + 200 });
    const rest = await read({ itemKey: "PDF00001", offset: pdfText.length - 250 });
    assert.deepEqual([rest.content, rest.offset, rest.nextOffset], [pdfText.slice(-250), pdfText.length - 250, undefined], "the last part has no next");
    const past = await read({ itemKey: "PDF00001", offset: 999_999 });
    assert.deepEqual([past.content, past.offset, past.length], ["", pdfText.length, pdfText.length]);
    const page = await read({ itemKey: "SNAP0001", maxChars: 200 });
    assert.deepEqual(page, { content: "A page about peat only.", indexedChars: 23, totalChars: 23, offset: 0, length: 23 });
    assert.deepEqual(await read({ itemKey: "PDF00003" }), { content: "" }, "a file that is not indexed has no text");
  });
});
