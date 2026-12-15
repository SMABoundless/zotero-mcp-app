// Item types, their fields and their creator types, through the real server
// with Zotero's replies canned.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ItemTypeResult } from "../server.js";
import { startHarness, jsonOf, on, type Call, type Route } from "./helpers/harness.js";

const TYPES = [
  { itemType: "book", localized: "Book" }, { itemType: "bookSection", localized: "Book Section" }, { itemType: "film", localized: "Film" },
  { itemType: "note", localized: "Note" }, { itemType: "computerProgram", localized: "Software" }, { itemType: "videoRecording", localized: "Video Recording" },
];
const FIELDS: Record<string, { field: string; localized: string }[]> = {
  film: [{ field: "title", localized: "Title" }, { field: "distributor", localized: "Distributor" }, { field: "runningTime", localized: "Running Time" }],
  bookSection: [{ field: "title", localized: "Title" }, { field: "bookTitle", localized: "Book Title" }],
  computerProgram: [{ field: "title", localized: "Title" }, { field: "versionNumber", localized: "Version" }],
  videoRecording: [{ field: "title", localized: "Title" }, { field: "studio", localized: "Studio" }],
};
const CREATORS: Record<string, { creatorType: string; localized: string }[]> = {
  film: [{ creatorType: "director", localized: "Director" }, { creatorType: "castMember", localized: "Cast Member" }, { creatorType: "producer", localized: "Producer" }],
  bookSection: [{ creatorType: "author", localized: "Author" }, { creatorType: "bookAuthor", localized: "Book Author" }, { creatorType: "editor", localized: "Editor" }],
  computerProgram: [{ creatorType: "programmer", localized: "Programmer" }],
  // As Zotero answers: its list starts with one creator type, its blank item has another
  videoRecording: [{ creatorType: "creator", localized: "Creator" }, { creatorType: "castMember", localized: "Cast Member" }, { creatorType: "director", localized: "Director" }],
};
const ON_BLANK: Record<string, string> = { videoRecording: "director" };
const template = (itemType: string) => ({
  itemType, ...Object.fromEntries((FIELDS[itemType] ?? []).map(f => [f.field, ""])),
  creators: [{ creatorType: ON_BLANK[itemType] ?? CREATORS[itemType]?.[0].creatorType, firstName: "", lastName: "" }], tags: [], collections: [], relations: {},
});
const typeOf = (c: Call): string => c.url.searchParams.get("itemType") ?? "";
const routes: Route[] = [
  { match: on("GET", "/itemTypes"), reply: TYPES },
  { match: on("GET", "/itemTypeFields"), reply: (c: Call) => FIELDS[typeOf(c)] },
  { match: on("GET", "/itemTypeCreatorTypes"), reply: (c: Call) => CREATORS[typeOf(c)] },
  { match: on("GET", "/items/new"), reply: (c: Call) => template(typeOf(c)) },
];

async function withServer(canned: Route[], run: (h: Awaited<ReturnType<typeof startHarness>>) => Promise<void>): Promise<void> {
  const harness = await startHarness(canned);
  try {
    await run(harness);
    assert.deepEqual(harness.unmatched.map(c => `${c.method} ${c.url.pathname}${c.url.search}`), [], "requests with no canned reply");
    assert.ok(harness.calls.every(c => c.method === "GET"), "asking about item types changes nothing");
    assert.ok(harness.calls.every(c => !c.headers.has("zotero-api-key") && !c.url.pathname.includes("/users/")), "nothing is asked of the user's library, and the key is not sent");
  } finally {
    await harness.close();
  }
}
const ask = async (client: Awaited<ReturnType<typeof startHarness>>["client"], args: Record<string, unknown> = {}) => {
  const result = await client.callTool({ name: "zotero_get_template", arguments: args });
  return { result, data: jsonOf<ItemTypeResult & { error?: string }>(result) };
};
const asked = (calls: Call[]): string[] => calls.map(c => `${c.url.pathname}${c.url.search}`);

test("with no type, the item types are listed by Zotero's names and the names it shows", async () => {
  await withServer(routes, async ({ client, calls }) => {
    const { result, data } = await ask(client);
    assert.ok(!result.isError);
    assert.deepEqual(data, {
      ok: true,
      itemTypes: [{ itemType: "book", name: "Book" }, { itemType: "bookSection", name: "Book Section" }, { itemType: "film", name: "Film" }, { itemType: "computerProgram", name: "Software" }, { itemType: "videoRecording", name: "Video Recording" }],
      message: "Give itemType for one type's fields and creator types. A note is not in this list: add one with zotero_add_note.",
    });
    assert.deepEqual(asked(calls), ["/itemTypes"]);
    assert.deepEqual((await ask(client, { itemType: "  " })).data.itemTypes?.length, 5, "an empty type is no type");
  });
});

