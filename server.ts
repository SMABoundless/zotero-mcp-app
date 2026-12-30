import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { reached, replyJson, replyText, toZotero, Unconfirmed, unreadable } from "./failures.js";
import { fitToTemplate, identify, lookup, titleKey, type FoundItem, type Identifier } from "./lookup.js";
import { appendChange, changeLogPath, checkWritable, describeSteps, lastUndoable, newChangeId, onCollection, planUndo, readChanges, statuses, unfinishedUndo, type Change, type ChangeStatus, type Step, type TagRef } from "./changes.js";
import { bibEntries, COMMON_STYLES, htmlToText, MAX_COLLECTION_ITEMS, MAX_KEYS, styleId, type BibEntry } from "./cite.js";
import { planCollections, planEdit, type EditCreator, type FieldChange, type Rejected } from "./edit.js";
import { countRecords, EXPORT_FORMATS, EXPORT_PAGE, exportFilename, exportFormat, joinPages, MAX_EXPORT_ITEMS, MAX_EXPORT_KEYS } from "./export.js";
import { fullTextLink, pmidFromExtra, type FullTextLink } from "./full-text.js";
import { isKey, type Opener } from "./desktop.js";
import { annotationPage, appendToNote, collectionLink, embedded, inReadingOrder, MAX_NOTE_CHARS, MAX_NOTE_LENGTH, noteHtml, openLink, replaceNote, selectLink, simplifyAnnotation, textSize, type Annotation, type Note, type RawAnnotation } from "./notes.js";
import { findPassages, parseQuery, termText, type Passage } from "./passages.js";
import { createPacer, inBatches, MAX_PER_WRITE } from "./rate-limit.js";
import { candidate, findDuplicates, type Candidate, type DuplicateSet, type MatchedOn } from "./duplicates.js";
import { switchesFor, withinLimits, writeLimits, type ChangeKind, type Switches, type WriteLimits } from "./write-limits.js";

const DIST_DIR = import.meta.dirname.endsWith("dist")
  ? import.meta.dirname
  : path.join(import.meta.dirname, "dist");
// The folder that holds the app's settings, whether this runs from source or from dist
const APP_DIR = import.meta.dirname.endsWith("dist") ? path.dirname(import.meta.dirname) : import.meta.dirname;
const ZOTERO_API    = "https://api.zotero.org";
const RESOURCE_URI  = "ui://zotero-library/mcp-app.html";
export const APP_NAME    = "Zotero Library";
export const APP_VERSION = "1.22.3";

// What the server says about changing things, which depends on its settings (write-limits.ts).
// Each part is the rule only: what a tool covers, and what to do when one is refused, is in
// the tools' own descriptions and answers.
const CHANGING_THINGS =
  "Changing things: tools whose titles begin with Add, Update, Move, Remove, Rename, Restore or Undo change the library. " +
    "Before one overwrites or removes something, say what will change and get the user's go-ahead, unless they asked for exactly that change. " +
    "Nothing is ever deleted for good: removals go to Zotero's trash, which this server cannot empty, and zotero_undo reverses a change made through this server.";
// Adding is on from the start; changing and removing wait for the user's switch in the view
const SWITCHED_OFF =
  "What is switched on: adding is allowed from the start. Changing or removing what is there is off in each library until the user switches it on in the Zotero view (zotero_view). " +
    "You cannot switch it on yourself. When a tool answers that it is switched off, tell the user, and offer to show the view so they can switch it on. zotero_undo works either way.";
const SWITCHED_ON =
  "What is switched on: adding, changing and removing are all allowed from the start. The user can switch either off for a library in the Zotero view (zotero_view). " +
    "You cannot switch them yourself. When a tool answers that it is switched off, tell the user.";
const SOME_LIBRARIES = " Only some libraries may be changed through this server at all: zotero_status says which.";
const READ_ONLY =
  "Changing things: this server is read only. It has no tools that change the library. If the user asks for a change, say so: " +
    "they can make it in Zotero itself, or allow changes in the server's settings (ZOTERO_READ_ONLY).";

/** Every form of the instructions stays under this many characters: a host may cut what is longer, and every conversation carries it */
export const INSTRUCTIONS_LIMIT = 2000;

/**
 * What holds for every tool, said once. A host gives this to the model when the
 * server connects, so it is not repeated in each tool's description. A server
 * that is read only, or may change only some libraries, says so here, and so
 * does one where changing and removing wait for the user's switch.
 */
export function instructionsFor(limits: Pick<WriteLimits, "readOnly" | "libraries" | "changesAtStart">): string {
  return [
    "Zotero is the user's reference manager. This server sees what has synced to zotero.org, whether or not Zotero is running.",
    "Libraries: a tool that takes `library` works on the default library (the user's own, \"user\", unless the settings say otherwise) or on a group, by its ID. " +
      "zotero_status lists the libraries and what may be done in each.",
    "Finding things: users organise topics with collections and tags. When exploring a topic or finding little, " +
      "filter zotero_search by what zotero_list_collections and zotero_list_tags show. The user's notes and PDF highlights: zotero_get_notes. " +
      "Passages inside the files, to quote or check a source: zotero_search_fulltext.",
    ...(limits.readOnly ? [READ_ONLY] : [CHANGING_THINGS + (limits.libraries === "all" ? "" : SOME_LIBRARIES), limits.changesAtStart ? SWITCHED_ON : SWITCHED_OFF]),
    "In the Zotero program: zotero_select and zotero_open show an item, a collection or a file there. " +
      "Use them when the user asks to see it in Zotero, not as a side effect of reading.",
    "Formatting: zotero_cite for references and bibliographies, zotero_export for RIS or BibTeX. Do not write them yourself.",
    "When a tool fails: if the answer says Zotero asked the app to wait, tell the user how long and do not try again sooner. Otherwise call zotero_status.",
  ].join("\n");
}

/** The instructions of a server as it starts with nothing set: it may add to every library its key allows, and changing waits for the user */
export const INSTRUCTIONS = instructionsFor({ readOnly: false, libraries: "all", changesAtStart: false });

/** Every request to Zotero goes through this, so the app keeps to the pace Zotero asks of its clients (rate-limit.ts) */
export const zoteroPacer = createPacer();

// ── Config ────────────────────────────────────────────────────────────────────

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

function getDefaultLibrary(): LibrarySpec {
  const def = (process.env.ZOTERO_DEFAULT_LIBRARY ?? "user").trim();
  if (def === "user" || def === "") return { type: "user", id: requireEnv("ZOTERO_USER_ID") };
  return { type: "group", id: def };
}

function resolveLibrary(input?: LibraryInput): LibrarySpec {
  if (!input) return getDefaultLibrary();
  if (input === "user") return { type: "user", id: requireEnv("ZOTERO_USER_ID") };
  // Group ID as string
  return { type: "group", id: String(input) };
}

export function listConfiguredLibraries(): Array<{ type: "user" | "group"; id: string; label: string }> {
  const out: Array<{ type: "user" | "group"; id: string; label: string }> = [];
  if (process.env.ZOTERO_USER_ID) {
    out.push({ type: "user", id: process.env.ZOTERO_USER_ID, label: "My Library" });
  }
  const groups = (process.env.ZOTERO_GROUP_IDS ?? "")
    .split(",").map(s => s.trim()).filter(Boolean);
  for (const g of groups) out.push({ type: "group", id: g, label: `Group ${g}` });
  return out;
}

// Group libraries are shown by name. Names are looked up once and kept; a
// group that cannot be read keeps its number.
const groupNames = new Map<string, string>();

async function learnGroupName(id: string): Promise<void> {
  if (groupNames.has(id)) return;
  try {
    const { body } = await zoteroFetch({ type: "group", id }, "");
    const name = (body as { data?: { name?: unknown } }).data?.name;
    if (typeof name === "string" && name.trim()) groupNames.set(id, name.trim());
  } catch {
    // keep the number
  }
}

/** A library as the view lists it: its name, and what may be done in it now */
export interface ListedLibrary extends Switches {
  type: "user" | "group";
  id: string;
  label: string;
  /** False when the server's settings do not let the app change this library at all, so it has no switches */
  withinLimits: boolean;
}

/** The libraries named in the settings, by name, each with what the settings and the user's switches allow in it now. */
export async function listLibraries(): Promise<ListedLibrary[]> {
  const libs = listConfiguredLibraries();
  await Promise.all(libs.filter(l => l.type === "group").map(l => learnGroupName(l.id)));
  const limits = currentWriteLimits();
  return libs.map(l => {
    const id = l.type === "user" ? "user" : l.id;
    return { ...l, label: l.type === "group" && groupNames.has(l.id) ? groupNames.get(l.id)! : l.label, withinLimits: withinLimits(limits, id), ...switchesNow(id, limits) };
  });
}

/** The library the view opens first: "user", or a group's ID. */
export function defaultLibraryId(): string {
  const def = (process.env.ZOTERO_DEFAULT_LIBRARY ?? "user").trim();
  if (def && def !== "user") return def;
  if (process.env.ZOTERO_USER_ID) return "user";
  return listConfiguredLibraries()[0]?.id ?? "user";
}

// ── Types ─────────────────────────────────────────────────────────────────────

export type LibraryInput = "user" | string; // "user" or group ID
interface LibrarySpec { type: "user" | "group"; id: string; }

// ── What the app may change ───────────────────────────────────────────────────
//
// The key decides what Zotero allows. Within that (write-limits.ts): adding is on
// when the server starts and changing or removing is off, the user switches either
// for a library in the view, and the settings can leave libraries out or make the
// whole server read only.

// True when the server accepts requests from other computers (main.ts). There it is read only unless told otherwise.
let openToOtherComputers = false;
export function setOpenToOtherComputers(open: boolean): void {
  openToOtherComputers = open;
}

/** The limits on what the app may change, as the settings stand now. */
export const currentWriteLimits = (): WriteLimits => writeLimits(process.env, { hosted: openToOtherComputers });

// What the user has switched in the view, by library ("user" or a group's number). It is kept
// only in memory, so everything goes back to how the server starts when it starts again.
const switched = new Map<string, Partial<Switches>>();

/** What may be done in a library now */
export const switchesNow = (library: string, limits: WriteLimits = currentWriteLimits()): Switches => switchesFor(limits, library, switched.get(library));

/** Forgets what the user switched, as a restart does. For tests. */
export function forgetSwitches(): void {
  switched.clear();
}

const libraryId = (lib: LibrarySpec): string => (lib.type === "user" ? "user" : lib.id);
/** A library as a person would name it. A group whose name has not been read yet is named by its number. */
const libraryLabel = (id: string): string => (id === "user" ? "“My Library”" : groupNames.has(id) ? `“${groupNames.get(id)}” (group ${id})` : `group ${id}`);

export interface SwitchResult extends Partial<Switches> {
  ok: boolean;
  message: string;
  library?: string;
}

/**
 * Switches adding, or changing and removing, on or off for one library. Only
 * the view's switches call this (the tool is hidden from the model), so the
 * choice is the user's. It lasts until the server starts again.
 */
export function setSwitches(libInput: LibraryInput | undefined, input: { additions?: boolean; changes?: boolean }): SwitchResult {
  const limits = currentWriteLimits();
  const id = libraryId(resolveLibrary(libInput));
  if (!withinLimits(limits, id)) {
    return { ok: false, library: id, ...switchesNow(id, limits), message: `Nothing was switched. ${limits.readOnly ? writeLimitsSaid(limits) : `The server's settings do not let it change ${libraryLabel(id)} (ZOTERO_WRITE_LIBRARIES).`}` };
  }
  if (input.additions === undefined && input.changes === undefined) return { ok: false, library: id, ...switchesNow(id, limits), message: "Nothing was switched: say what to switch, additions or changes." };
  const next = { ...switched.get(id) };
  if (input.additions !== undefined) next.additions = input.additions;
  if (input.changes !== undefined) next.changes = input.changes;
  switched.set(id, next);
  const now = switchesNow(id, limits);
  const said = [
    input.additions === undefined ? "" : `Additions are ${now.additions ? "on" : "off"}`,
    input.changes === undefined ? "" : `${input.additions === undefined ? "Changes" : "changes"} and removals are ${now.changes ? "on" : "off"}`,
  ].filter(Boolean).join(" and ");
  return { ok: true, library: id, ...now, message: `${said} for ${libraryLabel(id)}, until the server starts again.` };
}

const READ_ONLY_BECAUSE: Record<NonNullable<WriteLimits["readOnlyBecause"]>, string> = {
  setting: "This server is set to read only (ZOTERO_READ_ONLY=1), so it changes nothing in Zotero.",
  hosted: "This server can be reached from other computers, so it is read only and changes nothing in Zotero, unless ZOTERO_READ_ONLY=0 is set.",
  unclear: "ZOTERO_READ_ONLY is set to something that is neither on nor off, so this server changes nothing in Zotero until it is 1 or 0.",
};

/** Says why nothing may be changed, or where the app may add and what changing waits for. */
export function writeLimitsSaid(limits: WriteLimits): string {
  if (limits.readOnly) return READ_ONLY_BECAUSE[limits.readOnlyBecause ?? "setting"];
  if (limits.libraries !== "all" && limits.libraries.length === 0) return "The server's settings let it change no library: ZOTERO_WRITE_LIBRARIES names none that can be used.";
  const where = limits.libraries === "all" ? "every library the key allows" : `only ${limits.libraries.map(libraryLabel).join(", ")} (ZOTERO_WRITE_LIBRARIES)`;
  return limits.changesAtStart
    ? `This server may add to, change and remove from ${where} (ZOTERO_ALLOW_CHANGES=1). The user can switch either off for a library in the Zotero view.`
    : `This server may add to ${where}. Changing or removing what is already there is off until the user switches it on for a library in the Zotero view, and goes off again when the server starts again.`;
}

/** Says what the user has switched away from how the server started, or nothing when nothing was. */
function switchesSaid(limits: WriteLimits): string {
  if (limits.readOnly) return "";
  const said: string[] = [];
  for (const id of switched.keys()) {
    const now = switchesNow(id, limits);
    if (!withinLimits(limits, id)) continue;
    if (now.changes !== limits.changesAtStart) said.push(`changes and removals are ${now.changes ? "on" : "off"} for ${libraryLabel(id)}`);
    if (!now.additions) said.push(`additions are off for ${libraryLabel(id)}`);
  }
  return said.length === 0 ? "" : `Switched by the user for now: ${said.join("; ")}.`;
}

/**
 * Called before a tool changes a library, and before it reads anything for the
 * change. Throws when the settings or the user's switches do not allow that
 * kind of change, saying what the user can do.
 */
function requireMay(lib: LibrarySpec, kind: ChangeKind): void {
  const limits = currentWriteLimits();
  const id = libraryId(lib);
  if (limits.readOnly) throw new Error(`Nothing was changed. ${writeLimitsSaid(limits)} Only the user can change that, in the server's settings.`);
  if (!withinLimits(limits, id)) {
    const names = limits.libraries === "all" || limits.libraries.length === 0 ? "no library that can be used" : `only ${limits.libraries.map(libraryLabel).join(", ")}`;
    throw new Error(`Nothing was changed. The server's settings do not let it change ${libraryLabel(id)}: ZOTERO_WRITE_LIBRARIES names ${names}. ` +
      `To allow it, the user adds ${id} to ZOTERO_WRITE_LIBRARIES in the server's settings and starts the server again.`);
  }
  const now = switchesNow(id, limits);
  if (kind === "add" ? now.additions : now.changes) return;
  throw new Error(kind === "add"
    ? `Nothing was added. The user has switched additions off for ${libraryLabel(id)}. Only they can switch them on again, with the “Additions” switch in the Zotero view (zotero_view shows it).`
    : `Nothing was changed. Changing or removing what is already there is switched off for ${libraryLabel(id)}. ${now.additions ? "Adding is still allowed." : "Adding is switched off too."} ` +
      "Only the user can switch it on, with the “Changes and removals” switch in the Zotero view (zotero_view shows it); it stays on until the server starts again. " +
      "Where no view is shown, ZOTERO_ALLOW_CHANGES=1 in the server's settings starts the server with it on.");
}

/** The library a writing tool is to work on, once that kind of change (or each of several) is known to be allowed there. */
function libraryToChange(input: LibraryInput | undefined, ...kinds: ChangeKind[]): LibrarySpec {
  const lib = resolveLibrary(input);
  for (const kind of kinds) requireMay(lib, kind);
  return lib;
}

export interface ZoteroCollection {
  key: string;
  version: number;
  /** `deleted` is true on a collection in the trash; Zotero lists those among the others */
  data: { key: string; name: string; parentCollection: string | false; relations?: Record<string, unknown>; deleted?: boolean; };
  meta?: { numItems?: number; numCollections?: number; };
}

interface ZoteroItemRaw {
  key: string;
  version: number;
  data: Record<string, unknown> & {
    itemType: string;
    title?: string;
    creators?: Array<{ creatorType: string; firstName?: string; lastName?: string; name?: string }>;
    abstractNote?: string;
    date?: string;
    publicationTitle?: string;
    bookTitle?: string;
    DOI?: string;
    url?: string;
    tags?: Array<{ tag: string; type?: number }>;
    collections?: string[];
    parentItem?: string;
    note?: string;
    linkMode?: string;
    contentType?: string;
    filename?: string;
  };
  meta?: { creatorSummary?: string; parsedDate?: string; numChildren?: number };
}

export interface SimpleItem {
  key: string;
  version: number;
  itemType: string;
  title: string;
  creators: string[];
  year: string;
  publicationTitle: string;
  abstractNote: string;
  doi: string;
  url: string;
  tags: string[];
  collections: string[];
  parentItem?: string;
  numChildren: number;
  /** Where to look for full text through a library; null when the item has nothing to look it up by, or links are off */
  full_text: FullTextLink | null;
  dateAdded?: string;
  dateModified?: string;
}

// ── Zotero helpers ────────────────────────────────────────────────────────────

function prefix(lib: LibrarySpec): string {
  return lib.type === "user" ? `/users/${lib.id}` : `/groups/${lib.id}`;
}

async function zoteroFetch(
  lib: LibrarySpec,
  endpoint: string,
  opts: { method?: string; body?: unknown; query?: Record<string, string | number | string[] | undefined>; extraHeaders?: Record<string, string> } = {},
): Promise<{ res: Response; body: unknown }> {
  const apiKey = requireEnv("ZOTERO_API_KEY");
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    // A list is sent as the same name several times, which is how Zotero is asked for "all of these"
    if (Array.isArray(v)) for (const one of v) { if (one !== "") qs.append(k, one); }
    else if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
  }
  const url = `${ZOTERO_API}${prefix(lib)}${endpoint}${qs.toString() ? "?" + qs.toString() : ""}`;
  const headers: Record<string, string> = {
    "Zotero-API-Key":     apiKey,
    "Zotero-API-Version": "3",
    ...(opts.extraHeaders ?? {}),
  };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const sent = toZotero(opts.method);
  const res = await reached(zoteroPacer.fetch(url, {
    method:  opts.method ?? "GET",
    headers,
    body:    opts.body === undefined ? undefined : JSON.stringify(opts.body),
  }), sent);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const status = `Zotero API ${res.status} ${res.statusText}`.trim();
    // A server that broke down over a change may have made it first. 503 is left out: it means the request was turned away.
    if (sent.changes && res.status >= 500 && res.status !== 503) throw new Unconfirmed(status);
    throw new Error(`${status}: ${text.slice(0, 300)}`);
  }
  // A successful change is answered with no content at all, whatever its headers say
  const text = res.status === 204 ? "" : await replyText(res, sent);
  if (!text.trim()) return { res, body: text };
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("json")) return { res, body: replyJson(text, sent) };
  // Only a request that names a format, such as RIS or a bibliography, is answered with anything but JSON
  if (!opts.query?.format) throw unreadable(sent);
  return { res, body: text };
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

export function simplifyItem(raw: ZoteroItemRaw): SimpleItem {
  const d = raw.data;
  const creators = (d.creators ?? []).map(c =>
    c.name ?? [c.firstName, c.lastName].filter(Boolean).join(" ")
  ).filter(Boolean) as string[];
  const year = (d.date ?? raw.meta?.parsedDate ?? "").match(/\b(1[89]\d{2}|20\d{2})\b/)?.[1] ?? "";
  return {
    key:              raw.key,
    version:          raw.version,
    itemType:         d.itemType,
    // Zotero stores a missing title as an empty string, not as nothing
    title:            d.title?.trim() || (d.itemType === "note" ? noteSnippet(String(d.note ?? "")) : "(untitled)"),
    creators,
    year,
    publicationTitle: d.publicationTitle ?? d.bookTitle ?? "",
    abstractNote:     d.abstractNote ?? "",
    doi:              d.DOI ?? "",
    url:              d.url ?? "",
    tags:             (d.tags ?? []).map(t => t.tag),
    collections:      d.collections ?? [],
    parentItem:       d.parentItem,
    numChildren:      raw.meta?.numChildren ?? 0,
    full_text:        d.itemType === "note" || d.itemType === "attachment" ? null : fullTextLink({
      doi: d.DOI || /^\s*DOI:\s*(\S+)\s*$/im.exec(str(d.extra))?.[1],
      pmid: pmidFromExtra(d.extra),
      title: d.title, journal: d.publicationTitle ?? d.bookTitle, year, author: creators[0],
      volume: str(d.volume), issue: str(d.issue), firstPage: str(d.pages).split(/[-–]/)[0].trim(), type: d.itemType,
    }),
    dateAdded:        (d as Record<string, unknown>).dateAdded as string | undefined,
    dateModified:     (d as Record<string, unknown>).dateModified as string | undefined,
  };
}

// The few character references Zotero's note editor writes; "&amp;" is one match like the rest, so "&amp;lt;" stays "&lt;"
const ENTITIES: Record<string, string> = { "&nbsp;": " ", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };
const ENTITY = /&(?:nbsp|lt|gt|quot|#39|amp);/g;

/** A note's HTML as plain text, with paragraphs kept as lines. */
export function noteText(html: string, max = 4000): string {
  const text = html
    .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6])\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(ENTITY, (whole) => ENTITIES[whole])
    .replace(/[ \t]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{2,}/g, "\n").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function noteSnippet(html: string): string {
  const text = html.replace(/<[^>]+>/g, " ").replace(ENTITY, (whole) => ENTITIES[whole]).replace(/\s+/g, " ").trim();
  return text.length > 80 ? text.slice(0, 77) + "..." : text || "(empty note)";
}

// ── Status ────────────────────────────────────────────────────────────────────

