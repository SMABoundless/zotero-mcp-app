// Adding several items in one call: what is saved, what is left out and why,
// and how the call is undone. Through the real server, with Zotero and the
// lookup services replaced by stand-ins.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import type { Change } from "../changes.js";
import { addItems } from "../server.js";
import { fakeLibrary, type FakeLibrary, type StartCollection } from "./helpers/fake-library.js";
import { jsonOf, startHarness, type Call, type Harness, type Route } from "./helpers/harness.js";

interface Line { entry: number; status: string; key?: string; title?: string; doi?: string; source?: string; existing?: string[]; ignored?: string[]; left_out?: string[]; message?: string; creators?: string[]; year?: string }
interface Answer { ok: boolean; message: string; error?: string; added: number; results: Line[]; changeId?: string; preview?: boolean; reversed?: string[]; isError: boolean }
type Add = (args: Record<string, unknown>) => Promise<Answer>;

const TEMPLATE = { itemType: "", title: "", creators: [], abstractNote: "", publicationTitle: "", volume: "", pages: "", date: "", DOI: "", ISBN: "", url: "", extra: "", tags: [], collections: [] };
const WORKS: Record<string, { title: string; year: number }> = {
  "10.1000/one": { title: "Kelp forests", year: 2020 },
  "10.1000/two": { title: "Sea urchins", year: 2021 },
  "10.1000/three": { title: "Kelp forests", year: 2020 },
};
const doiOf = (c: Call): string => decodeURIComponent(c.url.pathname.slice(1));
/** The DOI system: the works above, a failure for 10.1000/down, and nothing for any other */
const LOOKUPS: Route[] = [
  { match: c => c.url.hostname === "doi.org" && doiOf(c) === "10.1000/down", reply: "Bad gateway", status: 502 },
  { match: c => c.url.hostname === "doi.org" && !WORKS[doiOf(c)], reply: "Not found", status: 404 },
  { match: c => c.url.hostname === "doi.org", reply: (c: Call) => {
    const w = WORKS[doiOf(c)];
    return { type: "journal-article", title: w.title, DOI: doiOf(c), publisher: "Sample Press", abstract: "What was found.", issued: { "date-parts": [[w.year]] }, author: [{ given: "Ada", family: "Example" }] };
  } },
];

async function run(lib: FakeLibrary, body: (add: Add, h: Harness) => Promise<void>, before: Route[] = []): Promise<void> {
  const h = await startHarness([...before, ...LOOKUPS, ...lib.routes]);
  try {
    await body(async (args) => {
      const result = await h.client.callTool({ name: "zotero_add_items", arguments: args });
      return { ...jsonOf<Omit<Answer, "isError">>(result), isError: result.isError === true };
    }, h);
    assert.deepEqual(h.unmatched.map(c => `${c.method} ${c.url}`), [], "requests with no canned reply");
  } finally {
    await h.close();
  }
}

