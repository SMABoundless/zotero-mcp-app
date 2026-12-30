// A change that was saved can be undone even when the connection fails around
// it: partway through a change to many items, before Zotero's answer arrives,
// or while the item is read back. Through the real server, with Zotero
// replaced by a stand-in that remembers what is written to it.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { lastUndoable, statuses, type Change } from "../changes.js";
import { fakeLibrary, type FakeLibrary } from "./helpers/fake-library.js";
import { jsonOf, startHarness, type Call, type Harness } from "./helpers/harness.js";

interface Answer { ok?: boolean; error?: string; message?: string; changeId?: string; changed?: unknown; more?: boolean; reversed?: string[]; version?: number; item?: { title: string; version: number }; items?: { key: string }[]; collections?: { key: string }[]; changes?: { changeId: string; status: string; summary: string }[]; isError: boolean }
type Tool = (name: string, args?: Record<string, unknown>) => Promise<Answer>;

/** What happens to a request: `lost` is carried out but its answer never arrives; `unsent` never reaches Zotero */
type Fault = "lost" | "unsent" | "breaks down";
const RESET = "The connection to Zotero failed (ECONNRESET) before the change was confirmed";

/** Runs with a library whose connection fails where `fault` says so. `fault` is told how many writes came before. */
async function run(lib: FakeLibrary, body: (tool: Tool, h: Harness, fail: (fault: (call: Call, write: number) => Fault | undefined) => void) => Promise<void>): Promise<void> {
  const h = await startHarness(lib.routes);
  const inner = globalThis.fetch;
  let fault: (call: Call, write: number) => Fault | undefined = () => undefined;
  let writes = 0;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? "GET", url: new URL(input), headers: new Headers(init?.headers) };
    const what = fault(call, call.method === "GET" ? writes : writes++);
    const fails = (code: string) => new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
    if (what === "unsent") throw fails("ENOTFOUND");
    const res = await inner(input, init);
    if (what === "lost") throw fails("ECONNRESET");
    return what === "breaks down" ? new Response("<html>Bad gateway</html>", { status: 502, statusText: "Bad Gateway" }) : res;
  }) as typeof fetch;
  try {
    await body(async (name, args = {}) => {
      const result = await h.client.callTool({ name, arguments: args });
      return { ...jsonOf<Omit<Answer, "isError">>(result), isError: result.isError === true };
    }, h, next => { fault = next; writes = 0; });
    assert.deepEqual(h.unmatched.map(c => `${c.method} ${c.url.pathname}`), [], "requests with no canned reply");
  } finally {
    await h.close();
  }
}

