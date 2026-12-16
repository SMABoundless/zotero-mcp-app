// Draws the view with made-up data, so its layout and colours can be checked
// in a browser without Claude and without a Zotero account.
//
//   npm run build && npm run preview
//
// then open dist/preview/index.html. Add #dark to the address for the dark
// theme, #group to open the group library, which may not be changed, and
// #readonly for a server that changes nothing. The page stands in for the host: it answers the view's tool calls
// from the sample library below. Nothing is saved anywhere.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const view = readFileSync(new URL("../dist/mcp-app.html", import.meta.url), "utf8");

const collections = [
  { key: "C1", name: "Thesis", parentCollection: null, numItems: 4, numCollections: 2 },
  { key: "C2", name: "Chapter 2: Methods", parentCollection: "C1", numItems: 2, numCollections: 0 },
  { key: "C3", name: "Chapter 10: Discussion", parentCollection: "C1", numItems: 1, numCollections: 0 },
  { key: "C4", name: "Reading list", parentCollection: null, numItems: 3, numCollections: 0 },
  { key: "C5", name: "A collection with quite a long name that has to wrap", parentCollection: null, numItems: 0, numCollections: 0 },
  // Enough collections for the "find a collection" box to appear
  ...Array.from({ length: 10 }, (_, i) => ({ key: `X${i}`, name: `Project ${i + 1}`, parentCollection: i > 4 ? "C4" : null, numItems: i * 3, numCollections: 0 })),
];

const item = (n: number, over: Record<string, unknown> = {}) => ({
  key: `ITEM${String(n).padStart(4, "0")}`, version: n, itemType: "journalArticle",
  title: `A made-up article about preview data, number ${n}`,
  creators: ["Ada Example", "Ben Sample", "Cy Placeholder", "Di Invented"].slice(0, (n % 4) + 1),
  year: String(2015 + (n % 10)), publicationTitle: "Journal of Imaginary Results",
  abstractNote: "This abstract is invented. It is long enough to be cut short in the list, so that the way a long abstract is shortened can be seen, and to fill several lines when the item is opened in full.",
  doi: `10.5555/preview.${n}`, url: `https://example.org/articles/${n}`,
  tags: n % 2 ? ["methods", "to read"] : [], collections: ["C1"], numChildren: 2,
  ...over,
});
// Items with a DOI get a full-text link, as the server gives them
const linked = (i: ReturnType<typeof item>) => ({ ...i, full_text: i.doi ? { url: `https://libkey.io/${i.doi}`, via: "LibKey" } : null });
const items = [
  item(1), item(2, { itemType: "book", title: "An Invented Book", publicationTitle: "", doi: "", abstractNote: "" }),
  item(3, { itemType: "thesis", title: "A sample thesis with a title long enough that it runs on to a second line in a narrow view", tags: ["a rather long tag name", "x"] }),
  ...Array.from({ length: 22 }, (_, i) => item(i + 4)),
].map(linked);

