// Finding a work's details from its DOI, ISBN or PubMed ID, as the "add by
// identifier" wand does in the Zotero desktop app.
//
// Zotero's web API cannot do this, so the details come from the public
// services that hold them: the DOI system (Crossref, DataCite and others),
// PubMed, and Open Library. No key is needed for any of them, and nothing
// about the user is sent: only the identifier.
import { reached, replyText } from "./failures.js";
import { headerSeconds } from "./rate-limit.js";

const USER_AGENT = "zotero-mcp-app/1.3";
const TIMEOUT_MS = 15000;
/** How often a request a service was too busy for (429) is sent again */
const MAX_RETRIES = 2;
/** The longest wait before sending it again, whatever the service asks for */
const MAX_PAUSE_S = 5;

export type IdentifierKind = "doi" | "isbn" | "pmid";
export interface Identifier { kind: IdentifierKind; value: string; }

/** A record ready for Zotero: an item type and its fields. */
export interface FoundItem {
  itemType: string;
  fields: Record<string, string>;
  creators: Array<{ creatorType: string; firstName?: string; lastName?: string; name?: string }>;
  /** Where the details came from, e.g. "Crossref" */
  source: string;
}

// ── Reading the identifier ───────────────────────────────────────────────────

const isbn10ok = (s: string): boolean => {
  if (!/^\d{9}[\dX]$/.test(s)) return false;
  const sum = [...s].reduce((t, c, i) => t + (c === "X" ? 10 : Number(c)) * (10 - i), 0);
  return sum % 11 === 0;
};
const isbn13ok = (s: string): boolean => {
  if (!/^97[89]\d{10}$/.test(s)) return false;
  const sum = [...s].reduce((t, c, i) => t + Number(c) * (i % 2 ? 3 : 1), 0);
  return sum % 10 === 0;
};

/**
 * Works out what was typed: a DOI (bare, with "doi:", or as a link), an ISBN
 * (10 or 13 digits, with or without hyphens), or a PubMed ID (bare, with
 * "PMID:", or as a PubMed link). Returns null when it is none of these.
 */
export function identify(input: string): Identifier | null {
  const text = input.trim();
  if (!text) return null;

  const doi = /\b(10\.\d{4,9}\/[^\s"<>]+)/i.exec(text);
  if (doi) return { kind: "doi", value: doi[1].replace(/[.,;:)\]]+$/, "") };

  const pubmedLink = /pubmed\.ncbi\.nlm\.nih\.gov\/(\d{1,9})\b/i.exec(text);
  if (pubmedLink) return { kind: "pmid", value: pubmedLink[1] };
  const labelled = /^pmid\s*:?\s*(\d{1,9})$/i.exec(text);
  if (labelled) return { kind: "pmid", value: labelled[1] };

  const compact = text.replace(/^isbn(-1[03])?\s*:?\s*/i, "").replace(/[\s-]/g, "").toUpperCase();
  if (isbn13ok(compact) || isbn10ok(compact)) return { kind: "isbn", value: compact };
  if (/^isbn/i.test(text)) return null; // called an ISBN, but its check digit is wrong

  if (/^\d{1,9}$/.test(text)) return { kind: "pmid", value: text };
  return null;
}

// ── From the services' records to Zotero's fields ────────────────────────────

type Csl = Record<string, unknown>;
interface CslName { family?: string; given?: string; literal?: string; name?: string; }

const TYPE_OF_CSL: Record<string, string> = {
  "article-journal": "journalArticle", "journal-article": "journalArticle", "article": "journalArticle",
  "article-magazine": "magazineArticle", "article-newspaper": "newspaperArticle",
  "book": "book", "monograph": "book", "edited-book": "book", "reference-book": "book",
  "chapter": "bookSection", "book-chapter": "bookSection", "book-section": "bookSection", "book-part": "bookSection",
  "entry-encyclopedia": "encyclopediaArticle", "reference-entry": "encyclopediaArticle",
  "paper-conference": "conferencePaper", "proceedings-article": "conferencePaper",
  "posted-content": "preprint", "preprint": "preprint",
  "report": "report", "report-component": "report",
  "thesis": "thesis", "dissertation": "thesis",
  "dataset": "dataset", "software": "computerProgram", "standard": "standard", "webpage": "webpage",
};

