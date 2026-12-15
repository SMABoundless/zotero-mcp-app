// A stand-in for one Zotero library that remembers what is written to it, so a
// test can make a change, undo it, and read the result back. It answers the
// way the Web API does where the app depends on it: a write is refused when the
// item's version has moved on, a list of items leaves out the trash unless
// asked, the trash has a list of its own, and several items written at once
// take only the fields sent. It
// holds collections too: those in the trash are listed among the others,
// marked `deleted`, as Zotero lists them.
import type { Call, Route } from "./harness.js";

export interface FakeItem { key: string; version: number; data: Record<string, unknown> }
/** A collection to start with: just its key, or its key with a name, a parent, and whether it is in the trash */
export type StartCollection = string | { key: string; name?: string; parentCollection?: string | false; deleted?: boolean; version?: number; relations?: Record<string, unknown> };

export interface FakeLibrary {
  routes: Route[];
  /** The item as the library holds it now */
  item: (key: string) => FakeItem;
  /** Changes an item as if it were edited in Zotero itself */
  edit: (key: string, fields: Record<string, unknown>) => void;
  /** Removes an item for good, as emptying the trash would */
  purge: (key: string) => void;
  /** Adds an item as if it were made in Zotero itself */
  add: (item: { key: string; data: Record<string, unknown> }) => void;
  /** Makes the next write to this item or collection fail as changed elsewhere */
  refuseNext: (key: string) => void;
  /** The collection as the library holds it now */
  collection: (key: string) => FakeItem;
  /** Changes a collection as if it were edited in Zotero itself */
  editCollection: (key: string, fields: Record<string, unknown>) => void;
  /** Removes a collection for good, as emptying the trash would */
  purgeCollection: (key: string) => void;
}

