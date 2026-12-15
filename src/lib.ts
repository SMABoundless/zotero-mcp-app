// Pure helpers for the view: no browser and no network, so they can be tested.

export interface Collection {
  key: string;
  name: string;
  parentCollection: string | null;
  numItems: number;
  numCollections: number;
}

export interface CollectionNode extends Collection {
  children: CollectionNode[];
}

/** Turns Zotero's flat list of collections into a tree, each level sorted by name. */
export function buildTree(cols: Collection[]): CollectionNode[] {
  const byKey = new Map<string, CollectionNode>();
  for (const c of cols) byKey.set(c.key, { ...c, children: [] });
  const roots: CollectionNode[] = [];
  for (const c of cols) {
    const node = byKey.get(c.key)!;
    const parent = c.parentCollection ? byKey.get(c.parentCollection) : undefined;
    // A collection whose parent is missing is shown at the top, not lost
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  const sort = (nodes: CollectionNode[]): void => {
    nodes.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
    nodes.forEach((n) => sort(n.children));
  };
  sort(roots);
  return roots;
}

/** The names from the top of the tree down to a collection, e.g. ["Thesis", "Chapter 2"]. */
export function collectionPath(cols: Collection[], key: string | null): string[] {
  const byKey = new Map(cols.map((c) => [c.key, c]));
  const path: string[] = [];
  const seen = new Set<string>();
  let current = key ? byKey.get(key) : undefined;
  while (current && !seen.has(current.key)) {
    seen.add(current.key);
    path.unshift(current.name);
    current = current.parentCollection ? byKey.get(current.parentCollection) : undefined;
  }
  return path;
}

/** Collections whose name contains the words typed, each with the path above it, best matches first. */
export function filterCollections(cols: Collection[], typed: string, max = 50): Array<{ key: string; name: string; within: string; numItems: number }> {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  return cols
    .filter((c) => words.every((w) => c.name.toLowerCase().includes(w)))
    .sort((a, b) => {
      const starts = (c: Collection): number => (c.name.toLowerCase().startsWith(words[0]) ? 0 : 1);
      return starts(a) - starts(b) || a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
    })
    .slice(0, max)
    .map((c) => ({ key: c.key, name: c.name, within: collectionPath(cols, c.key).slice(0, -1).join(" › "), numItems: c.numItems }));
}

/** The keys of every collection above the given one: the branches to open so it can be seen. */
export function ancestorKeys(cols: Collection[], key: string | null): string[] {
  const byKey = new Map(cols.map((c) => [c.key, c]));
  const keys: string[] = [];
  let current = key ? byKey.get(key) : undefined;
  while (current?.parentCollection && byKey.has(current.parentCollection) && !keys.includes(current.parentCollection)) {
    keys.push(current.parentCollection);
    current = byKey.get(current.parentCollection);
  }
  return keys;
}

export interface Creator {
  creatorType: string;
  firstName?: string;
  lastName?: string;
  name?: string;
}

/**
 * Authors typed one per line (or separated by semicolons), as "Last, First"
 * or "First Last". A single word is kept whole, as Zotero does for
 * organisations.
 */
export function parseCreators(text: string): Creator[] {
  return text
    .split(/[\n;]/)
    .map((line) => line.trim().replace(/\s+/g, " "))
    .filter(Boolean)
    .map((line) => {
      if (line.includes(",")) {
        const comma = line.indexOf(",");
        const lastName = line.slice(0, comma).trim();
        const firstName = line.slice(comma + 1).trim();
        if (!lastName) return { creatorType: "author", name: firstName };
        if (!firstName) return { creatorType: "author", name: lastName };
        return { creatorType: "author", firstName, lastName };
      }
      const parts = line.split(" ");
      if (parts.length === 1) return { creatorType: "author", name: line };
      const lastName = parts.pop()!;
      return { creatorType: "author", firstName: parts.join(" "), lastName };
    });
}

/** Tags typed with commas or new lines between them, each once. */
export function parseTags(text: string): string[] {
  return [...new Set(text.split(/[,\n]/).map((t) => t.trim()).filter(Boolean))];
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A typed note as the HTML Zotero stores: one paragraph per line, with nothing read as markup. */
export function noteToHtml(text: string): string {
  return text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join("");
}

/** "journalArticle" as "Journal article". */
export function typeLabel(itemType: string): string {
  const words = itemType.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Up to three authors, then "et al." */
export function creatorsLine(creators: string[], max = 3): string {
  if (creators.length <= max) return creators.join(", ");
  return `${creators.slice(0, max).join(", ")} et al.`;
}

/** A web address short enough to show: its host and the start of its path. */
export function trimUrl(url: string, max = 48): string {
  let shown = url;
  try {
    const parsed = new URL(url);
    shown = parsed.hostname.replace(/^www\./, "") + (parsed.pathname === "/" ? "" : parsed.pathname);
  } catch {
    // not a full address: show it as typed
  }
  return shown.length > max ? `${shown.slice(0, max - 1)}…` : shown;
}

/** Only web addresses are passed to the host to open. */
export function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

/** A DOI without any "https://doi.org/" or "doi:" in front. */
export function bareDoi(doi: string): string {
  return doi.trim().replace(/^(https?:\/\/(dx\.)?doi\.org\/|doi:\s*)/i, "");
}

/** "26–50 of 312", or "0 items" when there is nothing. */
export function rangeText(start: number, shown: number, total: number): string {
  const n = (v: number): string => v.toLocaleString("en-US");
  if (total === 0 || shown === 0) return "0 items";
  if (shown >= total) return `${n(total)} ${total === 1 ? "item" : "items"}`;
  return `${n(start + 1)}–${n(start + shown)} of ${n(total)}`;
}

// ── Sorting and filtering the list ───────────────────────────────────────────

/** The orders offered for the list, as the server's sort and direction. */
export const SORTS = [
  { id: "modified", label: "Recently changed", sort: "dateModified", direction: "desc" },
  { id: "added", label: "Recently added", sort: "dateAdded", direction: "desc" },
  { id: "newest", label: "Newest publication", sort: "date", direction: "desc" },
  { id: "oldest", label: "Oldest publication", sort: "date", direction: "asc" },
  { id: "title", label: "Title, A to Z", sort: "title", direction: "asc" },
  { id: "creator", label: "Author, A to Z", sort: "creator", direction: "asc" },
] as const;

/** The item types offered as a filter: the ones a research library mostly holds. */
export const TYPE_FILTERS = [
  "journalArticle", "book", "bookSection", "conferencePaper", "thesis", "report", "preprint", "webpage", "newspaperArticle", "magazineArticle", "document",
] as const;

export interface ListFilters {
  /** One of SORTS' ids */
  sort: string;
  /** A Zotero item type, or "" for every type */
  itemType: string;
  /** Items must have all of these tags */
  tags: string[];
}

export const NO_FILTERS: ListFilters = { sort: "modified", itemType: "", tags: [] };

/** What to send the search tool for these filters. */
export function searchArgs(filters: ListFilters): { sort: string; direction: string; itemType?: string; tag?: string[] } {
  const order = SORTS.find((s) => s.id === filters.sort) ?? SORTS[0];
  return {
    sort: order.sort,
    direction: order.direction,
    ...(filters.itemType ? { itemType: filters.itemType } : {}),
    ...(filters.tags.length > 0 ? { tag: filters.tags } : {}),
  };
}

/** True when the list is narrowed (the order alone does not narrow it). */
export const isFiltered = (filters: ListFilters): boolean => filters.itemType !== "" || filters.tags.length > 0;

/** The tags with one switched: added if it was missing, removed if it was there. */
export function toggleTag(tags: string[], tag: string): string[] {
  return tags.includes(tag) ? tags.filter((t) => t !== tag) : [...tags, tag];
}

/** "3 items" narrowed down, in words: 'journal articles tagged "methods" and "to read"'. */
export function filterSummary(filters: ListFilters): string {
  const parts: string[] = [];
  if (filters.itemType) parts.push(`type: ${typeLabel(filters.itemType).toLowerCase()}`);
  if (filters.tags.length > 0) parts.push(`tagged ${filters.tags.map((t) => `“${t}”`).join(" and ")}`);
  return parts.join(", ");
}

// ── Editing an item ──────────────────────────────────────────────────────────

/** The fields offered for editing, in the order shown. Only those the item's type has are shown. */
export const EDIT_FIELDS: Array<{ field: string; label: string; long?: boolean; hint?: string }> = [
  { field: "title", label: "Title" },
  { field: "date", label: "Date", hint: "For example 2024 or 2024-03-15." },
  { field: "publicationTitle", label: "Publication" },
  { field: "bookTitle", label: "Book title" },
  { field: "proceedingsTitle", label: "Proceedings title" },
  { field: "websiteTitle", label: "Website title" },
  { field: "university", label: "University" },
  { field: "institution", label: "Institution" },
  { field: "volume", label: "Volume" },
  { field: "issue", label: "Issue" },
  { field: "pages", label: "Pages" },
  { field: "edition", label: "Edition" },
  { field: "publisher", label: "Publisher" },
  { field: "place", label: "Place" },
  { field: "DOI", label: "DOI" },
  { field: "ISBN", label: "ISBN" },
  { field: "ISSN", label: "ISSN" },
  { field: "url", label: "Web address" },
  { field: "language", label: "Language" },
  { field: "abstractNote", label: "Abstract", long: true },
  { field: "extra", label: "Extra", long: true, hint: "Zotero keeps identifiers such as “PMID: 12345” here, one per line." },
];

/** Creators as editable text: one per line, "Last, First", with the role after any that is not an author. */
export function creatorsToText(creators: Creator[]): string {
  return creators.map((c) => {
    const name = c.name ?? (c.lastName && c.firstName ? `${c.lastName}, ${c.firstName}` : c.lastName || c.firstName || "");
    return c.creatorType && c.creatorType !== "author" ? `${name} (${c.creatorType})` : name;
  }).filter(Boolean).join("\n");
}

/**
 * The reverse of creatorsToText. A line with a comma is "Last, First"; a line
 * without one is kept whole, as an organisation's name is. "(editor)" at the
 * end of a line gives the role.
 */
export function textToCreators(text: string): Creator[] {
  return text.split("\n").map((line) => line.trim().replace(/\s+/g, " ")).filter(Boolean).map((line) => {
    const role = /\s*\(([A-Za-z]+)\)$/.exec(line);
    const creatorType = role ? role[1] : "author";
    const name = role ? line.slice(0, role.index).trim() : line;
    const comma = name.indexOf(",");
    const lastName = comma >= 0 ? name.slice(0, comma).trim() : "";
    const firstName = comma >= 0 ? name.slice(comma + 1).trim() : "";
    if (lastName && firstName) return { creatorType, firstName, lastName };
    return { creatorType, name: lastName || firstName || name };
  }).filter((c) => c.name !== "");
}

/** The fields whose text differs from the item's, ready to send. Ends of lines and outer spaces do not count. */
export function changedFields(raw: Record<string, unknown>, form: Record<string, string>): Record<string, string> {
  const tidy = (value: unknown): string => (typeof value === "string" ? value : "").replace(/\r\n/g, "\n").trim();
  const out: Record<string, string> = {};
  for (const [field, value] of Object.entries(form)) {
    if (tidy(value) !== tidy(raw[field])) out[field] = tidy(value);
  }
  return out;
}