test("a type gives its fields in order with their names, its creator types with the usual one first, and a blank item", async () => {
  await withServer(routes, async ({ client, calls }) => {
    const { result, data } = await ask(client, { itemType: "film" });
    assert.ok(!result.isError);
    assert.deepEqual(data, {
      ok: true, itemType: "film", name: "Film",
      fields: [{ field: "title", name: "Title" }, { field: "distributor", name: "Distributor" }, { field: "runningTime", name: "Running Time" }],
      creatorTypes: [{ creatorType: "director", name: "Director", primary: true }, { creatorType: "castMember", name: "Cast Member" }, { creatorType: "producer", name: "Producer" }],
      template: template("film"),
    });
    assert.deepEqual(asked(calls), ["/itemTypes", "/itemTypeFields?itemType=film", "/itemTypeCreatorTypes?itemType=film", "/items/new?itemType=film"]);

    const video = (await ask(client, { itemType: "videoRecording" })).data;
    assert.deepEqual(video.creatorTypes, [{ creatorType: "director", name: "Director", primary: true }, { creatorType: "creator", name: "Creator" }, { creatorType: "castMember", name: "Cast Member" }],
      "where Zotero's list and its blank item differ, the usual creator type is the blank item's");
  });
});

test("a type is found in any capitals, with spaces, or by the name Zotero shows", async () => {
  await withServer(routes, async ({ client, calls }) => {
    for (const itemType of ["BOOKSECTION", "Book Section", " book_section ", "book-section"]) {
      const { data } = await ask(client, { itemType });
      assert.deepEqual([data.ok, data.itemType, data.name, data.fields?.[1].field], [true, "bookSection", "Book Section", "bookTitle"], itemType);
    }
    const software = (await ask(client, { itemType: "software" })).data;
    assert.deepEqual([software.itemType, software.creatorTypes], ["computerProgram", [{ creatorType: "programmer", name: "Programmer", primary: true }]]);
    assert.ok(asked(calls).filter(u => u.includes("itemType=")).every(u => /itemType=(bookSection|computerProgram)$/.test(u)), "Zotero is asked by its own name for the type");
  });
});

test("a type Zotero does not have is refused with the types it has", async () => {
  await withServer(routes, async ({ client, calls }) => {
    const { result, data } = await ask(client, { itemType: "pamphlet" });
    assert.equal(result.isError, true);
    assert.deepEqual([data.ok, data.message, data.itemTypes?.length, data.template], [false, "“pamphlet” is not a Zotero item type. The types are: book, bookSection, film, computerProgram, videoRecording.", 5, undefined]);
    assert.deepEqual(asked(calls), ["/itemTypes"], "nothing more is asked");
  });
});

test("notes, files and annotations say why they have nothing to fill in, without asking Zotero", async () => {
  await withServer(routes, async ({ client, calls }) => {
    const note = await ask(client, { itemType: "Note" });
    assert.equal(note.result.isError, true);
    assert.equal(note.data.message, "A note has no fields of its own: add one with zotero_add_note, and read them with zotero_get_notes.");
    assert.equal((await ask(client, { itemType: "attachment" })).data.message, "This app does not add attachments, so there is nothing to fill in for one.");
    assert.equal((await ask(client, { itemType: "annotation" })).data.message, "This app does not add annotations, so there is nothing to fill in for one.");
    assert.equal(calls.length, 0);
  });
});

test("when Zotero cannot say, the tool fails and says what Zotero answered", async () => {
  const broken: Route[] = [{ match: on("GET", "/itemTypes"), reply: "Internal error", status: 500 }];
  await withServer(broken, async ({ client }) => {
    const { result, data } = await ask(client, { itemType: "book" });
    assert.equal(result.isError, true);
    assert.equal(data.ok, false);
    assert.match(data.error!, /Zotero API 500: Internal error/);
  });
  const half: Route[] = [routes[0], routes[1], { match: on("GET", "/itemTypeCreatorTypes"), reply: "Invalid item type 'film'", status: 400 }, routes[3]];
  await withServer(half, async ({ client }) => {
    const { result, data } = await ask(client, { itemType: "film" });
    assert.equal(result.isError, true);
    assert.match(data.error!, /Zotero API 400: Invalid item type 'film'/);
  });
});

test("the type is optional in what the tool takes", async () => {
  await withServer([], async ({ client }) => {
    const tool = (await client.listTools()).tools.find(t => t.name === "zotero_get_template")!;
    const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
    assert.deepEqual([Object.keys(schema.properties ?? {}), schema.required ?? []], [["itemType"], []]);
    assert.equal(tool.title, "Get Zotero item types and their fields");
    assert.equal(tool.annotations?.readOnlyHint, true);
  });
});
