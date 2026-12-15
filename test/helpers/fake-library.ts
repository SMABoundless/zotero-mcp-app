// A stand-in for one Zotero library that remembers what is written to it, so a
// test can make a change, undo it, and read the result back. It answers the
// way the Web API does where the app depends on it: a write is refused when the
// item's version has moved on, a list of items leaves out the trash unless
// asked, and several items written at once take only the fields sent.
import type { Call, Route } from "./harness.js";

export interface FakeItem { key: string; version: number; data: Record<string, unknown> }

export interface FakeLibrary {
  routes: Route[];
  /** The item as the library holds it now */
  item: (key: string) => FakeItem;
  /** Changes an item as if it were edited in Zotero itself */
  edit: (key: string, fields: Record<string, unknown>) => void;
  /** Removes an item for good, as emptying the trash would */
  purge: (key: string) => void;
  /** Makes the next write to this item fail as changed elsewhere */
  refuseNext: (key: string) => void;
}

export function fakeLibrary(
  start: Array<{ key: string; version?: number; data: Record<string, unknown> }>,
  opts: { prefix?: string; collections?: string[]; template?: Record<string, unknown> } = {},
): FakeLibrary {
  const prefix = opts.prefix ?? "/users/111";
  const items = new Map<string, FakeItem>(start.map(i => [i.key, { key: i.key, version: i.version ?? 1, data: { key: i.key, ...i.data } }]));
  const refuse = new Set<string>();
  let libraryVersion = Math.max(100, ...start.map(i => i.version ?? 1));
  let made = 0;

  const shown = (i: FakeItem) => ({ key: i.key, version: i.version, data: { ...i.data, version: i.version }, meta: { numChildren: 0 } });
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
  const one = (call: Call): FakeItem | undefined => items.get(call.url.pathname.slice(`${prefix}/items/`.length));
  const isItem = (call: Call): boolean => new RegExp(`^${prefix}/items/[A-Z0-9]{8}$`).test(call.url.pathname);

  // A reply's status is fixed per route, so each kind of answer has its own route
  const routes: Route[] = [
    { match: c => c.method === "GET" && c.url.pathname === "/items/new", reply: opts.template ?? {} },
    { match: c => c.method === "GET" && isItem(c) && !one(c), reply: "Item not found", status: 404 },
    { match: c => c.method === "GET" && isItem(c), reply: (c: Call) => shown(one(c)!) },
    { match: c => c.method === "PATCH" && isItem(c) && !one(c), reply: "Item not found", status: 404 },
    { match: c => c.method === "PATCH" && isItem(c) && stale(one(c)!, c.headers.get("If-Unmodified-Since-Version") ?? undefined), reply: "Item has been modified since specified version", status: 412 },
    { match: c => c.method === "PATCH" && isItem(c), reply: (c: Call) => { write(one(c)!, c.body as Record<string, unknown>); return ""; }, status: 204 },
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
      match: c => c.method === "GET" && c.url.pathname === `${prefix}/collections`,
      reply: (c: Call) => (c.url.searchParams.get("collectionKey") ?? "").split(",").filter(k => (opts.collections ?? []).includes(k))
        .map(key => ({ key, version: 1, data: { key, name: key, parentCollection: false } })),
    },
  ];

  const need = (key: string): FakeItem => {
    const item = items.get(key);
    if (!item) throw new Error(`the fake library has no item ${key}`);
    return item;
  };
  return {
    routes,
    item: need,
    edit: (key, fields) => write(need(key), fields),
    purge: key => { items.delete(key); },
    refuseNext: key => { refuse.add(key); },
  };
}