/** A request to Zotero that is not about one library, such as what the API key may do. */
async function zoteroGet(endpoint: string): Promise<unknown> {
  const sent = toZotero();
  const res = await reached(zoteroPacer.fetch(`${ZOTERO_API}${endpoint}`, {
    headers: { "Zotero-API-Key": requireEnv("ZOTERO_API_KEY"), "Zotero-API-Version": "3" },
  }), sent);
  if (!res.ok) throw new Error(`Zotero API ${res.status} ${res.statusText}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
  return replyJson(await replyText(res, sent), sent);
}

export interface StatusLibrary {
  /** What to pass as a tool's `library` argument */
  library: string;
  type: "user" | "group";
  name: string;
  /** Named in the server's settings, so it appears in the view */
  configured: boolean;
  /** The library a tool works on when given none */
  default: boolean;
  read: boolean;
  /** Whether this app may change it at all: the key's permission, a group's own rule, and the server's own settings */
  write: boolean;
  /** Whether the key and the group's rule would allow changes, the server's settings aside */
  keyAllowsWrite: boolean;
  /** Whether the app may add to it now: `write`, and additions not switched off by the user */
  additions: boolean;
  /** Whether the app may change or remove what is in it now: `write`, and switched on by the user or by ZOTERO_ALLOW_CHANGES */
  changes: boolean;
}

export interface StatusResult {
  ok: boolean;
  message: string;
  app: { name: string; version: string };
  /** The Zotero account the API key belongs to. Absent when Zotero could not be asked. */
  account?: { userID: string; username: string };
  /** What the key may do in the personal library */
  permissions?: { read: boolean; write: boolean; notes: boolean; files: boolean };
  libraries: StatusLibrary[];
  /** What the server's own settings let it change: nothing when read only, otherwise "all" or the libraries listed; and whether changing and removing start switched on */
  writing: { readOnly: boolean; libraries: "all" | string[]; changesAtStart: boolean; said: string };
  /** Whether changes are recorded so zotero_undo can reverse them, where, and how many are recorded */
  undo: { recording: boolean; file?: string; changes?: number };
  /** What is wrong and what to do about it. Empty when all is well. */
  problems: string[];
}

interface KeyInfo {
  userID?: number;
  username?: string;
  access?: {
    user?: { library?: boolean; write?: boolean; notes?: boolean; files?: boolean };
    groups?: Record<string, { library?: boolean; write?: boolean }>;
  };
}

interface GroupInfo {
  id: number;
  data?: { name?: string; owner?: number; libraryEditing?: string };
  meta?: { isAdmin?: boolean };
}

/**
 * Whether Zotero can be reached, whose key this is, which libraries it reaches
 * and what it may do in each, and whether undo is recording. It only reads, and
 * it reports what is wrong instead of failing, so it can be called when another
 * tool has failed. The key itself is never part of the answer.
 */
export async function getStatus(): Promise<StatusResult> {
  const limits = currentWriteLimits();
  const problems: string[] = [...limits.problems];
  const writing = (): StatusResult["writing"] => ({ readOnly: limits.readOnly, libraries: limits.readOnly ? [] : limits.libraries, changesAtStart: limits.changesAtStart, said: writeLimitsSaid(limits) });
  // What may be done in a library now, given whether the key allows changes there
  const allowed = (id: string, keyAllowsWrite: boolean): Pick<StatusLibrary, "write" | "keyAllowsWrite" | "additions" | "changes"> => {
    const now = switchesNow(id, limits);
    return { write: keyAllowsWrite && withinLimits(limits, id), keyAllowsWrite, additions: keyAllowsWrite && now.additions, changes: keyAllowsWrite && now.changes };
  };
  const app = { name: APP_NAME, version: APP_VERSION };
  const configuredGroups = new Set(listConfiguredLibraries().filter(l => l.type === "group").map(l => l.id));
  const defaultId = defaultLibraryId();
  const envUser = (process.env.ZOTERO_USER_ID ?? "").trim();

  const undo: StatusResult["undo"] = { recording: false };
  const file = changeLogFile();
  if (file) {
    undo.recording = true;
    undo.file = file;
    try {
      undo.changes = (await readChanges(file)).changes.length;
    } catch (e) {
      problems.push(`The change log at ${file} cannot be read (${errMsg(e)}), so zotero_undo will not work until it can.`);
    }
  }

  let key: KeyInfo | undefined;
  if (!process.env.ZOTERO_API_KEY) {
    problems.push("ZOTERO_API_KEY is not set. Make a key at zotero.org/settings/keys and put it in the server's settings.");
  } else {
    try {
      key = await zoteroGet("/keys/current") as KeyInfo;
    } catch (e) {
      const text = errMsg(e);
      problems.push(/Zotero API 403/.test(text) ? "Zotero does not accept the API key: it may have been deleted or mistyped. Make a new one at zotero.org/settings/keys and put it in ZOTERO_API_KEY."
        : /^Zotero (asked|refused)/.test(text) ? text
        : `Zotero could not be reached: ${text}`);
    }
  }
  if (!key) {
    // Without the key's details only the settings can be reported
    const libraries: StatusLibrary[] = listConfiguredLibraries().map(l => ({
      library: l.type === "user" ? "user" : l.id, type: l.type, name: l.label, configured: true, default: (l.type === "user" ? "user" : l.id) === defaultId, read: false, ...allowed(l.type === "user" ? "user" : l.id, false),
    }));
    return { ok: false, app, libraries, writing: writing(), undo, problems, message: `Zotero could not be checked. ${problems.join(" ")}` };
  }

  const userID = String(key.userID ?? "");
  const mine = key.access?.user ?? {};
  const permissions = { read: mine.library === true, write: mine.write === true, notes: mine.notes === true, files: mine.files === true };
  if (!envUser) problems.push(`ZOTERO_USER_ID is not set, so the personal library cannot be used. This key belongs to user ${userID}: put that number in ZOTERO_USER_ID.`);
  else if (envUser !== userID) problems.push(`ZOTERO_USER_ID is ${envUser}, but this key belongs to user ${userID}. Requests for the personal library will be refused until they match.`);
  if (!permissions.read) problems.push("The key may not read the personal library. Allow library access for it at zotero.org/settings/keys.");

  const libraries: StatusLibrary[] = [{
    library: "user", type: "user", name: "My Library", configured: envUser !== "", default: defaultId === "user", read: permissions.read,
    ...allowed("user", permissions.read && permissions.write),
  }];
  const groupAccess = key.access?.groups ?? {};
  let groups: GroupInfo[] = [];
  try {
    groups = await zoteroGet(`/users/${userID}/groups?limit=100`) as GroupInfo[];
  } catch (e) {
    problems.push(`The list of group libraries could not be read: ${errMsg(e)}`);
  }
  for (const g of groups) {
    const id = String(g.id);
    const access = groupAccess[id] ?? groupAccess.all ?? {};
    const name = g.data?.name?.trim() || `Group ${id}`;
    if (g.data?.name?.trim()) groupNames.set(id, name);
    // A group may let only its admins change its library, whatever the key allows
    const mayEdit = g.data?.libraryEditing !== "admins" || g.meta?.isAdmin === true || String(g.data?.owner ?? "") === userID;
    libraries.push({ library: id, type: "group", name, configured: configuredGroups.has(id), default: defaultId === id, read: access.library === true, ...allowed(id, access.library === true && access.write === true && mayEdit) });
  }
  for (const id of configuredGroups) {
    if (libraries.some(l => l.library === id)) continue;
    libraries.push({ library: id, type: "group", name: `Group ${id}`, configured: true, default: defaultId === id, read: false, ...allowed(id, false) });
    problems.push(`Group ${id} is named in ZOTERO_GROUP_IDS, but this account is not a member of it, or the key may not see it.`);
  }
  const unreadable = libraries.filter(l => l.configured && l.type === "group" && !l.read && !problems.some(p => p.includes(`Group ${l.library} `)));
  for (const l of unreadable) problems.push(`The key may not read the group “${l.name}” (${l.library}), which is named in ZOTERO_GROUP_IDS. Allow it at zotero.org/settings/keys.`);
  if (!libraries.some(l => l.default)) problems.push(`The default library (ZOTERO_DEFAULT_LIBRARY=${defaultId}) is not one this key can reach.`);

  // A library the settings name for changes must be one the key can change
  if (!limits.byDefault && limits.libraries !== "all") {
    for (const id of limits.libraries) {
      const named = libraries.find(l => l.library === id);
      if (!named) problems.push(`ZOTERO_WRITE_LIBRARIES names group ${id}, which this key cannot reach.`);
      else if (!named.keyAllowsWrite) problems.push(`ZOTERO_WRITE_LIBRARIES names ${libraryLabel(id)}, but the key may not change it. Allow that at zotero.org/settings/keys, or take it off the list.`);
    }
  }

  const readable = libraries.filter(l => l.read);
  const writable = libraries.filter(l => l.keyAllowsWrite);
  const count = (n: number): string => (n === 1 ? "1 library" : `${n} libraries`);
  const said = [
    `Zotero is reachable as ${key.username || `user ${userID}`}.`,
    `The key can read ${count(readable.length)} and change ${writable.length === readable.length ? (readable.length === 1 ? "it" : "all of them") : count(writable.length)}.`,
    writeLimitsSaid(limits),
    switchesSaid(limits),
    undo.recording ? `Changes are recorded for undo${undo.changes !== undefined ? ` (${undo.changes} so far)` : ""}.` : "Undo is off (ZOTERO_CHANGE_LOG=off): changes are made without a record.",
    ...problems,
  ].filter(Boolean);
  return { ok: problems.length === 0, message: said.join(" "), app, account: { userID, username: key.username ?? "" }, permissions, libraries, writing: writing(), undo, problems };
}

// ── The change log ────────────────────────────────────────────────────────────
//
// Zotero's Web API has no undo, so every tool that changes a library writes
// down what it did (changes.ts), and zotero_undo reverses it from that record.

/** Where changes are recorded; null when the record is switched off. */
export const changeLogFile = (): string | null => changeLogPath(process.env, APP_DIR);

/**
 * Called before anything is changed. A change that could not be recorded could
 * not be undone, so it is not made. Does nothing when the record is switched off.
 */
async function requireChangeLog(): Promise<void> {
  const file = changeLogFile();
  if (!file) return;
  try {
    await checkWritable(file);
  } catch (e) {
    throw new Error(`Nothing was changed, because the change could not be recorded for undo: the change log at ${file} cannot be written (${errMsg(e)}). ` +
      `Set ZOTERO_CHANGE_LOG to a file that can be written, or to "off" to make changes without undo.`);
  }
}

/** What a tool that changed something adds to its answer */
export interface Recorded {
  /** The id zotero_undo takes to reverse this change */
  changeId?: string;
  /** Set when the change was made but could not be recorded */
  not_recorded?: string;
}

// The ids this server has given out. An id is made from the time and a random part, so two changes
// in the same millisecond could draw the same one, and undo would then take one change for the other.
const issuedChangeIds = new Set<string>();
function freshChangeId(): string {
  let id = newChangeId();
  while (issuedChangeIds.has(id)) id = newChangeId();
  issuedChangeIds.add(id);
  return id;
}

async function recordChange(lib: LibrarySpec, tool: string, summary: string, steps: Step[], undo?: { undoes: string; partial: boolean; interrupted: boolean }): Promise<Recorded> {
  const file = changeLogFile();
  if (!file) return {};
  const change: Change = {
    id: freshChangeId(), at: new Date().toISOString(), tool, library: { type: lib.type, id: lib.id }, summary, steps,
    ...(undo ? { undoes: undo.undoes, ...(undo.partial ? { partial: true } : {}), ...(undo.interrupted ? { interrupted: true } : {}) } : {}),
  };
  try {
    await appendChange(file, change);
    return { changeId: change.id };
  } catch (e) {
    return { not_recorded: `This change was made, but it could not be written to the change log (${errMsg(e)}), so zotero_undo cannot reverse it.` };
  }
}

/**
 * The error to throw when a change failed. One that may have been made all the
 * same is recorded first, so that it can be undone: undo compares each item
 * with the record, and does nothing where the change was never made.
 */
async function recordUnconfirmed(e: unknown, lib: LibrarySpec, tool: string, summary: string, steps: Step[]): Promise<unknown> {
  if (!(e instanceof Unconfirmed)) return e;
  const { changeId, not_recorded } = await recordChange(lib, tool, `${summary} (not confirmed by Zotero)`, steps);
  if (changeId) return new Error(`${e.message} If it was made, zotero_undo reverses it (changeId ${changeId}).`, { cause: e });
  return not_recorded ? new Error(`${e.message} It could not be written to the change log, so zotero_undo cannot reverse it.`, { cause: e }) : e;
}

// ── Changing many things at once ──────────────────────────────────────────────

/** One item or collection to change: its key, the version it was read at, and what it is to have */
interface LibraryWrite { what: "item" | "collection"; body: Record<string, unknown> & { key: string; version: number } }

interface Written<W> {
  done: W[];
  /** Turned down by Zotero, one by one */
  refused: { write: W; code?: number; message?: string }[];
  /** Sent, but the answer never came: these may or may not have been changed */
  unconfirmed: W[];
  /** Never sent, because a request before them failed or time ran out */
  notSent: W[];
  /** What stopped the work partway */
  error?: unknown;
}

/**
 * Changes items and collections, 50 a request, the items first. When a request
 * fails the rest are not sent, and what is already done is returned with the
 * error, so that the caller can record it: thrown away, it could not be
 * undone. Throws only when nothing can have been changed. `goOn` is asked
 * before every request but the first.
 */
async function writeAll<W extends LibraryWrite>(lib: LibrarySpec, writes: W[], goOn: () => boolean = () => true): Promise<Written<W>> {
  const out: Written<W> = { done: [], refused: [], unconfirmed: [], notSent: [] };
  let begun = false;
  for (const what of ["item", "collection"] as const) {
    for (const chunk of inBatches(writes.filter(w => w.what === what))) {
      if (out.error !== undefined || (begun && !goOn())) { out.notSent.push(...chunk); continue; }
      begun = true;
      try {
        const { body } = await zoteroFetch(lib, what === "item" ? "/items" : "/collections", { method: "POST", body: chunk.map(w => w.body) });
        const refused = (body as { failed?: Record<string, { code?: number; message?: string }> } | null)?.failed ?? {};
        chunk.forEach((write, index) => (refused[index] ? out.refused.push({ ...refused[index], write }) : out.done.push(write)));
      } catch (e) {
        out.error = e;
        (e instanceof Unconfirmed ? out.unconfirmed : out.notSent).push(...chunk);
      }
    }
  }
  if (out.error !== undefined && out.done.length === 0 && out.unconfirmed.length === 0) throw out.error;
  return out;
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** "50 items", "2 collections", or "1 item and 2 collections" */
const countWrites = (writes: LibraryWrite[]): string => (["item", "collection"] as const)
  .map(what => ({ what, n: writes.filter(w => w.what === what).length })).filter(c => c.n > 0).map(c => count(c.n, c.what)).join(" and ");

/** For the summary of a change that stopped partway: what it may have changed besides. */
const perhapsAlso = (unconfirmed: LibraryWrite[]): string => (unconfirmed.length > 0 ? ` (and perhaps ${countWrites(unconfirmed)} more, not confirmed by Zotero)` : "");

/** How work that stopped partway is told: why, what is not known, and what was not reached. Empty when it was not stopped by an error. */
function stoppedPartway({ error, unconfirmed, notSent }: Written<LibraryWrite>): string {
  if (error === undefined) return "";
  const why = (error instanceof Unconfirmed ? error.what : errMsg(error)).replace(/\.$/, "");
  return [`This stopped partway: ${why}.`,
    unconfirmed.length > 0 ? `${countWrites(unconfirmed)} may or may not have been changed: ${unconfirmed.map(w => w.body.key).join(", ")}.` : "",
    notSent.length > 0 ? `${countWrites(notSent)} not reached.` : ""].filter(Boolean).join(" ");
}

/** A title inside a sentence */
const named = (title: string): string => `“${title.length > 80 ? `${title.slice(0, 79)}…` : title}”`;

const COVERS = "Only changes made through this app on this computer are recorded. Changes made in Zotero itself, or by this app running somewhere else, are not listed and cannot be undone here.";

async function libraryName(lib: Change["library"]): Promise<string> {
  if (lib.type === "user") return "My Library";
  await learnGroupName(lib.id);
  return groupNames.has(lib.id) ? `${groupNames.get(lib.id)} (group ${lib.id})` : `Group ${lib.id}`;
}

export interface ChangeLine {
  changeId: string;
  /** When it was made */
  at: string;
  tool: string;
  library: string;
  summary: string;
  /** in effect, undone, or partly undone */
  status: ChangeStatus;
  /** For an undo: the change it reversed */
  undoes?: string;
  /** Each item touched and what happened to it, with values before and after */
  what: string[];
}

export interface ChangeList {
  ok: boolean;
  message?: string;
  /** The newest first */
  changes: ChangeLine[];
  /** How many changes are recorded, or how many touched the item asked about */
  total: number;
  covers: string;
}

/** The changes the app has recorded, the newest first. Reads only the app's own record. */
export async function listChanges(input: { limit?: number; itemKey?: string } = {}): Promise<ChangeList> {
  const file = changeLogFile();
  if (!file) return { ok: false, changes: [], total: 0, covers: COVERS, message: "The change log is switched off (ZOTERO_CHANGE_LOG=off), so changes are not recorded and cannot be undone." };
  const { changes, unreadable } = await readChanges(file);
  const status = statuses(changes);
  const itemKey = input.itemKey?.trim();
  const wanted = itemKey ? changes.filter(c => c.steps.some(s => s.itemKey === itemKey)) : changes;
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
  const lines: ChangeLine[] = [];
  for (const c of [...wanted].reverse().slice(0, limit)) {
    lines.push({
      changeId: c.id, at: c.at, tool: c.tool, library: await libraryName(c.library), summary: c.summary,
      status: status.get(c.id) ?? "in effect", ...(c.undoes ? { undoes: c.undoes } : {}), what: describeSteps(c.steps),
    });
  }
  const said: string[] = [];
  if (wanted.length === 0) said.push(itemKey ? `No recorded change touched the item or collection ${itemKey}.` : "No changes have been recorded yet.");
  if (unreadable > 0) said.push(`${unreadable} ${unreadable === 1 ? "line" : "lines"} of the change log could not be read and ${unreadable === 1 ? "was" : "were"} left out.`);
  return { ok: true, changes: lines, total: wanted.length, covers: COVERS, ...(said.length > 0 ? { message: said.join(" ") } : {}) };
}

export interface UndoResult extends Recorded {
  ok: boolean;
  message: string;
  /** True when nothing was changed because only a preview was asked for */
  preview?: boolean;
  /** The change that was, or would be, reversed */
  undid?: { changeId: string; at: string; tool: string; summary: string; library: string };
  /** What was put back, item by item */
  reversed: string[];
  /** Parts that needed nothing, because they were already as they had been */
  unchanged: string[];
  /** Parts that were left alone, and why */
  not_undone: { itemKey: string; what: string; reason: string }[];
}

/** An undo's own line in the record: undoing an undo puts the change back. */
const undoSummary = (summary: string): string =>
  summary.startsWith("Undid: ") ? `Redid: ${summary.slice(7)}` : summary.startsWith("Redid: ") ? `Undid: ${summary.slice(7)}` : `Undid: ${summary}`;

/**
 * Reverses one recorded change: the newest that still stands, or the one named.
 * Fields, tags and collections are put back as they were, and an item the app
 * added is moved to the trash, never deleted. Only what the change did is
 * reversed, and only where the item is still as the change left it. The undo
 * is recorded as a change too, so it can itself be undone.
 */
export async function undoChange(input: { changeId?: string; preview?: boolean } = {}): Promise<UndoResult> {
  const none = { reversed: [], unchanged: [], not_undone: [] };
  const file = changeLogFile();
  if (!file) return { ok: false, ...none, message: "The change log is switched off (ZOTERO_CHANGE_LOG=off), so there is no record to undo from." };
  const { changes } = await readChanges(file);
  const status = statuses(changes);
  const wanted = input.changeId?.trim();
  const target = wanted ? changes.find(c => c.id === wanted) : lastUndoable(changes);
  if (!target) {
    return { ok: false, ...none, message: wanted ? `No recorded change has the id ${wanted}. Use zotero_list_changes to see the changes and their ids.`
      : changes.length === 0 ? "There is nothing to undo: no changes have been recorded yet."
      : "There is nothing left to undo: no recorded change is still in effect. To put a change back, undo its undo by giving that changeId (see zotero_list_changes)." };
  }
  const lib: LibrarySpec = target.library;
  // Undoing a change only puts things back, so it is allowed whatever is switched off, and in a library the
  // app may no longer change. Undoing an undo makes the first change again, and that has to be allowed like
  // any other change of its kind: an addition where adding is on, anything else where changing is.
  let undosDeep = 0;
  let first: Change = target;
  for (let at: Change | undefined = target; at?.undoes; at = changes.find(c => c.id === at?.undoes)) {
    undosDeep++;
    first = changes.find(c => c.id === at?.undoes) ?? first;
  }
  if (currentWriteLimits().readOnly || undosDeep % 2 === 1) requireMay(lib, ADDING_TOOLS.has(first.tool) ? "add" : "change");
  const undid = { changeId: target.id, at: target.at, tool: target.tool, summary: target.summary, library: await libraryName(target.library) };
  if (status.get(target.id) === "undone") {
    const by = [...changes].reverse().find(c => c.undoes === target.id && !c.partial && status.get(c.id) === "in effect");
    return { ok: false, ...none, undid, message: `This change has already been undone${by ? ` (by ${by.id})` : ""}. To put it back, undo that undo by giving its changeId.` };
  }

  // What the change touched, as it is now, the trash included: something this app added may have been moved there since
  const targets = [...new Map(target.steps.map(s => [`${onCollection(s) ? "collection" : "item"} ${s.itemKey}`, { id: `${onCollection(s) ? "collection" : "item"} ${s.itemKey}`, key: s.itemKey, collection: onCollection(s) }])).values()];
  const current = new Map<string, { version: number; data: Record<string, unknown> }>();
  for (const chunk of inBatches(targets.filter(t => !t.collection).map(t => t.key))) {
    const { body } = await zoteroFetch(lib, "/items", { query: { itemKey: chunk.join(","), includeTrashed: 1, limit: 50 } });
    for (const raw of body as ZoteroItemRaw[]) current.set(`item ${raw.key}`, raw);
  }
  for (const chunk of inBatches(targets.filter(t => t.collection).map(t => t.key))) {
    const { body } = await zoteroFetch(lib, "/collections", { query: { collectionKey: chunk.join(","), limit: 100 } });
    for (const raw of body as ZoteroCollection[]) current.set(`collection ${raw.key}`, raw);
  }
  // An item can only be put back in a collection that is still there, and so can a collection
  const putBackIn = [...new Set(target.steps.flatMap(s => (s.kind === "collections" ? s.removed
    : s.kind === "fields" && onCollection(s) ? s.changes.filter(c => c.field === "parentCollection" && typeof c.from === "string" && c.from).map(c => c.from as string) : [])))];
  let collections: Set<string> | null = null;
  if (putBackIn.length > 0) {
    collections = new Set();
    for (const chunk of inBatches(putBackIn)) {
      const { body } = await zoteroFetch(lib, "/collections", { query: { collectionKey: chunk.join(","), limit: 100 } });
      for (const c of body as ZoteroCollection[]) collections.add(c.key);
    }
  }

  const unchanged: string[] = [];
  const not_undone: UndoResult["not_undone"] = [];
  const writes: Array<LibraryWrite & { id: string }> = [];
  const doneFor = new Map<string, Step[]>();
  for (const { id, key, collection } of targets) {
    const what = collection ? "collection" : "item";
    const raw = current.get(id);
    if (!raw) { not_undone.push({ itemKey: key, what, reason: "it is no longer in the library" }); continue; }
    // The last thing done to it is the first put back
    let data: Record<string, unknown> = { ...raw.data };
    const patch: Record<string, unknown> = {};
    const done: Step[] = [];
    for (const step of target.steps.filter(s => s.itemKey === key && onCollection(s) === collection).reverse()) {
      const plan = planUndo(step, data, collections);
      Object.assign(patch, plan.patch);
      data = { ...data, ...plan.patch };
      if (plan.done) done.push(plan.done);
      unchanged.push(...plan.already.map(a => `${key}: ${a}`));
      not_undone.push(...plan.skipped.map(sk => ({ itemKey: key, ...sk })));
    }
    if (done.length === 0) continue;
    // A collection is sent whole (it has only a name, a place and its relations), so nothing depends on what Zotero does with a part left out
    writes.push({ id, what, body: collection ? { key, version: raw.version, ...collectionBody(raw.data as ZoteroCollection["data"]), ...patch } : { key, version: raw.version, ...patch } });
    doneFor.set(id, done);
  }
  // An earlier undo of this change may have stopped partway. What it put back belongs to this undo now, so that undoing this one puts back all of it.
  const before = unfinishedUndo(changes, target.id, status)?.steps ?? [];
  const planned = (): Step[] => targets.flatMap(t => doneFor.get(t.id) ?? []);
  const withEarlier = (): Step[] => targets.flatMap(t => doneFor.get(t.id) ?? before.filter(s => s.itemKey === t.key && onCollection(s) === t.collection));
  const notUndoneText = (): string => not_undone.map(n => `${n.itemKey} ${n.what}: ${n.reason}`).join("; ");

  if (input.preview) {
    const steps = planned();
    return {
      ok: true, preview: true, undid, reversed: describeSteps(steps, 50), unchanged, not_undone,
      message: `Nothing has been changed yet. Undoing “${target.summary}” would reverse ${steps.length} of its ${target.steps.length} ${target.steps.length === 1 ? "part" : "parts"}.` +
        (not_undone.length > 0 ? ` Would be left alone: ${notUndoneText()}.` : ""),
    };
  }

  let stopped = "";
  let unsure: Step[] = [];
  if (writes.length > 0) {
    await requireChangeLog();
    // Each carries the version it was just read at, so an edit made at the same moment is refused, not overwritten
    const written = await writeAll(lib, writes);
    for (const { write, code, message } of written.refused) {
      doneFor.delete(write.id);
      not_undone.push({ itemKey: write.body.key, what: write.what, reason: code === 412 ? "it was changed somewhere else at the same moment; try the undo again" : message ?? "Zotero refused the change" });
    }
    // What may have been put back is recorded with what was: undoing this undo looks at each item before it changes it
    for (const write of written.notSent) doneFor.delete(write.id);
    stopped = stoppedPartway(written);
    unsure = written.unconfirmed.flatMap(w => doneFor.get(w.id) ?? []);
  }

  const steps = withEarlier();
  /** What Zotero confirmed, which is all that may be said to be put back */
  const sure = steps.filter(s => !unsure.includes(s));
  const interrupted = stopped !== "";
  const partial = not_undone.length > 0 || interrupted;
  if (steps.length === 0 && partial) {
    return { ok: false, undid, ...none, unchanged, not_undone,
      message: `Nothing was undone. ${notUndoneText()}. To undo an earlier change instead, give its changeId (see zotero_list_changes).` };
  }
  // With nothing left to reverse the change is still marked undone, so the next undo moves on to the one before it
  const recorded = await recordChange(lib, "zotero_undo", undoSummary(target.summary), steps, { undoes: target.id, partial, interrupted });
  const trashed = sure.filter(s => s.kind === "trashed" && !onCollection(s)).length;
  const trashedCollections = sure.filter(s => s.kind === "trashed" && onCollection(s)).length;
  const said = [
    steps.length === 0 ? `Nothing needed changing: everything “${target.summary}” did is already as it was before. It is now marked as undone.`
      // "Undid: …" for a change, "Redid: …" when it was an undo that was reversed
      : sure.length === 0 ? `It is not known whether “${target.summary}” was undone.`
      : partial ? `Partly undone: “${target.summary}”.` : `${undoSummary(target.summary)}.`,
    trashed > 0 ? `${trashed === 1 ? "The item is" : `${trashed} items are`} now in Zotero's trash, and can be restored from there.` : "",
    trashedCollections > 0 ? `${trashedCollections === 1 ? "The collection is" : `${trashedCollections} collections are`} now in Zotero's trash, and can be restored from there; the items that were in ${trashedCollections === 1 ? "it" : "them"} stay in the library.` : "",
    not_undone.length > 0 ? `Not undone: ${notUndoneText()}.` : "",
    interrupted ? `${stopped} To finish, run the undo again with changeId ${target.id}: what is already back is left as it is.` : "",
    recorded.changeId ? `To put the change back, undo this undo (changeId ${recorded.changeId}).` : "",
  ];
  return { ok: !partial, undid, reversed: describeSteps(sure, 50), unchanged, not_undone, ...recorded, message: said.filter(Boolean).join(" ") };
}

// ── Public API helpers (callable from main.ts + UI) ───────────────────────────

/** Every collection Zotero holds for a library, those in its trash among them. */
async function everyCollection(lib: LibrarySpec): Promise<ZoteroCollection[]> {
  const all: ZoteroCollection[] = [];
  let start = 0;
  while (true) {
    const { body } = await zoteroFetch(lib, "/collections", { query: { limit: 100, start } });
    const batch = body as ZoteroCollection[];
    all.push(...batch);
    if (batch.length < 100) break;
    start += batch.length;
  }
  return all;
}

/**
 * The collections of a library. Zotero lists the ones in its trash among the
 * others, marked `deleted`; they are left out here, as they are in Zotero's
 * own window, unless `trashed` asks for them instead.
 */
export async function listCollections(libInput?: LibraryInput, which: { trashed?: boolean } = {}): Promise<ZoteroCollection[]> {
  const all = await everyCollection(resolveLibrary(libInput));
  // A collection inside one that is in the trash is in the trash with it, whether or not it carries the mark itself
  const byKey = new Map(all.map(c => [c.key, c]));
  const inTrash = (c: ZoteroCollection): boolean => {
    for (let at: ZoteroCollection | undefined = c, depth = 0; at && depth < 50; depth++) {
      if (at.data.deleted) return true;
      at = at.data.parentCollection ? byKey.get(at.data.parentCollection) : undefined;
    }
    return false;
  };
  return all.filter(c => inTrash(c) === Boolean(which.trashed));
}

export interface CollectionRow { key: string; name: string; parentCollection: string | null; numItems: number; numCollections: number }

/** Collections as the tools and the view list them. Subcollections are counted from the list itself: Zotero's own count includes those in the trash. */
export function collectionRows(cols: ZoteroCollection[]): CollectionRow[] {
  const inside = new Map<string, number>();
  for (const c of cols) if (c.data.parentCollection) inside.set(c.data.parentCollection, (inside.get(c.data.parentCollection) ?? 0) + 1);
  return cols.map(c => ({ key: c.key, name: c.data.name, parentCollection: c.data.parentCollection || null, numItems: c.meta?.numItems ?? 0, numCollections: inside.get(c.key) ?? 0 }));
}

// ── Duplicates ────────────────────────────────────────────────────────────────

/** What is remembered of one library between calls, so that only the first reads all of it */
export interface LibraryScan {
  /** The library's version when it was last read: the next call asks only for what changed after it */
  version: number;
  items: Map<string, Candidate>;
  /** Worked out when first asked for, and again after the items change */
  sets: DuplicateSet[] | null;
  /** False until the whole library has been read once */
  complete: boolean;
  running?: Promise<void>;
  /** How far the first reading has come */
  read: number;
  of: number;
  /** Set when the library changed while it was being read, so an item may have been missed */
  unsure?: boolean;
  error?: string;
  how: "the whole library was read" | "only what changed since the last call was read" | "nothing had changed since the last call";
}
/** One per server: a library's items by "user/ID" or "group/ID" */
export type DuplicateScans = Map<string, LibraryScan>;

export interface DuplicateItem {
  key: string;
  itemType: string;
  title: string;
  creators: string[];
  year?: string;
  DOI?: string;
  ISBN?: string;
  dateAdded: string;
  /** How many notes and files the item has */
  numChildren: number;
  link: string;
}

export interface DuplicatesResult {
  ok: boolean;
  message: string;
  /** True when the library is still being read: ask again */
  scanning?: boolean;
  /** How many sets there are in all */
  total: number;
  start: number;
  sets: { matchedOn: MatchedOn[]; items: DuplicateItem[] }[];
  hasMore: boolean;
  /** How many items were compared, and how fresh the reading is */
  scanned?: { items: number; how: LibraryScan["how"] };
}

const NOT_COMPARED = new Set(["attachment", "note", "annotation"]);
const SCAN_PAGE = 100;

