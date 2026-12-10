// Zotero Library — MCP App UI
// Browse collections, search items, view item details, and quick-add items.
// All API traffic routes through the MCP server (never the browser directly).

import { App } from "@modelcontextprotocol/ext-apps";
import { useState, useEffect, useMemo, useRef } from "react";
import { createRoot } from "react-dom/client";

// ── MCP instance ───────────────────────────────────────────────────────────────
const mcpApp = new App({ name: "Zotero Library", version: "1.0.0" });

// ── Palette ────────────────────────────────────────────────────────────────────
const NU_PURPLE = "#CC2936"; // primary  (Zotero red)
const NU_DARK   = "#8a1a24"; // primary-dark
const NU_LIGHT  = "#fdeceb"; // primary-tint
const NU_MID    = "#e89098"; // primary-mid
const GREEN     = "#D97706"; // accent   (amber)
const GREEN_BG  = "#fef3c7"; // accent-bg
const BG_PAGE   = "#faf7f2"; // page bg  (cream)
const PAGE_SIZE = 25;

// ── Types ──────────────────────────────────────────────────────────────────────
interface Collection {
  key: string;
  name: string;
  parentCollection: string | null;
  numItems: number;
  numCollections: number;
}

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
}

interface Library {
  type: "user" | "group";
  id: string;
  label: string;
}

interface SearchResult {
  items: SimpleItem[];
  totalResults: number;
  hasMore: boolean;
}

interface ItemDetail {
  item: SimpleItem;
  notes: Array<{ key: string; snippet: string; tags: string[] }>;
  attachments: Array<{ key: string; title: string; url: string; tags: string[] }>;
  raw: Record<string, unknown>;
}

// ── MCP helper ────────────────────────────────────────────────────────────────
async function callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await mcpApp.callServerTool({ name, arguments: args });
  const text   = result.content?.find((c: { type: string }) => c.type === "text") as { text: string } | undefined;
  if (!text) throw new Error(`No text content in ${name} response`);
  const parsed = JSON.parse(text.text);
  if (parsed.error) throw new Error(parsed.error);
  return parsed as T;
}

// ── Collection tree utilities ──────────────────────────────────────────────────
interface CollectionNode extends Collection { children: CollectionNode[]; }

function buildTree(cols: Collection[]): CollectionNode[] {
  const byKey: Record<string, CollectionNode> = {};
  for (const c of cols) byKey[c.key] = { ...c, children: [] };
  const roots: CollectionNode[] = [];
  for (const c of cols) {
    const node = byKey[c.key];
    if (c.parentCollection && byKey[c.parentCollection]) {
      byKey[c.parentCollection].children.push(node);
    } else {
      roots.push(node);
    }
  }
  const sortRec = (nodes: CollectionNode[]) => {
    nodes.sort((a, b) => a.name.localeCompare(b.name));
    nodes.forEach(n => sortRec(n.children));
  };
  sortRec(roots);
  return roots;
}

// ── Collection tree component ──────────────────────────────────────────────────
function CollectionTree({ nodes, selected, onSelect, depth = 0 }: {
  nodes: CollectionNode[];
  selected: string | null;
  onSelect: (key: string | null) => void;
  depth?: number;
}) {
  return (
    <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
      {nodes.map(n => (
        <li key={n.key}>
          <button
            onClick={() => onSelect(selected === n.key ? null : n.key)}
            style={{
              display: "block", width: "100%", textAlign: "left",
              padding: `4px 8px 4px ${8 + depth * 14}px`,
              background: selected === n.key ? NU_PURPLE : "transparent",
              color: selected === n.key ? "#fff" : "#1a1a2e",
              border: "none", cursor: "pointer", fontSize: 13,
              borderRadius: 4, lineHeight: 1.4,
            }}
            aria-pressed={selected === n.key}
          >
            📁 {n.name} <span style={{ opacity: 0.6, fontSize: 11 }}>({n.numItems})</span>
          </button>
          {n.children.length > 0 && (
            <CollectionTree nodes={n.children} selected={selected} onSelect={onSelect} depth={depth + 1} />
          )}
        </li>
      ))}
    </ul>
  );
}

