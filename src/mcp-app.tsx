// Zotero Library: the view shown inside the chat.
// Browse collections, search items, read an item, and add items, tags and notes.
// Everything goes through the MCP server's tools; the view never calls Zotero itself.

import { App } from "@modelcontextprotocol/ext-apps";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { copyRich, copyText } from "./copy";
import {
  ancestorKeys, bareDoi, buildTree, changedFields, collectionPath, creatorsLine, creatorsToText, EDIT_FIELDS, textToCreators, filterCollections, filterSummary, isFiltered, isWebUrl, NO_FILTERS,
  noteToHtml, parseCreators, parseTags, rangeText, searchArgs, SORTS, toggleTag, trimUrl, TYPE_FILTERS, typeLabel,
  type Collection, type CollectionNode, type Creator, type ListFilters,
} from "./lib";
import "./styles/base.css";
import "./styles/app.css";

const mcpApp = new App({ name: "Zotero Library", version: "1.22.0" });
// Ten to a page keeps the view a comfortable height inside a chat
const PAGE_SIZE = 10;

// ── Types ────────────────────────────────────────────────────────────────────
interface SimpleItem {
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
  full_text?: { url: string; via: string } | null;
}

interface Library {
  type: "user" | "group";
  id: string;
  label: string;
  /** False when the server's settings do not let the app change this library at all, so it has no switches. Absent on an older server, as the two below are */
  withinLimits?: boolean;
  /** Whether new things may be added to it now */
  additions?: boolean;
  /** Whether what is already in it may be changed or removed now */
  changes?: boolean;
}
/** What to pass as a tool's `library`: "user", or a group's ID */
const idOf = (l: Library): string => (l.type === "user" ? "user" : l.id);

interface SearchResult {
  items: SimpleItem[];
  totalResults: number;
  hasMore: boolean;
}

interface ItemDetail {
  item: SimpleItem;
  notes: Array<{ key: string; snippet: string; text?: string; tags: string[] }>;
  attachments: Array<{ key: string; title: string; url: string; tags: string[]; /** How many reader annotations the file has */ annotations?: number; /** Whether Zotero's reader opens the file */ opens?: boolean }>;
  /** Every field of the item as Zotero stores it, for editing */
  raw?: Record<string, unknown>;
}

interface Annotation {
  key: string;
  annotationType: string;
  annotationText?: string;
  annotationComment?: string;
  annotationColor?: string;
  colorName?: string;
  page?: number;
  pageLabel?: string;
}

interface UpdateResult {
  ok: boolean;
  message: string;
  changed: Array<{ field: string; from: string; to: string }>;
  rejected: Array<{ field: string; reason: string }>;
  item?: SimpleItem;
}

interface MoveResult {
  ok: boolean;
  message: string;
  moved: Array<{ key: string; title: string; added: string[]; removed: string[] }>;
  unchanged: string[];
  failed: Array<{ key: string; message: string }>;
  not_found: string[];
}

interface CiteResult {
  ok: boolean;
  message?: string;
  style: string;
  count: number;
  bibliography: string;
  entries: Array<{ html: string; text: string }>;
  items?: Array<{ key: string; citation: string; reference: string }>;
  not_found?: string[];
}

// The styles offered here; the tool itself takes any style from zotero.org/styles
const STYLES: Array<{ id: string; name: string }> = [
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
interface ExportResult {
  ok: boolean;
  message?: string;
  format: string;
  count: number;
  total: number;
  filename: string;
  mime_type: string;
  content: string;
}

const EXPORT_FORMATS: Array<{ id: string; name: string }> = [
  { id: "ris", name: "RIS (EndNote, Mendeley, RefWorks)" },
  { id: "bibtex", name: "BibTeX" },
  { id: "biblatex", name: "BibLaTeX" },
  { id: "csljson", name: "CSL JSON" },
  { id: "csv", name: "CSV (spreadsheet)" },
];
// Zotero formats at most this many chosen items in one request
const MAX_PICKED = 50;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ── Talking to the server ────────────────────────────────────────────────────
// Tool calls wait for the connection, so none is sent before the host is ready.
let connected: Promise<unknown> | null = null;
const connect = (): Promise<unknown> => (connected ??= mcpApp.connect());

async function callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
  await connect();
  const result = await mcpApp.callServerTool({ name, arguments: args });
  const block = result.content?.find((c: { type: string }) => c.type === "text") as { text: string } | undefined;
  if (!block) throw new Error("The server returned nothing to show.");
  let parsed: { error?: string } & Record<string, unknown>;
  try {
    parsed = JSON.parse(block.text);
  } catch {
    throw new Error(block.text.slice(0, 300));
  }
  if (parsed.error) throw new Error(parsed.error);
  return parsed as T;
}

// ── Small pieces ─────────────────────────────────────────────────────────────
function CopyButton({ text, label }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    setState((await copyText(text)) ? "copied" : "failed");
    setTimeout(() => setState("idle"), 2000);
  };
  return (
    <button type="button" className={`copy-button copy-${state}`} onClick={copy} aria-live="polite">
      {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : label ? `Copy ${label}` : "Copy"}
    </button>
  );
}

/**
 * A button that shows something in the Zotero program: an item in its window, or a file in its reader.
 * The server hands Zotero a link when it runs on the same computer. When it does not, or the computer
 * refuses, the reason is shown with the link, which does the same when followed by hand.
 */
function InZotero({ tool, args, label, quiet }: { tool: "zotero_select" | "zotero_open"; args: Record<string, unknown>; label: string; quiet?: boolean }) {
  const [state, setState] = useState<{ busy?: boolean; ok?: boolean; text?: string; link?: string }>({});
  const go = async () => {
    setState({ busy: true });
    try {
      const r = await callTool<{ ok: boolean; message: string; link?: string }>(tool, { ...args, focus: true });
      // With a link in a refusal, the thing exists but Zotero could not be reached from the server: the link is the way round
      setState(r.ok ? { ok: true, text: "Sent to Zotero." }
        : r.link ? { ok: false, text: "Zotero could not be opened from here. This link does the same on a computer that has Zotero:", link: r.link }
        : { ok: false, text: r.message });
    } catch (e) {
      setState({ ok: false, text: `Zotero could not be asked. ${message(e)}` });
    }
  };
  return (
    <span className="in-zotero">
      <button type="button" className={quiet ? "link-button" : "button is-quiet"} disabled={state.busy} onClick={go}>{state.busy ? "Asking Zotero…" : label}</button>
      {state.ok && <span className="meta" role="status">{state.text}</span>}
      {state.ok === false && (
        <span className="error in-zotero-problem" role="alert">
          {state.text} {state.link && <><code>{state.link}</code> <CopyButton text={state.link} label="link" /></>}
        </span>
      )}
    </span>
  );
}

/** An item's tags. With `onPick`, each is a button that narrows the list to that tag. */
function Tags({ tags, onPick, chosen = [] }: { tags: string[]; onPick?: (tag: string) => void; chosen?: string[] }) {
  if (tags.length === 0) return null;
  return (
    <div className="tags">
      {tags.map((t) => onPick ? (
        <button key={t} type="button" className={`tag is-button${chosen.includes(t) ? " is-chosen" : ""}`}
          aria-pressed={chosen.includes(t)} title={chosen.includes(t) ? "Stop filtering by this tag" : "Show only items with this tag"}
          onClick={() => onPick(t)}>
          {t}
        </button>
      ) : <span key={t} className="tag">{t}</span>)}
    </div>
  );
}

// ── The tag browser ──────────────────────────────────────────────────────────
interface TagCount { tag: string; numItems: number; automatic: boolean }