const library = (start: Parameters<typeof fakeLibrary>[0] = [], collections: StartCollection[] = []) => fakeLibrary(start, { template: TEMPLATE, collections });
const posts = (h: Harness) => h.calls.filter(c => c.method === "POST");
const record = (h: Harness): Change[] => (fs.existsSync(h.changeLog) ? fs.readFileSync(h.changeLog, "utf-8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Change) : []);
const statuses = (a: Answer) => a.results.map(r => r.status);

test("works given by identifier and by hand are saved in one request, and undone in one step", async () => {
  const lib = library([], ["COLL0001", "COLL0002"]);
  await run(lib, async (add, h) => {
    const a = await add({
      items: [
        { identifier: "https://doi.org/10.1000/one" },
        { itemType: "book", title: "Tide pools", creators: [{ firstName: "Bo", lastName: "Sample" }], date: "2019", extraFields: { edition: "2nd" }, tags: ["coast", "reading"], collections: ["COLL0002"] },
      ],
      collections: ["COLL0001"], tags: ["reading"],
    });
    assert.deepEqual([a.isError, a.ok, a.added, a.message], [false, true, 2, "Added 2 of 2 entries."]);
    assert.deepEqual(a.results[0], { entry: 1, status: "created", key: "NEW00001", title: "Kelp forests", creators: ["Ada Example"], year: "2020", doi: "10.1000/one", source: "the DOI system", left_out: ["publisher"] });
    assert.deepEqual([a.results[1].key, a.results[1].title], ["NEW00002", "Tide pools"]);

    assert.equal(posts(h).length, 1);
    const sent = posts(h)[0].body as Record<string, unknown>[];
    assert.deepEqual([sent[0].tags, sent[0].collections, sent[0].abstractNote], [[{ tag: "reading" }], ["COLL0001"], "What was found."]);
    assert.deepEqual(sent[1], {
      itemType: "book", title: "Tide pools", date: "2019", edition: "2nd", creators: [{ creatorType: "author", firstName: "Bo", lastName: "Sample" }],
      tags: [{ tag: "reading" }, { tag: "coast" }], collections: ["COLL0001", "COLL0002"],
    });
    for (const c of h.calls.filter(c => c.url.hostname !== "api.zotero.org")) assert.equal(c.headers.get("Zotero-API-Key"), null, "the key goes only to Zotero");

    assert.deepEqual(record(h).map(c => [c.id, c.tool, c.summary, c.steps.length]), [[a.changeId, "zotero_add_items", "Added 2 items", 2]]);
    const undo = jsonOf<Answer>(await h.client.callTool({ name: "zotero_undo", arguments: {} }));
    assert.equal(undo.reversed?.length, 2);
    assert.ok(lib.item("NEW00001").data.deleted && lib.item("NEW00002").data.deleted, "both are in the trash");
  });
});

test("a work in the library or repeated in the list is left out, unless its entry says otherwise", async () => {
  const lib = library([{ key: "OLD00001", data: { itemType: "journalArticle", title: "Sea urchins", DOI: "10.1000/TWO", date: "2021" } }]);
  const items = [
    { identifier: "10.1000/one" },
    { identifier: "10.1000/two" },
    { identifier: "doi:10.1000/ONE" },
    { itemType: "journalArticle", title: "Kelp Forests", date: "2020" },
    { itemType: "journalArticle", title: "Another title", DOI: "https://doi.org/10.1000/two" },
    { identifier: "10.1000/three" },
  ];
  // The DOI system ignores capitals
  const capitals: Route = { match: c => c.url.hostname === "doi.org" && doiOf(c) === "10.1000/ONE", reply: { type: "journal-article", title: "Kelp forests", DOI: "10.1000/one", issued: { "date-parts": [[2020]] } } };
  await run(lib, async (add, h) => {
    const a = await add({ items });
    assert.deepEqual(statuses(a), ["created", "duplicate", "duplicate", "duplicate", "duplicate", "created"], "two DOIs are two works, whatever their titles");
    assert.deepEqual([a.isError, a.ok, a.added], [false, true, 2]);
    assert.deepEqual([a.results[1].existing, a.results[4].existing], [["OLD00001"], ["OLD00001"]]);
    assert.equal(a.results[2].message, "The same work as entry 1, so it was not added twice.");
    assert.equal(a.message, "Added 2 of 6 entries. 4 are already in the library or repeated in the list. Set allowDuplicate on an entry to add it anyway.");
    assert.equal((posts(h)[0].body as unknown[]).length, 2);

    const again = await add({ items: [{ identifier: "10.1000/one" }, { identifier: "10.1000/two", allowDuplicate: true }] });
    assert.deepEqual(statuses(again), ["duplicate", "created"]);
    assert.equal(record(h).at(-1)!.summary, "Added “Sea urchins”");
    const none = await add({ items: [{ identifier: "10.1000/one" }] });
    assert.deepEqual([none.isError, none.ok, none.added, posts(h).length], [false, true, 0, 2], "already there is an answer, and nothing is sent");
  }, [capitals]);
});

test("an entry that cannot be added says why and does not stop the others", async () => {
  await run(library(), async (add, h) => {
    const a = await add({ items: [
      { identifier: "kelp forests" }, { identifier: "10.5555/nothing" }, { identifier: "10.1000/down" }, { title: "No type" },
      { identifier: "10.1000/two", title: "A title beside it", itemType: "book", tags: ["kept"] },
    ] });
    assert.deepEqual(statuses(a), ["invalid", "not_found", "failed", "invalid", "created"]);
    assert.deepEqual([a.isError, a.ok, a.added], [false, false, 1]);
    assert.equal(a.message, "Added 1 of 5 entries. 4 could not be added: each one's message says why.");
    assert.match(a.results[0].message!, /is not a DOI, an ISBN or a PubMed ID/);
    assert.match(a.results[1].message!, /No record for DOI 10\.5555\/nothing was found in the DOI system/);
    assert.match(a.results[2].message!, /The DOI service answered 502/);
    assert.match(a.results[3].message!, /Give an identifier .* or an itemType/);
    assert.deepEqual([a.results[4].title, a.results[4].ignored], ["Sea urchins", ["itemType", "title"]], "what was not used is said");
    const all = await add({ items: [{ identifier: "kelp forests" }] });
    assert.deepEqual([all.isError, all.added, posts(h).length], [true, 0, 1]);
  });
});

test("an item Zotero turns down is reported by its place, and only what was saved is recorded", async () => {
  const lib = library();
  const picky: Route = { match: c => c.method === "POST" && c.url.pathname === "/users/111/items", reply: (c: Call) => {
    const [first, , third] = c.body as Record<string, unknown>[];
    return { successful: { 0: { key: "MADE0001", version: 2, data: first }, 2: { key: "MADE0003", version: 2, data: third } }, unchanged: {}, failed: { 1: { code: 400, message: "'nonsense' is not a valid field" } } };
  } };
  await run(lib, async (add, h) => {
    const a = await add({ items: [{ itemType: "book", title: "A" }, { identifier: "none" }, { itemType: "book", title: "B", extraFields: { nonsense: 1 } }, { itemType: "book", title: "C" }] });
    assert.deepEqual(a.results.map(r => [r.entry, r.status, r.key]), [[1, "created", "MADE0001"], [2, "invalid", undefined], [3, "refused", undefined], [4, "created", "MADE0003"]]);
    assert.equal(a.results[2].message, "'nonsense' is not a valid field");
    assert.deepEqual(record(h)[0].steps.map(s => s.itemKey), ["MADE0001", "MADE0003"]);
  }, [picky]);
});

test("a preview looks everything up and saves nothing", async () => {
  await run(library(), async (add, h) => {
    const a = await add({ items: [{ identifier: "10.1000/one" }, { identifier: "10.1000/one" }], preview: true });
    assert.deepEqual([statuses(a), a.preview, a.added, a.message], [["preview", "duplicate"], true, 0,
      "1 of 2 entries would be added. Nothing has been saved yet. 1 is already in the library or repeated in the list. Set allowDuplicate on an entry to add it anyway."]);
    assert.deepEqual([posts(h).length, record(h).length, a.changeId], [0, 0, undefined]);
  });
});

test("when the library cannot be checked for a work, it is not added", async () => {
  const down: Route = { match: c => c.url.pathname === "/users/111/items/top", reply: "Internal error", status: 500 };
  await run(library(), async (add, h) => {
    const a = await add({ items: [{ identifier: "10.1000/one" }] });
    assert.deepEqual([statuses(a), a.isError, posts(h).length], [["failed"], true, 0]);
    assert.match(a.results[0].message!, /Zotero API 500/);
  }, [down]);
});

test("when Zotero's answer to the save is lost, the reply says so, and the same call again adds nothing twice", async () => {
  const lib = library();
  await run(lib, async (add, h) => {
    const answering = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const res = await answering(input, init);
      if (init?.method === "POST") throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
      return res;
    }) as typeof fetch;
    const items = [{ identifier: "10.1000/one" }, { itemType: "book", title: "Tide pools" }, { identifier: "nothing" }];
    const lost = await add({ items });
    globalThis.fetch = answering;
    assert.deepEqual([lost.isError, lost.ok, lost.added, statuses(lost)], [true, false, 0, ["unconfirmed", "unconfirmed", "invalid"]]);
    assert.match(lost.message, /^The connection to Zotero failed \(ECONNRESET\) before the change was confirmed\. Added 0 of 3 entries\. .*2 may or may not have been saved\. .*Call again with the same list/);
    assert.equal(record(h).length, 0);

    const again = await add({ items });
    assert.deepEqual([again.added, statuses(again), posts(h).length], [0, ["duplicate", "duplicate", "invalid"], 1]);
  });
});

