import { test } from "node:test";
import assert from "node:assert/strict";
import { cslDate, cslToItem, fitToTemplate, identify, openLibraryToItem, plainText, pubmedAbstract, titleKey } from "../lookup.js";
import { isSameWork } from "../server.js";

test("a DOI is recognised bare, labelled, as a link, and inside a sentence", () => {
  const doi = { kind: "doi", value: "10.1038/nature12373" };
  assert.deepEqual(identify("10.1038/nature12373"), doi);
  assert.deepEqual(identify("doi:10.1038/nature12373"), doi);
  assert.deepEqual(identify(" https://doi.org/10.1038/nature12373 "), doi);
  assert.deepEqual(identify("(see https://dx.doi.org/10.1038/nature12373)."), doi);
  assert.deepEqual(identify("10.1002/(SICI)1097-4571(199205)43:4<284::AID-ASI3>3.0.CO;2-0"), { kind: "doi", value: "10.1002/(SICI)1097-4571(199205)43:4" });
});

test("an ISBN is recognised with or without hyphens, and only when its check digit is right", () => {
  assert.deepEqual(identify("978-0-262-03384-8"), { kind: "isbn", value: "9780262033848" });
  assert.deepEqual(identify("ISBN: 0-306-40615-2"), { kind: "isbn", value: "0306406152" });
  assert.deepEqual(identify("isbn 080442957x"), { kind: "isbn", value: "080442957X" });
  assert.equal(identify("ISBN 9780262033849"), null, "a wrong check digit is not an ISBN");
});

test("a PubMed ID is recognised bare, labelled, or as a PubMed link", () => {
  const pmid = { kind: "pmid", value: "23903748" };
  assert.deepEqual(identify("23903748"), pmid);
  assert.deepEqual(identify("PMID: 23903748"), pmid);
  assert.deepEqual(identify("https://pubmed.ncbi.nlm.nih.gov/23903748/"), pmid);
});

test("anything else is not an identifier", () => {
  for (const text of ["", "   ", "kelp forests", "PMC4221854", "12345678901234567890", "https://example.org/paper"]) {
    assert.equal(identify(text), null, text);
  }
});

test("a journal article from the DOI system becomes a Zotero journal article", () => {
  const item = cslToItem({
    type: "journal-article", title: "Nanometre-scale thermometry in a living cell", "container-title": "Nature",
    "container-title-short": "Nature", volume: "500", issue: "7460", page: "54-58", language: "en",
    issued: { "date-parts": [[2013, 7, 31]] }, ISSN: ["0028-0836", "1476-4687"], publisher: "Springer",
    DOI: "10.1038/NATURE12373", URL: "http://dx.doi.org/10.1038/nature12373",
    author: [{ given: "G.", family: "Kucsko" }, { literal: "The Example Consortium" }, { family: "Solo" }],
    editor: [{ given: "E.", family: "Ditor" }],
    abstract: "<jats:title>Abstract</jats:title><jats:p>Cells are <jats:italic>small</jats:italic> &amp; warm.</jats:p>",
  }, "Crossref");
  assert.equal(item.itemType, "journalArticle");
  assert.deepEqual(item.fields, {
    title: "Nanometre-scale thermometry in a living cell", abstractNote: "Cells are small & warm.", date: "2013-07-31",
    DOI: "10.1038/nature12373", language: "en", volume: "500", issue: "7460", pages: "54-58", publisher: "Springer",
    ISSN: "0028-0836, 1476-4687", journalAbbreviation: "Nature", publicationTitle: "Nature",
  });
  assert.deepEqual(item.creators, [
    { creatorType: "author", firstName: "G.", lastName: "Kucsko" },
    { creatorType: "author", name: "The Example Consortium" },
    { creatorType: "author", name: "Solo" },
    { creatorType: "editor", firstName: "E.", lastName: "Ditor" },
  ]);
});

test("other kinds of work get the matching Zotero type and the right field for what they are part of", () => {
  const chapter = cslToItem({ type: "book-chapter", title: "A Chapter", "container-title": "A Book", ISBN: ["9780262033848"] }, "Crossref");
  assert.deepEqual([chapter.itemType, chapter.fields.bookTitle, chapter.fields.ISBN], ["bookSection", "A Book", "9780262033848"]);
  const paper = cslToItem({ type: "proceedings-article", title: "A Talk", "container-title": "Proceedings of Examples" }, "Crossref");
  assert.deepEqual([paper.itemType, paper.fields.proceedingsTitle], ["conferencePaper", "Proceedings of Examples"]);
  const software = cslToItem({ type: "software", title: "A Tool", publisher: "Zenodo", URL: "https://zenodo.org/record/1", author: [{ given: "A", family: "Coder" }] }, "DataCite");
  assert.deepEqual([software.itemType, software.fields.company, software.fields.url, software.creators[0].creatorType], ["computerProgram", "Zenodo", "https://zenodo.org/record/1", "programmer"]);
  assert.equal(cslToItem({ type: "something-new", title: "X" }, "Crossref").itemType, "document");
  assert.equal(cslToItem({ type: "something-new", title: "X", "container-title": "J" }, "Crossref").itemType, "journalArticle");
  const pubmed = cslToItem({ type: "article-journal", title: "T", PMID: "1", PMCID: "PMC2", issued: { "date-parts": [[2013]] } }, "PubMed");
  assert.deepEqual([pubmed.fields.extra, pubmed.fields.date], ["PMID: 1\nPMCID: PMC2", "2013"]);
});