/** The Zotero field that holds the name of the journal, book or proceedings a work is part of. */
const CONTAINER_FIELD: Record<string, string> = {
  journalArticle: "publicationTitle", magazineArticle: "publicationTitle", newspaperArticle: "publicationTitle",
  bookSection: "bookTitle", conferencePaper: "proceedingsTitle", encyclopediaArticle: "encyclopediaTitle",
  preprint: "repository", dataset: "repository",
};

const one = (value: unknown): string => {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
};

/** Text with any markup removed, as abstracts often arrive wrapped in JATS or HTML tags. */
export function plainText(value: unknown): string {
  return one(value)
    .replace(/<\/?(jats:)?(title|sec|p|br)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim()
    .replace(/^abstract\s*\n/i, "");
}

/** A CSL date as Zotero likes it: 2013, 2013-07 or 2013-07-31. */
export function cslDate(value: unknown): string {
  const parts = (value as { "date-parts"?: unknown[][] } | undefined)?.["date-parts"]?.[0];
  if (Array.isArray(parts) && parts.length > 0 && Number(parts[0]) > 0) {
    return parts.slice(0, 3).map((p, i) => String(p).padStart(i === 0 ? 4 : 2, "0")).join("-");
  }
  return one((value as { raw?: unknown; literal?: unknown } | undefined)?.raw ?? (value as { literal?: unknown } | undefined)?.literal);
}

function cslCreators(names: unknown, creatorType: string): FoundItem["creators"] {
  if (!Array.isArray(names)) return [];
  return (names as CslName[]).flatMap((n): FoundItem["creators"] => {
    const whole = (n.literal ?? n.name ?? "").trim();
    const family = (n.family ?? "").trim();
    const given = (n.given ?? "").trim();
    if (family && given) return [{ creatorType, firstName: given, lastName: family }];
    if (family || given || whole) return [{ creatorType, name: family || given || whole }];
    return [];
  });
}

/** A CSL-JSON record (what the DOI system and PubMed return) as a Zotero item. */
export function cslToItem(csl: Csl, source: string): FoundItem {
  const cslType = one(csl.type).toLowerCase();
  const itemType = TYPE_OF_CSL[cslType] ?? (one(csl["container-title"]) ? "journalArticle" : "document");
  const title = [plainText(csl.title), plainText(csl.subtitle)].filter(Boolean).join(": ");
  const doi = one(csl.DOI).toLowerCase();
  const url = one(csl.URL);
  const fields: Record<string, string> = {
    title,
    abstractNote: plainText(csl.abstract),
    date: cslDate(csl.issued) || cslDate(csl.published) || cslDate(csl.created),
    DOI: doi,
    // A link that only repeats the DOI adds nothing
    url: /^https?:\/\/(dx\.)?doi\.org\//i.test(url) ? "" : url,
    language: one(csl.language),
    volume: one(csl.volume),
    issue: one(csl.issue),
    pages: one(csl.page),
    publisher: one(csl.publisher),
    place: one(csl["publisher-place"]),
    ISSN: Array.isArray(csl.ISSN) ? (csl.ISSN as string[]).join(", ") : one(csl.ISSN),
    ISBN: one(csl.ISBN),
    journalAbbreviation: one(csl["container-title-short"]),
    edition: one(csl.edition),
  };
  const container = plainText(csl["container-title"]);
  const containerField = CONTAINER_FIELD[itemType];
  if (container && containerField) fields[containerField] = container;
  if (itemType === "computerProgram" && fields.publisher) { fields.company = fields.publisher; fields.publisher = ""; }
  const extra = [one(csl.PMID) && `PMID: ${one(csl.PMID)}`, one(csl.PMCID) && `PMCID: ${one(csl.PMCID)}`].filter(Boolean);
  if (extra.length > 0) fields.extra = extra.join("\n");

  const author = itemType === "computerProgram" ? "programmer" : "author";
  const creators = [...cslCreators(csl.author, author), ...cslCreators(csl.editor, "editor")];
  return { itemType, fields: dropEmpty(fields), creators, source };
}

interface OpenLibraryBook {
  title?: string; subtitle?: string;
  authors?: { name?: string }[]; publishers?: { name?: string }[]; publish_places?: { name?: string }[];
  publish_date?: string; number_of_pages?: number; url?: string;
}

/** "Thomas H. Cormen" as first and last name; a single word is kept whole. */
function splitName(full: string, creatorType: string): FoundItem["creators"][number] {
  const parts = full.trim().split(/\s+/);
  if (parts.length < 2) return { creatorType, name: full.trim() };
  const lastName = parts.pop()!;
  return { creatorType, firstName: parts.join(" "), lastName };
}

/** An Open Library record as a Zotero book. */
export function openLibraryToItem(book: OpenLibraryBook, isbn: string): FoundItem {
  const fields: Record<string, string> = {
    title: [book.title?.trim(), book.subtitle?.trim()].filter(Boolean).join(": "),
    publisher: book.publishers?.[0]?.name?.trim() ?? "",
    place: book.publish_places?.[0]?.name?.trim() ?? "",
    date: book.publish_date?.trim() ?? "",
    numPages: book.number_of_pages ? String(book.number_of_pages) : "",
    ISBN: isbn,
  };
  const creators = (book.authors ?? []).filter((a) => a.name?.trim()).map((a) => splitName(a.name!, "author"));
  return { itemType: "book", fields: dropEmpty(fields), creators, source: "Open Library" };
}

function dropEmpty(fields: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== ""));
}