// ── Item card ──────────────────────────────────────────────────────────────────
function ItemCard({ item, onOpen }: { item: SimpleItem; onOpen: () => void }) {
  const icon = itemIcon(item.itemType);
  return (
    <div
      onClick={onOpen}
      role="button" tabIndex={0}
      onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(); } }}
      style={{
        border: `1.5px solid ${NU_LIGHT}`, borderRadius: 8,
        padding: "10px 14px", marginBottom: 8, cursor: "pointer", background: "#fff",
      }}
    >
      <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
        <span aria-hidden="true" style={{ fontSize: 18, lineHeight: "20px" }}>{icon}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14, color: "#1a1a2e", marginBottom: 2, lineHeight: 1.4 }}>
            {item.title}
          </div>
          <div style={{ fontSize: 12, color: "#555", marginBottom: 4 }}>
            {item.creators.slice(0, 3).join(", ")}{item.creators.length > 3 ? " et al." : ""}
            {item.year ? ` · ${item.year}` : ""}
            {item.publicationTitle ? ` · ${item.publicationTitle}` : ""}
          </div>
          {item.abstractNote && (
            <div style={{ fontSize: 12, color: "#444", marginBottom: 4, lineHeight: 1.5 }}>
              {item.abstractNote.slice(0, 220)}{item.abstractNote.length > 220 ? "…" : ""}
            </div>
          )}
          {item.tags.length > 0 && (
            <div>{item.tags.map(t => (
              <span key={t} style={{
                display: "inline-block", margin: "2px 3px 0 0",
                padding: "1px 7px", background: GREEN_BG, color: GREEN,
                fontSize: 11, borderRadius: 10,
              }}>#{t}</span>
            ))}</div>
          )}
        </div>
      </div>
    </div>
  );
}

function itemIcon(type: string): string {
  const map: Record<string, string> = {
    journalArticle: "📄", book: "📚", bookSection: "📖", thesis: "🎓",
    report: "📊", webpage: "🌐", note: "📝", attachment: "📎",
    conferencePaper: "🎤", preprint: "📝", magazineArticle: "📰",
    newspaperArticle: "📰", podcast: "🎙️", videoRecording: "🎬",
  };
  return map[type] ?? "📄";
}