/** Reads every top-level item of the library, a hundred at a time, several pages at once. */
async function readWholeLibrary(lib: LibrarySpec, scan: LibraryScan): Promise<void> {
  const page = (start: number) => zoteroFetch(lib, "/items/top", { query: { itemType: "-attachment", limit: SCAN_PAGE, start, sort: "dateAdded", direction: "asc" } });
  const seen = new Set<string>();
  const take = (body: unknown): void => {
    for (const raw of body as ZoteroItemRaw[]) {
      seen.add(raw.key);
      if (!NOT_COMPARED.has(raw.data.itemType)) scan.items.set(raw.key, candidate(raw));
    }
    scan.read = seen.size;
  };
  const first = await page(0);
  const total = parseInt(first.res.headers.get("Total-Results") ?? "0", 10) || (first.body as unknown[]).length;
  scan.version = parseInt(first.res.headers.get("Last-Modified-Version") ?? "0", 10) || 0;
  scan.of = total;
  take(first.body);
  const starts: number[] = [];
  for (let start = SCAN_PAGE; start < total; start += SCAN_PAGE) starts.push(start);
  // The pacer lets four requests through at a time
  await Promise.all(starts.map(async start => take((await page(start)).body)));
  // Something added or removed meanwhile shifts the pages, and an item can slip between two of them
  scan.unsure = seen.size !== total;
  scan.complete = true;
  scan.sets = null;
  scan.how = "the whole library was read";
}

/** Brings what is remembered up to date: only the items changed since the last reading are asked for. */
async function readWhatChanged(lib: LibrarySpec, scan: LibraryScan): Promise<void> {
  let changed = false;
  let version = scan.version;
  for (let start = 0, total = 1; start < total; start += SCAN_PAGE) {
    // Items now in the trash are asked for too, so that they can be taken out of the comparison
    const { res, body } = await zoteroFetch(lib, "/items/top", { query: { since: scan.version, includeTrashed: 1, limit: SCAN_PAGE, start, sort: "dateAdded", direction: "asc" } });
    if (start === 0) {
      version = parseInt(res.headers.get("Last-Modified-Version") ?? "0", 10) || scan.version;
      total = parseInt(res.headers.get("Total-Results") ?? "0", 10) || (body as unknown[]).length;
    }
    for (const raw of body as ZoteroItemRaw[]) {
      if (raw.data.deleted || NOT_COMPARED.has(raw.data.itemType)) changed = scan.items.delete(raw.key) || changed;
      else { scan.items.set(raw.key, candidate(raw)); changed = true; }
    }
  }
  if (version !== scan.version) {
    // What was deleted for good, in Zotero itself, is no longer listed anywhere but here
    const { body } = await zoteroFetch(lib, "/deleted", { query: { since: scan.version } });
    for (const key of (body as { items?: string[] } | null)?.items ?? []) changed = scan.items.delete(key) || changed;
  }
  scan.version = version;
  if (changed) scan.sets = null;
  scan.how = changed ? "only what changed since the last call was read" : "nothing had changed since the last call";
}

/**
 * Sets of likely duplicates in a library, by the rules of Zotero's own
 * Duplicate Items view (duplicates.ts). Only reads. The first call reads every
 * top-level item, which takes a while in a large library: if it takes longer
 * than `waitMs`, the answer says how far it has come and the reading goes on,
 * so that the next call finds it done. Later calls ask only for what changed.
 */