const key = (n: number) => `ITEM${String(n).padStart(4, "0")}`;
const many = (n: number) => fakeLibrary(Array.from({ length: n }, (_, i) => ({ key: key(i + 1), data: { itemType: "book", title: `Book ${i + 1}`, dateAdded: new Date(Date.UTC(2021, 0, 1, 0, i)).toISOString(), tags: [{ tag: "old" }] } })));
const withTag = (lib: FakeLibrary, n: number, tag: string) => Array.from({ length: n }, (_, i) => lib.item(key(i + 1))).filter(i => (i.data.tags as { tag: string }[]).some(t => t.tag === tag)).length;
const record = (h: Harness): Change[] => (fs.existsSync(h.changeLog) ? fs.readFileSync(h.changeLog, "utf-8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Change) : []);

for (const [name, args, done] of [
  ["zotero_delete_tags", { tags: ["old"] }, "Removed the tag “old” from 50 items"],
  ["zotero_rename_tags", { tags: ["old"], newName: "new" }, "Renamed the tag “old” to “new” on 50 items"],
] as const) {
  test(`${name}: when a later request fails, what was already changed is recorded and undone`, async () => {
    const lib = many(120);
    await run(lib, async (tool, h, fail) => {
      fail((_c, write) => (write === 1 ? "unsent" : undefined));
      const changed = await tool(name, args);
      assert.deepEqual([changed.isError, changed.ok, changed.changed, changed.more], [true, false, 50, true]);
      assert.ok(changed.message!.startsWith(`${done}. zotero_undo puts`), changed.message);
      assert.match(changed.message!, /This stopped partway: Could not reach Zotero \(ENOTFOUND\), so this request was not carried out\. Check the network connection and try again\. 70 items not reached\. Call again for the rest\./);
      assert.equal(withTag(lib, 120, "old"), 70, "nothing is sent after the failure");
      assert.deepEqual([record(h).length, record(h)[0].summary, record(h)[0].steps.length], [1, done, 50]);

      const undo = await tool("zotero_undo");
      assert.equal(undo.isError, false);
      assert.equal(withTag(lib, 120, "old"), 120);
      assert.equal(withTag(lib, 120, "new"), 0);
    });
  });

  test(`${name}: items whose change was not confirmed are undone too`, async () => {
    const lib = many(120);
    await run(lib, async (tool, h, fail) => {
      fail((_c, write) => (write === 1 ? "lost" : undefined));
      const changed = await tool(name, args);
      assert.equal(changed.changed, 50, "only what Zotero confirmed is counted");
      assert.ok(changed.message!.includes(`This stopped partway: ${RESET}. 50 items may or may not have been changed: ${key(51)}, `), changed.message);
      assert.match(changed.message!, / 20 items not reached\. Call again for the rest\./);
      assert.equal(record(h)[0].summary, `${done} (and perhaps 50 items more, not confirmed by Zotero)`);
      assert.equal(withTag(lib, 120, "old"), 20);
      await tool("zotero_undo");
      assert.equal(withTag(lib, 120, "old"), 120);
      assert.equal(withTag(lib, 120, "new"), 0);
    });
  });
}

test("when nothing was sent, nothing is recorded and the error is as before", async () => {
  const lib = many(60);
  await run(lib, async (tool, h, fail) => {
    fail(call => (call.method === "POST" ? "unsent" : undefined));
    const changed = await tool("zotero_delete_tags", { tags: ["old"] });
    assert.equal(changed.error, "Could not reach Zotero (ENOTFOUND), so this request was not carried out. Check the network connection and try again.");
    assert.equal(record(h).length, 0);
  });
});

const ONE = () => fakeLibrary([
  { key: "ITEM0001", version: 7, data: { itemType: "book", title: "On trees", date: "1999", tags: [{ tag: "old" }], collections: ["COLL0001"] } },
  { key: "NOTE0001", version: 8, data: { itemType: "note", note: "<p>First</p>", parentItem: "ITEM0001", tags: [] } },
], { collections: [{ key: "COLL0001", name: "Trees" }, { key: "COLL0002", name: "Rivers" }], template: { itemType: "book", title: "", date: "", creators: [], tags: [], collections: [] } });

const SINGLE: [tool: string, args: Record<string, unknown>][] = [
  ["zotero_update_item", { itemKey: "ITEM0001", fields: { title: "On hills" } }],
  ["zotero_edit_note", { itemKey: "NOTE0001", note: "Second", mode: "append" }],
  ["zotero_add_tags", { itemKey: "ITEM0001", tags: ["new"] }],
  ["zotero_remove_tags", { itemKey: "ITEM0001", tags: ["old"] }],
  ["zotero_move_items", { itemKeys: ["ITEM0001"], addTo: ["COLL0002"], removeFrom: ["COLL0001"] }],
  ["zotero_update_collection", { collectionKey: "COLL0001", name: "Woods" }],
  ["zotero_trash", { itemKeys: ["ITEM0001"] }],
  ["zotero_trash", { collectionKeys: ["COLL0001"] }],
];
const contents = (lib: FakeLibrary) => structuredClone([lib.item("ITEM0001").data, lib.item("NOTE0001").data, lib.collection("COLL0001").data]);

for (const [name, args] of SINGLE) {
  test(`${name} ${Object.keys(args)[0]}: a change whose answer was lost is recorded, and undone if it was made`, async () => {
    for (const how of ["lost", "breaks down"] as const) {
      const lib = ONE();
      const start = contents(lib);
      await run(lib, async (tool, h, fail) => {
        fail(call => (call.method === "GET" ? undefined : how));
        const changed = await tool(name, args);
        const [line] = record(h);
        assert.equal(changed.isError, true);
        assert.equal(changed.error, `${how === "lost" ? RESET : "Zotero API 502 Bad Gateway"}, so the change may or may not have been made. Check the library before trying again. If it was made, zotero_undo reverses it (changeId ${line.id}).`);
        assert.match(line.summary, / \(not confirmed by Zotero\)$/);
        assert.notDeepEqual(contents(lib), start, "Zotero did carry it out");
        fail(() => undefined);
        assert.equal((await tool("zotero_undo")).isError, false);
        assert.deepEqual(contents(lib), start);
      });
    }
  });
}

test("undoing an unconfirmed change that was never made changes nothing", async () => {
  const lib = ONE();
  const start = contents(lib);
  await run(lib, async (tool, h, fail) => {
    // Sent, but the connection failed before Zotero did anything with it
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") throw new TypeError("fetch failed", { cause: Object.assign(new Error(), { code: "ECONNRESET" }) });
      return inner(input, init);
    }) as typeof fetch;
    await tool("zotero_update_item", { itemKey: "ITEM0001", fields: { title: "On hills" } });
    globalThis.fetch = inner;
    fail(() => undefined);
    const undo = await tool("zotero_undo");
    assert.match(undo.message!, /^Nothing needed changing: /);
    assert.deepEqual(contents(lib), start);
    assert.equal(h.calls.some(c => c.method !== "GET"), false);
  });
});

test("an edit is recorded when reading the item back fails", async () => {
  for (const [name, args] of SINGLE.slice(0, 2)) {
    const lib = ONE();
    const start = contents(lib);
    await run(lib, async (tool, h, fail) => {
      fail((call, write) => (call.method === "GET" && write === 1 ? "unsent" : undefined));
      const changed = await tool(name, args);
      assert.deepEqual([changed.isError, changed.ok], [false, true]);
      assert.match(changed.message!, /The change was saved, but reading it back failed, so this answer shows what was sent\.$/);
      if (changed.item) assert.equal(changed.item.title, "On hills");
      assert.equal(record(h)[0].id, changed.changeId);
      fail(() => undefined);
      assert.equal((await tool("zotero_undo")).isError, false);
      assert.deepEqual(contents(lib), start);
    });
  }
});

