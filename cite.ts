// Turning the formatted references Zotero returns into something safe to show and copy.
//
// Zotero formats citations itself (any style in its style repository) and
// answers with a small piece of HTML. Nothing here formats a reference; it only
// takes that HTML apart.

/** The styles offered in the view. Any other style ID from zotero.org/styles also works in the tool. */
export const COMMON_STYLES: { id: string; name: string }[] = [
  { id: "apa", name: "APA 7th" },
  { id: "chicago-author-date", name: "Chicago (author-date)" },
  { id: "chicago-notes-bibliography", name: "Chicago (notes)" },
  { id: "modern-language-association", name: "MLA" },
  { id: "harvard-cite-them-right", name: "Harvard (Cite Them Right)" },
  { id: "american-medical-association", name: "AMA" },
  { id: "vancouver", name: "Vancouver" },
  { id: "ieee", name: "IEEE" },
  { id: "nature", name: "Nature" },
];

export const DEFAULT_STYLE = "apa";
/** Zotero's own limits: this many keys in one request, this many items in one bibliography */
export const MAX_KEYS = 50;
export const MAX_COLLECTION_ITEMS = 150;

/** A style ID as Zotero writes them: lower-case words joined by hyphens. Also accepts a zotero.org/styles link. */
export function styleId(input: string | undefined): string | null {
  const text = (input ?? "").trim().toLowerCase().replace(/^https?:\/\/(www\.)?zotero\.org\/styles\//, "").replace(/\.csl$/, "");
  if (!text) return DEFAULT_STYLE;
  return /^[a-z0-9][a-z0-9-]{0,120}$/.test(text) ? text : null;
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Character references (&amp; &#8211; &#x2013;) as the characters they stand for. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] !== "#") return NAMED[body.toLowerCase()] ?? whole;
    const code = body[1].toLowerCase() === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const KEPT_TAGS = new Set(["i", "b", "em", "strong", "sup", "sub"]);

/**
 * One reference as HTML that is safe to put on a page: only italics, bold,
 * superscript and subscript survive, without attributes; every other tag goes.
 */
export function safeHtml(html: string): string {
  let out = "";
  const open: string[] = [];
  for (const part of html.split(/(<[^>]*>)/)) {
    if (!part) continue;
    const tag = /^<\s*(\/?)\s*([a-z0-9]+)[^>]*>$/i.exec(part);
    if (!tag) {
      if (!part.startsWith("<")) out += escapeHtml(decodeEntities(part));
      continue;
    }
    const name = tag[2].toLowerCase();
    if (!KEPT_TAGS.has(name)) continue;
    if (!tag[1]) { open.push(name); out += `<${name}>`; }
    else if (open.includes(name)) {
      // Close whatever was opened inside it first, so the result is always well formed
      while (open.length > 0) { const last = open.pop()!; out += `</${last}>`; if (last === name) break; }
    }
  }
  while (open.length > 0) out += `</${open.pop()}>`;
  return out.replace(/\s+/g, " ").trim();
}

/** One reference as plain text. */
export function htmlToText(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

export interface BibEntry { html: string; text: string }

/**
 * The references in a bibliography Zotero formatted, in its order. Numbered
 * styles put the number in a box of its own; it is joined back on with a space.
 */
export function bibEntries(html: string): BibEntry[] {
  const chunks = html.split(/<div[^>]*class="csl-entry"[^>]*>/).slice(1);
  return chunks.map((chunk) => {
    const inner = chunk
      .replace(/<\/div>\s*<div[^>]*class="csl-right-inline"[^>]*>/g, " ")
      .replace(/<\/?div[^>]*>/g, " ");
    return { html: safeHtml(inner), text: htmlToText(inner) };
  }).filter((e) => e.text);
}
