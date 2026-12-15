// Finding likely duplicates among a library's items. Zotero's Web API has no
// such search, so the app compares the items itself, by the rules of the
// "Duplicate Items" view in the Zotero program:
//
//   1. two items with the same DOI are duplicates;
//   2. two books with the same ISBN are duplicates (an ISBN-10 and the
//      ISBN-13 for the same book count as the same);
//   3. two items with the same title, once capitals, accents and punctuation
//      are set aside, are duplicates unless their DOIs differ, their ISBNs
//      differ, their years are more than one apart, or they have no author
//      in common (family name and first initial). Two items with no authors
//      at all pass the last test; one with authors and one without do not.
//
// Items linked by any of these are gathered into one set. One difference from
// Zotero: a DOI written as a link or with "doi:" in front is recognised here.
// Nothing in this file talks to Zotero.

export interface CreatorName { firstName?: string; lastName?: string; name?: string }

/** What is kept of an item for comparing it, and for showing it in a set */
export interface Candidate {
  key: string;
  itemType: string;
  title: string;
  /** Names as written, for showing */
  creators: string[];
  year: string;
  doi: string;
  isbn: string;
  dateAdded: string;
  /** How many notes and files the item has */
  numChildren: number;
  /** The title as compared */
  sameTitle: string;
  /** Each creator as compared: family name, a space, first initial */
  sameCreators: string[];
}

/** An item as the Web API gives it, as far as this file reads it */
export interface RawItem {
  key: string;
  data: Record<string, unknown> & { itemType: string; creators?: Array<CreatorName & { creatorType?: string }> };
  meta?: { parsedDate?: string; numChildren?: number };
}

export type MatchedOn = "DOI" | "ISBN" | "title";
export interface DuplicateSet {
  /** The items' keys, the one added to the library first at the front */
  keys: string[];
  /** What linked the items of the set */
  matchedOn: MatchedOn[];
}

// Letters that carry no separate accent mark to strip
const PLAIN: Record<string, string> = { "ø": "o", "Ø": "O", "ł": "l", "Ł": "L", "đ": "d", "Đ": "D", "æ": "ae", "Æ": "AE", "œ": "oe", "Œ": "OE", "ß": "ss", "ı": "i" };

/** Text as it is compared: without accents, with each run of punctuation and space as one space, in small letters. */
export function normalise(text: unknown): string {
  return String(text ?? "")
    .normalize("NFD").replace(/\p{M}+/gu, "")
    .replace(/[øØłŁđĐæÆœŒßı]/g, letter => PLAIN[letter])
    .replace(/[\p{P}\s\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]+/gu, " ")
    .trim().toLowerCase();
}

const digits = (text: string): number[] => [...text].map(c => (c === "X" ? 10 : Number(c)));
const validIsbn10 = (isbn: string): boolean => digits(isbn).reduce((sum, d, i) => sum + d * (10 - i), 0) % 11 === 0;
const validIsbn13 = (isbn: string): boolean => digits(isbn).reduce((sum, d, i) => sum + d * (i % 2 === 0 ? 1 : 3), 0) % 10 === 0;

/** The first valid ISBN in the text, as an ISBN-13 without hyphens; empty when there is none. */
export function isbn13(text: unknown): string {
  const plain = String(text ?? "").toUpperCase().replace(/[\x2d\xad‐-―⁃−]+/g, "");
  for (const found of plain.matchAll(/\b(?:97[89]\s*(?:\d\s*){10}|(?:\d\s*){9}[\dX])\b/g)) {
    const isbn = found[0].replace(/\s+/g, "");
    if (isbn.length === 13 && validIsbn13(isbn)) return isbn;
    if (isbn.length === 10 && validIsbn10(isbn)) {
      const stem = `978${isbn.slice(0, 9)}`;
      const sum = digits(stem).reduce((total, d, i) => total + d * (i % 2 === 0 ? 1 : 3), 0);
      return `${stem}${(10 - (sum % 10)) % 10}`;
    }
  }
  return "";
}

/** A DOI as it is compared: without "doi:" or a link in front, in capitals. Empty when the text is not a DOI. */
export function cleanDoi(text: unknown): string {
  const doi = String(text ?? "").trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, "").trim().toUpperCase();
  return doi.startsWith("10.") ? doi : "";
}

