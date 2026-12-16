// What a host learns about the server before any tool is called (its version,
// its instructions, each tool's title), and the status tool.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { APP_VERSION, INSTRUCTIONS_LIMIT, READING_VERBS, SHOWING_VERBS, WRITING_VERBS, instructionsFor } from "../server.js";
import { startHarness, jsonOf, on, type Route } from "./helpers/harness.js";

const ROOT = path.dirname(import.meta.dirname);

interface Status {
  ok: boolean; message: string; app: { name: string; version: string };
  account?: { userID: string; username: string };
  permissions?: { read: boolean; write: boolean; notes: boolean; files: boolean };
  libraries: { library: string; type: string; name: string; configured: boolean; default: boolean; read: boolean; write: boolean; keyAllowsWrite: boolean; additions: boolean; changes: boolean }[];
  writing: { readOnly: boolean; libraries: "all" | string[]; changesAtStart: boolean; said: string };
  undo: { recording: boolean; file?: string; changes?: number };
  problems: string[];
}

const keyInfo = (over: Record<string, unknown> = {}) => ({
  key: "test-key-not-real", userID: 111, username: "ada", displayName: "",
  access: { user: { library: true, files: true, notes: true, write: true }, groups: { all: { library: true, write: true } } }, ...over,
});
const group = (id: number, name: string, data: Record<string, unknown> = {}, isAdmin = false) =>
  ({ id, version: 1, data: { id, name, owner: 999, libraryEditing: "members", ...data }, meta: { numItems: 3, isAdmin } });

async function status(routes: Route[], env: Parameters<typeof startHarness>[1] = {}) {
  const harness = await startHarness(routes, env);
  try {
    const result = await harness.client.callTool({ name: "zotero_status", arguments: {} });
    assert.deepEqual(harness.unmatched.map(c => `${c.method} ${c.url.pathname}`), [], "requests with no canned reply");
    assert.ok(harness.calls.every(c => c.method === "GET"), "status only reads");
    const text = JSON.stringify(result);
    assert.equal(text.includes("test-key-not-real"), false, "the API key is never part of the answer");
    return { data: jsonOf<Status>(result), isError: result.isError === true, calls: harness.calls, changeLog: harness.changeLog };
  } finally {
    await harness.close();
  }
}

test("the version is the same everywhere it is written", async () => {
  const { client, close } = await startHarness([]);
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf-8")) as { version: string };
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf-8")) as { version: string; packages: Record<string, { version: string }> };
    const view = /new App\(\{ name: "Zotero Library", version: "([^"]+)" \}\)/.exec(fs.readFileSync(path.join(ROOT, "src/mcp-app.tsx"), "utf-8"))?.[1];
    assert.deepEqual([client.getServerVersion()?.version, pkg.version, lock.version, lock.packages[""].version, view], Array(5).fill(APP_VERSION));
  } finally {
    await close();
  }
});

test("the server says once what holds for every tool", async () => {
  const { client, close } = await startHarness([]);
  try {
    const instructions = client.getInstructions() ?? "";
    for (const rule of [/default library/, /zotero_status lists the libraries/, /titles begin with Add, Update, Move, Remove, Rename, Restore or Undo/, /Zotero's trash, which this server cannot empty/, /get the user's go-ahead/,
      /Nothing is ever deleted for good/, /zotero_undo reverses/, /Do not write them yourself/, /asked the app to wait/]) {
      assert.match(instructions, rule);
    }
    const { tools } = await client.listTools();
    const libraryNotes = new Set(tools.map(t => (t.inputSchema as { properties?: Record<string, { description?: string }> }).properties?.library?.description).filter(Boolean));
    assert.equal(libraryNotes.size, 1, "the library argument is described the same way on every tool");
    assert.ok([...libraryNotes][0]!.length < 110, "and briefly, because the rule is in the instructions");
  } finally {
    await close();
  }
});