test("a request that never reached Zotero is an error, not a guess", async () => {
  const refused: Route = { match: c => c.method === "POST", reply: "Forbidden", status: 403 };
  await run(library(), async (add) => {
    const a = await add({ items: [{ itemType: "book", title: "A" }] });
    assert.equal(a.isError, true);
    assert.match(a.error!, /Zotero API 403/);
  }, [refused]);
});

test("a call takes from 1 to 50 entries", async () => {
  await run(library(), async (_add, h) => {
    const entries = (n: number) => Array.from({ length: n }, (_, i) => ({ itemType: "book", title: `Book ${i + 1}` }));
    for (const n of [0, 51]) {
      const result = await h.client.callTool({ name: "zotero_add_items", arguments: { items: entries(n) } }).catch(() => ({ isError: true }));
      assert.equal(result.isError, true, `${n} entries`);
    }
    assert.equal(h.calls.length, 0);
    const fifty = jsonOf<Answer>(await h.client.callTool({ name: "zotero_add_items", arguments: { items: entries(50) } }));
    assert.deepEqual([fifty.added, posts(h).length, fifty.results.map(r => r.entry)], [50, 1, Array.from({ length: 50 }, (_, i) => i + 1)]);
  });
});

test("entries not reached in time are named, and what is ready is saved", async () => {
  await run(library(), async (_add, h) => {
    const none = await addItems(undefined, { items: [{ itemType: "book", title: "A" }, { itemType: "book", title: "B" }] }, 0);
    assert.deepEqual([none.ok, none.added, none.results, none.message], [false, 0, [{ entry: 1, status: "not_reached" }, { entry: 2, status: "not_reached" }],
      "Added 0 of 2 entries. 2 were not reached in the time a call has: call again with those."]);
    assert.equal(h.calls.length, 0);
  });
});