test("trashing items and then collections: the items are recorded when the collections fail", async () => {
  const lib = ONE();
  const start = contents(lib);
  await run(lib, async (tool, h, fail) => {
    fail((_c, write) => (write === 1 ? "unsent" : undefined));
    const changed = await tool("zotero_trash", { itemKeys: ["ITEM0001"], collectionKeys: ["COLL0001"] });
    assert.deepEqual([changed.isError, changed.items!.map(i => i.key), changed.collections], [true, ["ITEM0001"], []]);
    assert.match(changed.message!, /1 collection not reached\. Call again for the rest: what is already done is left as it is\./);
    assert.equal(record(h)[0].steps.length, 1);
    await tool("zotero_undo");
    assert.deepEqual(contents(lib), start);
  });
});

test("a restore is recorded when looking up the parent item fails", async () => {
  const lib = ONE();
  lib.edit("NOTE0001", { deleted: 1 });
  await run(lib, async (tool, h, fail) => {
    fail((call, write) => (call.method === "GET" && write === 1 ? "unsent" : undefined));
    const restored = await tool("zotero_restore_from_trash", { itemKeys: ["NOTE0001"] });
    assert.equal(restored.isError, false);
    assert.match(restored.message!, /What was restored belongs to ITEM0001, which could not be looked up/);
    assert.equal(record(h)[0].id, restored.changeId);
  });
});

for (const how of ["unsent", "lost"] as const) {
  test(`an undo that stops partway (${how}) is finished by asking again, and can itself be undone whole`, async () => {
    const lib = many(120);
    await run(lib, async (tool, _h, fail) => {
      // An earlier change, which asking again must not reach
      await tool("zotero_add_tags", { itemKey: key(1), tags: ["earlier"] });
      const change = await tool("zotero_delete_tags", { tags: ["old"] });
      fail((_c, write) => (write === 1 ? how : undefined));
      const first = await tool("zotero_undo");
      assert.equal(first.isError, true);
      assert.equal(first.reversed!.length, 50, "only what Zotero confirmed is said to be back");
      assert.match(first.message!, /^Partly undone: /);
      assert.ok(first.message!.includes(`To finish, run the undo again with changeId ${change.changeId}: what is already back is left as it is.`), first.message);
      fail(() => undefined);

      const second = await tool("zotero_undo");
      assert.equal(second.isError, false);
      assert.match(second.message!, /^Undid: Removed the tag “old” from 120 items\./);
      assert.equal(withTag(lib, 120, "old"), 120);
      assert.equal(withTag(lib, 120, "earlier"), 1);
      const status = async () => (await tool("zotero_list_changes")).changes!.find(c => c.changeId === change.changeId)!.status;
      assert.equal(await status(), "undone");

      const redo = await tool("zotero_undo", { changeId: second.changeId });
      assert.equal(redo.isError, false);
      assert.equal(withTag(lib, 120, "old"), 0, "all of it, the part the first undo put back included");
      assert.equal(await status(), "in effect");
    });
  });
}

test("an undo whose only request was not confirmed does not claim to have put anything back", async () => {
  const lib = ONE();
  const start = contents(lib);
  await run(lib, async (tool, _h, fail) => {
    await tool("zotero_update_item", { itemKey: "ITEM0001", fields: { title: "On hills" } });
    fail(call => (call.method === "POST" ? "lost" : undefined));
    const undo = await tool("zotero_undo");
    assert.deepEqual([undo.isError, undo.reversed], [true, []]);
    assert.match(undo.message!, /^It is not known whether “Changed title of “On trees”” was undone\./);
    fail(() => undefined);
    assert.equal((await tool("zotero_undo")).isError, false);
    assert.deepEqual(contents(lib), start);
    assert.match((await tool("zotero_undo")).message!, /^There is nothing left to undo/);
  });
});

test("a change whose undo stopped partway is still the one to undo; one partly undone for another reason is not", () => {
  const change = (id: string, more: Partial<Change> = {}): Change => ({ id, at: "", tool: "", library: { type: "user", id: "1" }, summary: "", steps: [], ...more });
  const base = [change("a"), change("b")];
  assert.equal(lastUndoable([...base, change("u", { undoes: "b", partial: true })])?.id, "a");
  const stopped = [...base, change("u", { undoes: "b", partial: true, interrupted: true })];
  assert.equal(lastUndoable(stopped)?.id, "b");
  assert.equal(statuses(stopped).get("b"), "partly undone");
  // Once the undo that stopped has itself been undone, the change stands whole again
  assert.equal(statuses([...stopped, change("r", { undoes: "u" })]).get("b"), "in effect");
  assert.equal(lastUndoable([...stopped, change("v", { undoes: "b" })])?.id, "a");
});
