// The pacer on its own, with a clock that only moves when the pacer sleeps, and
// then through the real server, to check what a tool says when Zotero is busy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPacer, headerSeconds, inBatches, MAX_CONCURRENT, MAX_PER_WRITE, REQUEST_TIMEOUT_MS, ZoteroBusy } from "../rate-limit.js";
import { startHarness, jsonOf, on, type Route } from "./helpers/harness.js";

interface Reply { status?: number; headers?: Record<string, string> }

/** A pacer whose replies come from a list, and whose waiting is recorded, not waited. */
function setUp(replies: Reply[], options: { maxWaitMs?: number } = {}) {
  let clock = 1_000_000;
  const slept: number[] = [];
  const sentAt: number[] = [];
  const queue = [...replies];
  const pacer = createPacer({
    now: () => clock,
    sleep: async (ms) => { slept.push(ms); clock += ms; },
    fetch: async () => {
      sentAt.push(clock);
      const reply = queue.shift() ?? {};
      return new Response(null, { status: reply.status ?? 200, headers: reply.headers });
    },
    ...options,
  });
  return { pacer, slept, sentAt, advance: (ms: number) => { clock += ms; } };
}

test("a header's seconds are read as a number or as a date", () => {
  const now = Date.parse("2026-12-15T10:00:00Z");
  assert.equal(headerSeconds("5", now), 5);
  assert.equal(headerSeconds("0", now), 0);
  assert.equal(headerSeconds("Tue, 15 Dec 2026 10:00:30 GMT", now), 30);
  assert.equal(headerSeconds("Tue, 15 Dec 2026 09:00:00 GMT", now), 0, "a time already past means no wait");
  for (const none of [null, "", "  ", "soon"]) assert.equal(headerSeconds(none, now), null);
});

test("a write is cut into pieces of 50, which is the most Zotero takes at once", () => {
  assert.equal(MAX_PER_WRITE, 50);
  assert.deepEqual(inBatches(Array.from({ length: 120 }, (_, i) => i)).map(b => [b[0], b.length]), [[0, 50], [50, 50], [100, 20]]);
  assert.deepEqual(inBatches([]), []);
  assert.deepEqual(inBatches([1, 2, 3], 2), [[1, 2], [3]]);
});

test("no more than four requests are out at the same time, and none is lost", async () => {
  assert.equal(MAX_CONCURRENT, 4);
  let out = 0;
  let most = 0;
  const finish: Array<() => void> = [];
  const pacer = createPacer({
    fetch: async () => {
      most = Math.max(most, ++out);
      await new Promise<void>((resolve) => finish.push(resolve));
      out--;
      return new Response(null, { status: 200 });
    },
  });
  const all = Promise.all(Array.from({ length: 11 }, (_, i) => pacer.fetch(`https://api.zotero.org/${i}`)));
  for (let done = 0; done < 11; done++) {
    while (finish.length === 0) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(out <= 4, `${out} requests out at once`);
    finish.shift()!();
  }
  assert.equal((await all).length, 11);
  assert.equal(most, 4, "and four are used when there is work for four");
});

test("a Backoff header, even on a reply that succeeded, holds back the next request", async () => {
  const { pacer, slept, sentAt } = setUp([{ headers: { Backoff: "3" } }, {}]);
  assert.equal((await pacer.fetch("u")).status, 200, "the reply that carried it is still used");
  assert.deepEqual(slept, []);
  await pacer.fetch("u");
  assert.deepEqual(slept, [3000]);
  assert.equal(sentAt[1] - sentAt[0], 3000);
});

test("each try gets its own time limit, which starts when it is sent and not while Zotero has asked for a wait", async (t) => {
  const events: string[] = [];
  const real = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => { events.push(`limit ${ms}`); return real(ms); });
  const signals: unknown[] = [];
  const pacer = createPacer({
    now: () => 0,
    sleep: async () => { events.push("wait"); pacer.reset(); },
    fetch: async (_url, init) => {
      events.push("send");
      signals.push(init?.signal);
      return new Response(null, signals.length === 1 ? { status: 429, headers: { "Retry-After": "5" } } : { status: 200 });
    },
  });
  await pacer.fetch("https://api.zotero.org/x", { method: "POST" });
  assert.deepEqual(events, [`limit ${REQUEST_TIMEOUT_MS}`, "send", "wait", `limit ${REQUEST_TIMEOUT_MS}`, "send"]);
  assert.ok(signals.every(s => s instanceof AbortSignal));
  assert.notEqual(signals[0], signals[1]);
});

test("a refused request is sent again after the time Zotero gives, or after longer and longer waits when it gives none", async () => {
  const given = setUp([{ status: 429, headers: { "Retry-After": "2" } }, { status: 200 }]);
  assert.equal((await given.pacer.fetch("u", { method: "POST" })).status, 200);
  assert.deepEqual(given.slept, [2000]);

  const none = setUp([{ status: 429 }, { status: 429 }, { status: 429 }, { status: 200 }]);
  assert.equal((await none.pacer.fetch("u")).status, 200);
  assert.deepEqual(none.slept, [1000, 2000, 4000]);

  const never = setUp([{ status: 429 }, { status: 429 }, { status: 429 }, { status: 429 }, { status: 200 }]);
  await assert.rejects(never.pacer.fetch("u"), (e: unknown) => e instanceof ZoteroBusy && /refused this request 4 times \(too many requests\), so it was not carried out/.test(e.message));
  assert.equal(never.sentAt.length, 4, "it stops asking");
});

