// Finding where a search's words occur in a file's text, and cutting out the
// passages around them. Zotero's Web API says which files contain the words,
// but not where; the app reads each file's indexed text and looks for itself.
//
// Matching follows the way Zotero's own index answered when tried: whole
// words, in any order, capitals and accents ignored. Zotero's index also
// matches the start of a word, though not dependably ("librar" found files
// with "library", "libra" did not), so a term that is nowhere as a whole word
// is looked for as the start of one. Nothing here talks to Zotero.

/** One thing looked for: a word, or the words of a "quoted phrase" in order */
export interface Term { words: string[]; phrase: boolean }

export interface Passage {
  /** The words around a match, with line breaks made spaces, and … where it was cut */
  text: string;
  /** Where the passage starts in the file's text, counted in characters from 0 */
  offset: number;
}

export interface FileMatches {
  /** How often the terms occur in the text, all together */
  matchCount: number;
  /** How many of the terms occur at least once */
  termsFound: number;
  /** The passages with the most different terms first */
  passages: Passage[];
}

/** How many characters are kept on each side of a match */
export const CONTEXT = 140;
/** Matches closer together than this are shown in one passage */
const JOIN_WITHIN = 200;
/** The longest a passage gets */
export const MAX_PASSAGE = 600;

/** The same letter whatever its case or accent, always as one character so that positions stay true. */
function foldChar(c: string): string {
  if (c < "\u0080") return c.toLowerCase();
  const base = c.normalize("NFD")[0].toLowerCase();
  return base.length === 1 ? base : c;
}

/** Text with capitals and accents removed, the same length as the original. */
export function fold(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) out += foldChar(text[i]);
  return out;
}

const WORD = /[\p{L}\p{N}]+/gu;

/** A query as the terms it asks for: words, and "quoted phrases" kept together. Repeats are dropped. */
export function parseQuery(query: string): Term[] {
  const terms: Term[] = [];
  const seen = new Set<string>();
  const add = (words: string[], phrase: boolean): void => {
    const id = words.join(" ");
    if (words.length === 0 || seen.has(id)) return;
    seen.add(id);
    terms.push({ words, phrase: phrase && words.length > 1 });
  };
  const wordsOf = (part: string): string[] => fold(part).match(WORD) ?? [];
  for (const piece of query.matchAll(/"([^"]*)"|([^"\s]+)/g)) {
    if (piece[1] !== undefined) add(wordsOf(piece[1]), true);
    // A word with punctuation inside, such as "meta-analysis", is looked for as its parts in order
    else { const words = wordsOf(piece[2]); add(words, words.length > 1); }
  }
  return terms;
}

/** A term in words, as the tool reports it. */
export const termText = (term: Term): string => (term.phrase ? `"${term.words.join(" ")}"` : term.words[0]);

const escape = (word: string): string => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Where a term occurs in folded text: as whole words, a phrase with anything
 * but letters and digits between its words. With `asStart`, the last word may
 * be the start of a longer one.
 */
function occurrences(folded: string, term: Term, asStart = false): Array<{ start: number; end: number }> {
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${term.words.map(escape).join("[^\\p{L}\\p{N}]+")}${asStart ? "[\\p{L}\\p{N}]*" : ""}(?![\\p{L}\\p{N}])`, "gu");
  const found: Array<{ start: number; end: number }> = [];
  for (const m of folded.matchAll(pattern)) found.push({ start: m.index, end: m.index + m[0].length });
  return found;
}

/** Moves a cut outwards to the nearest space, so that no word is cut in half. */
function atWordBreak(text: string, at: number, direction: -1 | 1): number {
  let i = at;
  for (let moved = 0; moved < 30 && i > 0 && i < text.length && !/\s/.test(text[direction === -1 ? i - 1 : i]); moved++) i += direction;
  return i;
}

/**
 * Where the terms occur in a file's text, and up to `max` passages around
 * them. A term is a whole word, or, when it is nowhere as one, the start of a
 * word. Matches near each other share a passage. Passages that hold more of
 * the different terms come first, then those with more matches, then in the
 * order of the text.
 */
export function findPassages(text: string, terms: Term[], max = 3): FileMatches {
  const folded = fold(text);
  const hits = terms.flatMap((term, index) => {
    const whole = occurrences(folded, term);
    return (whole.length > 0 ? whole : occurrences(folded, term, true)).map(o => ({ ...o, term: index }));
  });
  hits.sort((a, b) => a.start - b.start);
  const termsFound = new Set(hits.map(h => h.term)).size;
  if (hits.length === 0) return { matchCount: 0, termsFound: 0, passages: [] };

  const groups: Array<{ start: number; end: number; terms: Set<number>; hits: number }> = [];
  for (const hit of hits) {
    const last = groups.at(-1);
    if (last && hit.start - last.end <= JOIN_WITHIN && hit.end - last.start <= MAX_PASSAGE - 2 * CONTEXT) {
      last.end = Math.max(last.end, hit.end);
      last.terms.add(hit.term);
      last.hits++;
    } else groups.push({ start: hit.start, end: hit.end, terms: new Set([hit.term]), hits: 1 });
  }
  const best = [...groups].sort((a, b) => b.terms.size - a.terms.size || b.hits - a.hits || a.start - b.start).slice(0, Math.max(1, max));
  const passages = best.map((g) => {
    const from = atWordBreak(text, Math.max(0, g.start - CONTEXT), -1);
    const to = atWordBreak(text, Math.min(text.length, g.end + CONTEXT), 1);
    const cut = text.slice(from, to).replace(/\s+/g, " ").trim();
    return { text: `${from > 0 ? "…" : ""}${cut}${to < text.length ? "…" : ""}`, offset: from };
  });
  return { matchCount: hits.length, termsFound, passages };
}