export async function listDuplicates(
  libInput: LibraryInput | undefined,
  input: { limit?: number; start?: number; rescan?: boolean },
  scans: DuplicateScans,
  waitMs = 40_000,
): Promise<DuplicatesResult> {
  const lib = resolveLibrary(libInput);
  const id = `${lib.type}/${lib.id}`;
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
  const start = Math.max(input.start ?? 0, 0);
  let scan = scans.get(id);
  // A reading that failed, or one asked to be done again, starts from nothing
  if (scan && !scan.running && (!scan.complete || input.rescan)) scan = undefined;
  if (!scan) {
    const fresh: LibraryScan = { version: 0, items: new Map(), sets: null, complete: false, read: 0, of: 0, how: "the whole library was read" };
    scans.set(id, fresh);
    fresh.running = readWholeLibrary(lib, fresh).catch((e) => { fresh.error = errMsg(e); }).finally(() => { fresh.running = undefined; });
    scan = fresh;
  } else if (!scan.running) {
    const known = scan;
    known.running = readWhatChanged(lib, known).catch((e) => { known.error = errMsg(e); }).finally(() => { known.running = undefined; });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([scan.running, new Promise<void>((done) => { timer = setTimeout(done, waitMs); })]);
  clearTimeout(timer);
  if (scan.error) {
    scans.delete(id);
    throw new Error(scan.error);
  }
  if (scan.running) {
    return {
      ok: true, scanning: true, total: 0, start, sets: [], hasMore: false,
      message: `Still reading the library: ${scan.read.toLocaleString("en-US")} of ${scan.of.toLocaleString("en-US")} items so far. The reading goes on meanwhile; ask again in a little while for the duplicates.`,
    };
  }

  scan.sets ??= findDuplicates([...scan.items.values()]);
  const shown = scan.sets.slice(start, start + limit).map(set => ({
    matchedOn: set.matchedOn,
    items: set.keys.map((key): DuplicateItem => {
      const item = scan.items.get(key)!;
      return {
        key, itemType: item.itemType, title: item.title || "(untitled)", creators: item.creators.length > 4 ? [...item.creators.slice(0, 3), `and ${item.creators.length - 3} more`] : item.creators,
        ...(item.year ? { year: item.year } : {}), ...(item.doi ? { DOI: item.doi } : {}), ...(item.isbn ? { ISBN: item.isbn } : {}),
        dateAdded: item.dateAdded, numChildren: item.numChildren, link: selectLink(lib, key),
      };
    }),
  }));
  const total = scan.sets.length;
  const among = `${count(scan.items.size, "item")}`.replace(/^\d+/, n => Number(n).toLocaleString("en-US"));
  const said = [total === 0 ? `No likely duplicates among ${among}.`
    : `Found ${count(total, "set")} of likely duplicates among ${among}${shown.length === 0 ? `; none from number ${start + 1} on` : total > shown.length ? `; sets ${start + 1} to ${start + shown.length} are listed` : ""}.`];
  if (total > 0) said.push("In each set the item added first comes first. Check that a set is one work, and not for example a preprint and its published article, before treating it as duplicates.");
  if (scan.unsure) said.push("The library changed while it was being read, so an item may have been missed: rescan reads it again.");
  return { ok: true, total, start, sets: shown, hasMore: start + shown.length < total, scanned: { items: scan.items.size, how: scan.how }, message: said.join(" ") };
}

// ── The trash ─────────────────────────────────────────────────────────────────

export interface TrashResult extends Recorded {
  ok: boolean;
  message: string;
  /** The items moved to the trash, or restored from it */
  items: { key: string; title: string }[];
  /** The collections moved or restored, the subcollections of those named among them */
  collections: { key: string; name: string }[];
  /** Already where they were asked to be */
  unchanged: string[];
  not_found: string[];
  failed: { key: string; message: string }[];
}

/**
 * Moves items and collections to Zotero's trash, or restores them from it.
 * Nothing is deleted. A collection goes, and comes back, with all its
 * subcollections, as it does in Zotero itself; the items in it stay in the
 * library. An item's notes and files follow it without being marked
 * themselves. Every item and collection changed is recorded, so undo puts
 * back exactly what this did.
 */
export async function setTrashed(libInput: LibraryInput | undefined, input: { itemKeys?: string[]; collectionKeys?: string[] }, toTrash: boolean): Promise<TrashResult> {
  const none = { items: [], collections: [], unchanged: [], not_found: [], failed: [] };
  const itemKeys = [...new Set((input.itemKeys ?? []).map(k => k.trim()).filter(Boolean))];
  const collectionKeys = [...new Set((input.collectionKeys ?? []).map(k => k.trim()).filter(Boolean))];
  const aim = toTrash ? "move to the trash" : "restore";
  if (itemKeys.length === 0 && collectionKeys.length === 0) return { ok: false, ...none, message: `Give the keys of the items (itemKeys) or collections (collectionKeys) to ${aim}.` };
  if (itemKeys.length > MAX_PER_WRITE || collectionKeys.length > MAX_PER_WRITE) return { ok: false, ...none, message: `At most ${MAX_PER_WRITE} items and ${MAX_PER_WRITE} collections can be given at once.` };
  const lib = libraryToChange(libInput, toTrash ? "change" : "add");
  const tool = toTrash ? "zotero_trash" : "zotero_restore_from_trash";

  const unchanged: string[] = [];
  const not_found: string[] = [];
  const failed: TrashResult["failed"] = [];
  const notes: string[] = [];

  // Items, as they are now, the trash included
  const itemWrites: { key: string; version: number; deleted: 0 | 1 }[] = [];
  const titles = new Map<string, string>();
  const parents = new Map<string, string>();
  if (itemKeys.length > 0) {
    const real = itemKeys.filter(isKey);
    const found = new Map<string, ZoteroItemRaw>();
    if (real.length > 0) {
      const { body } = await zoteroFetch(lib, "/items", { query: { itemKey: real.join(","), includeTrashed: 1, limit: 50 } });
      for (const raw of body as ZoteroItemRaw[]) found.set(raw.key, raw);
    }
    for (const key of itemKeys) {
      const raw = found.get(key);
      if (!raw) { not_found.push(key); continue; }
      if (raw.data.itemType === "annotation") { failed.push({ key, message: "an annotation has no place in the trash: it is removed in Zotero's reader" }); continue; }
      if (Boolean(raw.data.deleted) === toTrash) { unchanged.push(key); continue; }
      titles.set(key, simplifyItem(raw).title);
      if (raw.data.parentItem) parents.set(key, raw.data.parentItem);
      itemWrites.push({ key, version: raw.version, deleted: toTrash ? 1 : 0 });
    }
  }

  // Collections: each one named, and every collection inside it
  const collectionWrites: Array<Record<string, unknown> & { key: string; version: number }> = [];
  const names = new Map<string, string>();
  const namedKeys = new Set(collectionKeys);
  let every = new Map<string, ZoteroCollection>();
  if (collectionKeys.length > 0) {
    every = new Map((await everyCollection(lib)).map(c => [c.key, c]));
    const inside = new Map<string, string[]>();
    for (const c of every.values()) if (c.data.parentCollection) inside.set(c.data.parentCollection, [...(inside.get(c.data.parentCollection) ?? []), c.key]);
    const wanted: string[] = [];
    const add = (key: string, depth = 0): void => {
      if (wanted.includes(key) || depth > 50) return;
      wanted.push(key);
      for (const child of inside.get(key) ?? []) add(child, depth + 1);
    };
    for (const key of collectionKeys) {
      if (every.has(key)) add(key);
      else not_found.push(key);
    }
    for (const key of wanted) {
      const c = every.get(key)!;
      if (Boolean(c.data.deleted) === toTrash) { if (namedKeys.has(key)) unchanged.push(key); continue; }
      names.set(key, c.data.name);
      collectionWrites.push({ key, version: c.version, ...collectionBody(c.data), deleted: toTrash });
    }
  }

  const asked = itemKeys.length + collectionKeys.length;
  if (itemWrites.length === 0 && collectionWrites.length === 0) {
    const said = [unchanged.length > 0 ? `${unchanged.join(", ")} ${unchanged.length === 1 ? "is" : "are"} already ${toTrash ? "in the trash" : "out of the trash"}` : "",
      not_found.length > 0 ? `not in the library: ${not_found.join(", ")}` : "", failed.length > 0 ? `not changed: ${failed.map(f => `${f.key} (${f.message})`).join("; ")}` : ""].filter(Boolean).join("; ");
    return { ok: failed.length === 0 && not_found.length < asked, ...none, unchanged, not_found, failed, message: `Nothing needed changing: ${said}.` };
  }

  await requireChangeLog();
  const written = await writeAll(lib, [...itemWrites.map(body => ({ what: "item" as const, body })), ...collectionWrites.map(body => ({ what: "collection" as const, body }))]);
  failed.push(...written.refused.map(r => ({ key: r.write.body.key, message: r.code === 412 ? "it was changed somewhere else at the same moment; try again" : r.message ?? "Zotero refused the change" })));
  const itemsAmong = (writes: LibraryWrite[]): TrashResult["items"] => writes.filter(w => w.what === "item").map(w => ({ key: w.body.key, title: titles.get(w.body.key) ?? "" }));
  const collectionsAmong = (writes: LibraryWrite[]): TrashResult["collections"] => writes.filter(w => w.what === "collection").map(w => ({ key: w.body.key, name: names.get(w.body.key) ?? "" }));
  const items = itemsAmong(written.done);
  const collections = collectionsAmong(written.done);

  // Recorded before anything else is asked of Zotero, so that a request that fails later cannot lose it
  const kind = toTrash ? "trashed" as const : "restored" as const;
  const stepsFor = (writes: LibraryWrite[]): Step[] => [...itemsAmong(writes).map(i => ({ kind, itemKey: i.key, title: i.title })), ...collectionsAmong(writes).map(c => ({ kind, object: "collection" as const, itemKey: c.key, title: c.name }))];
  const steps = stepsFor(written.done);
  const extra = collections.filter(c => !namedKeys.has(c.key)).length;
  const what = [items.length > 0 ? (items.length === 1 ? named(items[0].title) : count(items.length, "item")) : "",
    collections.length > 0 ? `${collections.length - extra === 1 && collections.length === 1 ? `the collection ${named(collections[0].name)}` : count(collections.length - extra, "collection")}${extra > 0 ? ` with ${count(extra, "subcollection")}` : ""}` : ""].filter(Boolean).join(" and ");
  const did = (these: string): string => (toTrash ? `Moved ${these} to the trash` : `Restored ${these} from the trash`);
  if (written.error !== undefined && steps.length === 0) throw await recordUnconfirmed(written.error, lib, tool, did(countWrites(written.unconfirmed)), stepsFor(written.unconfirmed));
  let recorded: Recorded = {};
  if (steps.length > 0) recorded = await recordChange(lib, tool, `${did(what)}${perhapsAlso(written.unconfirmed)}`, stepsFor([...written.done, ...written.unconfirmed]));

  // Something restored stays out of sight while what it sits in is still in the trash
  if (!toTrash) {
    const above = [...new Set(items.map(i => parents.get(i.key)).filter((k): k is string => !!k))];
    if (above.length > 0) {
      try {
        const { body } = await zoteroFetch(lib, "/items", { query: { itemKey: above.join(","), includeTrashed: 1, limit: 50 } });
        const hidden = (body as ZoteroItemRaw[]).filter(p => p.data.deleted).map(p => p.key);
        if (hidden.length > 0) notes.push(`What was restored stays out of sight until the item it belongs to is restored too: ${hidden.join(", ")}.`);
      } catch {
        notes.push(`What was restored belongs to ${above.join(", ")}, which could not be looked up: if that is in the trash, restore it too.`);
      }
    }
    const restored = new Set(collections.map(c => c.key));
    const stillUnder = new Set<string>();
    for (const key of [...collections.map(c => c.key), ...unchanged.filter(k => namedKeys.has(k))]) {
      for (let up = every.get(key)?.data.parentCollection, depth = 0; up && depth < 50; depth++) {
        const parent = every.get(up);
        if (parent?.data.deleted && !restored.has(up)) stillUnder.add(up);
        up = parent?.data.parentCollection;
      }
    }
    if (stillUnder.size > 0) notes.push(`A collection stays out of sight while the collection it is inside is in the trash; restore that one too: ${[...stillUnder].join(", ")}.`);
  }

  const said: string[] = [];
  if (steps.length > 0) {
    said.push(toTrash
      ? `Moved ${what} to Zotero's trash. Nothing is deleted: zotero_restore_from_trash${recorded.changeId ? " or zotero_undo" : ""} brings ${steps.length === 1 ? "it" : "them"} back, for as long as Zotero keeps ${steps.length === 1 ? "it" : "them"} in the trash (its own setting empties the trash after 30 days unless changed).`
      : `Restored ${what} from Zotero's trash.`);
    if (toTrash && items.length > 0) said.push("An item's notes and files go with it.");
    if (toTrash && collections.length > 0) said.push("The items that were in a trashed collection stay in the library.");
  } else said.push("Nothing was changed.");
  if (unchanged.length > 0) said.push(`Already ${toTrash ? "in the trash" : "out of the trash"}: ${unchanged.join(", ")}.`);
  if (failed.length > 0) said.push(`Not changed: ${failed.map(f => `${f.key} (${f.message})`).join("; ")}.`);
  if (written.error !== undefined) said.push(`${stoppedPartway(written)} Call again for the rest: what is already done is left as it is.`);
  if (not_found.length > 0) said.push(`Not in the library: ${not_found.join(", ")}.`);
  said.push(...notes);
  if (recorded.not_recorded) said.push(recorded.not_recorded);
  return { ok: failed.length === 0 && written.error === undefined && not_found.length < asked, items, collections, unchanged, not_found, failed, ...recorded, message: said.join(" ") };
}

// ── Changing collections ──────────────────────────────────────────────────────

/** A collection as it is sent to Zotero: all of what can be set on one, so a write never depends on what Zotero does with a part left out. */
function collectionBody(data: ZoteroCollection["data"]): Record<string, unknown> {
  return { name: data.name, parentCollection: data.parentCollection || false, ...(data.relations ? { relations: data.relations } : {}), ...(data.deleted ? { deleted: true } : {}) };
}

/** One collection by its key, the trash included; nothing when the library has none by that key. */
async function oneCollection(lib: LibrarySpec, key: string): Promise<ZoteroCollection | undefined> {
  if (!isKey(key)) return undefined;
  try {
    return (await zoteroFetch(lib, `/collections/${key}`)).body as ZoteroCollection;
  } catch (e) {
    if (String(e).includes("404")) return undefined;
    throw e;
  }
}

const MAX_COLLECTION_NAME = 255;

export interface CollectionResult extends Recorded {
  ok: boolean;
  message: string;
  key?: string;
  name?: string;
  /** The collection it is inside, or null at the top level */
  parentCollection?: string | null;
  /** For an update: what changed, with the values before and after */
  changed?: { field: "name" | "parentCollection"; from: string | null; to: string | null }[];
  /** Shows the collection in the Zotero program, on a computer that has it */
  link?: string;
}

/** Why a collection cannot be put inside `parentKey`, or nothing when it can. `movingKey` is the collection being moved, when there is one. */
async function parentProblem(lib: LibrarySpec, parentKey: string, movingKey?: string): Promise<string | undefined> {
  if (parentKey === movingKey) return "A collection cannot be put inside itself.";
  const parent = await oneCollection(lib, parentKey);
  if (!parent) return `No collection has the key ${parentKey} in this library. zotero_list_collections gives the keys.`;
  if (parent.data.deleted) return `The collection ${named(parent.data.name)} is in the trash, so nothing can be put inside it.`;
  // Walking up from the new parent must not come back to the collection being moved
  let above = parent.data.parentCollection;
  for (let depth = 0; movingKey && above && depth < 50; depth++) {
    if (above === movingKey) return `${named(parent.data.name)} is inside the collection being moved, and a collection cannot be put inside one of its own subcollections.`;
    above = (await oneCollection(lib, above))?.data.parentCollection ?? false;
  }
  return undefined;
}

/** What Zotero answered to one collection written, as the app needs it. */
function collectionAnswer(answer: unknown): { saved?: ZoteroCollection; refused?: { code?: number; message?: string } } {
  const a = answer as { successful?: Record<string, ZoteroCollection>; failed?: Record<string, { code?: number; message?: string }> } | null;
  return { saved: a?.successful?.["0"], refused: a?.failed?.["0"] };
}

/** Creates a collection, at the top level or inside another. Recorded, and reversed by moving it to the trash. */
export async function addCollection(libInput: LibraryInput | undefined, input: { name: string; parentCollection?: string }): Promise<CollectionResult> {
  const name = input.name.trim();
  const parentKey = input.parentCollection?.trim() ?? "";
  if (!name) return { ok: false, message: "Give the new collection a name." };
  if (name.length > MAX_COLLECTION_NAME) return { ok: false, message: `A collection's name can have at most ${MAX_COLLECTION_NAME} characters; this one has ${name.length}.` };
  const lib = libraryToChange(libInput, "add");
  if (parentKey) {
    const problem = await parentProblem(lib, parentKey);
    if (problem) return { ok: false, message: problem };
  }
  await requireChangeLog();
  const { saved, refused } = collectionAnswer((await zoteroFetch(lib, "/collections", { method: "POST", body: [{ name, parentCollection: parentKey || false }] })).body);
  if (!saved) return { ok: false, message: `Zotero did not create the collection: ${refused?.message ?? "it gave no reason"}.` };
  const recorded = await recordChange(lib, "zotero_add_collection", `Created the collection ${named(name)}${parentKey ? ` inside ${parentKey}` : ""}`, [{ kind: "created", object: "collection", itemKey: saved.key, title: name }]);
  return {
    ok: true, key: saved.key, name, parentCollection: parentKey || null, link: collectionLink(lib, saved.key), ...recorded,
    message: `Created the collection ${named(name)}${parentKey ? ` inside ${parentKey}` : " at the top level"}. It is empty: zotero_move_items puts items in it.${recorded.not_recorded ? ` ${recorded.not_recorded}` : ""}`,
  };
}

/** Renames a collection, moves it inside another or to the top level, or both. Guarded by the collection's version, recorded, and reversible. */
export async function updateCollection(libInput: LibraryInput | undefined, input: { collectionKey: string; name?: string; parentCollection?: string | null }): Promise<CollectionResult> {
  const key = input.collectionKey.trim();
  const lib = libraryToChange(libInput, "change");
  const collection = await oneCollection(lib, key);
  if (!collection) return { ok: false, message: `No collection has the key ${key} in this library. zotero_list_collections gives the keys.` };
  const was = { name: collection.data.name, parent: collection.data.parentCollection || null };
  const shown = { key, name: was.name, parentCollection: was.parent, link: collectionLink(lib, key) };
  if (collection.data.deleted) return { ok: false, ...shown, message: `The collection ${named(was.name)} is in the trash. Restore it before changing it.` };
  if (input.name === undefined && input.parentCollection === undefined) return { ok: false, ...shown, message: "Say what to change: name to rename the collection, parentCollection to move it (null for the top level)." };

  const name = input.name === undefined ? was.name : input.name.trim();
  if (!name) return { ok: false, ...shown, message: "A collection must have a name." };
  if (name.length > MAX_COLLECTION_NAME) return { ok: false, ...shown, message: `A collection's name can have at most ${MAX_COLLECTION_NAME} characters; this one has ${name.length}.` };
  const parent = input.parentCollection === undefined ? was.parent : input.parentCollection?.trim() || null;
  const changed: NonNullable<CollectionResult["changed"]> = [];
  if (name !== was.name) changed.push({ field: "name", from: was.name, to: name });
  if (parent !== was.parent) changed.push({ field: "parentCollection", from: was.parent, to: parent });
  if (changed.length === 0) return { ok: true, ...shown, changed, message: `Nothing needed changing: the collection ${named(was.name)} is already so.` };
  if (parent && parent !== was.parent) {
    const problem = await parentProblem(lib, parent, key);
    if (problem) return { ok: false, ...shown, message: problem };
  }

  await requireChangeLog();
  const body = [{ key, version: collection.version, ...collectionBody(collection.data), name, parentCollection: parent || false }];
  const moved = changed.some(c => c.field === "parentCollection");
  const renamed = changed.some(c => c.field === "name");
  const did = [renamed ? `Renamed the collection ${named(was.name)} to ${named(name)}` : "", moved ? `${renamed ? "and moved it" : `Moved the collection ${named(was.name)}`} ${parent ? `inside ${parent}` : "to the top level"}` : ""].filter(Boolean).join(" ");
  // Zotero stores the top level as false; the record keeps the values as stored, so that undo can compare them
  const stored = (c: (typeof changed)[number]) => ({ field: c.field, from: c.field === "parentCollection" ? c.from ?? false : c.from, to: c.field === "parentCollection" ? c.to ?? false : c.to });
  const steps: Step[] = [{ kind: "fields", object: "collection", itemKey: key, title: was.name, changes: changed.map(stored) }];
  let answer: unknown;
  try {
    answer = (await zoteroFetch(lib, "/collections", { method: "POST", body })).body;
  } catch (e) {
    throw await recordUnconfirmed(e, lib, "zotero_update_collection", did, steps);
  }
  const { saved, refused } = collectionAnswer(answer);
  if (!saved) {
    return { ok: false, ...shown, message: refused?.code === 412 ? "This collection was changed somewhere else since it was read, so nothing was saved. Try again."
      : `Zotero did not change the collection: ${refused?.message ?? "it gave no reason"}.` };
  }
  const recorded = await recordChange(lib, "zotero_update_collection", did, steps);
  return { ok: true, key, name, parentCollection: parent, changed, link: shown.link, ...recorded, message: `${did}. Its items and subcollections stay in it.${recorded.not_recorded ? ` ${recorded.not_recorded}` : ""}` };
}

/** What a list of items can be put in order by */
export const SORT_KEYS = ["dateModified", "dateAdded", "title", "creator", "date", "itemType", "publicationTitle"] as const;
export type SortKey = (typeof SORT_KEYS)[number];

/** Dates start with the newest; names and titles start at A. */
export const defaultDirection = (sort: SortKey): "asc" | "desc" =>
  sort === "dateModified" || sort === "dateAdded" || sort === "date" ? "desc" : "asc";

export interface TagCount { tag: string; numItems: number; /** Added by Zotero from the source's keywords, not by hand */ automatic: boolean }

/**
 * The tags on the items of a library or collection, the most used first.
 * `withTags` narrows them to tags found on items that also have all of those tags.
 */
/**
 * Zotero lists a tag twice when some items got it by hand and others from the
 * source's keywords, and its order by count is only roughly right. Here each
 * name appears once, with both counts added, and the order is put right.
 */
export function mergeTags(raw: Array<{ tag: string; meta?: { type?: number; numItems?: number } }>): TagCount[] {
  const byName = new Map<string, TagCount>();
  for (const t of raw) {
    const seen = byName.get(t.tag);
    const count = t.meta?.numItems ?? 0;
    if (seen) { seen.numItems += count; seen.automatic = seen.automatic && t.meta?.type === 1; }
    else byName.set(t.tag, { tag: t.tag, numItems: count, automatic: t.meta?.type === 1 });
  }
  return [...byName.values()].sort((a, b) => b.numItems - a.numItems);
}

export async function listTags(
  libInput: LibraryInput | undefined,
  params: { collectionKey?: string; q?: string; withTags?: string[]; limit?: number; start?: number },
): Promise<{ tags: TagCount[]; hasMore: boolean }> {
  const lib = resolveLibrary(libInput);
  const limit = Math.min(Math.max(params.limit ?? 60, 1), 100);
  const start = Math.max(params.start ?? 0, 0);
  const endpoint = params.collectionKey ? `/collections/${params.collectionKey}/items/top/tags` : "/items/top/tags";
  const { body } = await zoteroFetch(lib, endpoint, {
    query: {
      q: params.q?.trim(), qmode: "contains",
      itemTag: (params.withTags ?? []).map(t => t.trim()).filter(Boolean),
      sort: "numItems", direction: "desc", limit, start,
    },
  });
  const raw = body as Array<{ tag: string; meta?: { type?: number; numItems?: number } }>;
  // Zotero's count of all tags is not reliable in this order, so a full page is taken to mean there may be more
  return { tags: mergeTags(raw), hasMore: raw.length === limit };
}

export async function searchItems(
  libInput: LibraryInput | undefined,
  params: { q?: string; qmode?: "titleCreatorYear" | "everything"; itemType?: string; tag?: string | string[]; collectionKey?: string; limit?: number; start?: number; includeAttachments?: boolean; sort?: string; direction?: "asc" | "desc"; inTrash?: boolean },
): Promise<{ items: SimpleItem[]; totalResults: number; hasMore: boolean }> {
  const lib = resolveLibrary(libInput);
  const limit = Math.min(Math.max(params.limit ?? 25, 1), 100);
  const start = Math.max(params.start ?? 0, 0);
  // Several tags mean "has all of them": each is sent on its own
  const tags = (Array.isArray(params.tag) ? params.tag : [params.tag ?? ""]).map(t => t.trim()).filter(Boolean);
  const sort = SORT_KEYS.includes(params.sort as SortKey) ? (params.sort as SortKey) : "dateModified";

  if (params.inTrash && params.collectionKey) throw new Error("The trash is searched as a whole: leave out collectionKey when inTrash is set.");

  // Exclude attachments by default to keep results useful. The trash is listed whole:
  // a file or a note can be there on its own, apart from the item it belongs to.
  let itemType = params.itemType;
  if (!itemType && !params.includeAttachments && !params.inTrash) itemType = "-attachment";

  const endpoint = params.inTrash
    ? "/items/trash"
    : params.collectionKey
    ? `/collections/${params.collectionKey}/items/top`
    : `/items/top`;

  const { res, body } = await zoteroFetch(lib, endpoint, {
    query: {
      q:        params.q,
      qmode:    params.qmode ?? "everything",
      itemType,
      tag:      tags,
      limit,
      start,
      sort,
      direction: params.direction ?? defaultDirection(sort),
    },
  });
  const raw = body as ZoteroItemRaw[];
  const totalResults = parseInt(res.headers.get("Total-Results") ?? String(raw.length), 10);
  const items = raw.map(simplifyItem);
  return { items, totalResults, hasMore: start + items.length < totalResults };
}

export async function getItem(
  libInput: LibraryInput | undefined,
  itemKey: string,
  opts: { withChildren?: boolean } = {},
): Promise<{ item: SimpleItem; children?: SimpleItem[]; childrenRaw?: ZoteroItemRaw[]; raw: ZoteroItemRaw }> {
  const lib = resolveLibrary(libInput);
  const { body } = await zoteroFetch(lib, `/items/${itemKey}`);
  const raw = body as ZoteroItemRaw;
  const item = simplifyItem(raw);
  let children: SimpleItem[] | undefined;
  let childrenRaw: ZoteroItemRaw[] | undefined;
  if (opts.withChildren) {
    const { body: cb } = await zoteroFetch(lib, `/items/${itemKey}/children`, { query: { limit: 100 } });
    childrenRaw = cb as ZoteroItemRaw[];
    children = childrenRaw.map(simplifyItem);
  }
  return { item, children, childrenRaw, raw };
}

// ── Notes and annotations ─────────────────────────────────────────────────────

export interface NotesResult {
  ok: boolean;
  message?: string;
  notes: Note[];
  /** Highlights, underlines, comments and drawings made in Zotero's reader, in reading order */
  annotations: Annotation[];
  /** Keys that were asked for and are not in the library */
  missing?: string[];
  /** Keys whose notes did not fit in this answer: ask again with these */
  nextItemKeys?: string[];
}

/** Every child of an item, however many there are. */
async function allChildren(lib: LibrarySpec, itemKey: string): Promise<ZoteroItemRaw[]> {
  const all: ZoteroItemRaw[] = [];
  for (let start = 0; ; start += 100) {
    const { body } = await zoteroFetch(lib, `/items/${itemKey}/children`, { query: { limit: 100, start } });
    const batch = body as ZoteroItemRaw[];
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

/**
 * The notes and reader annotations that belong to the items given. An article
 * or book gives its notes and the annotations on its files; a file gives its
 * annotations; a note or an annotation gives itself. Only reads.
 */
export async function getNotes(
  libInput: LibraryInput | undefined,
  input: { itemKeys: string[]; format?: "text" | "html" },
): Promise<NotesResult> {
  const none = { notes: [], annotations: [] };
  const keys = [...new Set(input.itemKeys.map(k => k.trim()).filter(Boolean))];
  if (keys.length === 0) return { ok: false, ...none, message: "Give the keys of the items, files, notes or annotations." };
  if (keys.length > 50) return { ok: false, ...none, message: `At most 50 keys can be given at once; ${keys.length} were given.` };
  const lib = resolveLibrary(libInput);
  const { body } = await zoteroFetch(lib, "/items", { query: { itemKey: keys.join(","), limit: 50 } });
  const found = new Map((body as ZoteroItemRaw[]).map(i => [i.key, i]));

  const asNote = (raw: ZoteroItemRaw): Note => {
    const html = String(raw.data.note ?? "");
    const whole = input.format === "html" ? html : noteText(html, Number.MAX_SAFE_INTEGER);
    return {
      key: raw.key,
      ...(raw.data.parentItem ? { parentItem: raw.data.parentItem } : {}),
      title: noteSnippet(html),
      tags: (raw.data.tags ?? []).map(t => t.tag),
      ...(typeof raw.data.dateModified === "string" ? { dateModified: raw.data.dateModified } : {}),
      version: raw.version,
      // One note longer than a whole answer is cut, and says so
      content: whole.length > MAX_NOTE_CHARS ? `${whole.slice(0, MAX_NOTE_CHARS)}… [cut: this note is ${whole.length.toLocaleString("en-US")} characters long]` : whole,
      link: selectLink(lib, raw.key),
    };
  };

  const notes: Note[] = [];
  const annotations: Annotation[] = [];
  const missing: string[] = [];
  let nextItemKeys: string[] = [];
  const seen = new Set<string>();
  for (const [index, key] of keys.entries()) {
    const raw = found.get(key);
    if (!raw) { missing.push(key); continue; }
    let itsNotes: ZoteroItemRaw[] = [];
    let itsAnnotations: ZoteroItemRaw[] = [];
    if (raw.data.itemType === "note") itsNotes = [raw];
    else if (raw.data.itemType === "annotation") itsAnnotations = [raw];
    else if (raw.data.itemType === "attachment") itsAnnotations = (await allChildren(lib, key)).filter(c => c.data.itemType === "annotation");
    else {
      const children = await allChildren(lib, key);
      itsNotes = children.filter(c => c.data.itemType === "note");
      // Only files that have annotations are asked for them
      const annotated = children.filter(c => c.data.itemType === "attachment" && (c.meta?.numChildren ?? 0) > 0);
      itsAnnotations = (await Promise.all(annotated.map(a => allChildren(lib, a.key)))).flat().filter(c => c.data.itemType === "annotation");
    }
    const newNotes = itsNotes.filter(n => !seen.has(n.key)).map(asNote);
    const newAnnotations = inReadingOrder(itsAnnotations.filter(a => !seen.has(a.key)) as RawAnnotation[]).map(a => simplifyAnnotation(a, lib));
    // What does not fit in one answer is left for the next, but the first item asked for is always answered
    if (index > 0 && textSize(notes, annotations) + textSize(newNotes, newAnnotations) > MAX_NOTE_CHARS && notes.length + annotations.length > 0) {
      nextItemKeys = keys.slice(index);
      break;
    }
    for (const n of newNotes) { seen.add(n.key); notes.push(n); }
    for (const a of newAnnotations) { seen.add(a.key); annotations.push(a); }
  }

  const said: string[] = [];
  if (missing.length === keys.length) said.push("None of these items is in the library. Check the keys.");
  else if (missing.length > 0) said.push(`Not in the library, and left out: ${missing.join(", ")}.`);
  if (missing.length < keys.length && notes.length + annotations.length === 0) said.push("These items have no notes and no annotations.");
  if (nextItemKeys.length > 0) said.push(`This answer is full. Ask again with nextItemKeys for the other ${nextItemKeys.length === 1 ? "item" : `${nextItemKeys.length} items`}.`);
  return {
    ok: missing.length < keys.length, notes, annotations,
    ...(missing.length > 0 ? { missing } : {}),
    ...(nextItemKeys.length > 0 ? { nextItemKeys } : {}),
    ...(said.length > 0 ? { message: said.join(" ") } : {}),
  };
}

export interface FullText {
  content: string;
  /** For a PDF: how many of its pages Zotero has indexed, and how many it has */
  indexedPages?: number;
  totalPages?: number;
  /** For other files: how many of its characters Zotero has indexed, and how many it has */
  indexedChars?: number;
  totalChars?: number;
  /** When only part was asked for: where it starts, how long the whole text is, and where the next part starts */
  offset?: number;
  length?: number;
  nextOffset?: number;
}

/** All the text Zotero has indexed for a file, with how much of the file that is. */
async function indexedText(lib: LibrarySpec, itemKey: string): Promise<FullText> {
  try {
    const { body } = await zoteroFetch(lib, `/items/${itemKey}/fulltext`);
    const j = body as FullText;
    return { content: j.content ?? "", indexedPages: j.indexedPages, totalPages: j.totalPages, indexedChars: j.indexedChars, totalChars: j.totalChars };
  } catch (e) {
    if (String(e).includes("404")) return { content: "" };
    throw e;
  }
}

/**
 * The text Zotero has indexed for a file, or a part of it: `offset` is where
 * to start, in characters from 0, and `maxChars` how much to return. Empty
 * when the file is not indexed.
 */
export async function getFullText(libInput: LibraryInput | undefined, itemKey: string, part: { offset?: number; maxChars?: number } = {}): Promise<FullText> {
  const { content: whole, ...counts } = await indexedText(resolveLibrary(libInput), itemKey);
  if (part.offset === undefined && part.maxChars === undefined) return { content: whole, ...counts };
  const offset = Math.min(Math.max(part.offset ?? 0, 0), whole.length);
  const end = Math.min(whole.length, offset + Math.max(part.maxChars ?? 20_000, 1));
  return { content: whole.slice(offset, end), ...counts, offset, length: whole.length, ...(end < whole.length ? { nextOffset: end } : {}) };
}

// ── Searching inside files ────────────────────────────────────────────────────

/** The most text one answer's passages carry */
const MAX_PASSAGE_CHARS = 50_000;
/** The most files read when the search is kept to chosen items */
const MAX_FILES_FOR_KEYS = 50;
/**
 * Zotero's index names at most this many files for one term, however many
 * have it. Found by trying: in a library of 1,844 indexed files, "the" and
 * every other common word gave 300, and a search on two such words gave only
 * the files on both lists. A collection is cut from the same lists.
 */
const INDEX_GIVES_AT_MOST = 300;

export interface FileHit {
  /** The file: pass this key to zotero_get_fulltext to read more around a passage */
  key: string;
  /** The article or book the file belongs to */
  parentItem?: string;
  title: string;
  creators?: string[];
  year?: string;
  contentType?: string;
  /** How often the terms occur in the file's indexed text */
  matchCount: number;
  passages: Passage[];
  /** Opens the file in the Zotero program, on a computer that has it */
  link: string;
  /** Said when something limits what was found in this file */
  note?: string;
}

export interface FullTextSearchResult {
  ok: boolean;
  message?: string;
  /** The terms looked for, as they were understood */
  terms: string[];
  /** How many files match */
  total: number;
  files: FileHit[];
  /** Where to start for the next files, when there are more */
  nextStart?: number;
  /** True when a term is in so many files that Zotero's index may have left some out */
  mayBeIncomplete?: boolean;
  missing?: string[];
}

/**
 * Finds files whose indexed text has every term of the query, and the
 * passages where the terms occur. Zotero's index says which files; the app
 * reads each file's text and finds the places. Kept to chosen items, the app
 * reads their files itself and does not ask the index. Only reads.
 */
export async function searchFullText(
  libInput: LibraryInput | undefined,
  input: { query: string; itemKeys?: string[]; collectionKey?: string; limit?: number; start?: number; passagesPerFile?: number },
): Promise<FullTextSearchResult> {
  const terms = parseQuery(input.query);
  const said = terms.map(termText);
  const none = { terms: said, total: 0, files: [] };
  if (terms.length === 0) return { ok: false, ...none, message: "Give at least one word to look for." };
  const keys = [...new Set((input.itemKeys ?? []).map(k => k.trim()).filter(Boolean))];
  if (keys.length > 0 && input.collectionKey) return { ok: false, ...none, message: "Give itemKeys or collectionKey, not both." };
  if (keys.length > 25) return { ok: false, ...none, message: `At most 25 items can be searched at once; ${keys.length} were given.` };
  const lib = resolveLibrary(libInput);
  const limit = Math.min(Math.max(input.limit ?? 10, 1), 25);
  const start = Math.max(input.start ?? 0, 0);
  const perFile = Math.min(Math.max(input.passagesPerFile ?? 3, 1), 10);

  // Which files to read: those Zotero's index names, or the files of the items given
  let candidates: ZoteroItemRaw[];
  let total = 0;
  const missing: string[] = [];
  const notes: string[] = [];
  let mayBeIncomplete = false;
  if (keys.length > 0) {
    const { body } = await zoteroFetch(lib, "/items", { query: { itemKey: keys.join(","), limit: 50 } });
    const found = new Map((body as ZoteroItemRaw[]).map(i => [i.key, i]));
    const files: ZoteroItemRaw[] = [];
    for (const key of keys) {
      const raw = found.get(key);
      if (!raw) { missing.push(key); continue; }
      if (raw.data.itemType === "attachment") files.push(raw);
      else if (raw.data.itemType !== "note" && raw.data.itemType !== "annotation") files.push(...(await allChildren(lib, key)).filter(c => c.data.itemType === "attachment"));
    }
    candidates = [...new Map(files.map(f => [f.key, f])).values()];
    if (candidates.length > MAX_FILES_FOR_KEYS) {
      notes.push(`These items have ${candidates.length} files; only the first ${MAX_FILES_FOR_KEYS} were searched.`);
      candidates = candidates.slice(0, MAX_FILES_FOR_KEYS);
    }
  } else {
    const endpoint = input.collectionKey ? `/collections/${input.collectionKey}/items` : "/items";
    const count = (res: Response, otherwise = 0): number => parseInt(res.headers.get("Total-Results") ?? String(otherwise), 10);
    // One term over the whole library shows by its own count whether the index cut it short; otherwise each term is counted
    const counted = terms.length > 1 || input.collectionKey ? said : [];
    const [found, ...counts] = await Promise.all([
      zoteroFetch(lib, endpoint, { query: { q: said.join(" "), qmode: "everything", itemType: "attachment", limit, start, sort: "dateModified", direction: "desc" } }),
      ...counted.map(term => zoteroFetch(lib, "/items", { query: { q: term, qmode: "everything", itemType: "attachment", limit: 1 } })),
    ]);
    candidates = found.body as ZoteroItemRaw[];
    total = count(found.res, candidates.length);
    const cut = counted.length > 0 ? counted.filter((_, i) => count(counts[i].res) >= INDEX_GIVES_AT_MOST) : total >= INDEX_GIVES_AT_MOST ? said : [];
    if (cut.length > 0) {
      mayBeIncomplete = true;
      notes.push(`Files may be missing from this answer: Zotero's index names at most ${INDEX_GIVES_AT_MOST} files for a term, and ${cut.join(", ")} ${cut.length === 1 ? "is" : "are each"} in at least that many. ` +
        "A rarer word or a phrase in its place avoids this. To be sure of particular items, give them as itemKeys: their files are then read and searched directly.");
    }
  }

  // Each file's text is read and searched; the pacer keeps the reading to four at a time
  const read = await Promise.all(candidates.map(async (file) => {
    const text = await indexedText(lib, file.key);
    return { file, text, found: findPassages(text.content, terms, perFile) };
  }));
  // Kept to chosen items, a file counts only when every term is in it, as Zotero's index would have it
  let matched = keys.length > 0 ? read.filter(r => r.found.termsFound === terms.length) : read;
  if (keys.length > 0) {
    total = matched.length;
    matched = matched.slice(start, start + limit);
  }

  const parents = [...new Set(matched.map(r => r.file.data.parentItem).filter((k): k is string => !!k))];
  const parentOf = new Map<string, SimpleItem>();
  for (const chunk of inBatches(parents)) {
    const { body } = await zoteroFetch(lib, "/items", { query: { itemKey: chunk.join(","), includeTrashed: 1, limit: 50 } });
    for (const raw of body as ZoteroItemRaw[]) parentOf.set(raw.key, simplifyItem(raw));
  }

  const files: FileHit[] = [];
  let size = 0;
  let nextStart: number | undefined;
  for (const [index, { file, text, found }] of matched.entries()) {
    const cost = found.passages.reduce((n, p) => n + p.text.length, 0);
    if (files.length > 0 && size + cost > MAX_PASSAGE_CHARS) { nextStart = start + index; break; }
    size += cost;
    const parent = file.data.parentItem ? parentOf.get(file.data.parentItem) : undefined;
    const partly = text.totalPages !== undefined && text.indexedPages !== undefined && text.indexedPages < text.totalPages
      ? `Zotero has indexed only the first ${text.indexedPages} of this file's ${text.totalPages} pages.`
      : text.totalChars !== undefined && text.indexedChars !== undefined && text.indexedChars < text.totalChars
        ? "Zotero has indexed only the first part of this file." : "";
    const unplaced = found.passages.length === 0
      ? (text.content ? "Zotero's index matched this file, but the words were not found in its text as written: they may be in the file's name, or split across lines." : "Zotero matched this file by its name or details; it has no indexed text.")
      : found.termsFound < terms.length ? "Not every term was found in the text as written; the passages show those that were." : "";
    files.push({
      key: file.key,
      ...(file.data.parentItem ? { parentItem: file.data.parentItem } : {}),
      title: parent?.title ?? simplifyItem(file).title,
      ...(parent?.creators.length ? { creators: parent.creators } : {}),
      ...(parent?.year ? { year: parent.year } : {}),
      ...(file.data.contentType ? { contentType: file.data.contentType } : {}),
      matchCount: found.matchCount,
      passages: found.passages,
      link: openLink(lib, file.key),
      ...([unplaced, partly].some(Boolean) ? { note: [unplaced, partly].filter(Boolean).join(" ") } : {}),
    });
  }
  if (nextStart === undefined && start + matched.length < total) nextStart = start + matched.length;

  if (missing.length > 0) notes.unshift(missing.length === keys.length ? "None of these items is in the library. Check the keys." : `Not in the library, and left out: ${missing.join(", ")}.`);
  if (total === 0 && missing.length < Math.max(keys.length, 1)) {
    notes.push(keys.length > 0 ? "None of these items' files has every term in its indexed text."
      : `No file's indexed text has ${terms.length === 1 ? "this term" : "all of these terms"}. Only files Zotero has indexed and synced can be found. Use whole words: the start of a word is matched only sometimes.`);
  }
  if (nextStart !== undefined) notes.push(`There are more files: ask again with start ${nextStart}.`);
  return {
    ok: keys.length === 0 || missing.length < keys.length, terms: said, total, files,
    ...(nextStart !== undefined ? { nextStart } : {}),
    ...(mayBeIncomplete ? { mayBeIncomplete } : {}),
    ...(missing.length > 0 ? { missing } : {}),
    ...(notes.length > 0 ? { message: notes.join(" ") } : {}),
  };
}

export async function createItems(
  libInput: LibraryInput | undefined,
  items: Array<Record<string, unknown>>,
): Promise<{ successful: Record<string, ZoteroItemRaw>; failed: Record<string, { code: number; message: string }>; unchanged: Record<string, unknown> }> {
  const lib = libraryToChange(libInput, "add");
  await requireChangeLog();
  const { body } = await zoteroFetch(lib, `/items`, { method: "POST", body: items });
  const j = body as {
    successful: Record<string, ZoteroItemRaw>;
    failed:     Record<string, { code: number; message: string }>;
    unchanged:  Record<string, unknown>;
  };
  return j;
}

export async function getItemTemplate(itemType: string): Promise<Record<string, unknown>> {
  const url = `${ZOTERO_API}/items/new?itemType=${encodeURIComponent(itemType)}`;
  const sent = toZotero();
  const res = await reached(zoteroPacer.fetch(url, { headers: { "Zotero-API-Version": "3" } }), sent);
  if (!res.ok) throw new Error(`Template fetch failed: ${res.status}`);
  return replyJson(await replyText(res, sent), sent) as Record<string, unknown>;
}

// ── Showing things in the Zotero program ──────────────────────────────────────

export interface ShownResult {
  ok: boolean;
  /** True when the link was handed to the Zotero program on this computer */
  opened: boolean;
  /** The link that shows the same thing when followed on a computer with Zotero */
  link?: string;
  /** What the link shows: an item, a file or a collection */
  key?: string;
  title?: string;
  page?: number;
  message: string;
}

const NOT_HERE = "This server is not running where it can reach the Zotero program: that needs a desktop app to start it on a Mac that has Zotero.";

/** One item by its key, or nothing when the library has none by that key. */
async function oneItem(lib: LibrarySpec, key: string): Promise<ZoteroItemRaw | undefined> {
  if (!isKey(key)) return undefined;
  try {
    return (await zoteroFetch(lib, `/items/${key}`)).body as ZoteroItemRaw;
  } catch (e) {
    if (String(e).includes("404")) return undefined;
    throw e;
  }
}

/** Hands a link to Zotero, or, where that cannot be done, gives the link back to be followed by hand. */
async function handToZotero(open: Opener | undefined, focus: boolean, shown: { link: string; key: string; title: string; page?: number }, done: string): Promise<ShownResult> {
  if (!open) return { ok: false, opened: false, ...shown, message: `${NOT_HERE} The user can follow this link themselves on a computer with Zotero: ${shown.link}` };
  try {
    await open(shown.link, { focus });
  } catch (e) {
    return { ok: false, opened: false, ...shown, message: `This computer could not open the link (${errMsg(e).slice(0, 200)}). Check that Zotero is installed. The link is ${shown.link}` };
  }
  return { ok: true, opened: true, ...shown, message: `${done} Zotero does not answer back, so this app cannot see the result: if nothing changed, check that Zotero has synced.` };
}

/** Selects an item, or shows a collection, in the Zotero program's window. Changes nothing in the library. */
export async function showInZotero(libInput: LibraryInput | undefined, input: { itemKey?: string; collectionKey?: string; focus?: boolean }, open?: Opener): Promise<ShownResult> {
  const itemKey = input.itemKey?.trim() ?? "";
  const collectionKey = input.collectionKey?.trim() ?? "";
  if (!itemKey === !collectionKey) return { ok: false, opened: false, message: "Give itemKey to show an item, or collectionKey to show a collection: one of them." };
  const lib = resolveLibrary(libInput);
  const focus = input.focus ?? true;
  if (collectionKey) {
    let name: string;
    try {
      if (!isKey(collectionKey)) throw new Error("404");
      name = ((await zoteroFetch(lib, `/collections/${collectionKey}`)).body as ZoteroCollection).data.name;
    } catch (e) {
      if (String(e).includes("404")) return { ok: false, opened: false, message: `No collection has the key ${collectionKey} in this library. zotero_list_collections gives the keys.` };
      throw e;
    }
    return handToZotero(open, focus, { link: collectionLink(lib, collectionKey), key: collectionKey, title: name }, `Asked Zotero to show the collection ${named(name)}.`);
  }
  const raw = await oneItem(lib, itemKey);
  if (!raw) return { ok: false, opened: false, message: `No item has the key ${itemKey} in this library.` };
  if (raw.data.itemType === "annotation") return { ok: false, opened: false, message: "An annotation is shown in its file, not in the list of items: use zotero_open with this key as annotationKey." };
  const title = simplifyItem(raw).title;
  return handToZotero(open, focus, { link: selectLink(lib, itemKey), key: itemKey, title }, `Asked Zotero to select ${named(title)}.`);
}

/** How good a file is to open for its item: a PDF first, then an EPUB, then a saved web page; 0 for what Zotero's reader does not open */
function readable(file: ZoteroItemRaw): number {
  if (file.data.itemType !== "attachment" || file.data.linkMode === "linked_url") return 0;
  return { "application/pdf": 3, "application/epub+zip": 2, "text/html": 1 }[String(file.data.contentType ?? "")] ?? 0;
}

/**
 * Opens a file in the Zotero program's reader: a file by its own key, an
 * item's best file, or the file an annotation is on, at the annotation.
 * A note is selected in the window instead. Changes nothing in the library.
 */
export async function openInZotero(libInput: LibraryInput | undefined, input: { itemKey: string; page?: number; annotationKey?: string; focus?: boolean }, open?: Opener): Promise<ShownResult> {
  const lib = resolveLibrary(libInput);
  const focus = input.focus ?? true;
  const itemKey = input.itemKey.trim();
  const fail = (message: string): ShownResult => ({ ok: false, opened: false, message });
  if (input.page !== undefined && input.annotationKey) return fail("Give page or annotationKey, not both: an annotation is on a page of its own.");
  const raw = await oneItem(lib, itemKey);
  if (!raw) return fail(`No item has the key ${itemKey} in this library.`);

  // An annotation, named either way, leads to its file
  const annotationKey = raw.data.itemType === "annotation" ? itemKey : input.annotationKey?.trim();
  let file: ZoteroItemRaw | undefined;
  let at: { page?: number; annotation?: string } = input.page ? { page: input.page } : {};
  if (annotationKey) {
    const mark = annotationKey === itemKey ? raw : await oneItem(lib, annotationKey);
    if (!mark || mark.data.itemType !== "annotation" || !mark.data.parentItem) return fail(`No annotation has the key ${annotationKey} in this library. zotero_get_notes gives the keys.`);
    file = raw.key === mark.data.parentItem ? raw : await oneItem(lib, mark.data.parentItem);
    if (!file) return fail("The file this annotation is on is not in the library.");
    if (![annotationKey, file.key, file.data.parentItem].includes(itemKey)) return fail(`The annotation ${annotationKey} is not on a file of the item ${itemKey}.`);
    at = { page: annotationPage((mark.data as { annotationPosition?: string }).annotationPosition), annotation: annotationKey };
  } else if (raw.data.itemType === "note") {
    const shown = await showInZotero(libInput, { itemKey, focus }, open);
    return shown.ok ? { ...shown, message: `A note is not opened on its own, so it was selected in Zotero's window instead. ${shown.message}` } : shown;
  } else if (raw.data.itemType === "attachment") {
    file = raw;
  } else {
    file = (await allChildren(lib, itemKey)).filter(c => readable(c) > 0).sort((a, b) => readable(b) - readable(a))[0];
    if (!file) return fail("This item has no PDF, EPUB or saved web page to open. zotero_select shows the item itself.");
  }

  if (readable(file) === 0) return fail(file.data.linkMode === "linked_url" ? "This attachment is a link to a web page, not a file, so Zotero's reader cannot open it." : "Zotero's reader opens PDFs, EPUBs and saved web pages; this file is none of those.");
  const notes: string[] = [];
  if (at.page && !at.annotation && file.data.contentType !== "application/pdf") { at = {}; notes.push("Only a PDF can be opened at a page, so the file was opened where it was last read."); }
  const parent = file.data.parentItem && file.data.parentItem !== raw.key ? await oneItem(lib, file.data.parentItem) : file.data.parentItem ? raw : undefined;
  const title = simplifyItem(parent ?? file).title;
  const where = at.annotation ? `, at the annotation${at.page ? ` on page ${at.page}` : ""}` : at.page ? `, at page ${at.page}` : "";
  const result = await handToZotero(open, focus, { link: openLink(lib, file.key, at), key: file.key, title, ...(at.page ? { page: at.page } : {}) }, `Asked Zotero to open the file of ${named(title)}${where}.`);
  return notes.length > 0 ? { ...result, message: `${result.message} ${notes.join(" ")}` } : result;
}

// ── Item types and their fields ───────────────────────────────────────────────

/** Zotero's own account of its item types: public, the same for every library, and asked for without the key. */
async function schemaGet<T>(path: string): Promise<{ status: number; body: T | string }> {
  const sent = toZotero();
  const res = await reached(zoteroPacer.fetch(`${ZOTERO_API}${path}`, { headers: { "Zotero-API-Version": "3" } }), sent);
  const text = await replyText(res, sent);
  if (res.ok) return { status: res.status, body: replyJson(text, sent) as T };
  try { return { status: res.status, body: JSON.parse(text) as T }; } catch { return { status: res.status, body: text }; }
}

async function schemaList<T>(path: string): Promise<T[]> {
  const { status, body } = await schemaGet<T[]>(path);
  if (status !== 200 || !Array.isArray(body)) throw new Error(`Zotero API ${status}: ${String(typeof body === "string" ? body : JSON.stringify(body)).slice(0, 200)}`);
  return body;
}

export interface ItemTypeName { itemType: string; /** The type as Zotero shows it, e.g. "Book Section" */ name: string }

export interface ItemTypeResult {
  ok: boolean;
  message?: string;
  /** With no type asked for, or a type Zotero does not have: every type an item can be */
  itemTypes?: ItemTypeName[];
  itemType?: string;
  name?: string;
  /** The fields this type takes, in Zotero's order, each with the name Zotero shows for it */
  fields?: Array<{ field: string; name: string }>;
  /** Who can be credited on this type; the first is the usual one */
  creatorTypes?: Array<{ creatorType: string; name: string; primary?: true }>;
  /** A blank item of this type, as zotero_create_item takes it */
  template?: Record<string, unknown>;
}

/**
 * What an item type is made of: its fields, the creator types it takes and a
 * blank item. With no type, the list of types. Only reads, and nothing from
 * the user's library.
 */
export async function describeItemType(asked?: string): Promise<ItemTypeResult> {
  const wanted = asked?.trim() ?? "";
  if (/^note$/i.test(wanted)) return { ok: false, message: "A note has no fields of its own: add one with zotero_add_note, and read them with zotero_get_notes." };
  if (/^(attachment|annotation)$/i.test(wanted)) return { ok: false, message: `This app does not add ${wanted.toLowerCase()}s, so there is nothing to fill in for one.` };
  // Notes are not listed: they have no fields, and are added with their own tool
  const itemTypes = (await schemaList<{ itemType: string; localized: string }>("/itemTypes"))
    .filter(t => t.itemType !== "note").map(t => ({ itemType: t.itemType, name: t.localized }));
  if (!wanted) return { ok: true, itemTypes, message: "Give itemType for one type's fields and creator types. A note is not in this list: add one with zotero_add_note." };
  // Zotero takes a type in any capitals, or by the name it shows; the answer gives it as Zotero writes it
  const squeezed = wanted.toLowerCase().replace(/[\s_-]+/g, "");
  const type = itemTypes.find(t => t.itemType.toLowerCase() === squeezed || t.name.toLowerCase().replace(/\s+/g, "") === squeezed);
  if (!type) return { ok: false, itemTypes, message: `“${wanted}” is not a Zotero item type. The types are: ${itemTypes.map(t => t.itemType).join(", ")}.` };

  const query = `itemType=${encodeURIComponent(type.itemType)}`;
  const [fields, creatorTypes, template] = await Promise.all([
    schemaList<{ field: string; localized: string }>(`/itemTypeFields?${query}`),
    schemaList<{ creatorType: string; localized: string }>(`/itemTypeCreatorTypes?${query}`),
    getItemTemplate(type.itemType),
  ]);
  // The usual creator type is the one on Zotero's blank item. Its list nearly always starts with the same one,
  // but not for a radio broadcast or a video recording (list: creator; blank item: director), so the blank item decides.
  const onBlank = (template.creators as Array<{ creatorType?: string }> | undefined)?.[0]?.creatorType;
  const usual = creatorTypes.some(c => c.creatorType === onBlank) ? onBlank : creatorTypes[0]?.creatorType;
  return {
    ok: true, ...type,
    fields: fields.map(f => ({ field: f.field, name: f.localized })),
    creatorTypes: [...creatorTypes.filter(c => c.creatorType === usual), ...creatorTypes.filter(c => c.creatorType !== usual)]
      .map(c => ({ creatorType: c.creatorType, name: c.localized, ...(c.creatorType === usual ? { primary: true as const } : {}) })),
    template,
  };
}

// ── Adding by identifier ──────────────────────────────────────────────────────

// The fields each item type accepts, asked of Zotero once per type and kept
const templateCache = new Map<string, string[]>();

async function templateFields(itemType: string): Promise<string[] | null> {
  const kept = templateCache.get(itemType);
  if (kept) return kept;
  try {
    const fields = Object.keys(await getItemTemplate(itemType));
    templateCache.set(itemType, fields);
    return fields;
  } catch {
    return null;
  }
}

/** A found record as the item Zotero will accept; a type Zotero does not know becomes a plain document. */
async function asZoteroItem(found: FoundItem): Promise<{ item: Record<string, unknown>; left_out: string[] }> {
  const fields = await templateFields(found.itemType);
  if (fields) return fitToTemplate(found, fields);
  const fallback = { ...found, itemType: "document" };
  return fitToTemplate(fallback, (await templateFields("document")) ?? ["title", "creators", "abstractNote", "date", "url", "language", "extra"]);
}

const isbnKey = (value: string): string => value.replace(/[^0-9Xx]/g, "").toUpperCase();

/** True when a library record is the same work as the one found: same DOI, same ISBN, or same title and year. */
export function isSameWork(raw: ZoteroItemRaw, found: FoundItem): boolean {
  const d = raw.data;
  const doi = found.fields.DOI?.toLowerCase();
  const extra = String(d.extra ?? "").toLowerCase();
  if (doi && (String(d.DOI ?? "").toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, "") === doi || extra.includes(`doi: ${doi}`))) return true;
  const isbn = found.fields.ISBN ? isbnKey(found.fields.ISBN) : "";
  if (isbn && String(d.ISBN ?? "").split(/[,;\s]+/).some(v => isbnKey(v) === isbn)) return true;
  if (!found.fields.title || titleKey(String(d.title ?? "")) !== titleKey(found.fields.title)) return false;
  const year = (s: string): string => s.match(/\b(1[5-9]\d{2}|20\d{2})\b/)?.[1] ?? "";
  const [a, b] = [year(String(d.date ?? "")), year(found.fields.date ?? "")];
  return !a || !b || a === b;
}

/** Items already in the library that are the same work, found by searching for its title. */
async function findExisting(lib: LibrarySpec, found: FoundItem): Promise<SimpleItem[]> {
  const title = found.fields.title;
  if (!title) return [];
  // Zotero searches titles for the words as typed, so a long title is cut at a word
  const q = title.length > 80 ? title.slice(0, 80).replace(/\s+\S*$/, "") : title;
  const { body } = await zoteroFetch(lib, "/items/top", { query: { q, qmode: "titleCreatorYear", itemType: "-attachment", limit: 25 } });
  return (body as ZoteroItemRaw[]).filter(raw => isSameWork(raw, found)).map(simplifyItem);
}

const KIND_NAME: Record<Identifier["kind"], string> = { doi: "DOI", isbn: "ISBN", pmid: "PubMed ID" };

const notAnIdentifier = (text: string): string =>
  `“${text.trim().slice(0, 80)}” is not a DOI, an ISBN or a PubMed ID. Examples: 10.1038/nature12373, 9780262033848, PMID 23903748.`;

const noRecordOf = (id: Identifier): string => {
  const where = id.kind === "doi" ? "the DOI system" : id.kind === "pmid" ? "PubMed" : "Open Library";
  return `No record for ${KIND_NAME[id.kind]} ${id.value} was found in ${where}. Check it for a typing mistake, or add the item by hand.`;
};

/** Tag names as Zotero stores them, each once */
const asTags = (names: string[]): { tag: string }[] => [...new Set(names.map(t => t.trim()).filter(Boolean))].map(tag => ({ tag }));

export interface AddByIdentifierResult extends Recorded {
  ok: boolean;
  /** preview: found, not saved. created: saved. duplicate: already there, not saved. not_found and invalid: nothing to save. */
  status: "preview" | "created" | "duplicate" | "not_found" | "invalid";
  message: string;
  identifier?: Identifier;
  source?: string;
  /** The record as it was, or would be, saved */
  item?: SimpleItem;
  /** Items already in the library that are the same work */
  existing?: SimpleItem[];
  /** Details found that this type of item has no field for */
  left_out?: string[];
}

export async function addByIdentifier(
  libInput: LibraryInput | undefined,
  input: { identifier: string; collections?: string[]; tags?: string[]; preview?: boolean; allowDuplicate?: boolean },
): Promise<AddByIdentifierResult> {
  const id = identify(input.identifier);
  if (!id) return { ok: false, status: "invalid", message: notAnIdentifier(input.identifier) };
  // Checked before the work is looked up, so that nothing is asked of anyone for a change that cannot be made
  const lib = libraryToChange(libInput, "add");
  const found = await lookup(id);
  if (!found) return { ok: false, status: "not_found", identifier: id, message: noRecordOf(id) };
  const { item, left_out } = await asZoteroItem(found);
  if (input.tags?.length) item.tags = asTags(input.tags);
  if (input.collections?.length) item.collections = input.collections;
  const shown = simplifyItem({ key: "", version: 0, data: item as ZoteroItemRaw["data"] });
  const existing = await findExisting(lib, found);
  const base = { identifier: id, source: found.source, left_out };

  if (existing.length > 0 && !input.allowDuplicate) {
    return { ok: false, status: "duplicate", ...base, item: shown, existing, message: `This work is already in the library (item ${existing.map(e => e.key).join(", ")}), so it was not added again. Pass allowDuplicate to add it anyway.` };
  }
  if (input.preview) {
    return { ok: true, status: "preview", ...base, item: shown, existing, message: `Found in ${found.source}. Nothing has been saved yet.` };
  }
  const result = await createItems(libInput, [item]);
  const firstKey = Object.keys(result.successful)[0];
  if (!firstKey) throw new Error(Object.values(result.failed)[0]?.message ?? "Zotero did not accept the item.");
  const created = simplifyItem(result.successful[firstKey]);
  const recorded = await recordChange(lib, "zotero_add_by_identifier", `Added ${named(created.title)} from ${found.source}`, [{ kind: "created", itemKey: created.key, title: created.title }]);
  return { ok: true, status: "created", ...base, item: created, existing, ...recorded, message: `Added “${created.title}” from ${found.source} (item ${created.key}).` };
}

// ── Adding several items at once ─────────────────────────────────────────────

/** The most items one call adds: what Zotero accepts in one write, so that a call is saved by a single request */
export const MAX_ITEMS_PER_ADD = MAX_PER_WRITE;
/** How many entries are looked up and checked at the same time */
const LOOKUPS_AT_ONCE = 4;
/** No more entries are looked up after this long, so that what is ready is saved before a host gives up waiting */
const ADD_BUDGET_MS = 40_000;

/** The fields of an item typed in by hand, as zotero_create_item takes them */
interface TypedFields {
  creators?: { creatorType: string; firstName?: string; lastName?: string; name?: string }[];
  tags?: string[];
  collections?: string[];
  extraFields?: Record<string, unknown>;
  /** The other fields, by their Zotero names */
  [field: string]: unknown;
}
export interface TypedItem extends TypedFields { itemType: string }

/** A typed-in item in the form Zotero takes. */
function typedToZotero({ itemType, creators, tags, collections, extraFields, ...fields }: TypedItem): Record<string, unknown> {
  return {
    itemType,
    ...fields,
    ...(creators?.length ? { creators } : {}),
    ...(tags?.length ? { tags: tags.map(t => ({ tag: t })) } : {}),
    ...(collections?.length ? { collections } : {}),
    ...(extraFields ?? {}),
  };
}

/** A typed-in item as a found record, so that both kinds are compared with the library by the same rules (isSameWork). */
function typedAsFound(item: Record<string, unknown>): FoundItem {
  const fields = Object.fromEntries(Object.entries(item).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].trim() !== ""));
  const doi = fields.DOI ? identify(fields.DOI) : null;
  if (doi?.kind === "doi") fields.DOI = doi.value;
  const isbn = fields.ISBN ? identify(fields.ISBN) : null;
  // The field may hold several, separated by commas
  if (fields.ISBN) fields.ISBN = isbn?.kind === "isbn" ? isbn.value : fields.ISBN.split(/[,;]/)[0];
  return { itemType: String(item.itemType), fields, creators: [], source: "" };
}

