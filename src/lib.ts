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