/** What the tool keeps of one item. */
export function candidate(raw: RawItem): Candidate {
  const d = raw.data;
  // A few item types call their title something else
  const title = String(d.title || d.caseName || d.subject || d.nameOfAct || "").trim();
  const creators = (d.creators ?? []).filter(c => c.name || c.lastName || c.firstName);
  const year = /^\d{4}/.exec(raw.meta?.parsedDate ?? "")?.[0] ?? "";
  return {
    key: raw.key,
    itemType: d.itemType,
    title,
    creators: creators.map(c => c.name ?? [c.firstName, c.lastName].filter(Boolean).join(" ")),
    year: year === "0000" ? "" : year,
    doi: cleanDoi(d.DOI),
    isbn: d.itemType === "book" ? isbn13(d.ISBN) : "",
    dateAdded: String(d.dateAdded ?? ""),
    numChildren: raw.meta?.numChildren ?? 0,
    sameTitle: normalise(title),
    // A name kept in one piece has no first initial
    sameCreators: creators.map(c => (c.name !== undefined && c.lastName === undefined ? `${normalise(c.name)} ` : `${normalise(c.lastName)} ${normalise(c.firstName).charAt(0)}`)),
  };
}

/** Whether two items with the same title pass the other tests of rule 3. */
function sameWork(a: Candidate, b: Candidate): boolean {
  if (a.doi && b.doi && a.doi !== b.doi) return false;
  if (a.isbn && b.isbn && a.isbn !== b.isbn) return false;
  if (a.year && b.year && Math.abs(Number(a.year) - Number(b.year)) > 1) return false;
  if (a.sameCreators.length === 0 && b.sameCreators.length === 0) return true;
  return a.sameCreators.some(name => b.sameCreators.includes(name));
}

/**
 * The sets of likely duplicates among the items: in order of title, and
 * within a set the item added to the library first at the front.
 */
export function findDuplicates(items: Candidate[]): DuplicateSet[] {
  const head = new Map<string, string>(items.map(i => [i.key, i.key]));
  const find = (key: string): string => {
    let top = key;
    while (head.get(top) !== top) top = head.get(top)!;
    for (let at = key; at !== top;) { const next = head.get(at)!; head.set(at, top); at = next; }
    return top;
  };
  const links: { a: string; b: string; on: MatchedOn }[] = [];
  const link = (a: Candidate, b: Candidate, on: MatchedOn): void => {
    links.push({ a: a.key, b: b.key, on });
    head.set(find(a.key), find(b.key));
  };
  const grouped = (by: (item: Candidate) => string): Candidate[][] => {
    const groups = new Map<string, Candidate[]>();
    for (const item of items) {
      const value = by(item);
      if (value) groups.set(value, [...(groups.get(value) ?? []), item]);
    }
    return [...groups.values()].filter(group => group.length > 1);
  };

  for (const group of grouped(i => i.isbn)) for (const other of group.slice(1)) link(group[0], other, "ISBN");
  for (const group of grouped(i => i.doi)) for (const other of group.slice(1)) link(group[0], other, "DOI");
  // The other tests are between two items, so every pair with the same title is tried
  for (const group of grouped(i => i.sameTitle)) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) if (sameWork(group[i], group[j])) link(group[i], group[j], "title");
    }
  }

  const byKey = new Map(items.map(i => [i.key, i]));
  const sets = new Map<string, { keys: Set<string>; on: Set<MatchedOn> }>();
  for (const { a, b, on } of links) {
    const top = find(a);
    const set = sets.get(top) ?? { keys: new Set<string>(), on: new Set<MatchedOn>() };
    set.keys.add(a).add(b);
    set.on.add(on);
    sets.set(top, set);
  }
  const oldestFirst = (a: string, b: string): number => byKey.get(a)!.dateAdded.localeCompare(byKey.get(b)!.dateAdded) || a.localeCompare(b);
  const order: MatchedOn[] = ["DOI", "ISBN", "title"];
  return [...sets.values()]
    .map(set => ({ keys: [...set.keys].sort(oldestFirst), matchedOn: order.filter(on => set.on.has(on)) }))
    .sort((a, b) => byKey.get(a.keys[0])!.sameTitle.localeCompare(byKey.get(b.keys[0])!.sameTitle) || a.keys[0].localeCompare(b.keys[0]));
}
