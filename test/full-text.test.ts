// Where "Full text" links go: LibKey by default, LibKey for one library, a
// library's own link resolver or proxy, or nowhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bareDoi, describeFullTextConfig, fullTextLink, fullTextUrl, readFullTextConfig, type FullTextRef } from "../full-text.js";
import { pmidFromExtra } from "../full-text.js";
import { simplifyItem } from "../server.js";

const REF: FullTextRef = {
  doi: "https://doi.org/10.7717/peerj.4375",
  pmid: "https://pubmed.ncbi.nlm.nih.gov/29456894",
  title: "The state of OA: a large-scale analysis",
  journal: "PeerJ",
  year: 2018,
  author: "Heather Piwowar",
  volume: "6",
  issue: null,
  firstPage: "e4375",
  type: "journalArticle",
};

const SETTINGS = ["FULL_TEXT_LINKS", "LIBKEY_LIBRARY_ID", "LINK_RESOLVER_URL", "FULL_TEXT_LINK_NAME"];

/** Runs with the given settings in the environment, then puts back what was there. */
async function withSettings(settings: Record<string, string>, run: () => Promise<void>): Promise<void> {
  const before = SETTINGS.map(key => [key, process.env[key]] as const);
  for (const key of SETTINGS) delete process.env[key];
  Object.assign(process.env, settings);
  try {
    await run();
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("bareDoi accepts a DOI in any usual form and refuses anything else", () => {
  assert.equal(bareDoi("https://doi.org/10.7717/peerj.4375"), "10.7717/peerj.4375");
  assert.equal(bareDoi("10.7717/peerj.4375"), "10.7717/peerj.4375");
  assert.equal(bareDoi("doi:10.7717/peerj.4375"), "10.7717/peerj.4375");
  for (const not of [null, undefined, "", "W2741809807", "https://example.org/not-a-doi"]) assert.equal(bareDoi(not), null);
});

test("with no settings, links go to LibKey with no library named", () => {
  const config = readFullTextConfig({});
  assert.equal(config.mode, "libkey");
  assert.deepEqual(config.warnings, []);
  assert.deepEqual(fullTextLink(REF, config), { url: "https://libkey.io/10.7717/peerj.4375", via: "LibKey" });
  assert.equal(fullTextLink({ ...REF, doi: null }, config), null, "LibKey needs a DOI");
  assert.match(describeFullTextConfig(config), /each reader chooses/);
});

test("a LibKey library number pins the links to that library", () => {
  const config = readFullTextConfig({ LIBKEY_LIBRARY_ID: " 603 " });
  assert.equal(fullTextUrl(REF, config), "https://libkey.io/libraries/603/10.7717/peerj.4375");
  assert.match(describeFullTextConfig(config), /library 603/);

  const wrong = readFullTextConfig({ LIBKEY_LIBRARY_ID: "northwestern" });
  assert.equal(fullTextUrl(REF, wrong), "https://libkey.io/10.7717/peerj.4375", "an unusable number falls back to the general link");
  assert.match(wrong.warnings[0], /not a library number/);
});

test("off removes the link, whatever else is set", () => {
  const config = readFullTextConfig({ FULL_TEXT_LINKS: "OFF", LIBKEY_LIBRARY_ID: "603", LINK_RESOLVER_URL: "https://resolver.example.edu/openurl" });
  assert.equal(config.mode, "off");
  assert.equal(fullTextLink(REF, config), null);
  assert.equal(describeFullTextConfig(config), "Full-text links: off");
});

test("a resolver address with no placeholders gets an OpenURL request added", () => {
  const config = readFullTextConfig({ LINK_RESOLVER_URL: "https://resolver.example.edu/openurl", FULL_TEXT_LINK_NAME: "Example University Library" });
  assert.equal(config.mode, "resolver", "setting a resolver is enough to use it");
  const link = fullTextLink(REF, config);
  assert.equal(link?.via, "Example University Library");
  const url = new URL(link!.url);
  assert.equal(url.origin + url.pathname, "https://resolver.example.edu/openurl");
  assert.equal(url.searchParams.get("url_ver"), "Z39.88-2004");
  assert.equal(url.searchParams.get("rft_val_fmt"), "info:ofi/fmt:kev:mtx:journal");
  assert.equal(url.searchParams.get("rft.genre"), "article");
  assert.deepEqual(url.searchParams.getAll("rft_id"), ["info:doi/10.7717/peerj.4375", "info:pmid/29456894"]);
  assert.equal(url.searchParams.get("rft.atitle"), "The state of OA: a large-scale analysis");
  assert.equal(url.searchParams.get("rft.jtitle"), "PeerJ");
  assert.equal(url.searchParams.get("rft.date"), "2018");
  assert.equal(url.searchParams.get("rft.volume"), "6");
  assert.equal(url.searchParams.get("rft.spage"), "e4375");
  assert.equal(url.searchParams.get("rft.aulast"), "Piwowar");
  assert.equal(url.searchParams.has("rft.issue"), false, "what is not known is left out");

  // Unlike LibKey, a resolver can look a work up by its title
  const byTitle = new URL(fullTextUrl({ title: "A report with no DOI", year: 2020 }, config)!);
  assert.equal(byTitle.searchParams.get("rft.atitle"), "A report with no DOI");
  assert.equal(byTitle.searchParams.has("rft_id"), false);
  assert.equal(fullTextUrl({ year: 2020 }, config), null, "nothing to identify the work by");

  const book = new URL(fullTextUrl({ ...REF, type: "bookSection", journal: "A Handbook" }, config)!);
  assert.equal(book.searchParams.get("rft_val_fmt"), "info:ofi/fmt:kev:mtx:book");
  assert.equal(book.searchParams.get("rft.genre"), "bookitem");
  assert.equal(book.searchParams.get("rft.btitle"), "A Handbook");
});

test("an OpenURL base that already has a query keeps it", () => {
  const withQuery = readFullTextConfig({ LINK_RESOLVER_URL: "https://example.primo.exlibrisgroup.com/openurl/01EX/01EX:VIEW?vid=01EX:VIEW" });
  const url = fullTextUrl(REF, withQuery)!;
  assert.ok(url.startsWith("https://example.primo.exlibrisgroup.com/openurl/01EX/01EX:VIEW?vid=01EX:VIEW&url_ver=Z39.88-2004&"));
  const trailing = readFullTextConfig({ LINK_RESOLVER_URL: "https://resolver.example.edu/sfx?" });
  assert.ok(fullTextUrl(REF, trailing)!.startsWith("https://resolver.example.edu/sfx?url_ver="));
});

test("a template is filled in, and gives no link when the work lacks what it asks for", () => {
  const proxy = readFullTextConfig({ LINK_RESOLVER_URL: "https://ezproxy.example.edu/login?url=https://doi.org/{doi}" });
  assert.equal(proxy.template, true);
  assert.equal(fullTextUrl(REF, proxy), "https://ezproxy.example.edu/login?url=https://doi.org/10.7717/peerj.4375");
  assert.equal(fullTextUrl({ ...REF, doi: null }, proxy), null);
  assert.equal(fullTextLink(REF, proxy)?.via, "library link resolver");

  const encoded = readFullTextConfig({ LINK_RESOLVER_URL: "https://example.edu/go?u={doi_url}&pmid={pmid}&t={title}&y={year}" });
  assert.equal(
    fullTextUrl(REF, encoded),
    "https://example.edu/go?u=https%3A%2F%2Fdoi.org%2F10.7717%2Fpeerj.4375&pmid=29456894&t=The%20state%20of%20OA%3A%20a%20large-scale%20analysis&y=2018"
  );

  // Characters that would break out of the address are encoded
  const odd = fullTextUrl({ doi: '10.1234/a"<c>&d=e#f' }, proxy);
  assert.equal(odd, "https://ezproxy.example.edu/login?url=https://doi.org/10.1234/a%22%3Cc%3E%26d%3De%23f");
});

test("a resolver setting that cannot be used is ignored with a warning, and LibKey is used", () => {
  for (const [value, reason] of [
    ["javascript:alert(1)//{doi}", /not an http or https address/],
    ["resolver.example.edu/openurl", /not an http or https address/],
    ["https://resolver.example.edu/openurl FULL_TEXT_LINK_NAME=Example", /space, quote or angle bracket/],
    ["https://example.edu/?id={isbn}", /\{isbn\}/],
  ] as const) {
    const config = readFullTextConfig({ LINK_RESOLVER_URL: value });
    assert.equal(config.mode, "libkey", value);
    assert.match(config.warnings[0], reason);
    assert.equal(fullTextUrl(REF, config), "https://libkey.io/10.7717/peerj.4375");
  }

  const noAddress = readFullTextConfig({ FULL_TEXT_LINKS: "resolver" });
  assert.equal(noAddress.mode, "libkey");
  assert.match(noAddress.warnings[0], /LINK_RESOLVER_URL is not set/);

  const misspelt = readFullTextConfig({ FULL_TEXT_LINKS: "none" });
  assert.equal(misspelt.mode, "libkey");
  assert.match(misspelt.warnings[0], /should be libkey, resolver or off/);
});

test("libkey can be asked for by name while a resolver address is set", () => {
  const config = readFullTextConfig({ FULL_TEXT_LINKS: "libkey", LINK_RESOLVER_URL: "https://resolver.example.edu/openurl" });
  assert.equal(fullTextUrl(REF, config), "https://libkey.io/10.7717/peerj.4375");
  assert.equal(config.name, "LibKey");
});

const ARTICLE = {
  key: "ITEM0001", version: 1,
  data: {
    itemType: "journalArticle", title: "The state of OA", DOI: "https://doi.org/10.7717/peerj.4375", publicationTitle: "PeerJ",
    date: "2018-02-13", volume: "6", pages: "e4375-e4380", extra: "PMID: 29456894\nPMCID: PMC5815332",
    creators: [{ creatorType: "author", firstName: "Heather", lastName: "Piwowar" }],
  },
};

test("an item with a DOI gets a LibKey link, pinned to a library when one is set", async () => {
  await withSettings({}, async () => {
    assert.deepEqual(simplifyItem(ARTICLE).full_text, { url: "https://libkey.io/10.7717/peerj.4375", via: "LibKey" });
    // A DOI kept in Extra, as Zotero does for types without a DOI field
    const book = simplifyItem({ key: "B", version: 1, data: { itemType: "book", title: "A Book", extra: "DOI: 10.1000/book.1" } });
    assert.equal(book.full_text?.url, "https://libkey.io/10.1000/book.1");
    assert.equal(simplifyItem({ key: "C", version: 1, data: { itemType: "book", title: "No DOI" } }).full_text, null);
    assert.equal(simplifyItem({ key: "N", version: 1, data: { itemType: "note", note: "<p>10.1000/x</p>" } }).full_text, null);
    assert.equal(simplifyItem({ key: "A", version: 1, data: { itemType: "attachment", title: "PDF", DOI: "10.1000/x" } }).full_text, null);
  });
  await withSettings({ LIBKEY_LIBRARY_ID: "603", FULL_TEXT_LINK_NAME: "Example University Library" }, async () => {
    assert.deepEqual(simplifyItem(ARTICLE).full_text, { url: "https://libkey.io/libraries/603/10.7717/peerj.4375", via: "Example University Library" });
  });
});

test("with a link resolver, an item's details are sent, and one without a DOI can still be looked up", async () => {
  await withSettings({ LINK_RESOLVER_URL: "https://resolver.example.edu/openurl" }, async () => {
    const url = new URL(simplifyItem(ARTICLE).full_text!.url);
    assert.equal(url.searchParams.get("rft.jtitle"), "PeerJ");
    assert.equal(url.searchParams.get("rft.date"), "2018");
    assert.equal(url.searchParams.get("rft.spage"), "e4375");
    assert.equal(url.searchParams.get("rft.aulast"), "Piwowar");
    assert.deepEqual(url.searchParams.getAll("rft_id"), ["info:doi/10.7717/peerj.4375", "info:pmid/29456894"]);
    const book = simplifyItem({ key: "C", version: 1, data: { itemType: "book", title: "No DOI" } });
    assert.equal(new URL(book.full_text!.url).searchParams.get("rft.btitle"), "No DOI");
  });
});

test("links can be turned off", async () => {
  await withSettings({ FULL_TEXT_LINKS: "off" }, async () => {
    assert.equal(simplifyItem(ARTICLE).full_text, null);
  });
});

test("a PubMed ID is read from the Extra field", () => {
  assert.equal(pmidFromExtra("Some note\nPMID: 29456894\nPMCID: PMC5815332"), "29456894");
  assert.equal(pmidFromExtra("PMCID: PMC5815332"), null);
  assert.equal(pmidFromExtra(undefined), null);
});
