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
