// Notes and reader annotations as a tool returns them. An annotation (a
// highlight, an underline, a comment, a drawing) is stored by Zotero as a child
// item of the file it was made on, usually a PDF, which is in turn a child of
// the article or book. Nothing here talks to Zotero.

export interface LibraryRef { type: "user" | "group"; id: string }

/** An annotation as Zotero's Web API stores it */
export interface RawAnnotation {
  key: string;
  data: {
    parentItem?: string;
    annotationType?: string;
    annotationText?: string;
    annotationComment?: string;
    annotationColor?: string;
    annotationPageLabel?: string;
    annotationSortIndex?: string;
    annotationPosition?: string;
    tags?: Array<{ tag: string }>;
    dateModified?: string;
  };
}

export interface Annotation {
  key: string;
  /** The file it was made on, usually a PDF */
  parentItem: string;
  /** highlight, underline, note, text, image or ink */
  annotationType: string;
  /** The words highlighted or underlined */
  annotationText?: string;
  /** What the reader wrote about them */
  annotationComment?: string;
  /** The colour as stored, and its name in Zotero's reader when it is one of the reader's eight */
  annotationColor?: string;
  colorName?: string;
  /** The page of the file, counting the first as 1 */
  page?: number;
  /** The number printed on that page, which can differ */
  pageLabel?: string;
  tags: string[];
  dateModified?: string;
  /** Opens the file at this annotation in the Zotero program, on a computer that has it */
  link: string;
}

export interface Note {
  key: string;
  /** The item the note belongs to; absent for a note that stands alone */
  parentItem?: string;
  /** The note's first words */
  title: string;
  tags: string[];
  dateModified?: string;
  /** Goes up each time the note is changed. zotero_edit_note takes it, to tell whether the note was edited after it was read */
  version: number;
  content: string;
  /** Shows the note in the Zotero program, on a computer that has it */
  link: string;
}

/** The most text one answer carries; what does not fit is asked for again */
export const MAX_NOTE_CHARS = 50_000;

/** The colours of Zotero's reader */
const COLOR_NAMES: Record<string, string> = {
  "#ffd400": "yellow", "#ff6666": "red", "#5fb236": "green", "#2ea8e5": "blue",
  "#a28ae5": "purple", "#e56eee": "magenta", "#f19837": "orange", "#aaaaaa": "gray",
};

const place = (lib: LibraryRef): string => (lib.type === "user" ? "library" : `groups/${lib.id}`);

/** A link the Zotero program opens to show an item in its window. */
export const selectLink = (lib: LibraryRef, itemKey: string): string => `zotero://select/${place(lib)}/items/${itemKey}`;

/** A link the Zotero program opens to show a collection in its window. */
export const collectionLink = (lib: LibraryRef, collectionKey: string): string => `zotero://select/${place(lib)}/collections/${collectionKey}`;

/** A link the Zotero program opens to show a file, at a page or an annotation when given. */
export function openLink(lib: LibraryRef, attachmentKey: string, at: { page?: number; annotation?: string } = {}): string {
  const query = [at.page ? `page=${at.page}` : "", at.annotation ? `annotation=${at.annotation}` : ""].filter(Boolean).join("&");
  return `zotero://open-pdf/${place(lib)}/items/${attachmentKey}${query ? `?${query}` : ""}`;
}

/** The page an annotation is on, counting from 1, read from where Zotero says it sits. */
export function annotationPage(position: string | undefined): number | undefined {
  if (!position) return undefined;
  try {
    const index = (JSON.parse(position) as { pageIndex?: unknown }).pageIndex;
    return typeof index === "number" && Number.isInteger(index) && index >= 0 ? index + 1 : undefined;
  } catch {
    return undefined;
  }
}

/** An annotation with only what has a value; empty text and comments are left out. */
export function simplifyAnnotation(raw: RawAnnotation, lib: LibraryRef): Annotation {
  const d = raw.data;
  const parentItem = d.parentItem ?? "";
  const page = annotationPage(d.annotationPosition);
  const color = d.annotationColor?.toLowerCase();
  return {
    key: raw.key,
    parentItem,
    annotationType: d.annotationType ?? "",
    ...(d.annotationText?.trim() ? { annotationText: d.annotationText.trim() } : {}),
    ...(d.annotationComment?.trim() ? { annotationComment: d.annotationComment.trim() } : {}),
    ...(color ? { annotationColor: color } : {}),
    ...(color && COLOR_NAMES[color] ? { colorName: COLOR_NAMES[color] } : {}),
    ...(page ? { page } : {}),
    ...(d.annotationPageLabel ? { pageLabel: d.annotationPageLabel } : {}),
    tags: (d.tags ?? []).map(t => t.tag),
    ...(d.dateModified ? { dateModified: d.dateModified } : {}),
    link: parentItem ? openLink(lib, parentItem, { page, annotation: raw.key }) : selectLink(lib, raw.key),
  };
}