const HOST = `
  const DATA = ${JSON.stringify({ collections, items })};
  const frame = document.createElement("iframe");
  frame.title = "Zotero Library";
  frame.style.colorScheme = location.hash.includes("dark") ? "dark" : "light";
  frame.srcdoc = ${JSON.stringify(view).replace(/<\/script/gi, "<\\/script")};
  document.body.appendChild(frame);
  const send = (message) => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*");
  const reply = (id, value) => send({ id, result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
  // An item as Zotero stores it, with every field of a journal article
  const rawOf = (i) => ({
    itemType: i.itemType, title: i.title, date: i.year, publicationTitle: i.publicationTitle, volume: "", issue: "", pages: "",
    DOI: i.doi, ISSN: "", url: i.url, language: "", abstractNote: i.abstractNote, extra: "", ...(i.more || {}),
    creators: i.creators.map((n, x) => { const p = n.split(" "); return { creatorType: (i.roles || [])[x] || "author", firstName: p[0], lastName: p.slice(1).join(" ") }; }),
  });
  const SWITCHES = { additions: !location.hash.includes("readonly"), changes: location.hash.includes("changes") && !location.hash.includes("readonly") };
  const tools = {
    // As the server starts: additions on and changes off in My Library (#changes starts with both on). The group is one the
    // settings leave out, so choosing it (#group) shows the view with no switches and no editing controls; #readonly does that for both.
    zotero_list_libraries: () => ({
      libraries: [
        { type: "user", id: "1", label: "My Library", withinLimits: !location.hash.includes("readonly"), ...SWITCHES },
        { type: "group", id: "2", label: "Example Research Group", withinLimits: false, additions: false, changes: false },
      ],
      defaultLibrary: location.hash.includes("group") ? "2" : "user", readOnly: location.hash.includes("readonly"),
    }),
    zotero_allow: (a) => {
      if (a.additions !== undefined) SWITCHES.additions = a.additions;
      if (a.changes !== undefined) SWITCHES.changes = a.changes;
      return { ok: true, library: "user", ...SWITCHES, message: "Switched." };
    },
    zotero_list_collections: () => ({ collections: DATA.collections }),
    zotero_search: (a) => {
      const q = (a.query || "").toLowerCase();
      const wanted = [].concat(a.tag || []);
      const narrowed = Boolean(a.itemType) || wanted.length > 0;
      const all = DATA.items
        .filter((i) => !q || i.title.toLowerCase().includes(q))
        .filter((i) => !a.itemType || i.itemType === a.itemType)
        .filter((i) => wanted.every((t) => i.tags.includes(t)));
      const by = { title: (i) => i.title.toLowerCase(), creator: (i) => i.creators[0] || "", date: (i) => i.year }[a.sort];
      if (by) all.sort((x, y) => (by(x) < by(y) ? -1 : by(x) > by(y) ? 1 : 0) * (a.direction === "desc" ? -1 : 1));
      else if (a.sort === "dateAdded") all.reverse();
      const scoped = a.collectionKey ? all.filter((i) => i.collections.includes(a.collectionKey)) : all;
      const padded = a.collectionKey || q || narrowed ? scoped.length : 312;
      const start = a.start || 0;
      return { items: scoped.slice(0, a.limit || 10), totalResults: padded, hasMore: start + 10 < padded };
    },
    // The tags on the made-up items, most used first, plus enough invented ones to need "Show more"
    zotero_list_tags: (a) => {
      const wanted = a.withTags || [];
      const counts = {};
      for (const i of DATA.items) if (wanted.every((t) => i.tags.includes(t))) for (const t of i.tags) counts[t] = (counts[t] || 0) + 1;
      if (wanted.length === 0) for (let n = 1; n <= 80; n++) counts["invented tag " + n] = 1;
      const q = (a.query || "").toLowerCase();
      const all = Object.entries(counts).filter(([t]) => !q || t.toLowerCase().includes(q)).sort((x, y) => y[1] - x[1]).map(([tag, numItems]) => ({ tag, numItems, automatic: false }));
      const start = a.start || 0, limit = a.limit || 60;
      return { tags: all.slice(start, start + limit), hasMore: start + limit < all.length };
    },
    zotero_get_item: (a) => {
      const item = DATA.items.find((i) => i.key === a.itemKey) || DATA.items[0];
      return {
        item,
        notes: [{ key: "N1", snippet: "A made-up note", text: "A made-up note.\\nIts second line shows that lines are kept.", tags: [] }],
        attachments: [{ key: "A1", title: "Full text PDF", url: "", tags: [], annotations: 4, opens: true }, { key: "A2", title: "Publisher page", url: "https://example.org/page", tags: [], annotations: 0, opens: false }],
        raw: rawOf(item),
      };
    },
    // Showing an item works; opening a file answers as a server does that is not on the user's computer
    zotero_select: (a) => ({ ok: true, opened: true, link: "zotero://select/library/items/" + a.itemKey, key: a.itemKey, title: "A made-up item", message: "Asked Zotero to select the item." }),
    zotero_open: (a) => a.annotationKey
      ? { ok: true, opened: true, link: "zotero://open-pdf/library/items/A1?page=2&annotation=" + a.annotationKey, key: "A1", title: "A made-up item", page: 2, message: "Asked Zotero to open the file." }
      : { ok: false, opened: false, link: "zotero://open-pdf/library/items/" + a.itemKey, key: a.itemKey, title: "A made-up item",
          message: "This server is not running where it can reach the Zotero program: that needs a desktop app to start it on a Mac that has Zotero. The user can follow this link themselves on a computer with Zotero: zotero://open-pdf/library/items/" + a.itemKey },
    zotero_get_notes: () => ({
      ok: true, notes: [],
      annotations: [
        { key: "AN1", parentItem: "A1", annotationType: "highlight", annotationText: "A made-up sentence that the reader marked in yellow.", annotationColor: "#ffd400", colorName: "yellow", page: 1, pageLabel: "117", tags: [], link: "" },
        { key: "AN2", parentItem: "A1", annotationType: "underline", annotationText: "An underlined phrase", annotationComment: "The reader's own comment on it.", annotationColor: "#ff6666", colorName: "red", page: 2, pageLabel: "118", tags: [], link: "" },
        { key: "AN3", parentItem: "A1", annotationType: "note", annotationComment: "A comment pinned to the page, with no text marked.", annotationColor: "#2ea8e5", colorName: "blue", page: 2, pageLabel: "118", tags: [], link: "" },
        { key: "AN4", parentItem: "A1", annotationType: "ink", annotationColor: "#5fb236", colorName: "green", page: 5, tags: [], link: "" },
      ],
    }),
    // Changes are kept in the page's made-up data, so they can be seen; "stale" in a title stands in for an item changed elsewhere
    zotero_update_item: (a) => {
      const item = DATA.items.find((i) => i.key === a.itemKey);
      const fields = a.fields || {};
      if (String(fields.title || "").includes("stale")) return { ok: false, key: a.itemKey, changed: [], rejected: [], message: "This item was changed somewhere else since it was read, so nothing was saved. Open it again and repeat the change." };
      const before = rawOf(item);
      const changed = Object.keys(fields).map((f) => ({ field: f, from: before[f] || "", to: fields[f] }));
      if (fields.title !== undefined) item.title = fields.title;
      if (fields.date !== undefined) item.year = (String(fields.date).match(/\\d{4}/) || [""])[0];
      if (fields.publicationTitle !== undefined) item.publicationTitle = fields.publicationTitle;
      if (fields.abstractNote !== undefined) item.abstractNote = fields.abstractNote;
      if (fields.DOI !== undefined) item.doi = fields.DOI;
      if (fields.url !== undefined) item.url = fields.url;
      item.more = { ...(item.more || {}), ...fields };
      if (a.creators) { changed.push({ field: "creators", from: item.creators.join("; "), to: a.creators.map((c) => c.name || c.firstName + " " + c.lastName).join("; ") }); item.creators = a.creators.map((c) => c.name || c.firstName + " " + c.lastName); item.roles = a.creators.map((c) => c.creatorType); }
      item.version += 1;
      return { ok: true, key: a.itemKey, changed, rejected: [], message: "Changed " + changed.map((c) => c.field).join(", ") + ".", item };
    },
    zotero_move_items: (a) => {
      const moved = [], unchanged = [];
      for (const key of a.itemKeys) {
        const item = DATA.items.find((i) => i.key === key);
        const added = (a.addTo || []).filter((k) => !item.collections.includes(k));
        const removed = (a.removeFrom || []).filter((k) => item.collections.includes(k));
        if (!added.length && !removed.length) { unchanged.push(key); continue; }
        item.collections = item.collections.filter((k) => !removed.includes(k)).concat(added);
        moved.push({ key, title: item.title, added, removed });
      }
      return { ok: true, moved, unchanged, failed: [], not_found: [], message: moved.length + " changed." };
    },
    zotero_remove_tags: (a) => {
      const item = DATA.items.find((i) => i.key === a.itemKey);
      const removed = item.tags.filter((t) => a.tags.includes(t));
      item.tags = item.tags.filter((t) => !a.tags.includes(t));
      return { ok: true, removed, allTags: item.tags };
    },
    zotero_add_tags: (a) => ({ ok: true, added: a.tags, allTags: ["methods", ...a.tags] }),
    zotero_add_note: () => ({ ok: true, key: "N2" }),
    // A made-up file in the format asked for
    zotero_export: (a) => {
      const format = a.format || "ris";
      const chosen = (a.itemKeys || []).length ? DATA.items.filter((i) => a.itemKeys.includes(i.key)) : DATA.items.filter((i) => i.collections.includes(a.collectionKey));
      if (chosen.length === 0) return { ok: false, format, count: 0, total: 0, filename: "", mime_type: "", content: "", message: "This collection has no items to export." };
      const ext = { ris: "ris", bibtex: "bib", biblatex: "bib", csljson: "json", csv: "csv" }[format];
      const one = (i) => format === "ris"
        ? "TY  - JOUR\\nTI  - " + i.title + "\\nAU  - " + (i.creators[0] || "") + "\\nPY  - " + i.year + "\\nER  - \\n"
        : format === "csv" ? '"' + i.key + '","' + i.itemType + '","' + i.year + '","' + i.title + '"'
        : format === "csljson" ? '  { "id": "' + i.key + '", "title": "' + i.title + '" }'
        : "@article{" + i.key.toLowerCase() + ",\\n\\ttitle = {" + i.title + "},\\n\\tyear = {" + i.year + "},\\n}\\n";
      const body = chosen.map(one).join(format === "csljson" ? ",\\n" : "\\n");
      const content = format === "csv" ? '"Key","Item Type","Publication Year","Title"\\n' + body : format === "csljson" ? '{ "items": [\\n' + body + "\\n] }" : body;
      return { ok: true, format, count: chosen.length, total: chosen.length, filename: "zotero-" + String(a.label || "items").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40) + "." + ext, mime_type: "text/plain", content };
    },
    // Made-up references; numbered styles get numbers, and the empty collection has more than 150 items
    zotero_cite: (a) => {
      const style = a.style || "apa";
      if (a.collectionKey && !(a.itemKeys || []).length && DATA.items.filter((i) => i.collections.includes(a.collectionKey)).length === 0) {
        return { ok: false, style, count: 0, bibliography: "", entries: [], message: "This collection has more than 150 items, and Zotero formats at most 150 in one bibliography. Choose the items you want instead." };
      }
      const chosen = (a.itemKeys || []).length ? DATA.items.filter((i) => a.itemKeys.includes(i.key)) : DATA.items.filter((i) => i.collections.includes(a.collectionKey));
      const numbered = ["vancouver", "ieee", "nature", "american-medical-association"].includes(style);
      const entries = chosen.map((i, n) => {
        const who = (i.creators[0] || "Anonymous") + (i.creators.length > 1 ? " et al." : "");
        const lead = numbered ? (n + 1) + ". " : "";
        const tail = " [" + style + "]";
        return {
          text: lead + who + " (" + i.year + "). " + i.title + ". " + (i.publicationTitle || "Made-up Press") + "." + tail,
          html: lead + who + " (" + i.year + "). " + i.title + ". <i>" + (i.publicationTitle || "Made-up Press") + "</i>." + tail,
        };
      });
      return {
        ok: true, style, count: entries.length, bibliography: entries.map((e) => e.text).join("\\n"), entries,
        items: chosen.map((i, n) => ({ key: i.key, citation: numbered ? "[" + (n + 1) + "]" : "(" + (i.creators[0] || "Anonymous").split(" ").pop() + ", " + i.year + ")", reference: entries[n].text })),
      };
    },
    // 10.5555/missing is not found; an ISBN is "already in the library"; anything else is found
    zotero_add_by_identifier: (a) => {
      const id = String(a.identifier || "").trim();
      if (!/^(10\\.|97[89]|pmid|\\d)/i.test(id)) return { ok: false, status: "invalid", message: "“" + id + "” is not a DOI, an ISBN or a PubMed ID. Examples: 10.1038/nature12373, 9780262033848, PMID 23903748." };
      if (id.includes("missing")) return { ok: false, status: "not_found", message: "No record for DOI " + id + " was found in the DOI system. Check it for a typing mistake, or add the item by hand." };
      const item = { ...DATA.items[0], key: a.preview ? "" : "NEW00002", title: "A made-up record found from its identifier", publicationTitle: "Journal of Imaginary Results" };
      const existing = id.startsWith("97") && !a.allowDuplicate ? [DATA.items[1]] : [];
      if (existing.length) return { ok: false, status: "duplicate", message: "Already in the library.", source: "Open Library", item, existing };
      return { ok: true, status: a.preview ? "preview" : "created", message: "ok", source: "Crossref", item, existing: [] };
    },
    zotero_create_item: (a) => ({ ok: true, key: "NEW00001", item: { ...DATA.items[0], key: "NEW00001", title: a.title } }),
  };
  window.addEventListener("message", (event) => {
    const m = event.data;
    if (event.source !== frame.contentWindow || !m || m.jsonrpc !== "2.0") return;
    if (m.method === "ui/initialize") {
      send({ id: m.id, result: { protocolVersion: m.params.protocolVersion, hostInfo: { name: "preview", version: "1.0.0" }, hostCapabilities: { serverTools: {}, openLinks: {}, downloadFile: {} }, hostContext: {} } });
    } else if (m.method === "ui/notifications/size-changed") {
      if (m.params && m.params.height) frame.style.height = m.params.height + "px";
    } else if (m.method === "tools/call") {
      const tool = tools[m.params.name];
      setTimeout(() => reply(m.id, tool ? tool(m.params.arguments || {}) : { error: "The preview has no such tool." }), 150);
    } else if (m.method === "ui/download-file") {
      // Saved nowhere: kept so a check can see what would have been saved. "#nodownload" stands in for a host that refuses
      (window.__downloads = window.__downloads || []).push(m.params.contents[0].resource);
      send({ id: m.id, result: location.hash.includes("nodownload") ? { isError: true } : {} });
    } else if (m.method === "ui/open-link") {
      send({ id: m.id, result: { isError: true } });
    } else if (m.id !== undefined && m.method) {
      send({ id: m.id, result: {} });
    }
  });
`;

const page = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>Zotero Library preview</title>
<style>
  body { margin: 0; padding: 24px; background: #e9e6df; font: 13px system-ui, sans-serif; }
  iframe { display: block; width: 100%; max-width: 760px; margin: 0 auto; border: 0; height: 600px; background: #fff; }
</style></head>
<body><script>${HOST.replace(/<\/script/gi, "<\\/script")}</script></body></html>`;

mkdirSync(new URL("../dist/preview/", import.meta.url), { recursive: true });
writeFileSync(new URL("../dist/preview/index.html", import.meta.url), page);
console.log("Preview written to dist/preview/index.html");