function TagBrowser({ library, collectionKey, chosen, onToggle }: {
  library: string;
  collectionKey: string | null;
  chosen: string[];
  onToggle: (tag: string) => void;
}) {
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState(""); // what the list is showing, a moment behind the typing
  const [tags, setTags] = useState<TagCount[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const latest = useRef(0);
  const narrowedBy = chosen.join("\n");

  useEffect(() => {
    const timer = setTimeout(() => setQ(typed.trim()), 300);
    return () => clearTimeout(timer);
  }, [typed]);

  const load = async (startAt: number) => {
    const request = ++latest.current;
    setBusy(true);
    setError("");
    try {
      const r = await callTool<{ tags: TagCount[]; hasMore: boolean }>("zotero_list_tags", {
        collectionKey: collectionKey || undefined, query: q || undefined, withTags: chosen.length > 0 ? chosen : undefined,
        limit: 60, start: startAt, library,
      });
      if (request !== latest.current) return;
      setTags((prev) => (startAt === 0 ? r.tags : [...prev, ...r.tags.filter((t) => !prev.some((p) => p.tag === t.tag))]));
      setHasMore(r.hasMore);
    } catch (e) {
      if (request !== latest.current) return;
      setError(`The tags could not be loaded. ${message(e)}`);
    }
    setBusy(false);
  };

  useEffect(() => {
    void load(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [library, collectionKey, q, narrowedBy]);

  return (
    <div className="card tag-browser" id="tag-browser">
      <div className="tag-browser-head">
        <label className="visually-hidden" htmlFor="tag-filter">Find a tag</label>
        <input id="tag-filter" className="input" type="search" value={typed} autoComplete="off"
          onChange={(e) => setTyped(e.target.value)} placeholder={`Find a tag in ${collectionKey ? "this collection" : "the library"}`} />
        <span className="meta" role="status">
          {busy ? "Loading…" : tags.length === 0 ? "" : chosen.length > 0 ? "Other tags on the items shown" : "Most used first"}
        </span>
      </div>
      {error && <div className="error" role="alert" style={{ margin: "10px 0 0" }}>{error}</div>}
      {!busy && !error && tags.length === 0 && (
        <p className="meta" style={{ marginTop: 10 }}>{q ? `No tag here contains “${q}”.` : "The items here have no tags."}</p>
      )}
      {tags.length > 0 && (
        <ul className="tag-list" aria-label="Tags">
          {tags.map((t) => (
            <li key={t.tag}>
              <button type="button" className={`tag is-button${chosen.includes(t.tag) ? " is-chosen" : ""}`} aria-pressed={chosen.includes(t.tag)}
                onClick={() => onToggle(t.tag)}>
                {t.tag}
                {/* Zotero's counts are for the whole library or collection, so they are left out once the list is narrowed */}
                {chosen.length === 0 && <> <span className="tag-count" aria-label={`${t.numItems} items`}>{t.numItems.toLocaleString("en-US")}</span></>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {hasMore && (
        <button type="button" className="button is-plain" style={{ marginTop: 10 }} disabled={busy} onClick={() => load(tags.length)}>
          Show more tags
        </button>
      )}
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id)}
      {hint && <span className="hint">{hint}</span>}
    </div>
  );
}

// ── Collections ──────────────────────────────────────────────────────────────
// Branches start shut, so a large library is a short list; the branch holding
// the chosen collection is opened.
function CollectionTree({ nodes, selected, open, onToggle, onSelect, depth = 0 }: {
  nodes: CollectionNode[];
  selected: string | null;
  open: Set<string>;
  onToggle: (key: string) => void;
  onSelect: (key: string | null) => void;
  depth?: number;
}) {
  return (
    <ul className={depth === 0 ? "tree" : undefined}>
      {nodes.map((n) => {
        const isOpen = open.has(n.key);
        return (
          <li key={n.key}>
            <div className="tree-row" style={{ paddingLeft: depth * 14 }}>
              {n.children.length > 0 ? (
                <button type="button" className="tree-toggle" aria-expanded={isOpen}
                  aria-label={`${isOpen ? "Close" : "Open"} ${n.name}`} onClick={() => onToggle(n.key)}>
                  <span className={`chevron${isOpen ? " is-open" : ""}`} aria-hidden="true" />
                </button>
              ) : <span className="tree-toggle" aria-hidden="true" />}
              <button
                type="button"
                className={`tree-item${selected === n.key ? " is-current" : ""}`}
                aria-current={selected === n.key ? "true" : undefined}
                onClick={() => onSelect(n.key)}
              >
                <span className="tree-name">{n.name}</span>
                <span className="tree-count" aria-label={`${n.numItems} items`}>{n.numItems.toLocaleString("en-US")}</span>
              </button>
            </div>
            {isOpen && n.children.length > 0 && (
              <CollectionTree nodes={n.children} selected={selected} open={open} onToggle={onToggle} onSelect={onSelect} depth={depth + 1} />
            )}
          </li>
        );
      })}
    </ul>
  );
}

// ── Citations and a bibliography ─────────────────────────────────────────────
function Bibliography({ library, itemKeys, collectionKey, style, onStyle, single }: {
  library: string;
  itemKeys?: string[];
  collectionKey?: string;
  style: string;
  onStyle: (style: string) => void;
  /** One item: its in-text citation is shown too */
  single?: boolean;
}) {
  const [result, setResult] = useState<CiteResult | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<"" | "rich" | "plain" | "failed">("");
  const listRef = useRef<HTMLDivElement>(null);
  const selectId = useId();
  const wanted = (itemKeys ?? []).join(",");

  useEffect(() => {
    let current = true;
    setResult(null);
    setError("");
    callTool<CiteResult>("zotero_cite", { itemKeys: wanted ? wanted.split(",") : undefined, collectionKey: wanted ? undefined : collectionKey, style, library })
      .then((r) => { if (current) { if (r.ok) setResult(r); else setError(r.message || "The references could not be formatted."); } })
      .catch((e) => { if (current) setError(`The references could not be formatted. ${message(e)}`); });
    return () => { current = false; };
  }, [wanted, collectionKey, style, library]);

  const copy = async (rich: boolean) => {
    if (!result) return;
    const ok = rich ? await copyRich(listRef.current, result.bibliography) : await copyText(result.bibliography);
    setCopied(ok ? (rich ? "rich" : "plain") : "failed");
    setTimeout(() => setCopied(""), 2000);
  };

  const citation = single ? result?.items?.[0]?.citation : "";
  return (
    <div className="bib">
      <div className="bib-controls">
        <label htmlFor={selectId} className="section-label" style={{ margin: 0 }}>Style</label>
        <select id={selectId} className="input" value={style} onChange={(e) => onStyle(e.target.value)}>
          {STYLES.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </div>

      {error && <div className="error" role="alert" style={{ margin: "10px 0 0" }}>{error}</div>}
      {!result && !error && <div className="loading" role="status"><span className="spinner" aria-hidden="true" /> Formatting…</div>}

      {result && (
        <>
          {result.message && <div className="notice" role="status" style={{ margin: "10px 0 0" }}>{result.message}</div>}
          {citation && (
            <p className="bib-citation">
              <span className="section-label" style={{ margin: 0 }}>In the text</span>
              <span className="bib-citation-text">{citation}</span>
              <CopyButton text={citation} />
            </p>
          )}
          {!single && (
            <p className="meta" role="status" style={{ marginTop: 10 }}>
              {result.count === 1 ? "1 reference" : `${result.count.toLocaleString("en-US")} references`}
            </p>
          )}
          <div className="bib-list" ref={listRef}>
            {result.entries.map((entry, i) => (
              // The server keeps only italics, bold, superscript and subscript in this HTML
              <p key={i} className="bib-entry" dangerouslySetInnerHTML={{ __html: entry.html }} />
            ))}
          </div>
          <div className="button-row" style={{ marginTop: 12 }}>
            <button type="button" className="button" onClick={() => copy(true)} aria-live="polite">
              {copied === "rich" ? "Copied" : copied === "failed" ? "Copy failed" : single ? "Copy reference" : "Copy bibliography"}
            </button>
            <button type="button" className="button is-quiet" onClick={() => copy(false)} aria-live="polite">
              {copied === "plain" ? "Copied" : "Copy as plain text"}
            </button>
          </div>
          <p className="meta" style={{ marginTop: 8 }}>“Copy {single ? "reference" : "bibliography"}” keeps the italics when you paste into a document.</p>
        </>
      )}
    </div>
  );
}

// ── Export ───────────────────────────────────────────────────────────────────
function ExportPanel({ library, itemKeys, collectionKey, label, format, onFormat }: {
  library: string;
  itemKeys?: string[];
  collectionKey?: string;
  /** Words for the file name */
  label: string;
  format: string;
  onFormat: (format: string) => void;
}) {
  const [result, setResult] = useState<ExportResult | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<"" | "saved" | "failed">("");
  const selectId = useId();
  const wanted = (itemKeys ?? []).join(",");

  useEffect(() => {
    let current = true;
    setResult(null);
    setError("");
    setSaved("");
    callTool<ExportResult>("zotero_export", { itemKeys: wanted ? wanted.split(",") : undefined, collectionKey: wanted ? undefined : collectionKey, format, label, library })
      .then((r) => { if (current) { if (r.ok) setResult(r); else setError(r.message || "The items could not be exported."); } })
      .catch((e) => { if (current) setError(`The items could not be exported. ${message(e)}`); });
    return () => { current = false; };
  }, [wanted, collectionKey, format, label, library]);

  // The host saves the file: a view in a sandboxed frame may not
  const download = async () => {
    if (!result) return;
    let ok = false;
    try {
      await connect();
      const answer = await mcpApp.downloadFile({
        contents: [{ type: "resource", resource: { uri: `file:///${result.filename}`, mimeType: result.mime_type, text: result.content } }],
      });
      ok = !answer.isError;
    } catch {
      ok = false;
    }
    setSaved(ok ? "saved" : "failed");
  };

  const lines = result ? result.content.trim().split("\n") : [];
  return (
    <div className="bib">
      <div className="bib-controls">
        <label htmlFor={selectId} className="section-label" style={{ margin: 0 }}>Format</label>
        <select id={selectId} className="input" value={format} onChange={(e) => onFormat(e.target.value)}>
          {EXPORT_FORMATS.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
        </select>
      </div>

      {error && <div className="error" role="alert" style={{ margin: "10px 0 0" }}>{error}</div>}
      {!result && !error && <div className="loading" role="status"><span className="spinner" aria-hidden="true" /> Preparing the file…</div>}

      {result && (
        <>
          {result.message && <div className="notice" role="status" style={{ margin: "10px 0 0" }}>{result.message}</div>}
          <p className="meta" role="status" style={{ marginTop: 10 }}>
            {result.count === 1 ? "1 item" : `${result.count.toLocaleString("en-US")} items`} · <code>{result.filename}</code>
          </p>
          <pre className="export-text" tabIndex={0} aria-label="The start of the file">
            {lines.slice(0, 40).join("\n")}{lines.length > 40 ? `\n… ${(lines.length - 40).toLocaleString("en-US")} more lines` : ""}
          </pre>
          <div className="button-row" style={{ marginTop: 12 }}>
            <button type="button" className="button" onClick={download}>Download file</button>
            <CopyButton text={result.content} label="all of it" />
          </div>
          {saved === "saved" && <p className="meta" role="status" style={{ marginTop: 8 }}>The file was handed to Claude to save.</p>}
          {saved === "failed" && (
            <div className="notice" role="status" style={{ margin: "10px 0 0" }}>
              The file could not be saved from here. Use “Copy all of it” and paste it into a file named <code>{result.filename}</code>.
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ── One item in the list ─────────────────────────────────────────────────────
function ItemCard({ item, onOpen, picked, canPick, onPick, chosenTags, onTag }: {
  item: SimpleItem;
  onOpen: () => void;
  chosenTags: string[];
  onTag: (tag: string) => void;
  picked: boolean;
  canPick: boolean;
  onPick: (on: boolean) => void;
}) {
  const meta = [creatorsLine(item.creators), item.year, item.publicationTitle].filter(Boolean).join(" · ");
  return (
    <li className={`card item-card${picked ? " is-picked" : ""}`}>
      <label className="pick">
        <input type="checkbox" checked={picked} disabled={!picked && !canPick} onChange={(e) => onPick(e.target.checked)} />
        <span className="visually-hidden">Choose “{item.title || "(untitled)"}” for a bibliography</span>
      </label>
      <div className="type-label">{typeLabel(item.itemType)}</div>
      <button type="button" className="item-title" onClick={onOpen}>{item.title || "(untitled)"}</button>
      {meta && <div className="meta">{meta}</div>}
      {item.abstractNote && (
        <p className="abstract is-clamped">{item.abstractNote.slice(0, 400)}</p>
      )}
      {item.full_text && (
        <div className="meta full-text"><a href={item.full_text.url}>Full text via {item.full_text.via}</a></div>
      )}
      <Tags tags={item.tags} onPick={onTag} chosen={chosenTags} />
    </li>
  );
}

// ── Choosing a collection ────────────────────────────────────────────────────
function CollectionPicker({ collections, exclude, busy, onChoose, onCancel }: {
  collections: Collection[];
  /** Collections not offered, e.g. the ones the item is already in */
  exclude: string[];
  busy: boolean;
  onChoose: (key: string, name: string) => void;
  onCancel: () => void;
}) {
  const [typed, setTyped] = useState("");
  const inputId = useId();
  const offered = useMemo(() => collections.filter((c) => !exclude.includes(c.key)), [collections, exclude]);
  // A short list is shown whole; a long one waits for a few letters
  const shown = typed.trim()
    ? filterCollections(offered, typed, 8)
    : offered.length <= 8
      ? offered.map((c) => ({ key: c.key, name: c.name, within: collectionPath(collections, c.key).slice(0, -1).join(" › "), numItems: c.numItems }))
      : [];
  return (
    <div className="picker">
      <div className="inline-form">
        <label className="visually-hidden" htmlFor={inputId}>Find a collection by name</label>
        <input id={inputId} className="input" type="search" value={typed} autoComplete="off" autoFocus
          onChange={(e) => setTyped(e.target.value)} placeholder={offered.length > 8 ? `Find among ${offered.length.toLocaleString("en-US")} collections` : "Type part of a collection’s name"} />
        <button type="button" className="button is-plain" onClick={onCancel}>Cancel</button>
      </div>
      {typed.trim() && shown.length === 0 && <p className="meta" style={{ marginTop: 8 }}>No collection has that name.</p>}
      {shown.length > 0 && (
        <ul className="picker-list">
          {shown.map((m) => (
            <li key={m.key}>
              <button type="button" className="picker-item" disabled={busy} onClick={() => onChoose(m.key, m.name)}>
                <span>{m.name}</span>
                {m.within && <span className="tree-within">{m.within}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Editing an item's details ────────────────────────────────────────────────
function EditItemForm({ detail, library, onSaved, onCancel }: {
  detail: ItemDetail;
  library: string;
  onSaved: (result: UpdateResult) => Promise<void>;
  onCancel: () => void;
}) {
  const raw = detail.raw ?? {};
  const fields = EDIT_FIELDS.filter((f) => f.field in raw);
  const hasCreators = Array.isArray(raw.creators);
  const creatorsBefore = hasCreators ? creatorsToText(raw.creators as Creator[]) : "";
  const [form, setForm] = useState<Record<string, string>>(() => Object.fromEntries(fields.map((f) => [f.field, typeof raw[f.field] === "string" ? (raw[f.field] as string) : ""])));
  const [creators, setCreators] = useState(creatorsBefore);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const changes = changedFields(raw, form);
  const creatorsChanged = hasCreators && creatorsToText(textToCreators(creators)) !== creatorsBefore;
  const count = Object.keys(changes).length + (creatorsChanged ? 1 : 0);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (count === 0) return;
    setBusy(true);
    setError("");
    try {
      const r = await callTool<UpdateResult>("zotero_update_item", {
        itemKey: detail.item.key,
        fields: Object.keys(changes).length > 0 ? changes : undefined,
        creators: creatorsChanged ? textToCreators(creators) : undefined,
        version: detail.item.version,
        library,
      });
      if (r.ok) { await onSaved(r); return; }
      setError(r.message);
    } catch (e) {
      setError(`The changes were not saved. ${message(e)}`);
    }
    setBusy(false);
  };

  return (
    <form className="edit-form" onSubmit={save}>
      {fields.filter((f) => f.field === "title").map((f) => (
        <Field key={f.field} label={f.label}>
          {(id) => <input id={id} className="input" value={form[f.field]} onChange={(e) => setForm({ ...form, [f.field]: e.target.value })} />}
        </Field>
      ))}
      {hasCreators && (
        <Field label="Authors and other creators" hint="One per line, as “Last, First”. A line without a comma is kept whole, for an organisation. Put the role after anyone who is not an author: “Smith, Jo (editor)”.">
          {(id) => <textarea id={id} className="input" value={creators} onChange={(e) => setCreators(e.target.value)} rows={Math.min(8, Math.max(3, creators.split("\n").length + 1))} />}
        </Field>
      )}
      <div className="field-grid">
        {fields.filter((f) => f.field !== "title" && !f.long).map((f) => (
          <Field key={f.field} label={f.label} hint={f.hint}>
            {(id) => <input id={id} className="input" value={form[f.field]} onChange={(e) => setForm({ ...form, [f.field]: e.target.value })} />}
          </Field>
        ))}
      </div>
      {fields.filter((f) => f.long).map((f) => (
        <Field key={f.field} label={f.label} hint={f.hint}>
          {(id) => <textarea id={id} className="input" value={form[f.field]} onChange={(e) => setForm({ ...form, [f.field]: e.target.value })} rows={f.field === "abstractNote" ? 6 : 3} />}
        </Field>
      ))}
      {error && <div className="error" role="alert">{error}</div>}
      <div className="button-row">
        <button type="submit" className="button" disabled={busy || count === 0}>
          {busy ? "Saving…" : count === 0 ? "No changes yet" : count === 1 ? "Save 1 change" : `Save ${count} changes`}
        </button>
        <button type="button" className="button is-plain" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
      <p className="meta" style={{ marginTop: 8 }}>Saving replaces these details in your Zotero library. If the item was changed somewhere else in the meantime, nothing is saved.</p>
    </form>
  );
}

// ── A switch for what may be changed in a library ────────────────────────────
// Its state is said in words as well as shown, so it does not rest on colour.
function Switch({ label, on, busy, onChange }: { label: string; on: boolean; busy: boolean; onChange: (on: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} className={`switch${on ? " is-on" : ""}`} disabled={busy} onClick={() => onChange(!on)}>
      <span className="switch-track" aria-hidden="true"><span className="switch-thumb" /></span>
      <span className="switch-label">{label}</span>
      <span className="switch-state">{on ? "On" : "Off"}</span>
    </button>
  );
}

// ── One item in full ─────────────────────────────────────────────────────────
function ItemDetailView({ detail, library, canAdd, canChange, collections, style, onStyle, format, onFormat, onBack, onTagsUpdated, onNoteAdded, onTag, onReload, onMoved }: {
  detail: ItemDetail;
  /** False where additions are switched off: the item is shown without the controls that add to it */
  canAdd: boolean;
  /** False where changes and removals are switched off: the item is shown without the controls that edit it or take things away */
  canChange: boolean;
  collections: Collection[];
  onTag: (tag: string) => void;
  /** Reads the item again after a change */
  onReload: () => Promise<void>;
  /** The item's collections changed, so the list and the counts are out of date */
  onMoved: () => void;
  library: string;
  style: string;
  onStyle: (style: string) => void;
  format: string;
  onFormat: (format: string) => void;
  onBack: () => void;
  onTagsUpdated: (tags: string[]) => void;
  onNoteAdded: () => Promise<void>;
}) {
  const [newTag, setNewTag] = useState("");
  const [tagBusy, setTagBusy] = useState(false);
  const [note, setNote] = useState("");
  const [noteBusy, setNoteBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [citing, setCiting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [editing, setEditing] = useState(false);
  const [removingTags, setRemovingTags] = useState(false);
  const [adding, setAdding] = useState(false);
  const [moveBusy, setMoveBusy] = useState(false);
  const it = detail.item;
  const doi = bareDoi(it.doi);
  const nameOf = (key: string): string => collectionPath(collections, key).join(" › ") || key;

  const removeTag = async (tag: string) => {
    setTagBusy(true);
    setStatus(null);
    try {
      const r = await callTool<{ removed: string[]; allTags: string[] }>("zotero_remove_tags", { itemKey: it.key, tags: [tag], library });
      onTagsUpdated(r.allTags);
      if (r.allTags.length === 0) setRemovingTags(false);
      setStatus({ ok: true, text: `Removed the tag “${tag}”.` });
    } catch (e) {
      setStatus({ ok: false, text: `The tag was not removed. ${message(e)}` });
    }
    setTagBusy(false);
  };

  const move = async (change: { addTo?: string[]; removeFrom?: string[] }, done: string) => {
    setMoveBusy(true);
    setStatus(null);
    try {
      const r = await callTool<MoveResult>("zotero_move_items", { itemKeys: [it.key], ...change, library });
      if (r.ok) {
        setAdding(false);
        await onReload();
        onMoved();
        setStatus({ ok: true, text: r.moved.length > 0 ? done : "The item was already there." });
      } else {
        setStatus({ ok: false, text: r.failed[0]?.message ?? r.message });
      }
    } catch (e) {
      setStatus({ ok: false, text: `The collections were not changed. ${message(e)}` });
    }
    setMoveBusy(false);
  };

  const addTag = async (event: FormEvent) => {
    event.preventDefault();
    const tags = parseTags(newTag);
    if (tags.length === 0) return;
    setTagBusy(true);
    setStatus(null);
    try {
      const r = await callTool<{ added: string[]; allTags: string[] }>("zotero_add_tags", { itemKey: it.key, tags, library });
      onTagsUpdated(r.allTags);
      setNewTag("");
      setStatus({ ok: true, text: r.added.length > 0 ? `Added: ${r.added.join(", ")}` : "The item already has that tag." });
    } catch (e) {
      setStatus({ ok: false, text: `The tag was not added. ${message(e)}` });
    }
    setTagBusy(false);
  };

  const addNote = async (event: FormEvent) => {
    event.preventDefault();
    const html = noteToHtml(note);
    if (!html) return;
    setNoteBusy(true);
    setStatus(null);
    try {
      await callTool("zotero_add_note", { parentItemKey: it.key, note: html, library });
      setNote("");
      setStatus({ ok: true, text: "Note added." });
      await onNoteAdded();
    } catch (e) {
      setStatus({ ok: false, text: `The note was not added. ${message(e)}` });
    }
    setNoteBusy(false);
  };

  return (
    <article>
      <button type="button" className="button is-plain back" onClick={onBack}>← Back to the list</button>
      <div className="card">
        <div className="type-label">{typeLabel(it.itemType)}</div>
        <h2 className="detail-title">{it.title || "(untitled)"}</h2>
        <div className="meta">
          {[it.creators.join(", "), it.year, it.publicationTitle].filter(Boolean).join(" · ")}
        </div>

        {editing && canChange ? (
          <EditItemForm
            detail={detail}
            library={library}
            onCancel={() => setEditing(false)}
            onSaved={async (r) => {
              await onReload();
              setEditing(false);
              setStatus({ ok: true, text: `Saved. ${r.message}` });
            }}
          />
        ) : detail.raw && (
          <div className="button-row" style={{ marginTop: 10 }}>
            {canChange && <button type="button" className="button is-quiet" onClick={() => { setEditing(true); setStatus(null); }}>Edit details</button>}
            <InZotero tool="zotero_select" args={{ itemKey: it.key, library }} label="Show in Zotero" />
          </div>
        )}

        <dl className="facts">
          {doi && (
            <>
              <dt>DOI</dt>
              <dd><a href={`https://doi.org/${doi}`}>{doi}</a> <CopyButton text={doi} /></dd>
            </>
          )}
          {it.url && (
            <>
              <dt>Link</dt>
              <dd>{isWebUrl(it.url) ? <a href={it.url}>{trimUrl(it.url)}</a> : it.url}</dd>
            </>
          )}
          {it.full_text && (
            <>
              <dt>Full text</dt>
              <dd><a href={it.full_text.url}>Look for it through {it.full_text.via}</a></dd>
            </>
          )}
          <dt>Item key</dt>
          <dd><code>{it.key}</code> <CopyButton text={it.key} /></dd>
        </dl>

        {it.abstractNote && (
          <section className="detail-section">
            <h3 className="section-label">Abstract</h3>
            <p className="detail-text">{it.abstractNote}</p>
          </section>
        )}

        <section className="detail-section">
          <h3 className="section-label">Cite</h3>
          {citing
            ? <Bibliography library={library} itemKeys={[it.key]} style={style} onStyle={onStyle} single />
            : <button type="button" className="button is-quiet" onClick={() => setCiting(true)}>Show citation</button>}
        </section>

        <section className="detail-section">
          <h3 className="section-label">Export</h3>
          {exporting
            ? <ExportPanel library={library} itemKeys={[it.key]} label={it.title} format={format} onFormat={onFormat} />
            : <button type="button" className="button is-quiet" onClick={() => setExporting(true)}>Export this item</button>}
        </section>

        <section className="detail-section">
          <h3 className="section-label">Tags</h3>
          {it.tags.length === 0 ? <p className="meta">{canAdd ? "No tags yet." : "No tags."}</p> : removingTags && canChange ? (
            <div className="tags">
              {it.tags.map((t) => (
                <button key={t} type="button" className="tag is-button is-removable" disabled={tagBusy} onClick={() => removeTag(t)} aria-label={`Remove the tag ${t}`}>
                  {t} <span aria-hidden="true">×</span>
                </button>
              ))}
            </div>
          ) : <Tags tags={it.tags} onPick={onTag} />}
          {canChange && it.tags.length > 0 && (
            <button type="button" className="link-button" style={{ marginTop: 6 }} onClick={() => setRemovingTags(!removingTags)}>
              {removingTags ? "Done removing tags" : "Remove tags"}
            </button>
          )}
          {canAdd && (
            <form className="inline-form" onSubmit={addTag} style={{ marginTop: 8 }}>
              <label className="visually-hidden" htmlFor="new-tag">Add tags, separated by commas</label>
              <input id="new-tag" className="input" value={newTag} onChange={(e) => setNewTag(e.target.value)}
                placeholder="Add tags, separated by commas" autoComplete="off" />
              <button type="submit" className="button" disabled={tagBusy || !newTag.trim()}>
                {tagBusy ? "Adding…" : "Add"}
              </button>
            </form>
          )}
        </section>

        <section className="detail-section">
          <h3 className="section-label">Collections</h3>
          {it.collections.length === 0 ? <p className="meta">Not in any collection.</p> : (
            <ul className="plain-list collection-list">
              {it.collections.map((key) => (
                <li key={key}>
                  <span>{nameOf(key)}</span>{" "}
                  {canChange && (
                    <button type="button" className="link-button" disabled={moveBusy}
                      onClick={() => move({ removeFrom: [key] }, `Taken out of “${nameOf(key)}”. The item is still in your library.`)}
                      aria-label={`Take this item out of the collection ${nameOf(key)}`}>
                      Take out
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {adding && canAdd ? (
            <CollectionPicker collections={collections} exclude={it.collections} busy={moveBusy} onCancel={() => setAdding(false)}
              onChoose={(key, name) => move({ addTo: [key] }, `Added to “${name}”.`)} />
          ) : canAdd && (
            <button type="button" className="button is-quiet" style={{ marginTop: 8 }} onClick={() => { setAdding(true); setStatus(null); }}>Add to a collection</button>
          )}
        </section>

        <section className="detail-section">
          <h3 className="section-label">Notes ({detail.notes.length})</h3>
          {detail.notes.map((n) => <div key={n.key} className="note">{n.text || n.snippet}</div>)}
          {!canAdd && detail.notes.length === 0 && <p className="meta">No notes.</p>}
          {canAdd && (
            <form onSubmit={addNote}>
              <label className="visually-hidden" htmlFor="new-note">Add a note</label>
              <textarea id="new-note" className="input" value={note} onChange={(e) => setNote(e.target.value)}
                placeholder="Add a note" rows={3} />
              <div className="button-row">
                <button type="submit" className="button" disabled={noteBusy || !note.trim()}>
                  {noteBusy ? "Saving…" : "Add note"}
                </button>
              </div>
            </form>
          )}
        </section>

        {detail.attachments.length > 0 && (
          <section className="detail-section">
            <h3 className="section-label">Attachments ({detail.attachments.length})</h3>
            <ul className="plain-list">
              {detail.attachments.map((a) => (
                <li key={a.key}>
                  {a.url && isWebUrl(a.url) ? <a href={a.url}>{a.title}</a> : a.title}{" "}
                  <span className="meta">key <code>{a.key}</code></span>{" "}
                  {a.opens && <InZotero tool="zotero_open" args={{ itemKey: a.key, library }} label="Open in Zotero" quiet />}
                  {(a.annotations ?? 0) > 0 && <Annotations attachmentKey={a.key} count={a.annotations ?? 0} library={library} />}
                </li>
              ))}
            </ul>
          </section>
        )}

        {status && <div className={status.ok ? "success" : "error"} role={status.ok ? "status" : "alert"}>{status.text}</div>}
      </div>
    </article>
  );
}

// ── The highlights and comments made on a file ───────────────────────────────

/** What kind of mark an annotation is, as a reader would call it */
const ANNOTATION_KINDS: Record<string, string> = { highlight: "Highlight", underline: "Underline", note: "Comment", text: "Text", image: "Image", ink: "Drawing" };

function Annotations({ attachmentKey, count, library }: { attachmentKey: string; count: number; library: string }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<Annotation[] | null>(null);
  const [error, setError] = useState("");
  const label = count === 1 ? "1 annotation" : `${count} annotations`;

  const toggle = async () => {
    if (open) { setOpen(false); return; }
    setOpen(true);
    if (list) return;
    setError("");
    try {
      const r = await callTool<{ annotations: Annotation[] }>("zotero_get_notes", { itemKeys: [attachmentKey], library });
      setList(r.annotations);
    } catch (e) {
      setError(`The annotations could not be read. ${message(e)}`);
    }
  };

  return (
    <div className="annotations">
      <button type="button" className="button is-quiet" aria-expanded={open} onClick={toggle}>{open ? `Hide ${label}` : `Show ${label}`}</button>
      {open && error && <div className="error" role="alert">{error}</div>}
      {open && !error && !list && <div className="meta" role="status">Reading the annotations…</div>}
      {open && list && list.length === 0 && <div className="meta">This file has no annotations now.</div>}
      {open && list && list.length > 0 && (
        <ul className="plain-list">
          {list.map((a) => (
            <li key={a.key} className="annotation" style={a.annotationColor ? { borderLeftColor: a.annotationColor } : undefined}>
              <div className="meta">
                {[ANNOTATION_KINDS[a.annotationType] ?? a.annotationType, a.colorName, a.pageLabel ? `page ${a.pageLabel}` : a.page ? `page ${a.page}` : ""].filter(Boolean).join(" · ")}
              </div>
              {a.annotationText && <div className="annotation-text">“{a.annotationText}”</div>}
              {a.annotationComment && <div className="annotation-comment">{a.annotationComment}</div>}
              {!a.annotationText && !a.annotationComment && <div className="meta">No text: open the file in Zotero to see it.</div>}
              <div className="annotation-open"><InZotero tool="zotero_open" args={{ itemKey: attachmentKey, annotationKey: a.key, library }} label="Open here in Zotero" quiet /></div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Adding an item from its DOI, ISBN or PubMed ID ───────────────────────────
interface IdentifierResult {
  ok: boolean;
  status: "preview" | "created" | "duplicate" | "not_found" | "invalid";
  message: string;
  source?: string;
  item?: SimpleItem;
  existing?: SimpleItem[];
  left_out?: string[];
}

/** Like callTool, but a "not found" or "not an identifier" answer is returned to be shown, not thrown. */
async function callIdentifierTool(args: Record<string, unknown>): Promise<IdentifierResult> {
  await connect();
  const result = await mcpApp.callServerTool({ name: "zotero_add_by_identifier", arguments: args });
  const block = result.content?.find((c: { type: string }) => c.type === "text") as { text: string } | undefined;
  if (!block) throw new Error("The server returned nothing to show.");
  let parsed: IdentifierResult & { error?: string };
  try {
    parsed = JSON.parse(block.text);
  } catch {
    throw new Error(block.text.slice(0, 300));
  }
  if (parsed.error) throw new Error(parsed.error);
  return parsed;
}

function AddByIdentifier({ collectionKey, collectionName, library, onCreated, onOpenExisting }: {
  collectionKey: string | null;
  collectionName: string;
  library: string;
  onCreated: (item: SimpleItem) => void;
  onOpenExisting: (key: string) => void;
}) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState<"" | "looking" | "saving">("");
  const [found, setFound] = useState<IdentifierResult | null>(null);
  const [error, setError] = useState("");

  const run = async (save: boolean, allowDuplicate = false) => {
    if (!typed.trim()) return;
    setBusy(save ? "saving" : "looking");
    setError("");
    try {
      const r = await callIdentifierTool({
        identifier: typed.trim(),
        preview: !save,
        allowDuplicate,
        collections: collectionKey ? [collectionKey] : undefined,
        library,
      });
      if (r.status === "created" && r.item) {
        onCreated(r.item);
        return;
      }
      if (r.status === "invalid" || r.status === "not_found") {
        setFound(null);
        setError(r.message);
      } else {
        setFound(r);
      }
    } catch (e) {
      setError(`${save ? "The item was not saved." : "The lookup did not work."} ${message(e)}`);
    }
    setBusy("");
  };

  const item = found?.item;
  const existing = found?.existing ?? [];
  const where = collectionKey ? `the collection “${collectionName}”` : "the library";
  return (
    <div className="card">
      <h2 className="detail-title">Add by DOI, ISBN or PubMed ID</h2>
      <p className="meta" style={{ marginBottom: 10 }}>The details are filled in for you.</p>
      <form className="inline-form" onSubmit={(e) => { e.preventDefault(); void run(false); }}>
        <label className="visually-hidden" htmlFor="identifier">DOI, ISBN or PubMed ID</label>
        <input id="identifier" className="input" value={typed} autoComplete="off" spellCheck={false}
          onChange={(e) => { setTyped(e.target.value); setFound(null); setError(""); }}
          placeholder="For example 10.1038/nature12373, 9780262033848 or PMID 23903748" />
        <button type="submit" className="button" disabled={busy !== "" || !typed.trim()}>
          {busy === "looking" ? "Looking up…" : "Look up"}
        </button>
      </form>

      {error && <div className="error" role="alert" style={{ marginTop: 12, marginBottom: 0 }}>{error}</div>}

      {item && (
        <div className="found" role="status">
          <div className="type-label">{typeLabel(item.itemType)}{found?.source ? ` · found in ${found.source}` : ""}</div>
          <div className="found-title">{item.title || "(untitled)"}</div>
          <div className="meta">
            {[creatorsLine(item.creators), item.year, item.publicationTitle].filter(Boolean).join(" · ")}
          </div>
          {item.abstractNote && <p className="abstract is-clamped">{item.abstractNote.slice(0, 400)}</p>}

          {existing.length > 0 && (
            <div className="notice" style={{ margin: "10px 0 0" }}>
              This work is already in your library.{" "}
              <button type="button" className="link-button" onClick={() => onOpenExisting(existing[0].key)}>Open it</button>
            </div>
          )}

          <div className="button-row" style={{ marginTop: 12 }}>
            {existing.length === 0 ? (
              <button type="button" className="button" disabled={busy !== ""} onClick={() => run(true)}>
                {busy === "saving" ? "Saving…" : `Save to ${where}`}
              </button>
            ) : (
              <button type="button" className="button is-quiet" disabled={busy !== ""} onClick={() => run(true, true)}>
                {busy === "saving" ? "Saving…" : "Add a second copy anyway"}
              </button>
            )}
            <button type="button" className="button is-plain" disabled={busy !== ""}
              onClick={() => { setFound(null); setTyped(""); }}>
              Clear
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Adding an item by hand ───────────────────────────────────────────────────
const ITEM_TYPES = [
  "journalArticle", "book", "bookSection", "conferencePaper", "preprint", "thesis", "report",
  "webpage", "blogPost", "magazineArticle", "newspaperArticle",
];

function AddItemForm({ collectionKey, collectionName, library, onCreated, onCancel }: {
  collectionKey: string | null;
  collectionName: string;
  library: string;
  onCreated: (item: SimpleItem) => void;
  onCancel: () => void;
}) {
  const [itemType, setItemType] = useState("journalArticle");
  const [title, setTitle] = useState("");
  const [authors, setAuthors] = useState("");
  const [date, setDate] = useState("");
  const [publication, setPublication] = useState("");
  const [doi, setDoi] = useState("");
  const [url, setUrl] = useState("");
  const [abstractNote, setAbstractNote] = useState("");
  const [tags, setTags] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) {
      setError("Enter a title.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const isSection = itemType === "bookSection";
      const r = await callTool<{ ok: boolean; item?: SimpleItem; error?: string }>("zotero_create_item", {
        itemType,
        title: title.trim(),
        creators: parseCreators(authors),
        date: date.trim() || undefined,
        // A book section keeps the book's title in its own field
        publicationTitle: !isSection && publication.trim() ? publication.trim() : undefined,
        bookTitle: isSection && publication.trim() ? publication.trim() : undefined,
        DOI: bareDoi(doi) || undefined,
        url: url.trim() || undefined,
        abstractNote: abstractNote.trim() || undefined,
        tags: parseTags(tags),
        collections: collectionKey ? [collectionKey] : undefined,
        library,
      });
      if (!r.ok || !r.item) throw new Error(r.error ?? "Zotero did not accept the item.");
      onCreated(r.item);
    } catch (e) {
      setError(`The item was not saved. ${message(e)}`);
      setBusy(false);
    }
  };

  return (
    <form className="card" onSubmit={submit} aria-labelledby="add-heading">
      <h2 id="add-heading" className="detail-title">Or enter the details by hand</h2>
      <p className="meta" style={{ marginBottom: 12 }}>
        It will be saved to {collectionKey ? `the collection “${collectionName}”` : "the library, outside any collection"}.
      </p>

      <Field label="Item type">
        {(id) => (
          <select id={id} className="input" value={itemType} onChange={(e) => setItemType(e.target.value)}>
            {ITEM_TYPES.map((t) => <option key={t} value={t}>{typeLabel(t)}</option>)}
          </select>
        )}
      </Field>
      <Field label="Title (required)">
        {(id) => <input id={id} className="input" value={title} onChange={(e) => setTitle(e.target.value)} required />}
      </Field>
      <Field label="Authors" hint="One per line, as “Last, First” or “First Last”.">
        {(id) => <textarea id={id} className="input" value={authors} onChange={(e) => setAuthors(e.target.value)} rows={3} />}
      </Field>
      <div className="field-grid">
        <Field label="Date" hint="For example 2024 or 2024-03-15.">
          {(id) => <input id={id} className="input" value={date} onChange={(e) => setDate(e.target.value)} />}
        </Field>
        <Field label={itemType === "bookSection" ? "Book title" : "Publication"}>
          {(id) => <input id={id} className="input" value={publication} onChange={(e) => setPublication(e.target.value)} />}
        </Field>
        <Field label="DOI">
          {(id) => <input id={id} className="input" value={doi} onChange={(e) => setDoi(e.target.value)} />}
        </Field>
        <Field label="Web address">
          {(id) => <input id={id} className="input" type="url" value={url} onChange={(e) => setUrl(e.target.value)} />}
        </Field>
      </div>
      <Field label="Abstract">
        {(id) => <textarea id={id} className="input" value={abstractNote} onChange={(e) => setAbstractNote(e.target.value)} rows={4} />}
      </Field>
      <Field label="Tags" hint="Separate tags with commas.">
        {(id) => <input id={id} className="input" value={tags} onChange={(e) => setTags(e.target.value)} />}
      </Field>

      {error && <div className="error" role="alert">{error}</div>}

      <div className="button-row">
        <button type="submit" className="button" disabled={busy || !title.trim()}>{busy ? "Saving…" : "Save item"}</button>
        <button type="button" className="button is-plain" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}

// ── The app ──────────────────────────────────────────────────────────────────
function ZoteroApp() {
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [libraryId, setLibraryId] = useState(""); // "user" or a group ID
  const [collections, setCollections] = useState<Collection[]>([]);
  const [selectedCol, setSelectedCol] = useState<string | null>(null);
  const [typed, setTyped] = useState(""); // what is in the search box
  const [query, setQuery] = useState(""); // the search the list is showing
  const [items, setItems] = useState<SimpleItem[]>([]);
  const [total, setTotal] = useState(0);
  const [start, setStart] = useState(0);
  const [ready, setReady] = useState(false); // the first list has arrived
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [blockedLink, setBlockedLink] = useState("");
  const [detail, setDetail] = useState<ItemDetail | null>(null);
  const [adding, setAdding] = useState(false);
  const [sidebarShut, setSidebarShut] = useState(true); // only matters on a narrow view
  const [openBranches, setOpenBranches] = useState<Set<string>>(new Set());
  const [colFilter, setColFilter] = useState("");
  const [style, setStyle] = useState("apa");
  const [picked, setPicked] = useState<Map<string, string>>(new Map()); // item key → title, kept across pages and searches
  const [format, setFormat] = useState("ris");
  const [filters, setFilters] = useState<ListFilters>(NO_FILTERS);
  const filtersNow = useRef<ListFilters>(NO_FILTERS); // the filters a search uses, without waiting for a redraw
  const [tagsOpen, setTagsOpen] = useState(false);
  const [citing, setCiting] = useState<"" | "picked" | "collection">("");
  const [panel, setPanel] = useState<"cite" | "export">("cite");
  const [moving, setMoving] = useState<"" | "add" | "remove">(""); // moving the ticked items
  const [moveBusy, setMoveBusy] = useState(false);
  const [switching, setSwitching] = useState(false);
  const started = useRef(false);
  const latest = useRef(0); // the newest list request, so an older reply cannot overwrite it

  const loadCollections = async (lib: string) => {
    try {
      const r = await callTool<{ collections: Collection[] }>("zotero_list_collections", { library: lib });
      setCollections(r.collections);
    } catch (e) {
      setError(`The collections could not be loaded. ${message(e)}`);
    }
  };

  const runSearch = async (lib: string, startOffset: number, colKey: string | null, q: string, using: ListFilters = filtersNow.current) => {
    const request = ++latest.current;
    setLoading(true);
    setError("");
    try {
      const r = await callTool<SearchResult>("zotero_search", {
        query: q || undefined,
        collectionKey: colKey || undefined,
        ...searchArgs(using),
        limit: PAGE_SIZE,
        start: startOffset,
        library: lib,
      });
      if (request !== latest.current) return;
      setItems(r.items);
      setTotal(r.totalResults);
      setStart(startOffset);
      setQuery(q);
    } catch (e) {
      if (request !== latest.current) return;
      setError(`The items could not be loaded. ${message(e)}`);
    }
    setLoading(false);
    setReady(true);
  };

  // Start: find the libraries, then open the first
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    (async () => {
      try {
        const { libraries: libs, defaultLibrary } = await callTool<{ libraries: Library[]; defaultLibrary?: string }>("zotero_list_libraries", {});
        setLibraries(libs);
        if (libs.length === 0) {
          setError("No Zotero library is set up. Set ZOTERO_USER_ID, or ZOTERO_GROUP_IDS, where the server is configured.");
          setReady(true);
          return;
        }
        const preferred = libs.find((l) => idOf(l) === defaultLibrary) ?? libs.find((l) => l.type === "user") ?? libs[0];
        setLibraryId(idOf(preferred));
      } catch (e) {
        setError(`Could not reach the Zotero server. ${message(e)}`);
        setReady(true);
      }
    })();
  }, []);

  // A change of library starts again from its top
  useEffect(() => {
    if (!libraryId) return;
    setSelectedCol(null);
    setDetail(null);
    setAdding(false);
    setTyped("");
    setCollections([]);
    setOpenBranches(new Set());
    setColFilter("");
    setNotice("");
    // Tags belong to a library, so none carries over; the order and the type do
    filtersNow.current = { ...filtersNow.current, tags: [] };
    setFilters(filtersNow.current);
    void loadCollections(libraryId);
    void runSearch(libraryId, 0, null, "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [libraryId]);

  const tree = useMemo(() => buildTree(collections), [collections]);
  const path = useMemo(() => collectionPath(collections, selectedCol), [collections, selectedCol]);
  const collectionName = path[path.length - 1] ?? "All items";
  const matches = useMemo(() => filterCollections(collections, colFilter), [collections, colFilter]);

  const toggleBranch = (key: string) => {
    setOpenBranches((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectCollection = (key: string | null) => {
    setSelectedCol(key);
    // The branches above the chosen collection are opened, so it can be seen in the tree
    setOpenBranches((prev) => new Set([...prev, ...ancestorKeys(collections, key)]));
    setColFilter("");
    setDetail(null);
    setAdding(false);
    setCiting("");
    setNotice("");
    setSidebarShut(true);
    // A tag chosen in one collection may not exist in the next
    filtersNow.current = { ...filtersNow.current, tags: [] };
    setFilters(filtersNow.current);
    void runSearch(libraryId, 0, key, query);
  };

  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    setDetail(null);
    setAdding(false);
    setCiting("");
    setNotice("");
    void runSearch(libraryId, 0, selectedCol, typed.trim());
  };

  const clearSearch = () => {
    setTyped("");
    void runSearch(libraryId, 0, selectedCol, "");
  };

  const loadItem = async (key: string) => {
    setLoading(true);
    setError("");
    try {
      setDetail(await callTool<ItemDetail>("zotero_get_item", { itemKey: key, withChildren: true, library: libraryId }));
      window.scrollTo({ top: 0 });
    } catch (e) {
      setError(`The item could not be opened. ${message(e)}`);
    }
    setLoading(false);
  };

  // Links are opened by the host: a view in a sandboxed frame may not open them itself.
  // If the host refuses, the address is shown so it can still be copied.
  const openLink = async (event: MouseEvent) => {
    const anchor = (event.target as Element | null)?.closest?.("a[href]");
    const url = anchor?.getAttribute("href") ?? "";
    if (!anchor || !isWebUrl(url)) return;
    event.preventDefault();
    try {
      const result = await mcpApp.openLink({ url });
      setBlockedLink(result.isError ? url : "");
    } catch {
      setBlockedLink(url);
    }
  };

  const applyFilters = (next: ListFilters) => {
    filtersNow.current = next;
    setFilters(next);
    setDetail(null);
    setAdding(false);
    setCiting("");
    setNotice("");
    void runSearch(libraryId, 0, selectedCol, query, next);
  };
  const toggleFilterTag = (tag: string) => applyFilters({ ...filtersNow.current, tags: toggleTag(filtersNow.current.tags, tag) });

  // Adds the ticked items to a collection, or takes them out of the one being shown
  const movePicked = async (change: { addTo?: string[]; removeFrom?: string[] }, name: string) => {
    setMoveBusy(true);
    setError("");
    setNotice("");
    try {
      const r = await callTool<MoveResult>("zotero_move_items", { itemKeys: [...picked.keys()], ...change, library: libraryId });
      const n = r.moved.length;
      const items = n === 1 ? "1 item" : `${n} items`;
      const rest = [
        r.unchanged.length > 0 ? `${r.unchanged.length} already ${change.addTo ? "there" : "out of it"}` : "",
        r.failed.length > 0 ? `${r.failed.length} could not be changed: ${r.failed[0].message}` : "",
      ].filter(Boolean).join("; ");
      const said = change.addTo ? `Added ${items} to “${name}”.` : `Took ${items} out of “${name}”. They are still in your library.`;
      if (r.failed.length > 0 || (!r.ok && n === 0)) setError(n > 0 ? `${said} ${rest}.` : rest ? `${rest}.` : r.message);
      else setNotice(rest ? `${said} ${rest}.` : said);
      setMoving("");
      if (change.removeFrom && n > 0) setPicked(new Map());
      void loadCollections(libraryId);
      void runSearch(libraryId, change.removeFrom ? 0 : start, selectedCol, query);
    } catch (e) {
      setError(`The items were not moved. ${message(e)}`);
    }
    setMoveBusy(false);
  };

  const pick = (item: SimpleItem, on: boolean) => {
    setPicked((prev) => {
      const next = new Map(prev);
      if (on) next.set(item.key, item.title);
      else next.delete(item.key);
      return next;
    });
  };

  // What may be done in this library now. Controls that would be refused are not offered:
  // none in a library the server's settings leave out, and otherwise as the two switches stand.
  const current = libraries.find((l) => idOf(l) === libraryId);
  const withinLimits = current?.withinLimits !== false;
  const canAdd = withinLimits && current?.additions !== false;
  const canChange = withinLimits && current?.changes !== false;
  const view = detail ? "detail" : adding && canAdd ? "add" : citing ? "cite" : "list";

  // The user's own choice, kept by the server until it starts again. Only this view can make it.
  const setSwitch = async (which: "additions" | "changes", on: boolean) => {
    setSwitching(true);
    setError("");
    try {
      const r = await callTool<{ ok: boolean; message: string; additions?: boolean; changes?: boolean }>("zotero_allow", { [which]: on, library: libraryId });
      if (r.ok) setLibraries((prev) => prev.map((l) => (idOf(l) === libraryId ? { ...l, additions: r.additions, changes: r.changes } : l)));
      else setError(r.message);
    } catch (e) {
      setError(`The switch was not changed. ${message(e)}`);
    }
    setSwitching(false);
  };
  const shown = rangeText(start, items.length, total);

  return (
    <div className="app" onClick={openLink}>
      <header className="app-head">
        <span className="app-mark">Zotero library</span>
        {libraries.length > 1 && (
          <>
            <label className="visually-hidden" htmlFor="library">Library</label>
            <select id="library" className="input" value={libraryId} onChange={(e) => setLibraryId(e.target.value)}>
              {libraries.map((l) => (
                <option key={`${l.type}-${l.id}`} value={idOf(l)}>{l.label}{l.withinLimits === false ? " (read only)" : ""}</option>
              ))}
            </select>
          </>
        )}
        {!withinLimits && <span className="read-only-mark">Read only</span>}
        <span className="brand-note">Unofficial app · your data from Zotero</span>
      </header>

      {libraryId && withinLimits && (
        <div className="switch-bar" role="group" aria-label="What may be changed in this library">
          <span className="switch-bar-label">In this library</span>
          <Switch label="Additions" on={canAdd} busy={switching} onChange={(on) => void setSwitch("additions", on)} />
          <Switch label="Changes and removals" on={canChange} busy={switching} onChange={(on) => void setSwitch("changes", on)} />
          <span className="switch-bar-note">For Claude and for this view. Your choice lasts until the server starts again.</span>
        </div>
      )}

      <div className="layout">
        <nav className={`sidebar${sidebarShut ? " is-shut" : ""}`} aria-label="Collections">
          <button type="button" className="sidebar-toggle" aria-expanded={!sidebarShut} onClick={() => setSidebarShut(!sidebarShut)}>
            <span>Collection: <strong>{collectionName}</strong></span>
            <span aria-hidden="true">{sidebarShut ? "Change" : "Close"}</span>
          </button>
          <div className="sidebar-body">
            <h2 className="section-label">Collections</h2>
            {collections.length > 12 && (
              <div className="tree-filter">
                <label className="visually-hidden" htmlFor="col-filter">Find a collection</label>
                <input id="col-filter" className="input" type="search" value={colFilter} autoComplete="off"
                  onChange={(e) => setColFilter(e.target.value)} placeholder={`Find among ${collections.length.toLocaleString("en-US")}`} />
              </div>
            )}
            {colFilter.trim() ? (
              matches.length === 0 ? <p className="meta tree-empty">No collection has that name.</p> : (
                <ul className="tree">
                  {matches.map((m) => (
                    <li key={m.key}>
                      <button type="button" className={`tree-item${selectedCol === m.key ? " is-current" : ""}`}
                        aria-current={selectedCol === m.key ? "true" : undefined} onClick={() => selectCollection(m.key)}>
                        <span className="tree-name">
                          {m.name}
                          {m.within && <span className="tree-within">{m.within}</span>}
                        </span>
                        <span className="tree-count" aria-label={`${m.numItems} items`}>{m.numItems.toLocaleString("en-US")}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )
            ) : (
              <>
                <div className="tree-row">
                  <span className="tree-toggle" aria-hidden="true" />
                  <button
                    type="button"
                    className={`tree-item${selectedCol === null ? " is-current" : ""}`}
                    aria-current={selectedCol === null ? "true" : undefined}
                    onClick={() => selectCollection(null)}
                  >
                    <span className="tree-name">All items</span>
                  </button>
                </div>
                <CollectionTree nodes={tree} selected={selectedCol} open={openBranches} onToggle={toggleBranch} onSelect={selectCollection} />
              </>
            )}
          </div>
        </nav>

        <main>
          <div className="toolbar">
            <div className="toolbar-title">
              {path.length > 1 && <div className="crumbs">{path.slice(0, -1).join(" › ")}</div>}
              <h1>{collectionName}</h1>
              <div className="count" role="status">
                {!ready ? "Loading…" : [query ? `${shown} matching “${query}”` : shown, filterSummary(filters)].filter(Boolean).join(" · ")}
              </div>
            </div>
            <form className="search" role="search" onSubmit={submitSearch}>
              <label className="visually-hidden" htmlFor="search">Search {collectionName}</label>
              <input id="search" className="input" type="search" value={typed} onChange={(e) => setTyped(e.target.value)}
                placeholder={`Search ${selectedCol ? "this collection" : "all items"}`} autoComplete="off" />
              <button type="submit" className="button" disabled={!libraryId}>Search</button>
              {query && <button type="button" className="button is-plain" onClick={clearSearch}>Clear</button>}
              {view === "list" && canAdd && (
                <button type="button" className="button is-quiet" disabled={!libraryId}
                  onClick={() => { setAdding(true); setNotice(""); }}>
                  Add item
                </button>
              )}
            </form>
          </div>

          {!withinLimits && ready && (
            <p className="read-only-note">
              This library is read only here: the app's settings do not allow changes to it. You can still search, read, cite and export.
            </p>
          )}
          {error && <div className="error" role="alert">{error}</div>}
          {notice && <div className="success" role="status">{notice}</div>}
          {blockedLink && (
            <div className="notice" role="status">
              The link could not be opened from here. Copy it instead: <code>{blockedLink}</code>{" "}
              <CopyButton text={blockedLink} />
            </div>
          )}

          {view === "add" && (
            <AddByIdentifier
              collectionKey={selectedCol}
              collectionName={collectionName}
              library={libraryId}
              onOpenExisting={(key) => { setAdding(false); void loadItem(key); }}
              onCreated={(item) => {
                setAdding(false);
                setNotice(`Added “${item.title}”.`);
                void runSearch(libraryId, 0, selectedCol, query);
              }}
            />
          )}

          {view === "add" && (
            <AddItemForm
              collectionKey={selectedCol}
              collectionName={collectionName}
              library={libraryId}
              onCancel={() => setAdding(false)}
              onCreated={(item) => {
                setAdding(false);
                setNotice(`Added “${item.title}”.`);
                void runSearch(libraryId, 0, selectedCol, query);
              }}
            />
          )}

          {view === "detail" && detail && (
            <ItemDetailView
              key={detail.item.key}
              detail={detail}
              library={libraryId}
              canAdd={canAdd}
              canChange={canChange}
              collections={collections}
              onReload={() => loadItem(detail.item.key)}
              onMoved={() => { void loadCollections(libraryId); void runSearch(libraryId, start, selectedCol, query); }}
              style={style}
              onStyle={setStyle}
              format={format}
              onFormat={setFormat}
              onBack={() => setDetail(null)}
              onTagsUpdated={(tags) => {
                setDetail((d) => (d ? { ...d, item: { ...d.item, tags } } : d));
                setItems((list) => list.map((i) => (i.key === detail.item.key ? { ...i, tags } : i)));
              }}
              onNoteAdded={() => loadItem(detail.item.key)}
              onTag={toggleFilterTag}
            />
          )}

          {view === "cite" && (
            <>
              <button type="button" className="button is-plain back" onClick={() => setCiting("")}>← Back to the list</button>
              <div className="card">
                <h2 className="detail-title">
                  {panel === "cite" ? "Bibliography" : "Export"} of {citing === "collection" ? `“${collectionName}”` : picked.size === 1 ? "1 chosen item" : `${picked.size} chosen items`}
                </h2>
                {panel === "cite" ? (
                  <Bibliography
                    library={libraryId}
                    itemKeys={citing === "picked" ? [...picked.keys()] : undefined}
                    collectionKey={citing === "collection" ? selectedCol ?? undefined : undefined}
                    style={style}
                    onStyle={setStyle}
                  />
                ) : (
                  <ExportPanel
                    library={libraryId}
                    itemKeys={citing === "picked" ? [...picked.keys()] : undefined}
                    collectionKey={citing === "collection" ? selectedCol ?? undefined : undefined}
                    label={citing === "collection" ? collectionName : picked.size === 1 ? [...picked.values()][0] : `${picked.size} items`}
                    format={format}
                    onFormat={setFormat}
                  />
                )}
              </div>
            </>
          )}

          {view === "list" && ready && (
            <div className="filter-bar">
              <span className="filter-group">
                <label htmlFor="sort" className="section-label">Sort</label>
                <select id="sort" className="input" value={filters.sort} onChange={(e) => applyFilters({ ...filters, sort: e.target.value })}>
                  {SORTS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                </select>
              </span>
              <span className="filter-group">
                <label htmlFor="type-filter" className="section-label">Type</label>
                <select id="type-filter" className="input" value={filters.itemType} onChange={(e) => applyFilters({ ...filters, itemType: e.target.value })}>
                  <option value="">All types</option>
                  {TYPE_FILTERS.map((t) => <option key={t} value={t}>{typeLabel(t)}</option>)}
                </select>
              </span>
              <button type="button" className="button is-plain" aria-expanded={tagsOpen} aria-controls="tag-browser" onClick={() => setTagsOpen(!tagsOpen)}>
                {tagsOpen ? "Hide tags" : "Tags"}
              </button>
              {filters.tags.map((t) => (
                <button key={t} type="button" className="tag is-button is-chosen" onClick={() => toggleFilterTag(t)} aria-label={`Stop filtering by the tag ${t}`}>
                  {t} <span aria-hidden="true">×</span>
                </button>
              ))}
              {isFiltered(filters) && (
                <button type="button" className="link-button" onClick={() => applyFilters({ ...filters, itemType: "", tags: [] })}>Clear filters</button>
              )}
            </div>
          )}

          {view === "list" && ready && tagsOpen && (
            <TagBrowser library={libraryId} collectionKey={selectedCol} chosen={filters.tags} onToggle={toggleFilterTag} />
          )}

          {view === "list" && ready && (items.length > 0 || picked.size > 0) && (
            <div className="cite-bar">
              {picked.size > 0 ? (
                <>
                  <span role="status">
                    {picked.size === 1 ? "1 item chosen" : `${picked.size} items chosen`}
                    {picked.size >= MAX_PICKED && ` (the most that can be cited at once)`}
                  </span>
                  <button type="button" className="button" onClick={() => { setPanel("cite"); setCiting("picked"); setNotice(""); }}>Create bibliography</button>
                  <button type="button" className="button is-quiet" onClick={() => { setPanel("export"); setCiting("picked"); setNotice(""); }}>Export</button>
                  {canAdd && <button type="button" className="button is-quiet" aria-expanded={moving === "add"} onClick={() => setMoving(moving === "add" ? "" : "add")}>Add to collection</button>}
                  {canChange && selectedCol && (
                    <button type="button" className="button is-quiet" aria-expanded={moving === "remove"} onClick={() => setMoving(moving === "remove" ? "" : "remove")}>Take out of this collection</button>
                  )}
                  <button type="button" className="button is-plain" onClick={() => { setPicked(new Map()); setMoving(""); }}>Clear choices</button>
                </>
              ) : (
                <>
                  <span>Tick items to cite or export them{selectedCol ? ", or use the whole collection:" : "."}</span>
                  {selectedCol && (
                    <>
                      <button type="button" className="button is-quiet" onClick={() => { setPanel("cite"); setCiting("collection"); setNotice(""); }}>
                        Cite collection
                      </button>
                      <button type="button" className="button is-quiet" onClick={() => { setPanel("export"); setCiting("collection"); setNotice(""); }}>
                        Export collection
                      </button>
                    </>
                  )}
                </>
              )}
            </div>
          )}

          {view === "list" && moving === "add" && canAdd && picked.size > 0 && (
            <div className="card move-panel">
              <h2 className="section-label">Add {picked.size === 1 ? "1 chosen item" : `${picked.size} chosen items`} to a collection</h2>
              <p className="meta">They stay in the collections they are already in.</p>
              <CollectionPicker collections={collections} exclude={[]} busy={moveBusy} onCancel={() => setMoving("")}
                onChoose={(key, name) => movePicked({ addTo: [key] }, name)} />
            </div>
          )}
          {view === "list" && moving === "remove" && canChange && picked.size > 0 && selectedCol && (
            <div className="card move-panel" role="group" aria-label="Take items out of this collection">
              <p>
                Take {picked.size === 1 ? "1 chosen item" : `${picked.size} chosen items`} out of “{collectionName}”?
                {" "}<span className="meta">They are not deleted: they stay in your library and in their other collections.</span>
              </p>
              <div className="button-row" style={{ marginTop: 10 }}>
                <button type="button" className="button" disabled={moveBusy} onClick={() => movePicked({ removeFrom: [selectedCol] }, collectionName)}>
                  {moveBusy ? "Working…" : "Take out"}
                </button>
                <button type="button" className="button is-plain" disabled={moveBusy} onClick={() => setMoving("")}>Cancel</button>
              </div>
            </div>
          )}

          {view === "list" && (
            <>
              {!ready && <div className="loading"><span className="spinner" aria-hidden="true" /> Loading your library…</div>}
              {ready && items.length === 0 && !loading && !error && (
                <div className="empty">
                  {isFiltered(filters)
                    ? `Nothing in ${selectedCol ? "this collection" : "the library"} matches${query ? ` “${query}” with` : ""} these filters (${filterSummary(filters)}).`
                    : query ? `Nothing in ${selectedCol ? "this collection" : "the library"} matches “${query}”.` : "There are no items here yet."}
                  {isFiltered(filters) && (
                    <> <button type="button" className="link-button" onClick={() => applyFilters({ ...filters, itemType: "", tags: [] })}>Clear filters</button></>
                  )}
                </div>
              )}
              <ul className={`item-list${loading ? " is-busy" : ""}`} aria-busy={loading}>
                {items.map((it) => (
                  <ItemCard key={it.key} item={it} onOpen={() => loadItem(it.key)}
                    picked={picked.has(it.key)} canPick={picked.size < MAX_PICKED} onPick={(on) => pick(it, on)}
                    chosenTags={filters.tags} onTag={toggleFilterTag} />
                ))}
              </ul>
              {total > PAGE_SIZE && (
                <nav className="pagination" aria-label="Pages">
                  <button type="button" className="button" disabled={start === 0 || loading}
                    onClick={() => runSearch(libraryId, Math.max(0, start - PAGE_SIZE), selectedCol, query)}>
                    Previous
                  </button>
                  <span className="page-info">
                    Page {Math.floor(start / PAGE_SIZE) + 1} of {Math.max(1, Math.ceil(total / PAGE_SIZE))}
                  </span>
                  <button type="button" className="button" disabled={start + PAGE_SIZE >= total || loading}
                    onClick={() => runSearch(libraryId, start + PAGE_SIZE, selectedCol, query)}>
                    Next
                  </button>
                </nav>
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<ZoteroApp />);