/** One work to add: an identifier to look up, or an item typed in by hand */
export interface AddEntry extends TypedFields {
  identifier?: string;
  itemType?: string;
  allowDuplicate?: boolean;
}

export interface AddedLine {
  /** The entry's place in the list that was given, from 1 */
  entry: number;
  /**
   * created: saved. preview: would be saved. duplicate: already in the library, or earlier in the list.
   * invalid and not_found: nothing to save. refused: turned down by Zotero. failed: it could not be looked up
   * or checked. unconfirmed: sent, but Zotero's answer never came. not_reached: time ran out before it.
   */
  status: "created" | "preview" | "duplicate" | "invalid" | "not_found" | "refused" | "failed" | "unconfirmed" | "not_reached";
  key?: string;
  title?: string;
  creators?: string[];
  year?: string;
  publicationTitle?: string;
  doi?: string;
  /** Where the details came from */
  source?: string;
  /** Items already in the library that are the same work */
  existing?: string[];
  /** Details found that this type of item has no field for */
  left_out?: string[];
  /** Fields given beside an identifier, which were not used */
  ignored?: string[];
  message?: string;
}

export interface AddItemsResult extends Recorded {
  /** True when every entry was added (or would be) or is already in the library */
  ok: boolean;
  message: string;
  preview?: boolean;
  /** How many were saved */
  added: number;
  /** One line for each entry, in the order given */
  results: AddedLine[];
}

/** An entry that is ready to be saved */
interface ReadyEntry { line: AddedLine; item: Record<string, unknown>; found: FoundItem; allowDuplicate: boolean }

/** Two entries of one list are the same work by the rules used for the library, except that two different DOIs are two works. */
function isSameEntry(a: ReadyEntry, b: ReadyEntry): boolean {
  const [one, other] = [a.found.fields.DOI?.toLowerCase(), b.found.fields.DOI?.toLowerCase()];
  if (one && other) return one === other;
  return isSameWork({ key: "", version: 0, data: a.item as ZoteroItemRaw["data"] }, b.found);
}

/** What a line shows of an item: enough to recognise it, without the abstract */
function lineOf(item: SimpleItem): Partial<AddedLine> {
  return {
    title: item.title,
    ...(item.creators.length > 0 ? { creators: item.creators } : {}),
    ...(item.year ? { year: item.year } : {}),
    ...(item.publicationTitle ? { publicationTitle: item.publicationTitle } : {}),
    ...(item.doi ? { doi: item.doi } : {}),
  };
}

/** Works out what one entry would save, and whether the library has it. Returns only the line when there is nothing to save. */
async function readyEntry(lib: LibrarySpec, given: AddEntry, entry: number, shared: { collections: string[]; tags: string[] }): Promise<ReadyEntry | AddedLine> {
  const { identifier, allowDuplicate = false, itemType, ...typed } = given;
  const tags = asTags([...shared.tags, ...(given.tags ?? [])]);
  const collections = [...new Set([...shared.collections, ...(given.collections ?? [])])];
  let found: FoundItem;
  let item: Record<string, unknown>;
  let about: Partial<AddedLine> = {};
  if (identifier?.trim()) {
    const id = identify(identifier);
    if (!id) return { entry, status: "invalid", message: notAnIdentifier(identifier) };
    const record = await lookup(id);
    if (!record) return { entry, status: "not_found", message: noRecordOf(id) };
    found = record;
    const fitted = await asZoteroItem(record);
    item = fitted.item;
    const { tags: _tags, collections: _collections, ...others } = typed;
    const ignored = [...(itemType ? ["itemType"] : []), ...Object.keys(others).filter(k => others[k] !== undefined)];
    about = { source: record.source, ...(fitted.left_out.length > 0 ? { left_out: fitted.left_out } : {}), ...(ignored.length > 0 ? { ignored } : {}) };
  } else if (itemType?.trim()) {
    item = typedToZotero({ ...typed, itemType: itemType.trim() });
    found = typedAsFound(item);
  } else {
    return { entry, status: "invalid", message: "Give an identifier (a DOI, an ISBN or a PubMed ID), or an itemType with the item's fields." };
  }
  if (tags.length > 0) item.tags = tags;
  if (collections.length > 0) item.collections = collections;
  const line: AddedLine = { entry, status: "preview", ...lineOf(simplifyItem({ key: "", version: 0, data: item as ZoteroItemRaw["data"] })), ...about };
  if (!allowDuplicate) {
    const existing = await findExisting(lib, found);
    if (existing.length > 0) return { ...line, status: "duplicate", existing: existing.map(e => e.key), message: "Already in the library, so it was not added again." };
  }
  return { line, item, found, allowDuplicate };
}

const isReady = (r: ReadyEntry | AddedLine): r is ReadyEntry => "line" in r;

/** The answer in words: how many were added, how many were there already, and what became of the rest. */
function addedInWords(results: AddedLine[], preview: boolean): string {
  const of = (...statuses: AddedLine["status"][]): number => results.filter(r => statuses.includes(r.status)).length;
  const isAre = (n: number): string => (n === 1 ? "is" : "are");
  const [good, there, bad, unsure, left] = [of("created", "preview"), of("duplicate"), of("invalid", "not_found", "refused", "failed"), of("unconfirmed"), of("not_reached")];
  return [
    preview ? `${good} of ${count(results.length, "entry", "entries")} would be added. Nothing has been saved yet.` : `Added ${good} of ${count(results.length, "entry", "entries")}.`,
    there > 0 ? `${there} ${isAre(there)} already in the library or repeated in the list. Set allowDuplicate on an entry to add it anyway.` : "",
    bad > 0 ? `${bad} could not be added: each one's message says why.` : "",
    unsure > 0 ? `${unsure} may or may not have been saved.` : "",
    left > 0 ? `${left} ${left === 1 ? "was" : "were"} not reached in the time a call has: call again with ${left === 1 ? "it" : "those"}.` : "",
  ].filter(Boolean).join(" ");
}

/**
 * Adds several works at once. Each is looked up or taken as typed, and
 * compared with the library and with the entries before it; those that are new
 * are saved in one request and recorded as one change. An entry that cannot be
 * added does not stop the others.
 */
export async function addItems(
  libInput: LibraryInput | undefined,
  input: { items: AddEntry[]; collections?: string[]; tags?: string[]; preview?: boolean },
  budgetMs = ADD_BUDGET_MS,
): Promise<AddItemsResult> {
  const lib = libraryToChange(libInput, "add");
  const preview = input.preview ?? false;
  const shared = { collections: input.collections ?? [], tags: input.tags ?? [] };
  const until = Date.now() + budgetMs;

  const checked: (ReadyEntry | AddedLine)[] = [];
  let next = 0;
  const work = async (): Promise<void> => {
    while (next < input.items.length) {
      const index = next++;
      const entry = index + 1;
      if (Date.now() >= until) { checked[index] = { entry, status: "not_reached" }; continue; }
      try {
        checked[index] = await readyEntry(lib, input.items[index], entry, shared);
      } catch (e) {
        checked[index] = { entry, status: "failed", message: errMsg(e) };
      }
    }
  };
  await Promise.all(Array.from({ length: LOOKUPS_AT_ONCE }, work));

  const toSave: ReadyEntry[] = [];
  const results = checked.map((one): AddedLine => {
    if (!isReady(one)) return one;
    const same = one.allowDuplicate ? undefined : toSave.find(earlier => isSameEntry(earlier, one));
    if (same) return { ...one.line, status: "duplicate", message: `The same work as entry ${same.line.entry}, so it was not added twice.` };
    toSave.push(one);
    return one.line;
  });
  const answer = (more: Recorded = {}, message = addedInWords(results, preview)): AddItemsResult => ({
    ok: results.every(r => r.status === "created" || r.status === "preview" || r.status === "duplicate"),
    message, ...(preview ? { preview } : {}), added: results.filter(r => r.status === "created").length, results, ...more,
  });
  if (preview || toSave.length === 0) return answer();

  let saved: Awaited<ReturnType<typeof createItems>>;
  try {
    saved = await createItems(libInput, toSave.map(r => r.item));
  } catch (e) {
    if (!(e instanceof Unconfirmed)) throw e;
    for (const { line } of toSave) line.status = "unconfirmed";
    return answer({}, `${e.what}. ${addedInWords(results, false)} They could not be recorded, so zotero_undo cannot reverse them. ` +
      "Call again with the same list: a work that was saved is found in the library and not added twice, unless its entry sets allowDuplicate or has no title.");
  }
  const steps: Step[] = [];
  toSave.forEach(({ line }, index) => {
    const raw = saved.successful[index];
    if (!raw) {
      Object.assign(line, { status: "refused", message: saved.failed[index]?.message ?? "Zotero did not accept the item." });
      return;
    }
    const item = simplifyItem(raw);
    Object.assign(line, { status: "created", key: item.key }, lineOf(item));
    steps.push({ kind: "created", itemKey: item.key, title: item.title });
  });
  if (steps.length === 0) return answer();
  const summary = steps.length === 1 ? `Added ${named(steps[0].title ?? "")}` : `Added ${steps.length} items`;
  return answer(await recordChange(lib, "zotero_add_items", summary, steps));
}

// ── Citations and bibliographies ─────────────────────────────────────────────

export interface CiteResult {
  ok: boolean;
  message?: string;
  style: string;
  /** How many references are in the bibliography */
  count: number;
  /** The whole bibliography in the style's own order, one reference per line */
  bibliography: string;
  /** The same references, each as plain text and as HTML holding only italics, bold, superscript and subscript */
  entries: BibEntry[];
  /** For chosen items: the in-text citation and the reference for each one, in the order asked for */
  items?: { key: string; citation: string; reference: string }[];
  /** Keys that were asked for and are not in the library */
  not_found?: string[];
}

/** Zotero's refusals, said in a way that tells the reader what to do. */
function citeFailure(e: unknown, style: string, collection: boolean): string {
  const text = errMsg(e);
  if (/Zotero API 413|more than 150 items/.test(text)) {
    return `${collection ? "This collection has" : "There are"} more than ${MAX_COLLECTION_ITEMS} items, and Zotero formats at most ${MAX_COLLECTION_ITEMS} in one bibliography. Choose the items you want instead.`;
  }
  if (/Zotero API (500|400)/.test(text)) {
    return `Zotero could not format this in the style “${style}”. Check the style ID against zotero.org/styles (for example ${COMMON_STYLES.slice(0, 3).map(s => s.id).join(", ")}).`;
  }
  return text;
}

/**
 * Formatted references for chosen items, or for every top-level item of a
 * collection. Zotero does the formatting; this only reads.
 */
export async function cite(
  libInput: LibraryInput | undefined,
  input: { itemKeys?: string[]; collectionKey?: string; style?: string; locale?: string },
): Promise<CiteResult> {
  const style = styleId(input.style);
  const empty = { count: 0, bibliography: "", entries: [] };
  if (!style) return { ok: false, style: String(input.style), ...empty, message: `“${String(input.style).slice(0, 80)}” is not a style ID. Style IDs look like ${COMMON_STYLES.slice(0, 3).map(s => s.id).join(", ")}; the full list is at zotero.org/styles.` };
  const keys = [...new Set((input.itemKeys ?? []).map(k => k.trim()).filter(Boolean))];
  if (keys.length === 0 && !input.collectionKey) return { ok: false, style, ...empty, message: "Give the keys of the items to cite, or the key of a collection." };
  if (keys.length > MAX_KEYS) return { ok: false, style, ...empty, message: `At most ${MAX_KEYS} items can be cited at once; ${keys.length} were given.` };
  const lib = resolveLibrary(libInput);
  const shared = { style, locale: input.locale };
  try {
    if (keys.length === 0) {
      const { body } = await zoteroFetch(lib, `/collections/${input.collectionKey}/items/top`, { query: { ...shared, format: "bib", itemType: "-attachment" } });
      const entries = bibEntries(String(body));
      return { ok: true, style, count: entries.length, bibliography: entries.map(e => e.text).join("\n"), entries,
        ...(entries.length === 0 ? { message: "This collection has no items to cite." } : {}) };
    }
    const itemKey = keys.join(",");
    // One request for the bibliography as a whole (sorted, and numbered where the style numbers), one for each item on its own
    const [whole, each] = await Promise.all([
      zoteroFetch(lib, "/items", { query: { ...shared, itemKey, format: "bib" } }),
      zoteroFetch(lib, "/items", { query: { ...shared, itemKey, include: "citation,bib" } }),
    ]);
    const byKey = new Map((each.body as { key: string; citation?: string; bib?: string }[]).map(i => [i.key, i]));
    const entries = bibEntries(String(whole.body));
    const items = keys.filter(k => byKey.has(k)).map(k => {
      const found = byKey.get(k)!;
      return { key: k, citation: htmlToText(found.citation ?? ""), reference: bibEntries(found.bib ?? "")[0]?.text ?? "" };
    });
    const not_found = keys.filter(k => !byKey.has(k));
    return {
      ok: entries.length > 0, style, count: entries.length, bibliography: entries.map(e => e.text).join("\n"), entries, items,
      ...(not_found.length > 0 ? { not_found, message: not_found.length === keys.length
        ? "None of these items is in the library. Check the item keys."
        : `Not in the library, and left out: ${not_found.join(", ")}.` } : {}),
    };
  } catch (e) {
    return { ok: false, style, ...empty, message: citeFailure(e, style, keys.length === 0) };
  }
}

// ── Export ───────────────────────────────────────────────────────────────────

export interface ExportResult {
  ok: boolean;
  message?: string;
  format: string;
  /** How many items are in the file, and how many there were to export */
  count: number;
  total: number;
  filename: string;
  mime_type: string;
  /** The file's text */
  content: string;
  not_found?: string[];
}

