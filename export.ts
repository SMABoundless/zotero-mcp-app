// The file formats Zotero can write a set of items in, and joining the pages
// of a long export back into one file. Zotero does the converting.

export interface ExportFormat {
  id: string;
  name: string;
  extension: string;
  mimeType: string;
}

export const EXPORT_FORMATS: ExportFormat[] = [
  { id: "ris", name: "RIS", extension: "ris", mimeType: "application/x-research-info-systems" },
  { id: "bibtex", name: "BibTeX", extension: "bib", mimeType: "application/x-bibtex" },
  { id: "biblatex", name: "BibLaTeX", extension: "bib", mimeType: "application/x-bibtex" },
  { id: "csljson", name: "CSL JSON", extension: "json", mimeType: "application/json" },
  { id: "csv", name: "CSV (spreadsheet)", extension: "csv", mimeType: "text/csv" },
];

/** Zotero's limits: keys in one request, items in one page; and this app's limit for one export */
export const MAX_EXPORT_KEYS = 50;
export const EXPORT_PAGE = 100;
export const MAX_EXPORT_ITEMS = 500;

/** The format asked for, by ID or by a name people use for it ("bib", "BibTeX", ".ris"). */
export function exportFormat(input: string | undefined): ExportFormat | null {
  const asked = (input ?? "").trim().toLowerCase().replace(/^\./, "").replace(/[\s_-]+/g, "");
  if (!asked) return EXPORT_FORMATS[0];
  const alias: Record<string, string> = { bib: "bibtex", json: "csljson", csl: "csljson", endnote: "ris", refman: "ris", excel: "csv", spreadsheet: "csv" };
  return EXPORT_FORMATS.find((f) => f.id === (alias[asked] ?? asked)) ?? null;
}

/** How many records a piece of exported text holds. */
export function countRecords(format: ExportFormat, text: string): number {
  if (!text.trim()) return 0;
  if (format.id === "ris") return (text.match(/^TY {2}- /gm) ?? []).length;
  if (format.id === "bibtex" || format.id === "biblatex") return (text.match(/^@\w+\{/gm) ?? []).length;
  if (format.id === "csljson") {
    try { return ((JSON.parse(text) as { items?: unknown[] }).items ?? []).length; } catch { return 0; }
  }
  // CSV: one quoted record per item after the heading row; fields may hold line breaks
  let rows = 0, quoted = false;
  for (const ch of text.trimEnd()) {
    if (ch === '"') quoted = !quoted;
    else if (ch === "\n" && !quoted) rows++;
  }
  return rows;
}

/** The pages of one export as a single file: one heading row for CSV, one list for CSL JSON. */
export function joinPages(format: ExportFormat, pages: string[]): string {
  const filled = pages.filter((p) => p.trim());
  if (filled.length <= 1) return filled[0] ?? "";
  if (format.id === "csljson") {
    const items = filled.flatMap((p) => (JSON.parse(p) as { items?: unknown[] }).items ?? []);
    return JSON.stringify({ items }, null, 2);
  }
  if (format.id === "csv") {
    return [filled[0].trimEnd(), ...filled.slice(1).map((p) => p.slice(p.indexOf("\n") + 1).trimEnd())].join("\n") + "\n";
  }
  return filled.map((p) => p.trim()).join("\n\n") + "\n";
}

/** A file name made from what was exported: "zotero-thesis-chapter-2.ris". */
export function exportFilename(format: ExportFormat, label: string): string {
  const slug = label.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return `zotero-${slug || "items"}.${format.extension}`;
}