// ── Item detail panel ──────────────────────────────────────────────────────────
function ItemDetailView({ detail, onClose, onTagsUpdated, onNoteAdded }: {
  detail: ItemDetail;
  onClose: () => void;
  onTagsUpdated: (tags: string[]) => void;
  onNoteAdded: () => void;
}) {
  const [newTag,  setNewTag]  = useState("");
  const [tagBusy, setTagBusy] = useState(false);
  const [note,    setNote]    = useState("");
  const [noteBusy, setNoteBusy] = useState(false);
  const [msg,     setMsg]     = useState("");

  const addTag = async () => {
    const tag = newTag.trim();
    if (!tag) return;
    setTagBusy(true); setMsg("");
    try {
      const r = await callTool<{ allTags: string[] }>("zotero_add_tags", {
        itemKey: detail.item.key,
        tags:    [tag],
      });
      onTagsUpdated(r.allTags);
      setNewTag("");
      setMsg("Tag added.");
    } catch (e) {
      setMsg(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }
    setTagBusy(false);
  };

  const addNote = async () => {
    if (!note.trim()) return;
    setNoteBusy(true); setMsg("");
    try {
      await callTool("zotero_add_note", {
        parentItemKey: detail.item.key,
        note:          `<p>${note.replace(/</g, "&lt;").replace(/\n/g, "</p><p>")}</p>`,
      });
      setNote("");
      setMsg("Note added.");
      onNoteAdded();
    } catch (e) {
      setMsg(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }
    setNoteBusy(false);
  };

  const it = detail.item;

  return (
    <div style={{ background: "#fff", border: `1.5px solid ${NU_MID}`, borderRadius: 10, padding: 18 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 10 }}>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 11, color: NU_PURPLE, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.5 }}>
            {it.itemType}
          </div>
          <h3 style={{ margin: "2px 0 6px", fontSize: 17, color: "#1a1a2e" }}>{it.title}</h3>
          <div style={{ fontSize: 12, color: "#555" }}>
            {it.creators.join(", ")}{it.year ? ` · ${it.year}` : ""}
            {it.publicationTitle ? ` · ${it.publicationTitle}` : ""}
          </div>
        </div>
        <button onClick={onClose} aria-label="Close"
          style={{ background: "transparent", border: "none", fontSize: 22, cursor: "pointer", color: "#666" }}>×</button>
      </div>

      {it.abstractNote && (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: "#555", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 4 }}>
            Abstract
          </div>
          <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: "#333" }}>{it.abstractNote}</p>
        </div>
      )}

      <div style={{ display: "flex", gap: 16, marginTop: 12, flexWrap: "wrap", fontSize: 12, color: "#555" }}>
        {it.doi && <span>DOI: <a href={`https://doi.org/${it.doi}`} target="_blank" rel="noreferrer" style={{ color: NU_PURPLE }}>{it.doi}</a></span>}
        {it.url && <span>URL: <a href={it.url} target="_blank" rel="noreferrer" style={{ color: NU_PURPLE }}>{trimUrl(it.url)}</a></span>}
        <span>Key: <code>{it.key}</code></span>
      </div>

      {/* Tags */}
      <div style={{ marginTop: 14 }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: "#555", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 4 }}>
          Tags
        </div>
        <div style={{ marginBottom: 6 }}>
          {it.tags.length === 0 && <span style={{ fontSize: 12, color: "#888" }}>No tags yet.</span>}
          {it.tags.map(t => (
            <span key={t} style={{
              display: "inline-block", margin: "2px 4px 2px 0",
              padding: "2px 8px", background: GREEN_BG, color: GREEN,
              fontSize: 12, borderRadius: 10,
            }}>#{t}</span>
          ))}
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <input
            value={newTag} onChange={e => setNewTag(e.target.value)}
            onKeyDown={e => e.key === "Enter" && addTag()}
            placeholder="Add tag…"
            style={{ flex: 1, padding: "5px 10px", borderRadius: 6, border: `1.5px solid ${NU_MID}`, fontSize: 13 }} />
          <button onClick={addTag} disabled={tagBusy || !newTag.trim()}
            style={smallBtn(tagBusy || !newTag.trim())}>
            {tagBusy ? "…" : "Add"}
          </button>
        </div>
      </div>

      {/* Notes */}
      <div style={{ marginTop: 14 }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: "#555", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 4 }}>
          Notes ({detail.notes.length})
        </div>
        {detail.notes.map(n => (
          <div key={n.key} style={{ padding: "6px 10px", background: "#faf8ff", borderRadius: 6, marginBottom: 4, fontSize: 12, color: "#333" }}>
            {n.snippet}
          </div>
        ))}
        <textarea
          value={note} onChange={e => setNote(e.target.value)}
          placeholder="Add a note…"
          rows={3}
          style={{ width: "100%", padding: "6px 10px", borderRadius: 6, border: `1.5px solid ${NU_MID}`, fontSize: 13, resize: "vertical", boxSizing: "border-box", marginTop: 4 }} />
        <button onClick={addNote} disabled={noteBusy || !note.trim()}
          style={{ marginTop: 6, ...smallBtn(noteBusy || !note.trim()) }}>
          {noteBusy ? "Saving…" : "Add note"}
        </button>
      </div>

      {/* Attachments */}
      {detail.attachments.length > 0 && (
        <div style={{ marginTop: 14 }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: "#555", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 4 }}>
            Attachments ({detail.attachments.length})
          </div>
          {detail.attachments.map(a => (
            <div key={a.key} style={{ fontSize: 12, padding: "4px 0" }}>
              📎 {a.title} {a.url && <a href={a.url} target="_blank" rel="noreferrer" style={{ color: NU_PURPLE }}>open</a>}
            </div>
          ))}
        </div>
      )}

      {msg && <div style={{ marginTop: 10, fontSize: 12, color: msg.startsWith("Error") ? "#8b0000" : GREEN }}>{msg}</div>}
    </div>
  );
}