export function fakeLibrary(
  start: Array<{ key: string; version?: number; data: Record<string, unknown> }>,
  opts: { prefix?: string; collections?: StartCollection[]; template?: Record<string, unknown>; tagColors?: { name: string; color: string }[] } = {},
): FakeLibrary {
  const prefix = opts.prefix ?? "/users/111";
  const items = new Map<string, FakeItem>(start.map(i => [i.key, { key: i.key, version: i.version ?? 1, data: { key: i.key, ...i.data } }]));
  const collections = new Map<string, FakeItem>((opts.collections ?? []).map((c) => {
    const given = typeof c === "string" ? { key: c } : c;
    return [given.key, { key: given.key, version: given.version ?? 1, data: {
      key: given.key, name: given.name ?? given.key, parentCollection: given.parentCollection ?? false,
      ...(given.relations ? { relations: given.relations } : {}), ...(given.deleted ? { deleted: true } : {}),
    } }];
  }));
  const refuse = new Set<string>();
  const purged: { key: string; version: number }[] = [];
  let libraryVersion = Math.max(100, ...start.map(i => i.version ?? 1));
  let made = 0;
  let madeCollections = 0;

  // Zotero gives a date it could read as `parsedDate`; here that is the year, when the date has one
  const parsed = (i: FakeItem): { parsedDate?: string } => { const year = /\b\d{4}\b/.exec(String(i.data.date ?? ""))?.[0]; return year ? { parsedDate: year } : {}; };
  const shown = (i: FakeItem) => ({ key: i.key, version: i.version, data: { ...i.data, version: i.version }, meta: { numChildren: 0, ...parsed(i) } });
  const write = (i: FakeItem, fields: Record<string, unknown>): void => {
    const data = { ...i.data, ...fields };
    // Zotero leaves `deleted` off an item that is not in the trash
    if (!data.deleted) delete data.deleted;
    i.data = data;
    i.version = ++libraryVersion;
  };
  const stale = (i: FakeItem, version: unknown): boolean => {
    if (refuse.delete(i.key)) return true;
    return version !== undefined && Number(version) !== i.version;
  };
  const shownCollection = (c: FakeItem) => ({ key: c.key, version: c.version, data: { ...c.data, version: c.version }, meta: { numItems: 0, numCollections: 0 } });
  const oneCollection = (call: Call): FakeItem | undefined => collections.get(call.url.pathname.slice(`${prefix}/collections/`.length));
  const isCollection = (call: Call): boolean => new RegExp(`^${prefix}/collections/[A-Z0-9]{8}$`).test(call.url.pathname);
  const one = (call: Call): FakeItem | undefined => items.get(call.url.pathname.slice(`${prefix}/items/`.length));
  const isItem = (call: Call): boolean => new RegExp(`^${prefix}/items/[A-Z0-9]{8}$`).test(call.url.pathname);

  const tagged = (c: Call): FakeItem[] => {
    // A minus in front means "without this tag" unless a backslash comes before it
    const asked = (c.url.searchParams.get("tag") ?? "").replace(/^\\-/, "-").toLowerCase();
    const withTrash = c.url.searchParams.get("includeTrashed") === "1";
    return [...items.values()]
      .filter(i => (withTrash || !i.data.deleted) && ((i.data.tags as { tag: string }[] | undefined) ?? []).some(t => t.tag.toLowerCase() === asked))
      .sort((a, b) => String(a.data.dateAdded ?? "").localeCompare(String(b.data.dateAdded ?? "")) || a.key.localeCompare(b.key));
  };
  const topItems = (c: Call): FakeItem[] => {
    const since = Number(c.url.searchParams.get("since") ?? -1);
    const withTrash = c.url.searchParams.get("includeTrashed") === "1";
    const type = c.url.searchParams.get("itemType");
    const all = [...items.values()].filter(i => !i.data.parentItem && (withTrash || !i.data.deleted) && i.version > since && (type !== "-attachment" || i.data.itemType !== "attachment"));
    return c.url.searchParams.get("sort") === "dateAdded" ? all.sort((a, b) => String(a.data.dateAdded ?? "").localeCompare(String(b.data.dateAdded ?? ""))) : all;
  };

  // A reply's status is fixed per route, so each kind of answer has its own route
  const routes: Route[] = [
    { match: c => c.method === "GET" && c.url.pathname === "/items/new", reply: opts.template ?? {} },
    { match: c => c.method === "GET" && isItem(c) && !one(c), reply: "Item not found", status: 404 },
    { match: c => c.method === "GET" && isItem(c), reply: (c: Call) => shown(one(c)!) },
    { match: c => c.method === "PATCH" && isItem(c) && !one(c), reply: "Item not found", status: 404 },
    { match: c => c.method === "PATCH" && isItem(c) && stale(one(c)!, c.headers.get("If-Unmodified-Since-Version") ?? undefined), reply: "Item has been modified since specified version", status: 412 },
    { match: c => c.method === "PATCH" && isItem(c), reply: (c: Call) => { write(one(c)!, c.body as Record<string, unknown>); return ""; }, status: 204 },
    {
      // The items that are not inside another, a page at a time, with how many there are and the library's
      // version in the headers. `since` keeps only those changed after that version.
      match: c => c.method === "GET" && c.url.pathname === `${prefix}/items/top`,
      headers: (c: Call) => ({ "Total-Results": String(topItems(c).length), "Last-Modified-Version": String(libraryVersion) }),
      reply: (c: Call) => {
        const from = Number(c.url.searchParams.get("start") ?? 0);
        return topItems(c).slice(from, from + Number(c.url.searchParams.get("limit") ?? 25)).map(shown);
      },
    },
    {
      // What was deleted for good after a version
      match: c => c.method === "GET" && c.url.pathname === `${prefix}/deleted`,
      headers: () => ({ "Last-Modified-Version": String(libraryVersion) }),
      reply: (c: Call) => ({ collections: [], items: purged.filter(p => p.version > Number(c.url.searchParams.get("since") ?? 0)).map(p => p.key), searches: [], tags: [], settings: [] }),
    },
    {
      // What is in the trash, the newest change first; `q` looks in the titles
      match: c => c.method === "GET" && c.url.pathname === `${prefix}/items/trash`,
      reply: (c: Call) => {
        const q = (c.url.searchParams.get("q") ?? "").toLowerCase();
        const type = c.url.searchParams.get("itemType");
        return [...items.values()]
          .filter(i => i.data.deleted && (!q || String(i.data.title ?? "").toLowerCase().includes(q)) && (!type || i.data.itemType === type))
          .sort((a, b) => b.version - a.version).map(shown);
      },
    },
    {
      // Items of every kind that carry a tag. As in Zotero, capitals are ignored, so the list can hold more than the name asked for.
      match: c => c.method === "GET" && c.url.pathname === `${prefix}/items` && c.url.searchParams.has("tag"),
      headers: (c: Call) => ({ "Total-Results": String(tagged(c).length), "Last-Modified-Version": String(libraryVersion) }),
      reply: (c: Call) => {
        const from = Number(c.url.searchParams.get("start") ?? 0);
        return tagged(c).slice(from, from + Number(c.url.searchParams.get("limit") ?? 25)).map(shown);
      },
    },
    // The colours given to tags: a setting of the library, absent until a tag has one
    { match: c => c.method === "GET" && c.url.pathname === `${prefix}/settings/tagColors` && !opts.tagColors, reply: "Setting not found", status: 404 },
    { match: c => c.method === "GET" && c.url.pathname === `${prefix}/settings/tagColors`, reply: () => ({ value: opts.tagColors, version: 1 }) },
    {
      match: c => c.method === "GET" && c.url.pathname === `${prefix}/items`,
      reply: (c: Call) => {
        const keys = (c.url.searchParams.get("itemKey") ?? "").split(",").filter(Boolean);
        const withTrash = c.url.searchParams.get("includeTrashed") === "1";
        return keys.map(k => items.get(k)).filter((i): i is FakeItem => !!i && (withTrash || !i.data.deleted)).map(shown);
      },
    },
    {
      match: c => c.method === "POST" && c.url.pathname === `${prefix}/items`,
      reply: (c: Call) => {
        const successful: Record<string, unknown> = {};
        const failed: Record<string, { code: number; message: string }> = {};
        (c.body as Record<string, unknown>[]).forEach((sent, index) => {
          const { key, version, ...fields } = sent;
          if (typeof key !== "string") {
            const created: FakeItem = { key: `NEW${String(++made).padStart(5, "0")}`, version: ++libraryVersion, data: {} };
            created.data = { key: created.key, ...fields };
            items.set(created.key, created);
            successful[index] = shown(created);
            return;
          }
          const item = items.get(key);
          if (!item) { failed[index] = { code: 404, message: "Item not found" }; return; }
          if (stale(item, version)) { failed[index] = { code: 412, message: "Item has been modified since specified version" }; return; }
          write(item, fields);
          successful[index] = shown(item);
        });
        return { successful, unchanged: {}, failed };
      },
    },
    {
      // Every collection, or those named; the ones in the trash are among them
      match: c => c.method === "GET" && c.url.pathname === `${prefix}/collections`,
      reply: (c: Call) => {
        const keys = c.url.searchParams.get("collectionKey")?.split(",").filter(Boolean);
        const all = keys ? keys.map(k => collections.get(k)).filter((x): x is FakeItem => !!x) : [...collections.values()];
        const from = Number(c.url.searchParams.get("start") ?? 0);
        return all.slice(from, from + Number(c.url.searchParams.get("limit") ?? 25)).map(shownCollection);
      },
    },
    { match: c => c.method === "GET" && isCollection(c) && !oneCollection(c), reply: "Collection not found", status: 404 },
    { match: c => c.method === "GET" && isCollection(c), reply: (c: Call) => shownCollection(oneCollection(c)!) },
    {
      match: c => c.method === "POST" && c.url.pathname === `${prefix}/collections`,
      reply: (c: Call) => {
        const successful: Record<string, unknown> = {};
        const failed: Record<string, { code: number; message: string }> = {};
        (c.body as Record<string, unknown>[]).forEach((sent, index) => {
          const { key, version, ...fields } = sent;
          const parent = fields.parentCollection;
          if (typeof parent === "string" && !collections.has(parent)) { failed[index] = { code: 409, message: `Parent collection ${parent} not found` }; return; }
          if (typeof key !== "string") {
            const created: FakeItem = { key: `NEWC${String(++madeCollections).padStart(4, "0")}`, version: ++libraryVersion, data: {} };
            created.data = { key: created.key, parentCollection: false, ...fields };
            collections.set(created.key, created);
            successful[index] = shownCollection(created);
            return;
          }
          const held = collections.get(key);
          if (!held) { failed[index] = { code: 404, message: "Collection not found" }; return; }
          if (stale(held, version)) { failed[index] = { code: 412, message: "Collection has been modified since specified version" }; return; }
          write(held, fields);
          successful[index] = shownCollection(held);
        });
        return { successful, unchanged: {}, failed };
      },
    },
  ];

  const need = (key: string): FakeItem => {
    const item = items.get(key);
    if (!item) throw new Error(`the fake library has no item ${key}`);
    return item;
  };
  const needCollection = (key: string): FakeItem => {
    const held = collections.get(key);
    if (!held) throw new Error(`the fake library has no collection ${key}`);
    return held;
  };
  return {
    routes,
    item: need,
    edit: (key, fields) => write(need(key), fields),
    purge: key => { if (items.delete(key)) purged.push({ key, version: ++libraryVersion }); },
    add: (item) => { items.set(item.key, { key: item.key, version: ++libraryVersion, data: { key: item.key, ...item.data } }); },
    refuseNext: key => { refuse.add(key); },
    collection: needCollection,
    editCollection: (key, fields) => write(needCollection(key), fields),
    purgeCollection: key => { collections.delete(key); },
  };
}
