import { test } from "node:test";
import assert from "node:assert/strict";
import { countRecords, EXPORT_FORMATS, exportFilename, exportFormat, joinPages } from "../export.js";

const format = (id: string) => EXPORT_FORMATS.find(f => f.id === id)!;
const RIS = (title: string) => `TY  - JOUR\nTI  - ${title}\nER  - \n`;
const BIB = (key: string) => `\n@article{${key},\n\ttitle = {T},\n}\n`;

test("a format is found by its ID or by a name people use for it", () => {
  assert.equal(exportFormat(undefined)?.id, "ris");
  assert.equal(exportFormat(" BibTeX ")?.id, "bibtex");
  assert.equal(exportFormat(".bib")?.id, "bibtex");
  assert.equal(exportFormat("bib-latex")?.id, "biblatex");
  assert.equal(exportFormat("CSL JSON")?.id, "csljson");
  assert.equal(exportFormat("EndNote")?.id, "ris");
  assert.equal(exportFormat("csv")?.id, "csv");
  assert.equal(exportFormat("pdf"), null);
  assert.equal(exportFormat("ris&format=keys"), null);
});

test("the records in a file are counted", () => {
  assert.equal(countRecords(format("ris"), RIS("A") + "\n" + RIS("B")), 2);
  assert.equal(countRecords(format("bibtex"), BIB("a") + BIB("b") + BIB("c")), 3);
  assert.equal(countRecords(format("csljson"), '{"items":[{"id":1},{"id":2}]}'), 2);
  assert.equal(countRecords(format("csljson"), "not json"), 0);
  assert.equal(countRecords(format("csv"), '"Key","Title"\n"A","One"\n"B","Two\nlines"\n'), 2, "a line break inside a field is not a new record");
  for (const f of EXPORT_FORMATS) assert.equal(countRecords(f, "  \n"), 0, f.id);
});

test("the pages of a long export become one file", () => {
  assert.equal(joinPages(format("ris"), [RIS("A"), RIS("B"), ""]), "TY  - JOUR\nTI  - A\nER  -\n\nTY  - JOUR\nTI  - B\nER  -\n");
  assert.equal(joinPages(format("ris"), [RIS("A")]), RIS("A"), "one page is left as it is");
  assert.equal(joinPages(format("csv"), ['"Key","Title"\n"A","One"\n', '"Key","Title"\n"B","Two"\n']), '"Key","Title"\n"A","One"\n"B","Two"\n', "one heading row");
  assert.deepEqual(JSON.parse(joinPages(format("csljson"), ['{"items":[{"id":1}]}', '{"items":[{"id":2}]}'])), { items: [{ id: 1 }, { id: 2 }] });
  assert.equal(joinPages(format("bibtex"), []), "");
});

test("the file is named after what was exported", () => {
  assert.equal(exportFilename(format("ris"), "Thesis — Chapter 2"), "zotero-thesis-chapter-2.ris");
  assert.equal(exportFilename(format("biblatex"), "Études/../x"), "zotero-etudes-x.bib");
  assert.equal(exportFilename(format("csljson"), ""), "zotero-items.json");
  assert.ok(exportFilename(format("csv"), "x".repeat(200)).length <= 72);
});