test("dates and marked-up text are tidied", () => {
  assert.equal(cslDate({ "date-parts": [[2013, 7]] }), "2013-07");
  assert.equal(cslDate({ raw: "Spring 2001" }), "Spring 2001");
  assert.equal(cslDate(undefined), "");
  assert.equal(plainText(["A <i>title</i>"]), "A title");
  assert.equal(pubmedAbstract('<Abstract><AbstractText Label="METHODS">We did <i>this</i>.</AbstractText><AbstractText Label="RESULTS">It worked.</AbstractText></Abstract>'), "Methods: We did this.\nResults: It worked.");
  assert.equal(pubmedAbstract("<PubmedArticle></PubmedArticle>"), "");
});

test("an Open Library record becomes a Zotero book", () => {
  const item = openLibraryToItem({
    title: "Introduction to Algorithms", authors: [{ name: "Thomas H. Cormen" }, { name: "UNESCO" }, { name: " " }],
    publishers: [{ name: "The MIT Press" }], publish_places: [{ name: "Cambridge, MA, USA" }], publish_date: "2009", number_of_pages: 1292,
  }, "9780262033848");
  assert.deepEqual(item.fields, { title: "Introduction to Algorithms", publisher: "The MIT Press", place: "Cambridge, MA, USA", date: "2009", numPages: "1292", ISBN: "9780262033848" });
  assert.deepEqual(item.creators, [{ creatorType: "author", firstName: "Thomas H.", lastName: "Cormen" }, { creatorType: "author", name: "UNESCO" }]);
  assert.equal(item.source, "Open Library");
});

test("fields a Zotero item type lacks are left out, and a DOI without a field goes to Extra", () => {
  const found = {
    itemType: "bookSection", source: "Crossref",
    fields: { title: "A Chapter", DOI: "10.1000/ch1", volume: "2", journalAbbreviation: "X", extra: "PMID: 9" },
    creators: [{ creatorType: "author", name: "A" }],
  };
  const fit = fitToTemplate(found, ["itemType", "title", "creators", "volume", "extra"]);
  assert.deepEqual(fit, {
    item: { itemType: "bookSection", title: "A Chapter", volume: "2", extra: "DOI: 10.1000/ch1\nPMID: 9", creators: [{ creatorType: "author", name: "A" }] },
    left_out: ["journalAbbreviation"],
  });
  const thesis = fitToTemplate({ itemType: "thesis", source: "x", fields: { title: "T" }, creators: [{ creatorType: "editor", name: "E" }] }, ["title", "creators"]);
  assert.deepEqual(thesis.item.creators, [{ creatorType: "contributor", name: "E" }], "a thesis has no editor");
});

test("the same work is recognised by DOI, by ISBN, or by title and year", () => {
  const found = { itemType: "journalArticle", source: "Crossref", creators: [], fields: { title: "On Examples: A Study", DOI: "10.1000/xyz", date: "2019-03-01" } };
  const raw = (data: Record<string, unknown>) => ({ key: "K", version: 1, data: { itemType: "journalArticle", ...data } });
  assert.equal(isSameWork(raw({ title: "Different", DOI: "https://doi.org/10.1000/XYZ" }), found), true);
  assert.equal(isSameWork(raw({ title: "Different", extra: "DOI: 10.1000/xyz" }), found), true);
  assert.equal(isSameWork(raw({ title: "on examples - a study", date: "March 2019" }), found), true);
  assert.equal(isSameWork(raw({ title: "On Examples: A Study", date: "2011" }), found), false, "same title, different year");
  assert.equal(isSameWork(raw({ title: "On Examples", date: "2019" }), found), false);
  const book = { itemType: "book", source: "Open Library", creators: [], fields: { title: "B", ISBN: "9780262033848" } };
  assert.equal(isSameWork(raw({ title: "Other", ISBN: "978-0-262-03384-8, 0262033844" }), book), true);
  assert.equal(titleKey("  Héllo, World! "), "héllo world");
});