/** Annotations in reading order: file by file as first met, and within a file from its first page to its last. */
export function inReadingOrder(raws: RawAnnotation[]): RawAnnotation[] {
  const files = [...new Set(raws.map(r => r.data.parentItem ?? ""))];
  return [...raws].sort((a, b) =>
    files.indexOf(a.data.parentItem ?? "") - files.indexOf(b.data.parentItem ?? "")
    || (a.data.annotationSortIndex ?? "").localeCompare(b.data.annotationSortIndex ?? ""));
}

/** How much text an answer's notes and annotations carry, to keep one answer to a size a model can take in. */
export const textSize = (notes: Note[], annotations: Annotation[]): number =>
  notes.reduce((n, note) => n + note.content.length, 0)
  + annotations.reduce((n, a) => n + (a.annotationText?.length ?? 0) + (a.annotationComment?.length ?? 0), 0);

// ── Writing a note ────────────────────────────────────────────────────────────

/** The longest note Zotero's server takes, in characters */
export const MAX_NOTE_LENGTH = 500_000;

// The tags a note is written with. Anything else between angle brackets, such as <Lovelace> or <0.05>, is taken for words.
const HTML_TAG = /<\/?(?:p|br|div|span|h[1-6]|ul|ol|li|b|i|u|s|em|strong|a|blockquote|pre|code|table|thead|tbody|tr|td|th|img|sub|sup|strike|hr)(?:\s[^>]*)?\/?>/i;

/**
 * Text for a note, as the HTML Zotero stores. HTML is kept as it is. Plain
 * text becomes paragraphs: a blank line starts a new one, and a line break
 * inside one is kept.
 */
export function noteHtml(text: string): string {
  const given = text.trim();
  if (HTML_TAG.test(given)) return given;
  // An "&" that already begins an entity is left as it is
  const safe = (part: string): string => part.replace(/&(?![a-z]+;|#\d+;|#x[0-9a-f]+;)/gi, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return given.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean).map(p => `<p>${safe(p).replace(/\s*\n\s*/g, "<br>")}</p>`).join("");
}

/**
 * The one div Zotero's note editor wraps a note in, when the whole note sits
 * inside it. The opening tag carries what the editor needs (the version of
 * its format, and details of the sources cited), so it is kept as it is.
 */
export function splitWrapper(html: string): { open: string; inner: string; close: string } | null {
  const whole = /^\s*(<div\b[^>]*>)([\s\S]*)(<\/div>)\s*$/i.exec(html);
  if (!whole || !/\bdata-schema-version\s*=|\bclass\s*=\s*["'][^"']*\bzotero-note\b/i.test(whole[1])) return null;
  // The last closing tag belongs to the first div only if every div between them is closed in turn
  let depth = 0;
  for (const tag of whole[2].matchAll(/<(\/?)div\b[^>]*>/gi)) {
    depth += tag[1] ? -1 : 1;
    if (depth < 0) return null;
  }
  return depth === 0 ? { open: whole[1], inner: whole[2], close: whole[3] } : null;
}

/** A note with more HTML added at its end: inside the editor's wrapper, when the note has one. */
export function appendToNote(old: string, added: string): string {
  const piece = splitWrapper(added)?.inner ?? added;
  const wrapped = splitWrapper(old);
  return wrapped ? `${wrapped.open}${wrapped.inner}${piece}${wrapped.close}` : `${old}${piece}`;
}

/** A note's new HTML in place of the old: the editor's wrapper is kept unless the new HTML brings its own. */
export function replaceNote(old: string, next: string): string {
  if (splitWrapper(next)) return next;
  const wrapped = splitWrapper(old);
  return wrapped ? `${wrapped.open}${next}${wrapped.close}` : next;
}

/**
 * What a note's HTML holds besides its words: the keys of the images placed in
 * it (each a file of its own, kept under the note), and how many citations and
 * highlights it has that lead back to their sources.
 */
export function embedded(html: string): { images: string[]; citations: number; highlights: number } {
  return {
    images: [...new Set([...html.matchAll(/\bdata-attachment-key\s*=\s*["']([A-Z0-9]{8})["']/gi)].map(m => m[1].toUpperCase()))],
    citations: [...html.matchAll(/\bdata-citation\s*=/gi)].length,
    highlights: [...html.matchAll(/\bdata-annotation\s*=/gi)].length,
  };
}