/** Creator roles each kind of item accepts, beyond the "author" most accept. */
const EDITOR_OK = new Set(["journalArticle", "book", "bookSection", "conferencePaper", "encyclopediaArticle", "preprint", "report"]);

/**
 * Fits a found record to what Zotero accepts for its item type. Zotero refuses
 * a whole item if it carries a field that type does not have, so fields
 * outside the type's template are left out. A DOI that has no field of its own
 * is kept in "Extra", where Zotero and its citation styles look for it.
 */
export function fitToTemplate(found: FoundItem, templateFields: string[]): { item: Record<string, unknown>; left_out: string[] } {
  const allowed = new Set(templateFields);
  const item: Record<string, unknown> = { itemType: found.itemType };
  const leftOut: string[] = [];
  const extra: string[] = [];
  for (const [field, value] of Object.entries(found.fields)) {
    if (field === "extra") extra.push(value);
    else if (allowed.has(field)) item[field] = value;
    else if (field === "DOI") extra.unshift(`DOI: ${value}`);
    else leftOut.push(field);
  }
  if (extra.length > 0 && allowed.has("extra")) item.extra = extra.join("\n");
  const creators = found.creators.map((c) =>
    c.creatorType === "editor" && !EDITOR_OK.has(found.itemType) ? { ...c, creatorType: "contributor" } : c);
  if (creators.length > 0 && allowed.has("creators")) item.creators = creators;
  return { item, left_out: leftOut };
}

/** Lower-case words only, for comparing two titles. */
export const titleKey = (title: string): string => title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// ── Asking the services ──────────────────────────────────────────────────────