/** Chosen items, or every top-level item of a collection, in a file format Zotero writes. Only reads. */
export async function exportItems(
  libInput: LibraryInput | undefined,
  input: { itemKeys?: string[]; collectionKey?: string; format?: string; label?: string },
): Promise<ExportResult> {
  const format = exportFormat(input.format);
  const none = { count: 0, total: 0, filename: "", mime_type: "", content: "" };
  if (!format) return { ok: false, format: String(input.format), ...none, message: `“${String(input.format).slice(0, 40)}” is not an export format. Choose one of: ${EXPORT_FORMATS.map(f => f.id).join(", ")}.` };
  const keys = [...new Set((input.itemKeys ?? []).map(k => k.trim()).filter(Boolean))];
  if (keys.length === 0 && !input.collectionKey) return { ok: false, format: format.id, ...none, message: "Give the keys of the items to export, or the key of a collection." };
  if (keys.length > MAX_EXPORT_KEYS) return { ok: false, format: format.id, ...none, message: `At most ${MAX_EXPORT_KEYS} chosen items can be exported at once; ${keys.length} were given. To export more, export a collection.` };
  const lib = resolveLibrary(libInput);
  // CSL JSON comes back already parsed; the file is its text
  const asText = (body: unknown): string => (typeof body === "string" ? body : JSON.stringify(body, null, 2));
  const file = { format: format.id, mime_type: format.mimeType };

  if (keys.length > 0) {
    const { body } = await zoteroFetch(lib, "/items", { query: { itemKey: keys.join(","), format: format.id } });
    const content = asText(body);
    const count = countRecords(format, content);
    // Zotero leaves out keys it does not have without saying so; the keys are asked for to name them
    let not_found: string[] = [];
    if (count < keys.length) {
      const have = await zoteroFetch(lib, "/items", { query: { itemKey: keys.join(","), format: "keys" } });
      const present = new Set(String(have.body).split(/\s+/).filter(Boolean));
      not_found = keys.filter(k => !present.has(k));
    }
    if (count === 0) return { ok: false, ...file, ...none, message: "None of these items is in the library. Check the item keys." };
    return {
      ok: true, ...file, count, total: keys.length, filename: exportFilename(format, input.label || (count === 1 ? keys[0] : `${count}-items`)), content,
      ...(not_found.length > 0 ? { not_found, message: `Not in the library, and left out: ${not_found.join(", ")}.` } : {}),
    };
  }

  const pages: string[] = [];
  let total = 0;
  for (let start = 0; start < MAX_EXPORT_ITEMS; start += EXPORT_PAGE) {
    const { res, body } = await zoteroFetch(lib, `/collections/${input.collectionKey}/items/top`, {
      query: { format: format.id, itemType: "-attachment", limit: EXPORT_PAGE, start, sort: "title", direction: "asc" },
    });
    pages.push(asText(body));
    total = parseInt(res.headers.get("Total-Results") ?? "0", 10) || 0;
    if (start + EXPORT_PAGE >= total) break;
  }
  const content = joinPages(format, pages);
  const count = countRecords(format, content);
  if (count === 0) return { ok: false, ...file, ...none, message: "This collection has no items to export." };
  return {
    ok: true, ...file, count, total: Math.max(total, count), filename: exportFilename(format, input.label || input.collectionKey || ""), content,
    ...(total > count ? { message: `This collection has ${total.toLocaleString("en-US")} items; the first ${count.toLocaleString("en-US")} (by title) are in the file. For the rest, export from Zotero itself.` } : {}),
  };
}

// ── Changing existing items ──────────────────────────────────────────────────

/** Zotero's refusal when the item was changed after it was read. */
const changedElsewhere = (e: unknown): boolean => /Zotero API 412/.test(errMsg(e));
const CHANGED_ELSEWHERE = "This item was changed somewhere else since it was read, so nothing was saved. Open it again and repeat the change.";

export interface UpdateResult extends Recorded {
  ok: boolean;
  message: string;
  key: string;
  /** Each field that changed, with its value before and after, so the change can be reported and undone */
  changed: FieldChange[];
  /** Changes that were not made, and why */
  rejected: Rejected[];
  item?: SimpleItem;
}

/**
 * An item that was just changed, as Zotero holds it now. The change is made
 * whether or not it can be read again, so a failure here is not an error, which
 * would lose the change's record: the item is then given as it was sent.
 */
async function readBack(lib: LibrarySpec, raw: ZoteroItemRaw, patch: Record<string, unknown>, saved: Response): Promise<{ after: ZoteroItemRaw; unread: boolean }> {
  try {
    const after = (await zoteroFetch(lib, `/items/${raw.key}`)).body as ZoteroItemRaw;
    if (!after.data) throw unreadable(toZotero());
    return { after, unread: false };
  } catch {
    // Zotero gives the new version with its answer to the change. Without it the old one stands, which a later change is refused for, not harmed by.
    const version = Number(saved.headers.get("Last-Modified-Version")) || raw.version;
    return { after: { ...raw, version, data: { ...raw.data, dateModified: undefined, ...patch } }, unread: true };
  }
}
const UNREAD = "The change was saved, but reading it back failed, so this answer shows what was sent.";

/**
 * Changes fields of one item. Only the fields that differ are sent, and only
 * if the item is still as it was read (`version`, when the caller read it
 * earlier), so a change made elsewhere is never overwritten.
 */
export async function updateItem(
  libInput: LibraryInput | undefined,
  itemKey: string,
  changes: { fields?: Record<string, unknown>; creators?: EditCreator[]; version?: number },
): Promise<UpdateResult> {
  const lib = libraryToChange(libInput, "change");
  const { body } = await zoteroFetch(lib, `/items/${itemKey}`);
  const raw = body as ZoteroItemRaw;
  const plan = planEdit(raw.data, await templateFields(raw.data.itemType), changes);
  const base = { key: itemKey, changed: plan.changed, rejected: plan.rejected };
  if (changes.version !== undefined && changes.version !== raw.version) {
    return { ok: false, ...base, changed: [], message: CHANGED_ELSEWHERE };
  }
  if (plan.changed.length === 0) {
    return {
      ok: plan.rejected.length === 0, ...base, item: simplifyItem(raw),
      message: plan.rejected.length > 0 ? `Nothing was changed. ${plan.rejected.map(r => `${r.field}: ${r.reason}`).join("; ")}.` : "Nothing to change: the item already has these values.",
    };
  }
  const names = plan.changed.map(c => c.field).join(", ");
  // The values are recorded as Zotero holds them, before and after, so undo can tell whether a field was edited again
  const stored = (data: ZoteroItemRaw["data"], field: string): unknown => data[field] ?? (field === "creators" ? [] : "");
  const title = simplifyItem(raw).title;
  const did = `Changed ${names} of ${named(title)}`;
  const stepsTo = (data: ZoteroItemRaw["data"]): Step[] => [{
    kind: "fields", itemKey, title, changes: plan.changed.map(c => ({ field: c.field, from: stored(raw.data, c.field), to: stored(data, c.field) })),
  }];
  await requireChangeLog();
  let saved: Response;
  try {
    saved = (await zoteroFetch(lib, `/items/${itemKey}`, { method: "PATCH", body: plan.patch, extraHeaders: { "If-Unmodified-Since-Version": String(raw.version) } })).res;
  } catch (e) {
    if (changedElsewhere(e)) return { ok: false, ...base, changed: [], message: CHANGED_ELSEWHERE };
    throw await recordUnconfirmed(e, lib, "zotero_update_item", did, stepsTo({ ...raw.data, ...plan.patch }));
  }
  const { after, unread } = await readBack(lib, raw, plan.patch, saved);
  const recorded = await recordChange(lib, "zotero_update_item", did, stepsTo(after.data));
  return {
    ok: true, ...base, item: simplifyItem(after), ...recorded,
    message: `Changed ${names}.${plan.rejected.length > 0 ? ` Not changed: ${plan.rejected.map(r => `${r.field} (${r.reason})`).join("; ")}.` : ""}${unread ? ` ${UNREAD}` : ""}`,
  };
}

export interface NoteEditResult extends Recorded {
  ok: boolean;
  message: string;
  key: string;
  /** The item the note belongs to; absent for a note that stands alone */
  parentItem?: string;
  /** The note's first words, as it is now */
  title?: string;
  /** The note's version now: what a later replace takes */
  version?: number;
  dateModified?: string;
  link?: string;
  /** How long the note's HTML was and is, in characters */
  length?: { before: number; after: number };
}

/**
 * Adds text to the end of a note, or replaces the whole note. The note is
 * written only if it is still as it was read: at the version the caller gives,
 * which a replace must give, since it overwrites what the caller last saw. A
 * replace that would leave out an image the note holds is refused, because
 * Zotero's program erases for good an image its note no longer shows, and
 * undo could not bring that back.
 */
export async function editNote(
  libInput: LibraryInput | undefined,
  input: { itemKey: string; note: string; mode?: "append" | "replace"; version?: number },
): Promise<NoteEditResult> {
  const key = input.itemKey.trim();
  const mode = input.mode ?? "append";
  const refuse = (message: string): NoteEditResult => ({ ok: false, key, message });
  const lib = libraryToChange(libInput, input.mode === "replace" ? "change" : "add");
  const found = isKey(key) ? ((await zoteroFetch(lib, "/items", { query: { itemKey: key, includeTrashed: 1, limit: 1 } })).body as ZoteroItemRaw[]) : [];
  const raw = found[0];
  if (!raw) return refuse(`No item has the key ${key} in this library. zotero_get_notes gives the keys of an item's notes.`);
  if (raw.data.itemType !== "note") return refuse(`${key} is not a note (it is of the type ${raw.data.itemType}). zotero_get_notes gives the keys of an item's notes, and zotero_add_note adds a new one.`);
  const old = String(raw.data.note ?? "");
  const title = noteSnippet(old);
  if (raw.data.deleted) return refuse(`The note ${named(title)} is in the trash. Restore it with zotero_restore_from_trash before changing it.`);
  // A note goes to the trash with its item without being marked itself
  if (raw.data.parentItem && isKey(raw.data.parentItem)) {
    const above = (await zoteroFetch(lib, "/items", { query: { itemKey: raw.data.parentItem, includeTrashed: 1, limit: 1 } })).body as ZoteroItemRaw[];
    if (above[0]?.data.deleted) return refuse(`The note ${named(title)} belongs to an item that is in the trash (${raw.data.parentItem}). Restore that item with zotero_restore_from_trash before changing the note.`);
  }
  const given = noteHtml(input.note);
  if (!given) return refuse(mode === "append" ? "Give the text to add to the note." : "Give the note's new text. To remove a note, move it to the trash with zotero_trash.");
  if (mode === "replace" && input.version === undefined) {
    return refuse("To replace a note, give the version that zotero_get_notes returned for it, so that an edit made after it was read is not overwritten. To add to its end instead, use mode \"append\".");
  }
  if (input.version !== undefined && input.version !== raw.version) {
    return refuse(`The note ${named(title)} has been changed since it was read (it is at version ${raw.version}, not ${input.version}), so nothing was saved. Read it again with zotero_get_notes and repeat the change.`);
  }

  const next = mode === "append" ? appendToNote(old, given) : replaceNote(old, given);
  const had = embedded(old);
  const has = embedded(next);
  const lostImages = had.images.filter(k => !has.images.includes(k));
  if (lostImages.length > 0) {
    return refuse(`The note ${named(title)} holds ${count(lostImages.length, "image")} that the new text leaves out, and Zotero's program erases for good an image its note no longer shows, which undo could not bring back. ` +
      "Nothing was saved. Add to the note instead (mode \"append\"), or keep its <img> elements in the new text: zotero_get_notes with format \"html\" shows them.");
  }
  if (next.length > MAX_NOTE_LENGTH) {
    return refuse(`The note would be ${next.length.toLocaleString("en-US")} characters long, and Zotero takes at most ${MAX_NOTE_LENGTH.toLocaleString("en-US")}. Nothing was saved.`);
  }
  const shown = { ...(raw.data.parentItem ? { parentItem: raw.data.parentItem } : {}), link: selectLink(lib, key) };
  if (next === old) return { ok: true, key, ...shown, title, version: raw.version, message: "Nothing to change: the note already has this text." };

  const did = `${mode === "append" ? "Added to" : "Replaced the text of"} the note ${named(title)}`;
  const stepsTo = (text: string): Step[] => [{ kind: "fields", itemKey: key, title, changes: [{ field: "note", from: old, to: text }] }];
  await requireChangeLog();
  let answer: Response;
  try {
    answer = (await zoteroFetch(lib, `/items/${key}`, { method: "PATCH", body: { note: next }, extraHeaders: { "If-Unmodified-Since-Version": String(raw.version) } })).res;
  } catch (e) {
    if (changedElsewhere(e)) return refuse(`The note ${named(title)} was changed somewhere else at the same moment, so nothing was saved. Read it again with zotero_get_notes and repeat the change.`);
    throw await recordUnconfirmed(e, lib, "zotero_edit_note", did, stepsTo(next));
  }
  // The text is recorded as Zotero holds it, before and after, so undo can tell whether the note was edited again
  const { after, unread } = await readBack(lib, raw, { note: next }, answer);
  const saved = String(after.data.note ?? "");
  const recorded = await recordChange(lib, "zotero_edit_note", did, stepsTo(saved));

  const said = [mode === "append" ? `Added to the end of the note ${named(title)}.` : `Replaced the text of the note ${named(title)}.${recorded.changeId ? " zotero_undo puts the earlier text back." : ""}`];
  const gone = [had.citations > has.citations ? count(had.citations - has.citations, "citation") : "", had.highlights > has.highlights ? count(had.highlights - has.highlights, "highlight") : ""].filter(Boolean);
  if (gone.length > 0) said.push(`The earlier text had ${gone.join(" and ")} leading back to ${gone.length === 1 && /^1 /.test(gone[0]) ? "its source" : "their sources"} that the new text does not have.`);
  if (unread) said.push(UNREAD);
  if (recorded.not_recorded) said.push(recorded.not_recorded);
  return {
    ok: true, key, ...shown, title: noteSnippet(saved), version: after.version,
    ...(typeof after.data.dateModified === "string" ? { dateModified: after.data.dateModified } : {}),
    length: { before: old.length, after: saved.length }, ...recorded, message: said.join(" "),
  };
}

export interface MoveResult extends Recorded {
  ok: boolean;
  message: string;
  /** Items whose collections changed, and how */
  moved: { key: string; title: string; added: string[]; removed: string[] }[];
  /** Items that were already where they were asked to be */
  unchanged: string[];
  failed: { key: string; message: string }[];
  not_found: string[];
}

/**
 * Puts items into collections and takes them out of others. Taking an item
 * out of a collection does not delete it: it stays in the library.
 */
export async function moveItems(
  libInput: LibraryInput | undefined,
  input: { itemKeys: string[]; addTo?: string[]; removeFrom?: string[] },
): Promise<MoveResult> {
  const none = { moved: [], unchanged: [], failed: [], not_found: [] };
  const keys = [...new Set(input.itemKeys.map(k => k.trim()).filter(Boolean))];
  const addTo = [...new Set((input.addTo ?? []).map(k => k.trim()).filter(Boolean))];
  const removeFrom = [...new Set((input.removeFrom ?? []).map(k => k.trim()).filter(Boolean))];
  if (keys.length === 0) return { ok: false, ...none, message: "Give the keys of the items to move." };
  if (keys.length > 50) return { ok: false, ...none, message: `At most 50 items can be moved at once; ${keys.length} were given.` };
  if (addTo.length === 0 && removeFrom.length === 0) return { ok: false, ...none, message: "Say which collection to add the items to (addTo), or to take them out of (removeFrom)." };
  const lib = libraryToChange(libInput, ...((input.removeFrom?.length ?? 0) > 0 ? (input.addTo?.length ?? 0) > 0 ? ["add", "change"] as const : ["change"] as const : ["add"] as const));

  if (addTo.length > 0) {
    const { body } = await zoteroFetch(lib, "/collections", { query: { collectionKey: addTo.join(","), limit: 100 } });
    const known = new Set((body as ZoteroCollection[]).map(c => c.key));
    const unknown = addTo.filter(k => !known.has(k));
    if (unknown.length > 0) return { ok: false, ...none, message: `No collection has the key ${unknown.join(", ")}. Use zotero_list_collections to find the key.` };
    const inTrash = (body as ZoteroCollection[]).filter(c => c.data.deleted).map(c => c.key);
    if (inTrash.length > 0) return { ok: false, ...none, message: `The collection ${inTrash.join(", ")} is in the trash, so items cannot be added to it.` };
  }

  const { body } = await zoteroFetch(lib, "/items", { query: { itemKey: keys.join(","), limit: 100 } });
  const found = new Map((body as ZoteroItemRaw[]).map(i => [i.key, i]));
  const not_found = keys.filter(k => !found.has(k));
  const moved: MoveResult["moved"] = [];
  const unchanged: string[] = [];
  const failed: MoveResult["failed"] = [];
  const writes: LibraryWrite[] = [];
  for (const key of keys) {
    const raw = found.get(key);
    if (!raw) continue;
    if (raw.data.parentItem) { failed.push({ key, message: "This is a note or attachment of another item; move the item it belongs to." }); continue; }
    const plan = planCollections(raw.data.collections ?? [], addTo, removeFrom);
    if (plan.added.length === 0 && plan.removed.length === 0) { unchanged.push(key); continue; }
    writes.push({ what: "item", body: { key, version: raw.version, collections: plan.next } });
    moved.push({ key, title: simplifyItem(raw).title, added: plan.added, removed: plan.removed });
  }

  let recorded: Recorded = {};
  if (writes.length > 0) {
    await requireChangeLog();
    // Each item carries the version it was read at, so one changed elsewhere is refused, not overwritten
    const written = await writeAll(lib, writes);
    for (const { write, code, message } of written.refused) {
      failed.push({ key: write.body.key, message: code === 412 ? CHANGED_ELSEWHERE : message ?? "Zotero refused the change." });
      moved.splice(moved.findIndex(m => m.key === write.body.key), 1);
    }
    if (moved.length > 0) {
      const did = `Changed the collections of ${moved.length === 1 ? named(moved[0].title) : `${moved.length} items`}`;
      const steps = moved.map(m => ({ kind: "collections" as const, itemKey: m.key, title: m.title, added: m.added, removed: m.removed }));
      // At most 50 items are moved, which is one request: when it failed, none of them is known to have moved
      if (written.error !== undefined) throw await recordUnconfirmed(written.error, lib, "zotero_move_items", did, steps);
      recorded = await recordChange(lib, "zotero_move_items", did, steps);
    }
  }

  const said: string[] = [];
  if (moved.length > 0) said.push(`${moved.length === 1 ? "1 item" : `${moved.length} items`} changed`);
  if (unchanged.length > 0) said.push(`${unchanged.length} already there`);
  if (failed.length > 0) said.push(`${failed.length} not changed: ${failed.map(f => `${f.key} (${f.message})`).join("; ")}`);
  if (not_found.length > 0) said.push(`not in the library: ${not_found.join(", ")}`);
  return { ok: failed.length === 0 && not_found.length < keys.length, moved, unchanged, failed, not_found, ...recorded, message: said.join("; ") + "." };
}

/** Takes tags off an item. A tag the item does not have is ignored. */
export async function removeTags(libInput: LibraryInput | undefined, itemKey: string, tags: string[]): Promise<{ removed: string[]; allTags: string[] } & Recorded> {
  const lib = libraryToChange(libInput, "change");
  const { raw, tags: existing } = await fetchItemAndTags(lib, itemKey);
  const unwanted = new Set(tags.map(t => t.trim()).filter(Boolean));
  // Each tag is kept as Zotero stores it, so one it added from the source's keywords stays that kind
  const kept = existing.filter(t => !unwanted.has(t.tag));
  const removed = existing.filter(t => unwanted.has(t.tag));
  if (removed.length === 0) return { removed: [], allTags: existing.map(t => t.tag) };
  const title = simplifyItem(raw).title;
  const did = `Removed the ${removed.length === 1 ? "tag" : "tags"} ${removed.map(t => t.tag).join(", ")} from ${named(title)}`;
  const steps: Step[] = [{ kind: "tags", itemKey, title, added: [], removed }];
  await requireChangeLog();
  try {
    await zoteroFetch(lib, `/items/${itemKey}`, {
      method: "PATCH", body: { tags: kept }, extraHeaders: { "If-Unmodified-Since-Version": String(raw.version) },
    });
  } catch (e) {
    throw changedElsewhere(e) ? new Error(CHANGED_ELSEWHERE) : await recordUnconfirmed(e, lib, "zotero_remove_tags", did, steps);
  }
  const recorded = await recordChange(lib, "zotero_remove_tags", did, steps);
  return { removed: removed.map(t => t.tag), allTags: kept.map(t => t.tag), ...recorded };
}

export interface RenameTagsResult extends Recorded {
  ok: boolean;
  message: string;
  /** True when nothing was changed: the answer says what would be */
  preview?: boolean;
  newName: string;
  /** Each tag given, and how many of the items read carry it */
  tags: { tag: string; items: number }[];
  /** How many items were changed, or would be */
  changed: number;
  /** Of those, how many already had the new name, so that the old tag was only taken off */
  alreadyHadNewName: number;
  /** A few of the items, by title */
  examples: string[];
  failed: { key: string; message: string }[];
  /** Tags that no item carries */
  not_found: string[];
  /** True when more items carry the tags than one call changes: call again for the rest */
  more: boolean;
}

/** The most items one call of zotero_rename_tags or zotero_delete_tags changes */
export const MAX_ITEMS_PER_RENAME = 500;
const MAX_TAG_LENGTH = 255;

/** A tag's name as Zotero's tag filter takes it: a leading minus would otherwise mean "without this tag". */
const tagFilter = (name: string): string => (name.startsWith("-") ? `\\${name}` : name);

/**
 * Every item, of any kind and in the trash too, that carries exactly this tag,
 * up to `room` of them. Zotero's filter ignores capitals and can match more
 * than the name given, so each item's own tags are looked at.
 */
async function itemsWithTag(lib: LibrarySpec, tag: string, room: number): Promise<{ items: ZoteroItemRaw[]; more: boolean }> {
  const page = (start: number) => zoteroFetch(lib, "/items", { query: { tag: tagFilter(tag), includeTrashed: 1, limit: 100, start, sort: "dateAdded", direction: "asc" } });
  const exact = (body: unknown): ZoteroItemRaw[] => (body as ZoteroItemRaw[]).filter(i => (i.data.tags ?? []).some(t => t.tag === tag));
  const first = await page(0);
  const hits = parseInt(first.res.headers.get("Total-Results") ?? "0", 10) || (first.body as unknown[]).length;
  const starts: number[] = [];
  for (let start = 100; start < hits; start += 100) starts.push(start);
  const rest = await Promise.all(starts.map(async start => exact((await page(start)).body)));
  const all = [...exact(first.body), ...rest.flat()];
  return { items: all.slice(0, room), more: all.length > room };
}

/** The items that carry any of these tags, an item with several of them once, up to the most one call changes. */
async function itemsCarrying(lib: LibrarySpec, names: string[]): Promise<{ found: ZoteroItemRaw[]; tags: { tag: string; items: number }[]; more: boolean }> {
  const found = new Map<string, ZoteroItemRaw>();
  const tags: { tag: string; items: number }[] = [];
  let more = false;
  for (const tag of names) {
    const { items, more: cut } = await itemsWithTag(lib, tag, MAX_ITEMS_PER_RENAME);
    tags.push({ tag, items: items.length });
    more ||= cut;
    for (const raw of items) {
      if (found.size >= MAX_ITEMS_PER_RENAME && !found.has(raw.key)) { more = true; continue; }
      found.set(raw.key, raw);
    }
  }
  return { found: [...found.values()], tags, more };
}

/** Of these tags, the ones that have a colour. A colour belongs to a tag's name in Zotero's settings, not to the items. */
async function colouredAmong(lib: LibrarySpec, names: Set<string>): Promise<string[]> {
  try {
    const { body } = await zoteroFetch(lib, "/settings/tagColors");
    return ((body as { value?: { name?: string }[] } | null)?.value ?? []).map(c => c.name ?? "").filter(name => names.has(name));
  } catch {
    // No coloured tags, or the setting cannot be read: nothing to say
    return [];
  }
}

/** One item whose tags are to change: what goes, what comes, and the whole list it is to have */
interface TagPlan { raw: ZoteroItemRaw; title: string; removed: TagRef[]; added: TagRef[]; next: TagRef[] }

/** What came of giving many items their new tags */
interface TagsWritten<P> extends Written<LibraryWrite & { plan: P }> { recorded: Recorded; failed: { key: string; message: string }[] }

/**
 * Gives each item its new tags, 50 items a request, each at the version it was
 * read at, so one changed elsewhere is refused, not overwritten, and records
 * what was done. The first request always goes, so that a call moves forward
 * however long the reading took; after it no new one is started once `budgetMs`
 * has passed since `began`. `did` says what was done to a number of items.
 */
async function writeTagPlans<P extends TagPlan>(lib: LibrarySpec, tool: string, did: (items: string) => string, plans: P[], began: number, budgetMs: number): Promise<TagsWritten<P>> {
  const written = await writeAll(lib, plans.map(plan => ({ what: "item" as const, plan, body: { key: plan.raw.key, version: plan.raw.version, tags: plan.next } })), () => Date.now() - began <= budgetMs);
  const { done, refused, unconfirmed, error } = written;
  const steps = [...done, ...unconfirmed].map(({ plan: p }) => ({ kind: "tags" as const, itemKey: p.raw.key, title: p.title, added: p.added, removed: p.removed }));
  if (error !== undefined && done.length === 0) throw await recordUnconfirmed(error, lib, tool, did(countWrites(unconfirmed)), steps);
  const recorded = done.length > 0 ? await recordChange(lib, tool, `${did(countWrites(done))}${perhapsAlso(unconfirmed)}`, steps) : {};
  const failed = refused.map(r => ({ key: r.write.body.key, message: r.code === 412 ? "it was changed somewhere else at the same moment; try again" : r.message ?? "Zotero refused the change" }));
  return { ...written, recorded, failed };
}

/** Why a call that changed tags left some items as they were, and that calling again goes on from there. */
const tagsLeft = (written: Written<LibraryWrite>): string => (written.error !== undefined ? `${stoppedPartway(written)} Call again for the rest.`
  : written.notSent.length > 0 ? `${countWrites(written.notSent)} not reached in the time one call has: call again for the rest.` : "");

/**
 * Renames tags across a library, or merges several into one. Zotero's Web API
 * cannot rename a tag, so each item that carries one is given the new name in
 * its place, 50 items a request, each at the version it was read at. Every
 * item changed is recorded, so undo puts its old tags back. With `preview`
 * nothing is written. One call changes at most MAX_ITEMS_PER_RENAME items and,
 * after its first request, starts no new one once `budgetMs` has passed;
 * calling again takes up what is left.
 */