function trimUrl(u: string): string {
  try { const x = new URL(u); return x.hostname + x.pathname.slice(0, 30); } catch { return u.slice(0, 40); }
}

function smallBtn(disabled: boolean) {
  return {
    padding: "5px 14px", background: disabled ? "#ccc" : NU_PURPLE,
    color: "#fff", border: "none", borderRadius: 6,
    cursor: disabled ? "not-allowed" : "pointer", fontSize: 13, fontWeight: 600,
  } as const;
}

// ── Add-item form ──────────────────────────────────────────────────────────────
const ITEM_TYPES = [
  "journalArticle", "book", "bookSection", "webpage",
  "thesis", "report", "conferencePaper", "preprint",
  "magazineArticle", "newspaperArticle", "blogPost",
];

function AddItemForm({ defaultCollectionKey, onCreated, onCancel }: {
  defaultCollectionKey: string | null;
  onCreated: (item: SimpleItem) => void;
  onCancel: () => void;
}) {
  const [itemType,         setItemType]         = useState("journalArticle");
  const [title,            setTitle]            = useState("");
  const [authorsText,      setAuthorsText]      = useState("");
  const [date,             setDate]             = useState("");
  const [publicationTitle, setPublicationTitle] = useState("");
  const [doi,              setDoi]              = useState("");
  const [url,              setUrl]              = useState("");
  const [abstractNote,     setAbstractNote]     = useState("");
  const [tagsText,         setTagsText]         = useState("");
  const [busy,             setBusy]             = useState(false);
  const [err,              setErr]              = useState("");

  const submit = async () => {
    if (!title.trim()) { setErr("Title is required."); return; }
    setBusy(true); setErr("");
    try {
      const creators = authorsText.split(/[\n;]/).map(s => s.trim()).filter(Boolean).map(line => {
        // "Last, First" or "First Last"
        if (line.includes(",")) {
          const [last, first] = line.split(",", 2).map(s => s.trim());
          return { creatorType: "author", firstName: first, lastName: last };
        }
        const parts = line.split(/\s+/);
        if (parts.length === 1) return { creatorType: "author", name: line };
        const last  = parts.pop()!;
        const first = parts.join(" ");
        return { creatorType: "author", firstName: first, lastName: last };
      });
      const tags = tagsText.split(/[,\n]/).map(s => s.trim()).filter(Boolean);
      const r = await callTool<{ ok: boolean; item?: SimpleItem; error?: string }>("zotero_create_item", {
        itemType,
        title,
        creators,
        date:             date || undefined,
        publicationTitle: publicationTitle || undefined,
        DOI:              doi || undefined,
        url:              url || undefined,
        abstractNote:     abstractNote || undefined,
        tags,
        collections:      defaultCollectionKey ? [defaultCollectionKey] : undefined,
      });
      if (!r.ok || !r.item) {
        setErr(r.error ?? "Failed to create item.");
        setBusy(false); return;
      }
      onCreated(r.item);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  };

  const row: React.CSSProperties = { display: "flex", flexDirection: "column", gap: 3, marginBottom: 8 };
  const input: React.CSSProperties = { padding: "6px 10px", borderRadius: 6, border: `1.5px solid ${NU_MID}`, fontSize: 13 };
  const label: React.CSSProperties = { fontSize: 12, fontWeight: 600, color: "#555" };

  return (
    <div style={{ background: "#fff", border: `1.5px solid ${NU_MID}`, borderRadius: 10, padding: 18 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <h3 style={{ margin: 0, color: NU_PURPLE, fontSize: 16 }}>Add item to library</h3>
        <button onClick={onCancel} style={{ background: "transparent", border: "none", fontSize: 22, cursor: "pointer", color: "#666" }}>×</button>
      </div>

      <div style={row}>
        <label style={label}>Item type</label>
        <select value={itemType} onChange={e => setItemType(e.target.value)} style={input}>
          {ITEM_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
      </div>
      <div style={row}>
        <label style={label}>Title *</label>
        <input value={title} onChange={e => setTitle(e.target.value)} style={input} />
      </div>
      <div style={row}>
        <label style={label}>Authors (one per line, "Last, First" or "First Last")</label>
        <textarea value={authorsText} onChange={e => setAuthorsText(e.target.value)} rows={3} style={{ ...input, resize: "vertical" }} />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <div style={row}>
          <label style={label}>Date</label>
          <input value={date} onChange={e => setDate(e.target.value)} placeholder="2024 or 2024-03-15" style={input} />
        </div>
        <div style={row}>
          <label style={label}>Publication</label>
          <input value={publicationTitle} onChange={e => setPublicationTitle(e.target.value)} style={input} />
        </div>
        <div style={row}>
          <label style={label}>DOI</label>
          <input value={doi} onChange={e => setDoi(e.target.value)} style={input} />
        </div>
        <div style={row}>
          <label style={label}>URL</label>
          <input value={url} onChange={e => setUrl(e.target.value)} style={input} />
        </div>
      </div>
      <div style={row}>
        <label style={label}>Abstract</label>
        <textarea value={abstractNote} onChange={e => setAbstractNote(e.target.value)} rows={4} style={{ ...input, resize: "vertical" }} />
      </div>
      <div style={row}>
        <label style={label}>Tags (comma-separated)</label>
        <input value={tagsText} onChange={e => setTagsText(e.target.value)} style={input} />
      </div>

      {defaultCollectionKey && (
        <div style={{ fontSize: 12, color: "#555", marginBottom: 8 }}>
          Will be added to the selected collection.
        </div>
      )}

      {err && (
        <div role="alert" style={{ padding: "6px 10px", background: "#fef2f2", color: "#8b0000", borderRadius: 6, fontSize: 12, marginBottom: 8 }}>
          ⚠️ {err}
        </div>
      )}

      <div style={{ display: "flex", gap: 8 }}>
        <button onClick={submit} disabled={busy || !title.trim()} style={smallBtn(busy || !title.trim())}>
          {busy ? "Saving…" : "Save item"}
        </button>
        <button onClick={onCancel} style={{ ...smallBtn(false), background: "#fff", color: NU_PURPLE, border: `1.5px solid ${NU_PURPLE}` }}>Cancel</button>
      </div>
    </div>
  );
}

// ── Main App ───────────────────────────────────────────────────────────────────
function ZoteroApp() {
  const [libraries,       setLibraries]       = useState<Library[]>([]);
  const [libraryId,       setLibraryId]       = useState<string>(""); // "user" or a group ID
  const [collections,     setCollections]     = useState<Collection[]>([]);
  const [selectedCol,     setSelectedCol]     = useState<string | null>(null);
  const [query,           setQuery]           = useState("");
  const [items,           setItems]           = useState<SimpleItem[]>([]);
  const [total,           setTotal]           = useState(0);
  const [start,           setStart]           = useState(0);
  const [loading,         setLoading]         = useState(false);
  const [error,           setError]           = useState("");
  const [detail,          setDetail]          = useState<ItemDetail | null>(null);
  const [addingItem,      setAddingItem]      = useState(false);
  const initRef = useRef(false);

  // ── Init ──────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (initRef.current) return;
    initRef.current = true;
    mcpApp.connect();
    (async () => {
      try {
        const libResp = await callTool<{ libraries: Library[] }>("zotero_list_libraries", {});
        setLibraries(libResp.libraries);
        const firstLib = libResp.libraries[0];
        if (firstLib) {
          setLibraryId(firstLib.type === "user" ? "user" : firstLib.id);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    })();
  }, []);

  // Load collections + items whenever library changes
  useEffect(() => {
    if (!libraryId) return;
    (async () => {
      try {
        setSelectedCol(null);
        setDetail(null);
        const colResp = await callTool<{ collections: Collection[] }>("zotero_list_collections", { library: libraryId });
        setCollections(colResp.collections);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    })();
    runSearch(0, null, "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [libraryId]);

  const tree = useMemo(() => buildTree(collections), [collections]);

  const runSearch = async (startOffset: number, colKey: string | null, q: string) => {
    setLoading(true); setError(""); setDetail(null);
    try {
      const r = await callTool<SearchResult>("zotero_search", {
        query:         q || undefined,
        collectionKey: colKey || undefined,
        limit:         PAGE_SIZE,
        start:         startOffset,
        library:       libraryId,
      });
      setItems(r.items);
      setTotal(r.totalResults);
      setStart(startOffset);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setLoading(false);
  };

  const selectCollection = (key: string | null) => {
    setSelectedCol(key);
    runSearch(0, key, query);
  };

  const openItem = async (item: SimpleItem) => {
    setLoading(true); setError("");
    try {
      const r = await callTool<ItemDetail>("zotero_get_item", {
        itemKey:      item.key,
        withChildren: true,
        library:      libraryId,
      });
      setDetail(r);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setLoading(false);
  };

  const refreshOpenItem = async () => {
    if (!detail) return;
    const r = await callTool<ItemDetail>("zotero_get_item", {
      itemKey:      detail.item.key,
      withChildren: true,
      library:      libraryId,
    });
    setDetail(r);
  };

  const currentColName = selectedCol
    ? collections.find(c => c.key === selectedCol)?.name ?? ""
    : "All items";

  const page     = Math.floor(start / PAGE_SIZE) + 1;
  const maxPage  = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div style={{ fontFamily: "'Segoe UI', system-ui, sans-serif", minHeight: "100vh", background: BG_PAGE }}>
      {/* Header */}
      <header style={{ background: NU_PURPLE, color: "#fff", padding: "14px 24px",
        display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <span style={{ fontSize: 24 }}>📚</span>
          <div>
            <h1 style={{ margin: 0, fontSize: 20, fontWeight: 800, letterSpacing: 0.5, lineHeight: 1.2 }}>Zotero Library</h1>
            <p style={{ margin: 0, fontSize: 12, opacity: 0.85 }}>Browse · Search · Read · Add</p>
          </div>
        </div>
        {libraries.length > 1 && (
          <select
            value={libraryId}
            onChange={e => setLibraryId(e.target.value)}
            style={{ padding: "5px 10px", borderRadius: 6, border: "none", fontSize: 13, fontWeight: 600 }}
          >
            {libraries.map(l => (
              <option key={`${l.type}-${l.id}`} value={l.type === "user" ? "user" : l.id}>{l.label}</option>
            ))}
          </select>
        )}
      </header>

      <main style={{ display: "grid", gridTemplateColumns: "260px 1fr", gap: 0, minHeight: "calc(100vh - 60px)" }}>
        {/* Sidebar */}
        <aside style={{ background: "#fff", borderRight: `1px solid ${NU_LIGHT}`, padding: "16px 10px", overflowY: "auto" }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: "#555", textTransform: "uppercase", letterSpacing: 0.5, padding: "0 8px 8px" }}>
            Collections
          </div>
          <button
            onClick={() => selectCollection(null)}
            style={{
              display: "block", width: "100%", textAlign: "left",
              padding: "4px 8px",
              background: selectedCol === null ? NU_PURPLE : "transparent",
              color: selectedCol === null ? "#fff" : "#1a1a2e",
              border: "none", cursor: "pointer", fontSize: 13, borderRadius: 4, marginBottom: 4,
            }}
          >
            📂 All items
          </button>
          <CollectionTree nodes={tree} selected={selectedCol} onSelect={selectCollection} />
        </aside>

        {/* Main panel */}
        <section style={{ padding: 20, overflowY: "auto" }}>
          {/* Toolbar */}
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12, flexWrap: "wrap" }}>
            <h2 style={{ margin: 0, fontSize: 18, color: NU_PURPLE, flexShrink: 0 }}>{currentColName}</h2>
            <span style={{ fontSize: 12, color: "#555" }}>
              {total > 0 ? `${total} items` : loading ? "Loading…" : "0 items"}
            </span>
            <div style={{ flex: 1 }} />
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => e.key === "Enter" && runSearch(0, selectedCol, query)}
              placeholder="Search this scope…"
              style={{ padding: "6px 12px", borderRadius: 6, border: `1.5px solid ${NU_MID}`, fontSize: 13, minWidth: 220 }}
            />
            <button onClick={() => runSearch(0, selectedCol, query)} style={smallBtn(false)}>Search</button>
            <button onClick={() => setAddingItem(true)}
              style={{ ...smallBtn(false), background: "#fff", color: NU_PURPLE, border: `1.5px solid ${NU_PURPLE}` }}>
              + Add item
            </button>
          </div>

          {error && (
            <div role="alert" style={{ padding: "8px 12px", background: "#fef2f2", color: "#8b0000", borderRadius: 6, fontSize: 13, marginBottom: 12 }}>
              ⚠️ {error}
            </div>
          )}

          {addingItem && (
            <div style={{ marginBottom: 16 }}>
              <AddItemForm
                defaultCollectionKey={selectedCol}
                onCreated={item => {
                  setAddingItem(false);
                  setItems(prev => [item, ...prev]);
                  setTotal(t => t + 1);
                }}
                onCancel={() => setAddingItem(false)}
              />
            </div>
          )}

          {detail && (
            <div style={{ marginBottom: 16 }}>
              <ItemDetailView
                detail={detail}
                onClose={() => setDetail(null)}
                onTagsUpdated={tags => {
                  setDetail(d => d ? { ...d, item: { ...d.item, tags } } : d);
                  setItems(its => its.map(it => it.key === detail.item.key ? { ...it, tags } : it));
                }}
                onNoteAdded={refreshOpenItem}
              />
            </div>
          )}

          {/* Item list */}
          {!detail && !addingItem && (
            <>
              {loading && items.length === 0 && (
                <div style={{ fontSize: 13, color: "#666" }}>Loading…</div>
              )}
              {items.map(it => (
                <ItemCard key={it.key} item={it} onOpen={() => openItem(it)} />
              ))}
              {!loading && items.length === 0 && (
                <div style={{ fontSize: 13, color: "#666" }}>No items in this scope.</div>
              )}
              {total > PAGE_SIZE && (
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12 }}>
                  <button
                    onClick={() => runSearch(Math.max(0, start - PAGE_SIZE), selectedCol, query)}
                    disabled={start === 0 || loading}
                    style={smallBtn(start === 0 || loading)}
                  >← Prev</button>
                  <span style={{ fontSize: 12, color: "#555" }}>Page {page} of {maxPage}</span>
                  <button
                    onClick={() => runSearch(start + PAGE_SIZE, selectedCol, query)}
                    disabled={start + PAGE_SIZE >= total || loading}
                    style={smallBtn(start + PAGE_SIZE >= total || loading)}
                  >Next →</button>
                </div>
              )}
            </>
          )}
        </section>
      </main>
    </div>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<ZoteroApp />);