/** The status and text of a reply. A failure is explained, with the site named: there are several. */
async function ask(url: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  const sent = { service: new URL(url).hostname, changes: false, limitMs: TIMEOUT_MS };
  for (let attempt = 0; ; attempt++) {
    const res = await reached(fetch(url, { headers: { ...headers, "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS) }), sent);
    const text = await replyText(res, sent);
    if (res.status !== 429) return { status: res.status, text };
    if (attempt >= MAX_RETRIES) throw new Error(`${sent.service} is refusing requests because it has had too many. Try again in a minute.`);
    const pause = Math.min(headerSeconds(res.headers.get("Retry-After"), Date.now()) ?? 2 ** attempt, MAX_PAUSE_S);
    await new Promise<void>((resolve) => setTimeout(resolve, pause * 1000));
  }
}

async function getJson(url: string, accept = "application/json"): Promise<{ status: number; body: unknown }> {
  const { status, text } = await ask(url, { Accept: accept });
  let body: unknown = null;
  try { body = text.trim() ? JSON.parse(text) : null; } catch { /* not JSON: treated as nothing found */ }
  return { status, body };
}

async function getText(url: string): Promise<string> {
  const { status, text } = await ask(url);
  return status >= 200 && status < 300 ? text : "";
}

async function lookupDoi(doi: string): Promise<FoundItem | null> {
  // Any DOI agency answers this request in the same format
  const { status, body } = await getJson(`https://doi.org/${encodeURI(doi)}`, "application/vnd.citationstyles.csl+json");
  if (status === 404) return null;
  if (status >= 400) throw new Error(`The DOI service answered ${status}.`);
  if (!body || typeof body !== "object") return null;
  const csl = body as Csl;
  const fromCrossref = one(csl.source).toLowerCase() === "crossref";
  const item = cslToItem({ DOI: doi, ...csl }, fromCrossref ? "Crossref" : one(csl.publisher) === "Zenodo" ? "DataCite" : "the DOI system");
  if (!item.fields.abstractNote && fromCrossref) {
    // Crossref keeps abstracts in its own record, not in the citation format
    try {
      const full = await getJson(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);
      const abstract = plainText((full.body as { message?: { abstract?: unknown } } | null)?.message?.abstract);
      if (abstract) item.fields.abstractNote = abstract;
    } catch { /* the record is complete enough without it */ }
  }
  return item;
}

async function lookupPmid(pmid: string): Promise<FoundItem | null> {
  // This service refuses a request that asks for JSON by name (406), so it is asked for anything
  const { status, body } = await getJson(`https://pmc.ncbi.nlm.nih.gov/api/ctxp/v1/pubmed/?format=csl&id=${pmid}`, "*/*");
  if (status !== 200) throw new Error(`PubMed answered ${status}.`);
  const csl = (Array.isArray(body) ? body[0] : body) as Csl | null | undefined;
  if (!csl || typeof csl !== "object" || !one(csl.title)) return null;
  const item = cslToItem({ PMID: pmid, ...csl }, "PubMed");
  if (!item.fields.abstractNote) {
    try {
      const xml = await getText(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=${pmid}&rettype=abstract&retmode=xml&tool=zotero-mcp-app`);
      const abstract = pubmedAbstract(xml);
      if (abstract) item.fields.abstractNote = abstract;
    } catch { /* the record is complete enough without it */ }
  }
  return item;
}

/** The abstract from a PubMed XML record, with its section labels kept ("Methods: ..."). */
export function pubmedAbstract(xml: string): string {
  const parts = [...xml.matchAll(/<AbstractText([^>]*)>([\s\S]*?)<\/AbstractText>/g)].map((m) => {
    const label = /Label="([^"]+)"/.exec(m[1])?.[1];
    const text = plainText(m[2]);
    return label && text ? `${label.charAt(0)}${label.slice(1).toLowerCase()}: ${text}` : text;
  });
  return parts.filter(Boolean).join("\n");
}

async function lookupIsbn(isbn: string): Promise<FoundItem | null> {
  const { status, body } = await getJson(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`);
  if (status !== 200 && status !== 404) throw new Error(`Open Library answered ${status}.`);
  const book = (body as Record<string, OpenLibraryBook> | null)?.[`ISBN:${isbn}`];
  return book?.title ? openLibraryToItem(book, isbn) : null;
}

const LOOKUP: Record<IdentifierKind, (value: string) => Promise<FoundItem | null>> = { doi: lookupDoi, pmid: lookupPmid, isbn: lookupIsbn };

// Each service is asked about one work at a time. Crossref, which answers for most DOIs, refuses a
// second request while it is answering the first, and NCBI allows three a second.
const lastAsked = new Map<IdentifierKind, Promise<unknown>>();

/** The details of the work an identifier names, or null when the service that holds them has none. */
export async function lookup(id: Identifier): Promise<FoundItem | null> {
  const mine = (lastAsked.get(id.kind) ?? Promise.resolve()).then(() => LOOKUP[id.kind](id.value));
  lastAsked.set(id.kind, mine.catch(() => undefined));
  return mine;
}