export async function renameTags(
  libInput: LibraryInput | undefined,
  input: { tags: string[]; newName: string; preview?: boolean },
  budgetMs = 40_000,
): Promise<RenameTagsResult> {
  const began = Date.now();
  const newName = input.newName.trim();
  const none = { newName, tags: [], changed: 0, alreadyHadNewName: 0, examples: [], failed: [], not_found: [], more: false };
  const olds = [...new Set(input.tags.map(t => t.trim()).filter(Boolean))].filter(t => t !== newName);
  if (!newName) return { ok: false, ...none, message: "Give the new name for the tag." };
  if (newName.length > MAX_TAG_LENGTH) return { ok: false, ...none, message: `A tag can be at most ${MAX_TAG_LENGTH} characters long; this name has ${newName.length}.` };
  if (olds.length === 0) return { ok: false, ...none, message: "Give the tags to rename, by their exact names (zotero_list_tags shows them). A tag that already has the new name needs no change." };
  if (olds.length > 50) return { ok: false, ...none, message: `At most 50 tags can be renamed at once; ${olds.length} were given.` };
  const lib = libraryToChange(libInput, "change");

  const { found, tags, more } = await itemsCarrying(lib, olds);
  const not_found = tags.filter(t => t.items === 0).map(t => t.tag);
  const wanted = new Set(olds);
  const plans = found.map((raw) => {
    const have: TagRef[] = raw.data.tags ?? [];
    const removed = have.filter(t => wanted.has(t.tag));
    const hadNew = have.some(t => t.tag === newName);
    // A tag Zotero made from the source's keywords stays that kind under its new name
    const added: TagRef[] = hadNew ? [] : [{ tag: newName, ...(removed.every(t => t.type === 1) ? { type: 1 } : {}) }];
    return { raw, title: simplifyItem(raw).title, removed, added, hadNew, next: [...have.filter(t => !wanted.has(t.tag)), ...added] };
  });
  const hadNew = plans.filter(p => p.hadNew).length;
  const examples = plans.slice(0, 5).map(p => p.title);
  const oldNames = olds.length === 1 ? `the tag ${named(olds[0])}` : `the tags ${olds.map(named).join(", ")}`;
  const verb = olds.length === 1 ? ["Renamed", "rename", "to"] : ["Merged", "merge", "into"];
  const tail = (n: number): string => (hadNew > 0 ? ` ${hadNew === n ? (n === 1 ? "It" : "All of them") : `${hadNew} of them`} already ${hadNew === 1 ? "has" : "have"} ${named(newName)}, so there the old tag ${input.preview ? "would only be" : "was only"} taken off.` : "");
  const base = { newName, tags, alreadyHadNewName: hadNew, examples, not_found, more };

  if (plans.length === 0) return { ok: false, ...base, changed: 0, failed: [], message: `No item carries ${oldNames}. Names must match exactly, capitals included: zotero_list_tags shows them.` };

  const coloured = await colouredAmong(lib, wanted);
  const colourNote = coloured.length > 0 ? ` ${coloured.map(named).join(", ")} ${coloured.length === 1 ? "has a colour" : "have colours"} in Zotero, which ${input.preview ? "would stay" : "stays"} with the old name: set it for ${named(newName)} in Zotero.` : "";
  const moreNote = more ? ` More items carry ${olds.length === 1 ? "this tag" : "these tags"} than one call changes (${MAX_ITEMS_PER_RENAME}): call again for the rest.` : "";
  const missingNote = not_found.length > 0 ? ` No item carries ${not_found.map(named).join(", ")}.` : "";

  if (input.preview) {
    return {
      ok: true, preview: true, ...base, changed: plans.length, failed: [],
      message: `Would ${verb[1]} ${oldNames} ${verb[2]} ${named(newName)} on ${count(plans.length, "item")}.${tail(plans.length)}${colourNote}${missingNote}${moreNote} Nothing was changed.`,
    };
  }

  await requireChangeLog();
  const written = await writeTagPlans(lib, "zotero_rename_tags", items => `${verb[0]} ${oldNames} ${verb[2]} ${named(newName)} on ${items}`, plans, began, budgetMs);
  const { recorded, failed } = written;
  const done = written.done.map(w => w.plan);
  const left = tagsLeft(written);
  const doneHadNew = done.filter(p => p.hadNew).length;
  const said = [done.length > 0
    ? `${verb[0]} ${oldNames} ${verb[2]} ${named(newName)} on ${count(done.length, "item")}.${doneHadNew > 0 ? ` ${doneHadNew === done.length ? (done.length === 1 ? "It" : "All of them") : `${doneHadNew} of them`} already had ${named(newName)}, so there the old tag was only taken off.` : ""}${recorded.changeId ? " zotero_undo puts the old tags back." : ""}`
    : "Nothing was changed."];
  if (failed.length > 0) said.push(`Not changed: ${failed.map(f => `${f.key} (${f.message})`).join("; ")}.`);
  if (left) said.push(left);
  const notes = `${colourNote}${missingNote}${moreNote}`.trim();
  if (notes) said.push(notes);
  if (recorded.not_recorded) said.push(recorded.not_recorded);
  return {
    ok: failed.length === 0 && written.error === undefined, ...base, changed: done.length, alreadyHadNewName: doneHadNew, examples: done.slice(0, 5).map(p => p.title), failed, more: more || left !== "",
    ...recorded, message: said.join(" "),
  };
}

export interface DeleteTagsResult extends Recorded {
  ok: boolean;
  message: string;
  /** True when nothing was changed: the answer says what would be */
  preview?: boolean;
  /** Each tag given, and how many of the items read carry it */
  tags: { tag: string; items: number }[];
  /** How many items had tags taken off, or would have */
  changed: number;
  /** A few of the items, by title */
  examples: string[];
  failed: { key: string; message: string }[];
  /** Tags that no item carries */
  not_found: string[];
  /** True when items still carry the tags after this call: call again for the rest */
  more: boolean;
}

/**
 * Deletes tags from a library. A tag exists in Zotero only as long as an item
 * carries it, so each tag is taken off every item that has it, 50 items a
 * request, each at the version it was read at; the Web API's own request for
 * deleting tags is not used, because what it removes could not be put back.
 * Every item changed is recorded, so undo gives it its tags again. With
 * `preview` nothing is written. The limits are those of renameTags.
 */
export async function deleteTags(
  libInput: LibraryInput | undefined,
  input: { tags: string[]; preview?: boolean },
  budgetMs = 40_000,
): Promise<DeleteTagsResult> {
  const began = Date.now();
  const none = { tags: [], changed: 0, examples: [], failed: [], not_found: [], more: false };
  const names = [...new Set(input.tags.map(t => t.trim()).filter(Boolean))];
  if (names.length === 0) return { ok: false, ...none, message: "Give the tags to delete, by their exact names (zotero_list_tags shows them)." };
  if (names.length > 50) return { ok: false, ...none, message: `At most 50 tags can be deleted at once; ${names.length} were given.` };
  const lib = libraryToChange(libInput, "change");

  const { found, tags, more } = await itemsCarrying(lib, names);
  const not_found = tags.filter(t => t.items === 0).map(t => t.tag);
  const wanted = new Set(names);
  const plans = found.map((raw) => {
    const have: TagRef[] = raw.data.tags ?? [];
    return { raw, title: simplifyItem(raw).title, removed: have.filter(t => wanted.has(t.tag)), added: [] as TagRef[], next: have.filter(t => !wanted.has(t.tag)) };
  });
  const one = names.length === 1;
  const theTags = one ? `the tag ${named(names[0])}` : `the tags ${names.map(named).join(", ")}`;
  const base = { tags, examples: plans.slice(0, 5).map(p => p.title), not_found, more };

  if (plans.length === 0) return { ok: false, ...base, changed: 0, failed: [], message: `No item carries ${theTags}. Names must match exactly, capitals included: zotero_list_tags shows them.` };

  const coloured = await colouredAmong(lib, wanted);
  const colourNote = coloured.length > 0 ? ` ${coloured.map(named).join(", ")} ${coloured.length === 1 ? "has a colour" : "have colours"} in Zotero, which ${input.preview ? "would stay" : "stays"} in its settings: Zotero goes on listing a coloured tag until its colour is removed there.` : "";
  const moreNote = more ? ` More items carry ${one ? "this tag" : "these tags"} than one call changes (${MAX_ITEMS_PER_RENAME}): call again for the rest.` : "";
  const missingNote = not_found.length > 0 ? ` No item carries ${not_found.map(named).join(", ")}.` : "";

  if (input.preview) {
    return {
      ok: true, preview: true, ...base, changed: plans.length, failed: [],
      message: `Would remove ${theTags} from ${count(plans.length, "item")}${more ? "." : `, after which no item carries ${one ? "it" : "them"} and the ${one ? "tag is" : "tags are"} gone. The items themselves stay.`}${colourNote}${missingNote}${moreNote} Nothing was changed.`,
    };
  }

  await requireChangeLog();
  const written = await writeTagPlans(lib, "zotero_delete_tags", items => `Removed ${theTags} from ${items}`, plans, began, budgetMs);
  const { recorded, failed } = written;
  const done = written.done.map(w => w.plan);
  const left = tagsLeft(written);
  const said = [done.length > 0
    ? `Removed ${theTags} from ${count(done.length, "item")}.${more || failed.length > 0 || left ? "" : ` No item carries ${one ? "it" : "them"} now, so the ${one ? "tag is" : "tags are"} gone from the library.`}${recorded.changeId ? ` zotero_undo puts ${one ? "it" : "them"} back.` : ""}`
    : "Nothing was changed."];
  if (failed.length > 0) said.push(`Not changed: ${failed.map(f => `${f.key} (${f.message})`).join("; ")}.`);
  if (left) said.push(left);
  const notes = `${colourNote}${missingNote}${moreNote}`.trim();
  if (notes) said.push(notes);
  if (recorded.not_recorded) said.push(recorded.not_recorded);
  return {
    ok: failed.length === 0 && written.error === undefined, ...base, changed: done.length, examples: done.slice(0, 5).map(p => p.title), failed, more: more || left !== "",
    ...recorded, message: said.join(" "),
  };
}

async function fetchItemAndTags(lib: LibrarySpec, itemKey: string): Promise<{ raw: ZoteroItemRaw; tags: TagRef[] }> {
  const { body } = await zoteroFetch(lib, `/items/${itemKey}`);
  const raw = body as ZoteroItemRaw;
  return { raw, tags: raw.data.tags ?? [] };
}

export async function addTags(libInput: LibraryInput | undefined, itemKey: string, newTags: string[]): Promise<{ added: string[]; allTags: string[] } & Recorded> {
  const lib = libraryToChange(libInput, "add");
  const { raw, tags: existing } = await fetchItemAndTags(lib, itemKey);
  const have = new Set(existing.map(t => t.tag));
  const added: TagRef[] = [...new Set(newTags.map(t => t.trim()).filter(Boolean))].filter(t => !have.has(t)).map(tag => ({ tag }));
  if (!added.length) return { added: [], allTags: existing.map(t => t.tag) };
  const title = simplifyItem(raw).title;
  const did = `Added the ${added.length === 1 ? "tag" : "tags"} ${added.map(t => t.tag).join(", ")} to ${named(title)}`;
  const steps: Step[] = [{ kind: "tags", itemKey, title, added, removed: [] }];
  await requireChangeLog();
  try {
    await zoteroFetch(lib, `/items/${itemKey}`, {
      method: "PATCH",
      body:   { tags: [...existing, ...added] },
      extraHeaders: { "If-Unmodified-Since-Version": String(raw.version) },
    });
  } catch (e) {
    throw await recordUnconfirmed(e, lib, "zotero_add_tags", did, steps);
  }
  const recorded = await recordChange(lib, "zotero_add_tags", did, steps);
  return { added: added.map(t => t.tag), allTags: [...existing, ...added].map(t => t.tag), ...recorded };
}

// ── Tool input schemas (shared between tool + REST) ───────────────────────────

const LibrarySchema = z.union([z.literal("user"), z.string()]).optional()
  .describe('"user" for the personal library, or a group\'s ID. Default: the default library (zotero_status lists them)');

/** The fields of an item typed in by hand, beside its itemType */
const TYPED_FIELDS = {
  title:          z.string().optional(),
  creators:       z.array(z.object({
                     creatorType: z.string().default("author"),
                     firstName:   z.string().optional(),
                     lastName:    z.string().optional(),
                     name:        z.string().optional().describe("Single-field name (for orgs) — use instead of firstName/lastName"),
                   })).optional(),
  date:           z.string().optional().describe("Publication date (any Zotero-parseable format, e.g. '2024-03-15' or '2024')"),
  DOI:            z.string().optional(),
  ISBN:           z.string().optional(),
  url:            z.string().optional(),
  abstractNote:   z.string().optional(),
  publicationTitle: z.string().optional().describe("Journal name for articles; 'bookTitle' for book sections"),
  bookTitle:      z.string().optional(),
  publisher:      z.string().optional(),
  place:          z.string().optional(),
  tags:           z.array(z.string()).optional(),
  collections:    z.array(z.string()).optional().describe("Collection keys to file this item under"),
  extraFields:    z.record(z.string(), z.unknown()).optional().describe("Any other item fields the Zotero type supports (e.g. pages, volume, issue)"),
};

// ── Registering a tool ────────────────────────────────────────────────────────

// Tools that only read. Of the others, most only add; the ones in CHANGING_TOOLS alter what is
// already there (a field's value, an item's collections or tags). None deletes an item: undoing
// an addition moves the item to Zotero's trash.
const READ_ONLY_TOOLS = new Set([
  "zotero_list_collections", "zotero_search", "zotero_get_item", "zotero_get_fulltext",
  "zotero_get_template", "zotero_list_libraries", "zotero_cite", "zotero_export", "zotero_list_tags", "zotero_list_changes", "zotero_status",
  "zotero_get_notes", "zotero_search_fulltext", "zotero_list_duplicates",
]);

/** The tools that only ever add: what one of them did can be done again where adding is switched on (undoChange) */
const ADDING_TOOLS = new Set(["zotero_create_item", "zotero_add_by_identifier", "zotero_add_items", "zotero_add_note", "zotero_add_tags", "zotero_add_collection", "zotero_restore_from_trash"]);

const CHANGING_TOOLS = new Set(["zotero_update_item", "zotero_move_items", "zotero_remove_tags", "zotero_undo", "zotero_update_collection", "zotero_trash", "zotero_edit_note", "zotero_rename_tags", "zotero_delete_tags"]);

// Tools that change nothing in the library but do something on the user's screen: they show an
// item or open a file in the Zotero program. They are not marked as only reading, so that a host
// asks before the first one, and showing the same thing twice is the same as showing it once.
const SHOWING_TOOLS = new Set(["zotero_select", "zotero_open"]);

/** The servers made while the settings said read only (createServer) */
const readOnlyServers = new WeakSet<McpServer>();

/** How a title begins: one of these for a tool that only reads, */
export const READING_VERBS = ["Check", "Export", "Format", "Get", "List", "Read", "Search", "View"];
/** one of these for a tool that changes the library, */
export const WRITING_VERBS = ["Add", "Move", "Remove", "Rename", "Restore", "Undo", "Update"];
/** and one of these for a tool that shows something in the Zotero program. */
export const SHOWING_VERBS = ["Open", "Show"];

/**
 * Registers a tool from its fields, and tells the host whether it reads or writes.
 * The title is what a person sees when asked to approve the call, so it starts with
 * a verb that says which: see READING_VERBS, WRITING_VERBS and SHOWING_VERBS.
 */
function addTool<Shape extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  title: string,
  description: string,
  shape: Shape,
  handler: (args: z.infer<z.ZodObject<Shape>>) => Promise<CallToolResult>,
): void {
  const readOnly = READ_ONLY_TOOLS.has(name);
  // A read-only server does not offer the tools that change a library, so a host never lists them
  if (readOnlyServers.has(server) && !readOnly && !SHOWING_TOOLS.has(name)) return;
  server.registerTool(
    name,
    {
      title,
      description,
      inputSchema: z.object(shape),
      // Every tool talks to zotero.org; a tool that alters what is already there says so
      annotations: { readOnlyHint: readOnly, destructiveHint: CHANGING_TOOLS.has(name), idempotentHint: readOnly || SHOWING_TOOLS.has(name), openWorldHint: true },
    },
    (args) => handler(args as z.infer<z.ZodObject<Shape>>),
  );
}

// ── Server factory ────────────────────────────────────────────────────────────

/**
 * `open` hands a zotero:// link to the Zotero program on this computer. It is
 * given only when the server runs where Zotero does (see main.ts); without
 * it, the tools that show things in Zotero answer with the link instead.
 */