test("the instructions are short however the server is set up", () => {
  // A host may cut instructions that run long, and every conversation carries them
  const libraries = ["all", ["222"]] as const;
  for (const readOnly of [false, true]) {
    for (const changesAtStart of [false, true]) {
      for (const which of libraries) {
        const said = instructionsFor({ readOnly, changesAtStart, libraries: which === "all" ? "all" : [...which] });
        assert.ok(said.length < INSTRUCTIONS_LIMIT, `${said.length} characters with readOnly ${readOnly}, changesAtStart ${changesAtStart}, libraries ${JSON.stringify(which)}`);
      }
    }
  }
});

test("every tool has a title whose first word says whether it reads or writes", async () => {
  const { client, close } = await startHarness([]);
  try {
    // The tools a host offers the model; the view's own switch is not one of them
    const tools = (await client.listTools()).tools.filter(t => (t._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility?.includes("model") !== false);
    assert.equal(tools.length, 32);
    const titles = tools.map(t => t.title ?? "");
    assert.equal(new Set(titles).size, tools.length, "no two tools share a title");
    for (const tool of tools) {
      const first = (tool.title ?? "").split(" ")[0];
      assert.match(tool.title ?? "", /Zotero/, tool.name);
      // A tool that neither only reads nor writes shows something in the Zotero program: doing it twice is the same as once
      const verbs = tool.annotations?.readOnlyHint ? READING_VERBS : tool.annotations?.idempotentHint ? SHOWING_VERBS : WRITING_VERBS;
      assert.ok(verbs.includes(first), `${tool.name}: “${tool.title}” should begin with one of ${verbs.join(", ")}`);
    }
    assert.equal(new Set([...READING_VERBS, ...WRITING_VERBS, ...SHOWING_VERBS]).size, READING_VERBS.length + WRITING_VERBS.length + SHOWING_VERBS.length, "no verb is in two lists");
  } finally {
    await close();
  }
});

test("status reports the account, each library with what may be done in it, and undo", async () => {
  const routes: Route[] = [
    { match: on("GET", "/keys/current"), reply: keyInfo() },
    { match: on("GET", "/users/111/groups"), reply: [group(222, "Reading Group"), group(333, "Closed Group", { libraryEditing: "admins" }), group(444, "My Own Group", { libraryEditing: "admins", owner: 111 })] },
  ];
  const { data, isError, calls, changeLog } = await status(routes, { ZOTERO_GROUP_IDS: "222" });
  assert.equal(isError, false);
  assert.deepEqual([data.ok, data.problems], [true, []]);
  assert.deepEqual(data.app, { name: "Zotero Library", version: APP_VERSION });
  assert.deepEqual(data.account, { userID: "111", username: "ada" });
  assert.deepEqual(data.permissions, { read: true, write: true, notes: true, files: true });
  assert.deepEqual(data.libraries, [
    { library: "user", type: "user", name: "My Library", configured: true, default: true, read: true, write: true, keyAllowsWrite: true, additions: true, changes: true },
    { library: "222", type: "group", name: "Reading Group", configured: true, default: false, read: true, write: true, keyAllowsWrite: true, additions: true, changes: true },
    { library: "333", type: "group", name: "Closed Group", configured: false, default: false, read: true, write: false, keyAllowsWrite: false, additions: false, changes: false },
    { library: "444", type: "group", name: "My Own Group", configured: false, default: false, read: true, write: true, keyAllowsWrite: true, additions: true, changes: true },
  ], "a group that only its admins may change is not writable for a member");
  assert.deepEqual(data.writing, { readOnly: false, libraries: "all", changesAtStart: true, said: "This server may add to, change and remove from every library the key allows (ZOTERO_ALLOW_CHANGES=1). The user can switch either off for a library in the Zotero view." });
  assert.deepEqual(data.undo, { recording: true, file: changeLog, changes: 0 });
  assert.equal(data.message, "Zotero is reachable as ada. The key can read 4 libraries and change 3 libraries. This server may add to, change and remove from every library the key allows (ZOTERO_ALLOW_CHANGES=1). The user can switch either off for a library in the Zotero view. Changes are recorded for undo (0 so far).");
  assert.deepEqual(calls.map(c => c.url.pathname), ["/keys/current", "/users/111/groups"]);
  assert.ok(calls.every(c => c.headers.get("Zotero-API-Key") === "test-key-not-real"));
});

test("a key Zotero refuses, or no key, is reported with what to do, and nothing else is asked", async () => {
  const refused = await status([{ match: on("GET", "/keys/current"), reply: "Invalid key", status: 403 }], { ZOTERO_GROUP_IDS: "222" });
  assert.equal(refused.data.ok, false);
  assert.match(refused.data.problems[0], /Zotero does not accept the API key.*zotero\.org\/settings\/keys/);
  assert.equal(refused.data.account, undefined);
  assert.deepEqual(refused.data.libraries.map(l => [l.library, l.configured, l.read]), [["user", true, false], ["222", true, false]], "the settings are still shown");
  assert.equal(refused.calls.length, 1);

  const none = await status([], { ZOTERO_API_KEY: undefined });
  assert.match(none.data.problems[0], /^ZOTERO_API_KEY is not set/);
  assert.equal(none.calls.length, 0);
});

test("settings that do not fit the key are each named", async () => {
  const routes: Route[] = [
    { match: on("GET", "/keys/current"), reply: keyInfo({ userID: 555, access: { user: { library: true }, groups: { "222": { library: true, write: false } } } }) },
    { match: on("GET", "/users/555/groups"), reply: [group(222, "Reading Group"), group(666, "Not Allowed")] },
  ];
  const { data } = await status(routes, { ZOTERO_GROUP_IDS: "222,666,777", ZOTERO_DEFAULT_LIBRARY: "888" });
  assert.equal(data.ok, false);
  assert.deepEqual(data.permissions, { read: true, write: false, notes: false, files: false });
  assert.deepEqual(data.libraries.map(l => [l.library, l.read, l.write]), [["user", true, false], ["222", true, false], ["666", false, false], ["777", false, false]]);
  assert.equal(data.problems.length, 4);
  assert.match(data.problems[0], /ZOTERO_USER_ID is 111, but this key belongs to user 555/);
  assert.match(data.problems[1], /Group 777 is named in ZOTERO_GROUP_IDS, but this account is not a member of it/);
  assert.match(data.problems[2], /The key may not read the group “Not Allowed” \(666\)/);
  assert.match(data.problems[3], /The default library \(ZOTERO_DEFAULT_LIBRARY=888\) is not one this key can reach/);
  assert.match(data.message, /The key can read 2 libraries and change 0 libraries\./);
});

test("status says when Zotero has asked the app to wait, and when undo is off", async () => {
  const busy = await status([{ match: on("GET", "/keys/current"), reply: "Rate limited", status: 429, headers: { "Retry-After": "300" } }]);
  assert.equal(busy.data.ok, false);
  assert.match(busy.data.problems[0], /^Zotero asked this app to wait 5 minutes/);

  const off = await status([{ match: on("GET", "/keys/current"), reply: keyInfo() }, { match: on("GET", "/users/111/groups"), reply: [] }], { ZOTERO_CHANGE_LOG: "off" });
  assert.deepEqual(off.data.undo, { recording: false });
  assert.equal(off.data.message, "Zotero is reachable as ada. The key can read 1 library and change it. This server may add to, change and remove from every library the key allows (ZOTERO_ALLOW_CHANGES=1). The user can switch either off for a library in the Zotero view. Undo is off (ZOTERO_CHANGE_LOG=off): changes are made without a record.");
});

test("status says what is switched on in each library, which libraries the settings leave out, and names a setting that does not fit the key", async () => {
  const routes: Route[] = [
    { match: on("GET", "/keys/current"), reply: keyInfo() },
    { match: on("GET", "/users/111/groups"), reply: [group(222, "Reading Group"), group(333, "Closed Group", { libraryEditing: "admins" })] },
  ];
  // Nothing set: every library the key allows may be added to, and changing waits for the user's switch
  const asItStarts = await status(routes, { ZOTERO_ALLOW_CHANGES: undefined });
  assert.deepEqual([asItStarts.data.ok, asItStarts.data.problems], [true, []]);
  assert.deepEqual(asItStarts.data.libraries.map(l => [l.library, l.write, l.additions, l.changes]), [["user", true, true, false], ["222", true, true, false], ["333", false, false, false]]);
  const said = "This server may add to every library the key allows. Changing or removing what is already there is off until the user switches it on for a library in the Zotero view, and goes off again when the server starts again.";
  assert.deepEqual(asItStarts.data.writing, { readOnly: false, libraries: "all", changesAtStart: false, said });
  assert.equal(asItStarts.data.message, `Zotero is reachable as ada. The key can read 3 libraries and change 2 libraries. ${said} Changes are recorded for undo (0 so far).`);

  // What the user has switched in the view is reported until the server starts again
  const harness = await startHarness(routes, { ZOTERO_ALLOW_CHANGES: undefined });
  try {
    await harness.client.callTool({ name: "zotero_allow", arguments: { changes: true, library: "222" } });
    await harness.client.callTool({ name: "zotero_allow", arguments: { additions: false } });
    const now = jsonOf<Status>(await harness.client.callTool({ name: "zotero_status", arguments: {} }));
    assert.deepEqual(now.libraries.map(l => [l.library, l.additions, l.changes]), [["user", false, false], ["222", true, true], ["333", false, false]]);
    assert.equal(now.message, `Zotero is reachable as ada. The key can read 3 libraries and change 2 libraries. ${said} ` +
      "Switched by the user for now: changes and removals are on for “Reading Group” (group 222); additions are off for “My Library”. Changes are recorded for undo (0 so far).");
  } finally {
    await harness.close();
  }

  // A list: only the libraries on it, by name
  const listed = await status(routes, { ZOTERO_WRITE_LIBRARIES: "user", ZOTERO_ALLOW_CHANGES: undefined });
  assert.deepEqual(listed.data.libraries.map(l => [l.write, l.additions, l.keyAllowsWrite]), [[true, true, true], [false, false, true], [false, false, false]]);
  assert.equal(listed.data.writing.said, "This server may add to only “My Library” (ZOTERO_WRITE_LIBRARIES). " +
    "Changing or removing what is already there is off until the user switches it on for a library in the Zotero view, and goes off again when the server starts again.");
  assert.equal(listed.data.ok, true);

  // A list that names what the key cannot change, what it cannot reach, and what is not a library
  const odd = await status(routes, { ZOTERO_WRITE_LIBRARIES: "222,333,999,the reading group" });
  assert.equal(odd.data.ok, false);
  assert.deepEqual(odd.data.problems, [
    "ZOTERO_WRITE_LIBRARIES names “the reading group”, which is not \"user\", \"all\" or a group's number. It was left out.",
    "ZOTERO_WRITE_LIBRARIES names “Closed Group” (group 333), but the key may not change it. Allow that at zotero.org/settings/keys, or take it off the list.",
    "ZOTERO_WRITE_LIBRARIES names group 999, which this key cannot reach.",
  ]);
  assert.deepEqual(odd.data.libraries.map(l => [l.library, l.write]), [["user", false], ["222", true], ["333", false]]);

  // Read only: nothing may be changed, whatever the key and the list say
  const readOnly = await status(routes, { ZOTERO_READ_ONLY: "1" });
  assert.deepEqual([readOnly.data.ok, readOnly.data.libraries.map(l => l.write), readOnly.data.libraries.map(l => l.keyAllowsWrite)], [true, [false, false, false], [true, true, false]]);
  assert.deepEqual(readOnly.data.writing, { readOnly: true, libraries: [], changesAtStart: true, said: "This server is set to read only (ZOTERO_READ_ONLY=1), so it changes nothing in Zotero." });
});