test("after a 429 the requests go one at a time for a minute", async () => {
  let out = 0;
  let most = 0;
  let clock = 0;
  let first = true;
  const pacer = createPacer({
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    fetch: async () => {
      if (first) { first = false; return new Response(null, { status: 429, headers: { "Retry-After": "0" } }); }
      most = Math.max(most, ++out);
      await new Promise((resolve) => setImmediate(resolve));
      out--;
      return new Response(null, { status: 200 });
    },
  });
  await pacer.fetch("u");
  most = 0;
  await Promise.all([1, 2, 3, 4, 5].map(() => pacer.fetch("u")));
  assert.equal(most, 1);
  clock += 60_001;
  await Promise.all([1, 2, 3, 4, 5].map(() => pacer.fetch("u")));
  assert.equal(most, 4, "then four at a time again");
});

test("a 503 is sent again when Zotero says when, or when it is only a read", async () => {
  const maintenance = setUp([{ status: 503, headers: { "Retry-After": "4" } }, { status: 200 }]);
  assert.equal((await maintenance.pacer.fetch("u", { method: "PATCH" })).status, 200);
  assert.deepEqual(maintenance.slept, [4000]);

  const read = setUp([{ status: 503 }, { status: 200 }]);
  assert.equal((await read.pacer.fetch("u")).status, 200);

  const write = setUp([{ status: 503 }, { status: 200 }]);
  assert.equal((await write.pacer.fetch("u", { method: "POST" })).status, 503, "a write that may have been carried out is not sent twice");
  assert.equal(write.sentAt.length, 1);
});

test("other replies are passed on as they are, without a second try", async () => {
  for (const status of [200, 204, 304, 400, 403, 404, 409, 412, 413, 500]) {
    const { pacer, sentAt, slept } = setUp([{ status }]);
    assert.equal((await pacer.fetch("u")).status, status);
    assert.deepEqual([sentAt.length, slept.length], [1, 0], String(status));
  }
});

test("a wait too long for a tool call fails with the time to wait, and later requests are not sent until it is up", async () => {
  const { pacer, sentAt, slept, advance } = setUp([{ status: 429, headers: { "Retry-After": "90" } }, { status: 200 }, { headers: { Backoff: "600" } }, { status: 200 }]);
  await assert.rejects(pacer.fetch("u", { method: "POST" }), (e: unknown) =>
    e instanceof ZoteroBusy && e.waitSeconds === 90 && /asked this app to wait 90 seconds .* This request was refused and was not carried out\. Try again in about 90 seconds\./.test(e.message));
  advance(30_000);
  await assert.rejects(pacer.fetch("u"), (e: unknown) => e instanceof ZoteroBusy && e.waitSeconds === 60 && /This request was not sent\. Try again in about 60 seconds\./.test(e.message));
  assert.deepEqual([sentAt.length, slept.length], [1, 0], "nothing was sent while Zotero asked for quiet, and nothing was waited for");

  advance(45_000);
  assert.equal((await pacer.fetch("u")).status, 200);
  assert.deepEqual(slept, [15_000], "the last 15 seconds are short enough to wait out");
  assert.equal((await pacer.fetch("u")).status, 200);
  await assert.rejects(pacer.fetch("u"), /wait 10 minutes .* Try again in about 10 minutes\./);

  pacer.reset();
  assert.equal((await pacer.fetch("u")).status, 200);
});

// ── Through the server ────────────────────────────────────────────────────────

const book = { key: "ITEM0001", version: 3, data: { key: "ITEM0001", itemType: "book", title: "A Book", tags: [] }, meta: {} };

test("a tool carries on after Zotero asks it to wait a moment", async () => {
  let refusals = 2;
  const routes: Route[] = [
    { match: c => on("GET", "/users/111/items/top")(c) && refusals-- > 0, reply: "Rate limited", status: 429, headers: { "Retry-After": "0" } },
    { match: on("GET", "/users/111/items/top"), reply: [book], headers: { "Total-Results": "1", Backoff: "0" } },
  ];
  const { client, calls, close } = await startHarness(routes);
  try {
    const result = await client.callTool({ name: "zotero_search", arguments: { query: "book" } });
    assert.ok(!result.isError);
    assert.equal(jsonOf<{ items: { key: string }[] }>(result).items[0].key, "ITEM0001");
    assert.equal(calls.length, 3, "the same request, sent until it was answered");
    assert.ok(calls.every(c => c.url.href === calls[0].url.href));
  } finally {
    await close();
  }
});

test("when Zotero asks for a long wait, a change is not made and the tool says how long to wait", async () => {
  const routes: Route[] = [
    { match: on("GET", "/users/111/items/ITEM0001"), reply: book },
    { match: on("PATCH", "/users/111/items/ITEM0001"), reply: "Rate limited", status: 429, headers: { "Retry-After": "300" } },
  ];
  const { client, calls, close } = await startHarness(routes);
  try {
    const result = await client.callTool({ name: "zotero_add_tags", arguments: { itemKey: "ITEM0001", tags: ["x"] } });
    assert.equal(result.isError, true);
    assert.match(jsonOf<{ error: string }>(result).error, /^Zotero asked this app to wait 5 minutes before its next request.* This request was refused and was not carried out\. Try again in about 5 minutes\.$/);
    assert.equal(calls.filter(c => c.method === "PATCH").length, 1, "it is not sent again");

    const next = await client.callTool({ name: "zotero_search", arguments: {} });
    assert.equal(next.isError, true);
    assert.match(jsonOf<{ error: string }>(next).error, /This request was not sent\. Try again in about 5 minutes\./);
    assert.equal(calls.length, 2, "and nothing else is sent in the meantime");
    assert.equal(jsonOf<{ total: number }>(await client.callTool({ name: "zotero_list_changes", arguments: {} })).total, 0, "the change log can still be read, and shows no change");
  } finally {
    await close();
  }
});