export function createServer(options: { open?: Opener; scanWaitMs?: number; tagBudgetMs?: number } = {}): McpServer {
  const limits = currentWriteLimits();
  const server = new McpServer({ name: APP_NAME, version: APP_VERSION }, { instructions: instructionsFor(limits) });
  if (limits.readOnly) readOnlyServers.add(server);
  const offered = (name: string): boolean => !limits.readOnly || READ_ONLY_TOOLS.has(name) || SHOWING_TOOLS.has(name);
  // What this server has read of each library for zotero_list_duplicates; it lasts as long as the server runs
  const scans: DuplicateScans = new Map();

  // ── Trigger tool — opens the UI ──────────────────────────────────────────────
  registerAppTool(
    server,
    "zotero_view",
    {
      title: "View Zotero Library",
      description:
        "Shows the Zotero Library view inside this chat, for browsing collections, searching items, viewing notes and attachments, " +
        "and adding items. Use when the user wants to explore their Zotero library or work visually with a specific collection.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: RESOURCE_URI } },
    },
    async () => ({
      content: [{ type: "text" as const, text: [
        "Zotero Library UI is open.",
        "",
        "Configured libraries:",
        ...listConfiguredLibraries().map(l => `  • ${l.label} (${l.type} ${l.id})`),
        "",
        "Core MCP tools available to call directly:",
        "  zotero_status            — the libraries the key can reach, what it may do in each, and whether undo is on",
        "  zotero_list_collections  — browse the folder tree, or the collections in the trash",
        "  zotero_search            — search items; filter by collection, item type and tags; sort; or search the trash",
        "  zotero_list_tags         — the tags in use, most used first",
        "  zotero_list_duplicates   — sets of likely duplicate items, by the rules of Zotero's Duplicate Items view",
        "  zotero_get_item          — fetch a single item + children (notes, attachments)",
        "  zotero_get_notes         — an item's notes in full, and the highlights and comments made on its PDFs",
        "  zotero_search_fulltext   — search inside the files, with the passages where the words occur",
        "  zotero_get_fulltext      — extracted PDF text for an attachment, or a part of it",
        "  zotero_select            — show an item or a collection in the Zotero program on this computer",
        "  zotero_open              — open a file in the Zotero program, at a page or an annotation",
        "  zotero_cite              — formatted citations and a bibliography in any style (APA, Chicago, MLA, ...)",
        "  zotero_export            — the items as RIS, BibTeX, BibLaTeX, CSL JSON or CSV",
        "  zotero_add_by_identifier — add an item from its DOI, ISBN or PubMed ID, details filled in",
        "  zotero_add_items         — add several items in one call, by identifier or by hand",
        "  zotero_create_item       — add a new item by hand (journalArticle, book, webpage, ...)",
        "  zotero_add_note          — attach a note to an item",
        "  zotero_edit_note         — add to the end of a note, or replace it",
        "  zotero_add_tags          — tag an existing item",
        "  zotero_remove_tags       — take tags off an item",
        "  zotero_rename_tags       — rename a tag across the library, or merge several into one (preview first)",
        "  zotero_delete_tags       — take a tag off every item that carries it, so the tag is gone (preview first)",
        "  zotero_update_item       — change an item's fields (title, authors, date, ...)",
        "  zotero_move_items        — add items to collections, or take them out",
        "  zotero_add_collection    — create a collection, at the top level or inside another",
        "  zotero_update_collection — rename a collection, or move it inside another or to the top level",
        "  zotero_trash             — move items or collections to Zotero's trash (nothing is deleted)",
        "  zotero_restore_from_trash — bring items or collections back from the trash",
        "  zotero_list_changes      — the changes this app has made, newest first, each with its changeId",
        "  zotero_undo              — reverse a change this app made (the latest, or one by changeId)",
        // A read-only server names only the tools it has
      ].filter(line => offered(/^ {2}(zotero_\w+)/.exec(line)?.[1] ?? "zotero_view")).concat(["", writeLimitsSaid(limits)]).join("\n") }],
    }),
  );

  // ── status ───────────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_status",
    "Check Zotero status",
    "Check that Zotero can be reached, and get this app's version, the account the API key belongs to, the libraries it can reach " +
    "(with the value to pass as `library`, whether each can be read, and whether adding to it and changing what is in it are switched on now), and whether changes are being recorded for undo. " +
    "Anything wrong is listed in `problems` with what to do about it. Call it when another tool fails, or before changing a group library.",
    {},
    async () => {
      try {
        return { content: [{ type: "text" as const, text: JSON.stringify(await getStatus()) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── list_collections ─────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_list_collections",
    "List Zotero collections",
    "List all collections in a Zotero library as a flat array with parent keys. Build the tree client-side. " +
    "Collections in Zotero's trash are left out; with inTrash, those are listed instead, each with the collections inside it.",
    {
      inTrash: z.boolean().optional().describe("List the collections in Zotero's trash instead of those in the library"),
      library: LibrarySchema,
    },
    async ({ inTrash, library }) => {
      try {
        const collections = collectionRows(await listCollections(library, { trashed: inTrash }));
        return { content: [{ type: "text" as const, text: JSON.stringify({ collections }) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── search ───────────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_search",
    "Search Zotero",
    "Search Zotero items. Returns simplified metadata (title, creators, year, abstract, tags, DOI). " +
    "Scope to a single collection by passing collectionKey. Excludes attachments by default. " +
    "Can be narrowed by item type and by tags, and put in order by date, title, creator and more. " +
    "With inTrash it searches Zotero's trash instead, or lists it when no query is given: " +
    "notes and files trashed on their own are listed too, each with the key of the item it belongs to (parentItem).",
    {
      query:         z.string().optional().describe("Quick-search terms (matches across title, creators, tags, abstract when qmode=everything)"),
      qmode:         z.enum(["titleCreatorYear", "everything"]).optional().describe("Search mode — 'everything' (default) also searches tags, notes and the indexed text of an item's files; 'titleCreatorYear' only titles, creators and years"),
      itemType:      z.string().optional().describe("Filter to one item type, e.g. 'journalArticle', 'book', 'thesis'"),
      tag:           z.union([z.string(), z.array(z.string()).max(10)]).optional().describe("Filter by tag (exact name). A list means the item has all of them. Use zotero_list_tags to see the tags"),
      sort:          z.enum(SORT_KEYS).optional().describe("Order by: dateModified (default), dateAdded, title, creator, date (of publication), itemType, publicationTitle"),
      direction:     z.enum(["asc", "desc"]).optional().describe("Default: newest first for dates, A to Z otherwise"),
      collectionKey: z.string().optional().describe("Restrict to items in this collection"),
      inTrash:       z.boolean().optional().describe("Search Zotero's trash instead of the library. Not with collectionKey"),
      limit:         z.number().int().min(1).max(100).optional().default(25),
      start:         z.number().int().min(0).optional().default(0),
      library:       LibrarySchema,
    },
    async ({ query, qmode, itemType, tag, sort, direction, collectionKey, inTrash, limit, start, library }) => {
      try {
        const result = await searchItems(library, { q: query, qmode, itemType, tag, sort, direction, collectionKey, inTrash, limit, start });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── list_duplicates ──────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_list_duplicates",
    "List likely duplicate Zotero items",
    "List sets of likely duplicates in a library, by the rules of Zotero's own Duplicate Items view: items with the same DOI, books with the same ISBN, " +
    "and items with the same title (capitals, accents and punctuation aside) that share an author and whose years are no more than one apart. " +
    "Each set says what linked it (matchedOn) and lists its items, the one added first at the front, with type, year, and how many notes and files each has. " +
    "It only reads. The first call reads the whole library, which can take most of a minute in a large one: if the answer has scanning, ask again shortly. " +
    "Later calls read only what changed. A set is a suggestion: check it is one work, not for example a preprint and its published article. " +
    "This app does not merge items; Zotero's Duplicate Items view does, keeping the notes, files, tags and collections of each. " +
    "Moving one of a set to the trash with zotero_trash takes its notes and files with it, so get the user's go-ahead for each set.",
    {
      limit:   z.number().int().min(1).max(100).optional().default(20).describe("Sets per page"),
      start:   z.number().int().min(0).optional().default(0).describe("The set to start from, counting from 0"),
      rescan:  z.boolean().optional().describe("Read the whole library again, not only what changed since the last call"),
      library: LibrarySchema,
    },
    async ({ limit, start, rescan, library }) => {
      try {
        const result = await listDuplicates(library, { limit, start, rescan }, scans, options.scanWaitMs);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── list_tags ────────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_list_tags",
    "List Zotero tags",
    "List the tags used in a Zotero library or collection, the most used first, with how many items carry each. " +
    "Use it to find the exact name of a tag before filtering zotero_search by it. " +
    "numItems counts items in the library or collection; withTags narrows which tags are listed but does not change the counts.",
    {
      collectionKey: z.string().optional().describe("Only tags on items in this collection"),
      query:         z.string().optional().describe("Only tags whose name contains this text"),
      withTags:      z.array(z.string()).max(10).optional().describe("Only tags found on items that also have all of these tags"),
      limit:         z.number().int().min(1).max(100).optional().default(60),
      start:         z.number().int().min(0).optional().default(0),
      library:       LibrarySchema,
    },
    async ({ collectionKey, query, withTags, limit, start, library }) => {
      try {
        const result = await listTags(library, { collectionKey, q: query, withTags, limit, start });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── get_item ─────────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_get_item",
    "Get a Zotero item",
"Fetch one Zotero item and optionally its children (notes + attachments). Useful for reading notes and the full abstract. " +
    "Each attachment says how many reader annotations it has; zotero_get_notes returns them.",
    {
      itemKey:      z.string().describe("8-character Zotero item key (e.g. ABCD1234)"),
      withChildren: z.boolean().optional().default(true).describe("Include child notes/attachments"),
      library:      LibrarySchema,
    },
    async ({ itemKey, withChildren, library }) => {
      try {
        const { item, children, childrenRaw, raw } = await getItem(library, itemKey, { withChildren });
        // Each note carries a short snippet and its text in full
        const noteHtml = new Map((childrenRaw ?? []).map(c => [c.key, String(c.data.note ?? "")]));
        const notes = (children ?? [])
          .filter(c => c.itemType === "note")
          .map(c => ({ key: c.key, snippet: c.title, text: noteText(noteHtml.get(c.key) ?? ""), tags: c.tags }));
        // `opens` says whether Zotero's reader opens the file (a PDF, an EPUB or a saved web page), so zotero_open can be offered for it
        const opens = new Set((childrenRaw ?? []).filter(c => readable(c) > 0).map(c => c.key));
        const attachments = (children ?? [])
          .filter(c => c.itemType === "attachment")
          .map(c => ({ key: c.key, title: c.title, url: c.url, tags: c.tags, annotations: c.numChildren, opens: opens.has(c.key) }));
        return { content: [{ type: "text" as const, text: JSON.stringify({
          item,
          notes,
          attachments,
          raw: raw.data, // full data payload so callers can read every field
        }) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── get_notes ────────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_get_notes",
    "Get Zotero notes and annotations",
    "Get the notes and the reader annotations that belong to items: the user's own highlights, underlines and comments on their PDFs, and the notes they wrote. " +
    "Give the keys of articles or books (their notes, and the annotations on their files), of files (their annotations), or of notes and annotations themselves. " +
    "Notes come in full, not cut short as in zotero_get_item. Each annotation has the text marked (`annotationText`), the reader's comment on it (`annotationComment`), " +
    "its colour, and its page: `page` counts the file's pages from 1, `pageLabel` is the number printed on the page. Annotations come in reading order. " +
    "Drawings and image selections are listed without their picture. Annotations are not found by zotero_search: start from the item. " +
    "If the answer has `nextItemKeys`, it was full: call again with those keys.",
    {
      itemKeys: z.array(z.string()).min(1).max(50).describe("Keys of items, files, notes or annotations, up to 50"),
      format:   z.enum(["text", "html"]).optional().default("text").describe("How notes are returned: plain text with lines kept (default), or the HTML Zotero stores"),
      library:  LibrarySchema,
    },
    async ({ itemKeys, format, library }) => {
      try {
        const result = await getNotes(library, { itemKeys, format });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── search_fulltext ──────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_search_fulltext",
    "Search Zotero full text",
    "Search inside the files in the library (PDFs, web snapshots, EPUBs) and get the passages where the words occur, to quote or to check what a source says. " +
    "Every term must be in the file. Terms are whole words, in any order, with capitals and accents ignored; put a phrase in \"quotes\" to keep its words together. " +
    "It is a word search, not a search by meaning. Use whole words: the start of a word is matched only sometimes. " +
    "Each file comes with the article or book it belongs to, how often the terms occur, and passages with the most different terms first. " +
    "A passage has no page number: its `offset` is its place in the file's text, which zotero_get_fulltext takes to read more around it. " +
    "Only files Zotero has indexed and synced are searched. To find items by their details as well, use zotero_search. " +
    "Search the whole library, one collection (collectionKey), or chosen items (itemKeys). " +
    "Zotero's index names at most 300 files for a term, so a search on a common word can leave files out, in a collection too; the answer then has `mayBeIncomplete` and says which term. " +
    "A search kept to itemKeys reads those files directly and leaves none out: use it to be sure what particular sources say.",
    {
      query:           z.string().min(1).describe("Words and \"quoted phrases\", e.g. carbon \"soil organic matter\""),
      itemKeys:        z.array(z.string()).min(1).max(25).optional().describe("Only the files of these items, or these files, up to 25. Not with collectionKey"),
      collectionKey:   z.string().optional().describe("Only files of items in this collection"),
      limit:           z.number().int().min(1).max(25).optional().default(10).describe("Files per call"),
      start:           z.number().int().min(0).optional().default(0),
      passagesPerFile: z.number().int().min(1).max(10).optional().default(3),
      library:         LibrarySchema,
    },
    async ({ query, itemKeys, collectionKey, limit, start, passagesPerFile, library }) => {
      try {
        const result = await searchFullText(library, { query, itemKeys, collectionKey, limit, start, passagesPerFile });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── get_fulltext ─────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_get_fulltext",
    "Read the text of a Zotero file",
    "Get the text Zotero has indexed for an attachment (a PDF, a web snapshot, an EPUB). Returns an empty string if the attachment isn't indexed. " +
    "With no offset or maxChars the whole text is returned, which can be long. To read around a passage from zotero_search_fulltext, pass its `offset` " +
    "(a little less, for what comes before) and maxChars; `nextOffset` in the answer is where the next part starts. The text has no page breaks.",
    {
      itemKey:  z.string().describe("Attachment item key"),
      offset:   z.number().int().min(0).optional().describe("Where to start, in characters from 0. Default: the beginning"),
      maxChars: z.number().int().min(200).max(100_000).optional().describe("How many characters to return. Default: all of it, or 20,000 when offset is given"),
      library:  LibrarySchema,
    },
    async ({ itemKey, offset, maxChars, library }) => {
      try {
        const data = await getFullText(library, itemKey, { offset, maxChars });
        return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── create_item ──────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_create_item",
    "Add an item to Zotero",
    "Add a new item to the Zotero library. Provide itemType plus the fields dictionary — use zotero_get_template first if unsure which fields or creator types the item type takes.",
    {
      itemType:       z.string().describe("Zotero item type, e.g. 'journalArticle', 'book', 'webpage', 'thesis', 'report', 'bookSection'"),
      ...TYPED_FIELDS,
      library:        LibrarySchema,
    },
    async (args) => {
      try {
        const { library, ...typed } = args;
        const result = await createItems(library, [typedToZotero(typed)]);
        const firstKey = Object.keys(result.successful)[0];
        if (firstKey) {
          const created = result.successful[firstKey];
          const simple = simplifyItem(created);
          const recorded = await recordChange(resolveLibrary(library), "zotero_create_item", `Added ${named(simple.title)}`, [{ kind: "created", itemKey: created.key, title: simple.title }]);
          return { content: [{ type: "text" as const, text: JSON.stringify({
            ok: true,
            key: created.key,
            item: simple,
            ...recorded,
          }) }] };
        }
        const firstFail = Object.values(result.failed)[0];
        return { content: [{ type: "text" as const, text: JSON.stringify({
          ok: false,
          error: firstFail?.message ?? "Unknown failure",
          failed: result.failed,
        }) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── add_by_identifier ────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_add_by_identifier",
    "Add an item to Zotero by DOI, ISBN or PubMed ID",
    "Add an item to the Zotero library from its DOI, ISBN or PubMed ID, with its details filled in automatically " +
    "(title, authors, journal or publisher, date, volume, pages, abstract where available). " +
    "Details come from the DOI system (Crossref, DataCite), PubMed and Open Library. " +
    "Prefer this to zotero_create_item whenever the work has one of these identifiers. " +
    "It will not add a work that is already in the library unless allowDuplicate is true; the reply then names the existing item. " +
    "Set preview to true to see the record without saving it. For several works, use zotero_add_items.",
    {
      identifier:     z.string().min(1).describe("A DOI (10.1038/nature12373, or a doi.org link), an ISBN (10 or 13 digits, hyphens allowed), or a PubMed ID (23903748, 'PMID: 23903748', or a PubMed link)"),
      collections:    z.array(z.string()).optional().describe("Collection keys to file the item under"),
      tags:           z.array(z.string()).optional(),
      preview:        z.boolean().optional().default(false).describe("Look the work up and report what would be saved, without saving"),
      allowDuplicate: z.boolean().optional().default(false).describe("Add the item even if the same work is already in the library"),
      library:        LibrarySchema,
    },
    async ({ identifier, collections, tags, preview, allowDuplicate, library }) => {
      try {
        const result = await addByIdentifier(library, { identifier, collections, tags, preview, allowDuplicate });
        // "Already there" is an answer, not a failure; a bad or unknown identifier is one
        const failed = result.status === "invalid" || result.status === "not_found";
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], isError: failed };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── add_items ────────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_add_items",
    "Add several items to Zotero",
    `Add up to ${MAX_ITEMS_PER_ADD} works to the Zotero library in one call, such as a reading list. ` +
    "Each entry has either an identifier (DOI, ISBN or PubMed ID), whose details are looked up as zotero_add_by_identifier does, " +
    "or an itemType and fields, as zotero_create_item takes them. Prefer the identifier when there is one. " +
    "A work already in the library, or repeated in the list, is not added unless its entry sets allowDuplicate. " +
    "An entry that cannot be added does not stop the others: the reply has a line for each, saying what became of it. " +
    "A long list may run out of time; the reply then names the entries not reached, to send again. " +
    "The whole call is one change, which zotero_undo reverses. Set preview to true to see what would be added without saving it.",
    {
      items:       z.array(z.object({
                     identifier:     z.string().optional().describe("A DOI, an ISBN or a PubMed ID. With one, only the entry's tags, collections and allowDuplicate are used beside it"),
                     itemType:       z.string().optional().describe("For a work without an identifier: its Zotero item type, e.g. 'journalArticle', 'book', 'webpage'"),
                     ...TYPED_FIELDS,
                     allowDuplicate: z.boolean().optional().describe("Add this one even if the library has it"),
                   })).min(1).max(MAX_ITEMS_PER_ADD),
      collections: z.array(z.string()).optional().describe("Collection keys to file every item under"),
      tags:        z.array(z.string()).optional().describe("Tags for every item"),
      preview:     z.boolean().optional().default(false).describe("Look the works up and report what would be added, without saving"),
      library:     LibrarySchema,
    },
    async ({ items, collections, tags, preview, library }) => {
      try {
        const result = await addItems(library, { items, collections, tags, preview });
        // Some added and some not is an answer; nothing added because every entry failed is a failure
        const failed = !result.ok && !result.results.some(r => r.status === "created" || r.status === "preview");
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], isError: failed };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── add_note ─────────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_add_note",
    "Add a note to a Zotero item",
    "Attach a child note to an existing Zotero item. The body is HTML; plain text is turned into paragraphs. zotero_edit_note adds to a note later, or replaces it.",
    {
      parentItemKey: z.string().describe("Key of the item the note should be attached to"),
      note:          z.string().describe("Note body: HTML, or plain text with a blank line between paragraphs"),
      tags:          z.array(z.string()).optional(),
      library:       LibrarySchema,
    },
    async ({ parentItemKey, note, tags, library }) => {
      try {
        const payload: Record<string, unknown> = {
          itemType:   "note",
          parentItem: parentItemKey,
          note:       noteHtml(note),
          ...(tags?.length ? { tags: tags.map(t => ({ tag: t })) } : {}),
        };
        const result = await createItems(library, [payload]);
        const firstKey = Object.keys(result.successful)[0];
        if (firstKey) {
          const key = result.successful[firstKey].key;
          const recorded = await recordChange(resolveLibrary(library), "zotero_add_note", `Added a note to item ${parentItemKey}`, [{ kind: "created", itemKey: key, title: noteSnippet(note) }]);
          return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, key, ...recorded }) }] };
        }
        const firstFail = Object.values(result.failed)[0];
        return { content: [{ type: "text" as const, text: JSON.stringify({
          ok: false,
          error: firstFail?.message ?? "Unknown failure",
        }) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── edit_note ────────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_edit_note",
    "Update a Zotero note",
    "Add text to the end of a note, or replace the whole note. Takes the note's own key, which zotero_get_notes gives along with its version. " +
    "The text is HTML; plain text is turned into paragraphs. " +
    "To replace, give the version zotero_get_notes returned: the change is refused if the note was edited after that, so nothing written elsewhere is overwritten. " +
    "A replace is also refused if it would leave out an image the note holds, because Zotero erases such an image for good. " +
    "To keep a note's images, citations and highlights when replacing it, read it with format \"html\" and keep those elements; or append. " +
    "The answer has the note's new version and a changeId; zotero_undo puts the earlier text back. " +
    "Before replacing, say what will change and get the user's go-ahead, unless they asked for exactly this.",
    {
      itemKey: z.string().describe("Key of the note itself, not of the item it belongs to"),
      note:    z.string().describe("The text to add, or the note's new text: HTML, or plain text with a blank line between paragraphs"),
      mode:    z.enum(["append", "replace"]).optional().default("append").describe("append (default) adds to the end; replace overwrites the whole note"),
      version: z.number().int().optional().describe("The note's version from zotero_get_notes. Required to replace; checked when given to append"),
      library: LibrarySchema,
    },
    async ({ itemKey, note, mode, version, library }) => {
      try {
        const result = await editNote(library, { itemKey, note, mode, version });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── add_tags ─────────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_add_tags",
    "Add tags to a Zotero item",
    "Add tags to an existing Zotero item (merges with existing tags — no duplicates).",
    {
      itemKey: z.string(),
      tags:    z.array(z.string()).min(1),
      library: LibrarySchema,
    },
    async ({ itemKey, tags, library }) => {
      try {
        const result = await addTags(library, itemKey, tags);
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, ...result }) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── remove_tags ──────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_remove_tags",
    "Remove tags from a Zotero item",
    "Take tags off an existing Zotero item. Tags the item does not have are ignored. The item itself is not deleted.",
    {
      itemKey: z.string(),
      tags:    z.array(z.string()).min(1).describe("Exact names of the tags to remove"),
      library: LibrarySchema,
    },
    async ({ itemKey, tags, library }) => {
      try {
        const result = await removeTags(library, itemKey, tags);
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, ...result }) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── rename_tags ──────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_rename_tags",
    "Rename or merge Zotero tags",
    "Rename a tag everywhere in a library, or merge several tags into one name, which may be a tag that already exists. " +
    "Names are exact, capitals included, so this also merges spellings that differ only in capitals. " +
    "Every item that carries one of the tags is changed, notes and files and items in the trash among them; " +
    "an item that already has the new name only loses the old tag. " +
    "Call it first with preview, which changes nothing and says how many items would change, with a few examples; " +
    "tell the user that and get their go-ahead before calling it without preview. " +
    "One call changes at most 500 items: if the answer has more, call again for the rest. " +
    "The answer has a changeId; zotero_undo puts the old tags back on the items that call changed. " +
    "To change the tags of one item, use zotero_add_tags and zotero_remove_tags.",
    {
      tags:    z.array(z.string().min(1)).min(1).max(50).describe("Exact names of the tags to rename (zotero_list_tags shows them). Several are merged into the new name"),
      newName: z.string().min(1).max(255).describe("The name they are to have"),
      preview: z.boolean().optional().describe("Say what would change without changing anything"),
      library: LibrarySchema,
    },
    async ({ tags, newName, preview, library }) => {
      try {
        const result = await renameTags(library, { tags, newName, preview }, options.tagBudgetMs);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── delete_tags ──────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_delete_tags",
    "Remove Zotero tags from every item",
    "Delete tags from a whole library. Each tag is taken off every item that carries it, notes and files and items in the trash among them; " +
    "a tag exists only while an item carries it, so after that it is gone. The items themselves stay and nothing else about them changes. " +
    "Names are exact, capitals included. " +
    "Call it first with preview, which changes nothing and says how many items would change, with a few examples; " +
    "tell the user that and get their go-ahead before calling it without preview. " +
    "One call changes at most 500 items: if the answer has more, call again for the rest. " +
    "The answer has a changeId; zotero_undo puts the tags back on the items that call changed. " +
    "To take a tag off one item, use zotero_remove_tags; to fold one tag into another, zotero_rename_tags.",
    {
      tags:    z.array(z.string().min(1)).min(1).max(50).describe("Exact names of the tags to delete (zotero_list_tags shows them)"),
      preview: z.boolean().optional().describe("Say what would change without changing anything"),
      library: LibrarySchema,
    },
    async ({ tags, preview, library }) => {
      try {
        const result = await deleteTags(library, { tags, preview }, options.tagBudgetMs);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── update_item ──────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_update_item",
    "Update a Zotero item",
    "Change fields of an existing Zotero item: title, date, abstractNote, publicationTitle, volume, pages, DOI, url, extra and so on, and its creators. " +
    "This overwrites the present values, so say what will change and get the user's go-ahead first, unless they asked for exactly this change. " +
    "Only the fields given are touched. The answer lists each field's value before and after (`changed`), and a `changeId` that zotero_undo takes to put them back. " +
    "Field names are Zotero's (see zotero_get_template or the `raw` part of zotero_get_item). An empty string clears a field. " +
    "Tags and collections are not changed here: use zotero_add_tags, zotero_remove_tags and zotero_move_items. The item's type cannot be changed.",
    {
      itemKey:  z.string().describe("Key of the item to change"),
      fields:   z.record(z.string(), z.string()).optional().describe("Field names and their new values, e.g. { \"title\": \"...\", \"date\": \"2021\" }"),
      creators: z.array(z.object({
        creatorType: z.string().optional().describe("author (default), editor, translator, ... One the item's type takes: see zotero_get_template"),
        firstName:   z.string().optional(),
        lastName:    z.string().optional(),
        name:        z.string().optional().describe("For an organisation or a single-part name"),
      })).optional().describe("If given, replaces the whole list of creators, in this order"),
      version:  z.number().int().optional().describe("The item's version when it was read. If the item has changed since, nothing is saved"),
      library:  LibrarySchema,
    },
    async ({ itemKey, fields, creators, version, library }) => {
      try {
        if (!fields && !creators) return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, message: "Give `fields`, `creators`, or both." }) }], isError: true };
        const result = await updateItem(library, itemKey, { fields, creators: creators as EditCreator[] | undefined, version });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── move_items ───────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_move_items",
    "Move Zotero items between collections",
    "Add items to collections and take them out of collections (up to 50 items at once). To move an item, give both addTo and removeFrom. " +
    "Taking an item out of a collection does not delete it: it stays in the library and in its other collections. " +
    "Say what will change and get the user's go-ahead before taking items out of a collection, unless they asked for exactly this.",
    {
      itemKeys:   z.array(z.string()).min(1).max(50).describe("Keys of the items"),
      addTo:      z.array(z.string()).max(20).optional().describe("Keys of the collections to add the items to"),
      removeFrom: z.array(z.string()).max(20).optional().describe("Keys of the collections to take the items out of"),
      library:    LibrarySchema,
    },
    async ({ itemKeys, addTo, removeFrom, library }) => {
      try {
        const result = await moveItems(library, { itemKeys, addTo, removeFrom });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── add_collection, update_collection ────────────────────────────────────────
  addTool(
    server,
    "zotero_add_collection",
    "Add a Zotero collection",
    "Create a collection, at the top level or inside another collection. It starts empty: zotero_move_items puts items in it. " +
    "Zotero allows two collections with the same name, so look at zotero_list_collections first if one may already exist. " +
    "The answer has the new collection's key and a changeId; zotero_undo moves the collection to Zotero's trash.",
    {
      name:             z.string().min(1).max(255).describe("The collection's name"),
      parentCollection: z.string().optional().describe("Key of the collection to create it inside. Leave out for the top level"),
      library:          LibrarySchema,
    },
    async ({ name, parentCollection, library }) => {
      try {
        const result = await addCollection(library, { name, parentCollection });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  addTool(
    server,
    "zotero_update_collection",
    "Update a Zotero collection",
    "Rename a collection, move it inside another collection or to the top level, or both. Its items and subcollections stay in it and move with it. " +
    "The answer says what changed, with the values before and after, and has a changeId for zotero_undo. " +
    "Nothing is saved if the collection was changed somewhere else in the meantime, or if the move would put a collection inside itself or one of its own subcollections. " +
    "Say what will change and get the user's go-ahead first, unless they asked for exactly this.",
    {
      collectionKey:    z.string().describe("Key of the collection to change"),
      name:             z.string().min(1).max(255).optional().describe("Its new name. Leave out to keep the name"),
      parentCollection: z.string().nullable().optional().describe("Key of the collection to move it inside, or null for the top level. Leave out to leave it where it is"),
      library:          LibrarySchema,
    },
    async ({ collectionKey, name, parentCollection, library }) => {
      try {
        const result = await updateCollection(library, { collectionKey, name, parentCollection });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── trash, restore_from_trash ────────────────────────────────────────────────
  const trashKeys = {
    itemKeys:       z.array(z.string()).max(50).optional().describe("Keys of the items: sources, notes or files. At most 50"),
    collectionKeys: z.array(z.string()).max(50).optional().describe("Keys of the collections. At most 50"),
    library:        LibrarySchema,
  };
  addTool(
    server,
    "zotero_trash",
    "Move items or collections to the Zotero trash",
    "Move items, collections or both to Zotero's trash. Nothing is deleted: zotero_restore_from_trash or zotero_undo brings them back. " +
    "This app never empties the trash, but Zotero itself removes what has been there longer than its setting allows (30 days unless the user changed it). " +
    "An item's notes and files go to the trash with it. A collection goes with all its subcollections; the items in it stay in the library. " +
    "The answer lists what was moved and has a changeId for zotero_undo. Keys already in the trash are reported and left alone. " +
    "Say what will be moved and get the user's go-ahead first, unless they asked for exactly this.",
    trashKeys,
    async ({ itemKeys, collectionKeys, library }) => {
      try {
        const result = await setTrashed(library, { itemKeys, collectionKeys }, true);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  addTool(
    server,
    "zotero_restore_from_trash",
    "Restore items or collections from the Zotero trash",
    "Take items, collections or both out of Zotero's trash and put them back where they were. " +
    "zotero_search and zotero_list_collections, each with inTrash, list what is in the trash. " +
    "A collection comes back with all its subcollections. An item comes back with its notes and files, except those that were moved to the trash on their own: name those too. " +
    "The answer lists what was restored and has a changeId for zotero_undo, which moves it to the trash again.",
    trashKeys,
    async ({ itemKeys, collectionKeys, library }) => {
      try {
        const result = await setTrashed(library, { itemKeys, collectionKeys }, false);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── list_changes ─────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_list_changes",
    "List this app's changes to Zotero",
    "List the changes this app has made to Zotero libraries, the newest first: what each did, to which items or collections, with values before and after, " +
    "whether it is still in effect, and the changeId that zotero_undo takes. " +
    "Only changes made through this app on this computer are recorded: changes made in Zotero itself, or by this app running somewhere else, are not. " +
    "Reads the app's own record; nothing is asked of Zotero.",
    {
      itemKey: z.string().optional().describe("Only changes that touched this item, or the collection with this key"),
      limit:   z.number().int().min(1).max(100).optional().default(20),
    },
    async ({ itemKey, limit }) => {
      try {
        const result = await listChanges({ itemKey, limit });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── undo ─────────────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_undo",
    "Undo a change to Zotero",
    "Reverse a change this app made to a Zotero library. Fields, tags and collections are put back as they were, and so are a collection's name and place; " +
    "an item or a collection this app added is moved to Zotero's trash (never deleted: it can be restored from the trash in Zotero). With no changeId, reverses the most recent change that is still in effect; call it again to go one further back. " +
    "Only what the change itself did is reversed, and only where the item is still as the change left it: anything edited since is left alone and reported in `not_undone`. " +
    "The undo is recorded as a change too, so it can itself be undone, which puts the change back: give the undo's changeId. " +
    "Covers only changes made through this app on this computer (see zotero_list_changes), not changes made in Zotero itself. " +
    "Set preview to true to see what would be reversed without changing anything.",
    {
      changeId: z.string().optional().describe("The change to reverse, from a tool's answer or zotero_list_changes. Default: the most recent change still in effect"),
      preview:  z.boolean().optional().default(false).describe("Report what would be reversed, without changing anything"),
    },
    async ({ changeId, preview }) => {
      try {
        const result = await undoChange({ changeId, preview });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── select, open: in the Zotero program ──────────────────────────────────────
  const ZOTERO_PROGRAM =
    "It changes nothing in the library. It works when this server runs on the same Mac as Zotero, which it does when a desktop app starts it; " +
    "Zotero is started if it is not running. Elsewhere the answer has `opened: false` and a `link` to give the user, which does the same when they follow it. " +
    "Zotero does not answer back, so the tool cannot confirm what the window shows. The item must have synced to that computer.";

  addTool(
    server,
    "zotero_select",
    "Show an item in Zotero",
    "Show an item in the Zotero program's window by selecting it in the list of items, or show a collection. Use it when the user wants to see or work on something in Zotero itself. " +
    "Give itemKey (an item, a note or a file) or collectionKey. " + ZOTERO_PROGRAM,
    {
      itemKey:       z.string().optional().describe("The item to select. Not with collectionKey"),
      collectionKey: z.string().optional().describe("The collection to show. Not with itemKey"),
      focus:         z.boolean().optional().default(true).describe("Bring Zotero to the front. False leaves it behind the other windows"),
      library:       LibrarySchema,
    },
    async ({ itemKey, collectionKey, focus, library }) => {
      try {
        const result = await showInZotero(library, { itemKey, collectionKey, focus }, options.open);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, opened: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  addTool(
    server,
    "zotero_open",
    "Open a file in Zotero",
    "Open a PDF, EPUB or saved web page in the Zotero program's reader. itemKey is the file, or the item it belongs to (its PDF is opened, or else its EPUB or saved page), or an annotation. " +
    "`page` opens a PDF at that page, counted from 1 (the `page` of an annotation, not its printed `pageLabel`). `annotationKey` opens the file at that annotation: zotero_get_notes gives the keys. " +
    "A note is selected in the window instead. " + ZOTERO_PROGRAM,
    {
      itemKey:       z.string().describe("A file, the item it belongs to, or an annotation"),
      page:          z.number().int().min(1).optional().describe("The page of a PDF to open at, counted from 1. Not with annotationKey"),
      annotationKey: z.string().optional().describe("An annotation on the file, to open the file there"),
      focus:         z.boolean().optional().default(true).describe("Bring Zotero to the front. False leaves it behind the other windows"),
      library:       LibrarySchema,
    },
    async ({ itemKey, page, annotationKey, focus, library }) => {
      try {
        const result = await openInZotero(library, { itemKey, page, annotationKey, focus }, options.open);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, opened: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── get_template ─────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_get_template",
    "Get Zotero item types and their fields",
    "What a Zotero item type is made of, to fill in zotero_create_item and zotero_update_item correctly. " +
    "With itemType: the fields the type takes, in Zotero's order, each with the name Zotero shows for it (`bookTitle` is \"Book Title\"); " +
    "the creator types it takes, the usual one first (a film has a director, not an author); and `template`, a blank item of the type. " +
    "Zotero refuses a field or a creator type the item's type does not take, so check here when unsure. " +
    "With no itemType: the list of item types. Nothing is read from the user's library.",
    { itemType: z.string().optional().describe("e.g. 'journalArticle', 'book', 'thesis'. Leave out for the list of types") },
    async ({ itemType }) => {
      try {
        const result = await describeItemType(itemType);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── cite ─────────────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_cite",
    "Format Zotero citations",
    "Formatted citations and a bibliography, made by Zotero in any citation style. Give itemKeys (up to 50) for chosen items, " +
      "or collectionKey for every item in a collection (up to 150). Returns the bibliography in the style's own order as plain text " +
      "(`bibliography`, one reference per line) and, for chosen items, each one's in-text citation and reference. " +
      "Use this whenever the user wants references, a works-cited list or an in-text citation: do not format references yourself. " +
      "Common style IDs: " + COMMON_STYLES.map(s => `${s.id} (${s.name})`).join(", ") + ". Any other ID from zotero.org/styles works too.",
    {
      itemKeys:      z.array(z.string()).max(50).optional().describe("Keys of the items to cite, up to 50"),
      collectionKey: z.string().optional().describe("Instead of itemKeys: cite every top-level item in this collection (up to 150)"),
      style:         z.string().optional().describe("Citation style ID. Default: apa"),
      locale:        z.string().optional().describe("Language of the wording, e.g. en-US (default), en-GB, fr-FR, de-DE"),
      library:       LibrarySchema,
    },
    async ({ itemKeys, collectionKey, style, locale, library }) => {
      try {
        const result = await cite(library, { itemKeys, collectionKey, style, locale });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── export ───────────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_export",
    "Export from Zotero",
    "Export items in a file format other reference managers and LaTeX read: " + EXPORT_FORMATS.map(f => `${f.id} (${f.name})`).join(", ") + ". " +
      "Give itemKeys (up to 50) for chosen items, or collectionKey for every item in a collection (up to 500). " +
      "Returns the file's text in `content` with a suggested `filename`. Zotero does the converting: do not write RIS or BibTeX yourself.",
    {
      itemKeys:      z.array(z.string()).max(50).optional().describe("Keys of the items to export, up to 50"),
      collectionKey: z.string().optional().describe("Instead of itemKeys: export every top-level item in this collection (up to 500)"),
      format:        z.string().optional().describe("ris (default), bibtex, biblatex, csljson or csv"),
      label:         z.string().optional().describe("Words for the file name, e.g. the collection's name"),
      library:       LibrarySchema,
    },
    async ({ itemKeys, collectionKey, format, label, library }) => {
      try {
        const result = await exportItems(library, { itemKeys, collectionKey, format, label });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: errMsg(e) }) }], isError: true };
      }
    },
  );

  // ── libraries ────────────────────────────────────────────────────────────────
  addTool(
    server,
    "zotero_list_libraries",
    "List Zotero libraries",
    "List the libraries this server has been configured to access (personal + groups), each with whether adding to it and changing what is in it are switched on now.",
    {},
    async () => {
      return { content: [{ type: "text" as const, text: JSON.stringify({ libraries: await listLibraries(), defaultLibrary: defaultLibraryId(), readOnly: currentWriteLimits().readOnly }) }] };
    },
  );

  // ── the view's switches ──────────────────────────────────────────────────────
  // Marked for the view only, so a host does not offer it to the model: what may be changed is the user's choice.
  if (!limits.readOnly) {
    registerAppTool(
      server,
      "zotero_allow",
      {
        title: "Update what may be changed in a Zotero library",
        description:
          "For the switches in the Zotero view, which the user works by hand: turns adding, or changing and removing, on or off for one library until the server starts again. " +
          "It is not for the model to call. What may be changed is the user's own choice: if they ask for it in words, show the view with zotero_view so they can use the switch.",
        inputSchema: z.object({
          additions: z.boolean().optional().describe("Whether new things may be added"),
          changes:   z.boolean().optional().describe("Whether what is already there may be changed or removed"),
          library:   LibrarySchema,
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        _meta: { ui: { resourceUri: RESOURCE_URI, visibility: ["app"] } },
      },
      async ({ additions, changes, library }) => {
        try {
          const result = setSwitches(library, { additions, changes });
          return { content: [{ type: "text" as const, text: JSON.stringify(result) }], ...(result.ok ? {} : { isError: true }) };
        } catch (e) {
          return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errMsg(e) }) }], isError: true };
        }
      },
    );
  }

  // ── UI resource ──────────────────────────────────────────────────────────────
  registerAppResource(
    server,
    "Zotero Library view",
    RESOURCE_URI,
    {},
    async () => {
      const html = await fs.readFile(path.join(DIST_DIR, "mcp-app.html"), "utf-8");
      return {
        contents: [{
          uri: RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
          // The view runs in a sandboxed frame; this lets its copy buttons use the clipboard where the host allows
          _meta: { ui: { permissions: { clipboardWrite: {} } } },
        }],
      };
    },
  );

  return server;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