test("each lookup service is asked about one work at a time, and different services at the same time", async () => {
  const open = new Map<string, number>();
  let mostOfOne = 0;
  let mostInAll = 0;
  const pubmed: Route = { match: c => c.url.hostname === "pmc.ncbi.nlm.nih.gov", reply: (c: Call) => ({ type: "article-journal", title: `Work ${c.url.searchParams.get("id")}`, abstract: "Said." }) };
  await run(library(), async (add) => {
    const answering = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const host = new URL(input).hostname;
      if (host === "api.zotero.org") return answering(input, init);
      open.set(host, (open.get(host) ?? 0) + 1);
      mostOfOne = Math.max(mostOfOne, open.get(host)!);
      mostInAll = Math.max(mostInAll, [...open.values()].reduce((a, b) => a + b, 0));
      await new Promise(done => setTimeout(done, 10));
      open.set(host, open.get(host)! - 1);
      return answering(input, init);
    }) as typeof fetch;
    const a = await add({ items: ["PMID 11", "10.1000/one", "PMID 12", "10.1000/down", "10.1000/two", "PMID 13"].map(identifier => ({ identifier })) });
    globalThis.fetch = answering;
    assert.deepEqual(a.results.map(r => r.title ?? r.status), ["Work 11", "Kelp forests", "Work 12", "failed", "Sea urchins", "Work 13"], "one that fails does not hold up those behind it");
    assert.deepEqual([mostOfOne, mostInAll], [1, 2]);
  }, [pubmed]);
});

test("a lookup service that is too busy is asked again, and one that stays busy is reported", async () => {
  let refusals = 0;
  let asked = 0;
  const busy: Route = { match: c => c.url.hostname === "doi.org" && ++asked > 0 && refusals-- > 0, reply: "Too many requests", status: 429, headers: { "Retry-After": "0" } };
  await run(library(), async (add) => {
    refusals = 2;
    const a = await add({ items: [{ identifier: "10.1000/one" }] });
    assert.deepEqual([statuses(a), asked], [["created"], 3]);
    [refusals, asked] = [99, 0];
    const b = await add({ items: [{ identifier: "10.1000/two" }] });
    assert.deepEqual([statuses(b), asked, b.isError], [["failed"], 3, true]);
    assert.equal(b.results[0].message, "doi.org is refusing requests because it has had too many. Try again in a minute.");
  }, [busy]);
});
