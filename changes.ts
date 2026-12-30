// The app's own record of the changes it has made to a library, and how each
// is reversed. Zotero's Web API has no undo, so the app keeps one: every tool
// that changes a library writes down what it did, with the values before and
// after, and zotero_undo works from that record.
//
// The record is a file on the computer the server runs on, one change per line,
// only ever added to. Nothing here talks to Zotero.
import fs from "node:fs/promises";
import path from "node:path";

/** A tag as Zotero stores it on an item; type 1 is a tag Zotero added from the source's keywords */
export interface TagRef { tag: string; type?: number }

/**
 * What a step was done to. A step with no `object` was done to an item. With
 * `object: "collection"` it was done to a collection: `itemKey` is then the
 * collection's key and `title` its name. The names of the two fields are kept
 * as they were first written, so that a record made before collections could
 * be changed still reads.
 */
interface On { itemKey: string; title: string; object?: "collection" }

/** One thing a change did to one item, or to one collection */
export type Step =
  /** It was added. Reversed by moving it to the trash. */
  | (On & { kind: "created" })
  /** It was moved to the trash. Reversed by restoring it. */
  | (On & { kind: "trashed" })
  /** It was restored from the trash. Reversed by moving it back there. */
  | (On & { kind: "restored" })
  /** Fields were given new values. `from` and `to` are the values as Zotero stored them. For a collection the fields are `name` and `parentCollection`. */
  | (On & { kind: "fields"; changes: { field: string; from: unknown; to: unknown }[] })
  /** An item's tags */
  | { kind: "tags"; itemKey: string; title: string; object?: undefined; added: TagRef[]; removed: TagRef[] }
  /** The collections an item is in */
  | { kind: "collections"; itemKey: string; title: string; object?: undefined; added: string[]; removed: string[] };

/** True when the step was done to a collection, not to an item. */
export const onCollection = (step: Step): boolean => step.object === "collection";

export interface Change {
  id: string;
  /** When it was made, as an ISO date and time */
  at: string;
  /** The tool that made it */
  tool: string;
  library: { type: "user" | "group"; id: string };
  /** One line a person can read */
  summary: string;
  steps: Step[];
  /** For an undo: the change it reversed */
  undoes?: string;
  /** For an undo: true when part of that change could not be reversed */
  partial?: boolean;
  /** For an undo: true when it stopped partway, so that it is still to be finished. Always `partial` too. */
  interrupted?: boolean;
}

export type ChangeStatus = "in effect" | "undone" | "partly undone";

// ── The file ──────────────────────────────────────────────────────────────────

export const CHANGE_LOG_FILE = "changes.jsonl";

/**
 * Where the record is kept: the ZOTERO_CHANGE_LOG setting, or a file beside the
 * app's other settings. Null when the setting is "off".
 */
export function changeLogPath(env: Record<string, string | undefined>, appDir: string): string | null {
  const set = (env.ZOTERO_CHANGE_LOG ?? "").trim();
  if (/^(off|none|false|0)$/i.test(set)) return null;
  if (!set) return path.join(appDir, CHANGE_LOG_FILE);
  const file = set.startsWith("~/") ? path.join(env.HOME ?? env.USERPROFILE ?? "", set.slice(2)) : set;
  return path.resolve(appDir, file);
}

/** Makes sure the record can be added to, before a change is made that would need it. Throws if it cannot. */
export async function checkWritable(file: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // The record holds titles and field values from the library, so only its owner may read it
  const handle = await fs.open(file, "a", 0o600);
  await handle.close();
}

export async function appendChange(file: string, change: Change): Promise<void> {
  await fs.appendFile(file, JSON.stringify(change) + "\n", { mode: 0o600 });
}

const isChange = (value: unknown): value is Change => {
  const c = value as Change | null;
  return !!c && typeof c === "object" && typeof c.id === "string" && typeof c.at === "string" && Array.isArray(c.steps)
    && !!c.library && typeof c.library.id === "string";
};

/** Every change in the record, the oldest first. A line that cannot be read is counted, not fatal. */
export async function readChanges(file: string): Promise<{ changes: Change[]; unreadable: number }> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { changes: [], unreadable: 0 };
    throw e;
  }
  const changes: Change[] = [];
  let unreadable = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isChange(parsed)) changes.push(parsed);
      else unreadable++;
    } catch {
      unreadable++;
    }
  }
  return { changes, unreadable };
}

/** A new id: short enough to say, and in the order the changes were made. */
export function newChangeId(now = Date.now(), random = Math.random()): string {
  return `c${now.toString(36)}${Math.floor(random * 1296).toString(36).padStart(2, "0")}`;
}

// ── What is undone, and what would be undone next ─────────────────────────────

/**
 * Whether each change still stands. A change is undone when an undo of it
 * stands; an undo that was itself undone no longer counts, which is how a
 * change is put back. An undo that stopped partway counts only until the change
 * is undone again: the later undo takes over what it had done (unfinishedUndo).
 */
export function statuses(changes: Change[]): Map<string, ChangeStatus> {
  const undosOf = new Map<string, Change[]>();
  for (const c of changes) {
    if (c.undoes) undosOf.set(c.undoes, [...(undosOf.get(c.undoes) ?? []), c]);
  }
  const out = new Map<string, ChangeStatus>();
  // An undo always comes after what it reverses, so the newest are settled first
  for (const c of [...changes].reverse()) {
    const undos = undosOf.get(c.id) ?? [];
    const standing = undos.filter((u, i) => out.get(u.id) === "in effect" && !(u.interrupted && i < undos.length - 1));
    out.set(c.id, standing.length === 0 ? "in effect" : standing.some(u => !u.partial) ? "undone" : "partly undone");
  }
  return out;
}

/** The undo of this change that stopped partway and has yet to be finished, if there is one. */
export function unfinishedUndo(changes: Change[], id: string, status = statuses(changes)): Change | undefined {
  const last = [...changes].reverse().find(c => c.undoes === id);
  return last?.interrupted && status.get(last.id) === "in effect" ? last : undefined;
}

/**
 * The change a plain "undo" reverses: the newest one that still stands and is
 * not itself an undo. One whose undo stopped partway still stands, so that
 * asking again finishes it and does not go on to the change before it.
 */
export function lastUndoable(changes: Change[]): Change | undefined {
  const status = statuses(changes);
  return [...changes].reverse().find(c => !c.undoes && (status.get(c.id) === "in effect" || !!unfinishedUndo(changes, c.id, status)));
}

// ── Reversing one step ────────────────────────────────────────────────────────

/** Equal in value, whatever order an object's keys come in; a field with nothing in it equals an empty one. */
export function sameValue(a: unknown, b: unknown): boolean {
  const flat = (v: unknown): unknown => {
    if (v === undefined || v === null) return "";
    if (Array.isArray(v)) return v.map(flat);
    if (typeof v === "object") return Object.fromEntries(Object.keys(v as object).sort().map(k => [k, flat((v as Record<string, unknown>)[k])]));
    return v;
  };
  return JSON.stringify(flat(a)) === JSON.stringify(flat(b));
}

export interface UndoPlan {
  /** What to send to Zotero for this item; empty when there is nothing to do */
  patch: Record<string, unknown>;
  /** What the undo does, written as a step of its own so the undo can be reversed in turn. Null when it does nothing. */
  done: Step | null;
  /** Parts that are already as they were before the change. Not a failure. */
  already: string[];
  /** Parts left alone, and why */
  skipped: { what: string; reason: string }[];
}

const CHANGED_SINCE = "it has been changed again since, so it was left as it is";

/**
 * How to reverse one step, given the item as it is now. Only what the step did
 * is reversed, and only where the item is still as the step left it: a value
 * edited since is never overwritten.
 *
 * `collections` holds the keys of the collections that still exist; null when
 * that is not known. `current` is the item, or for a step done to a
 * collection, the collection, as Zotero holds it now.
 */
export function planUndo(step: Step, current: Record<string, unknown>, collections: Set<string> | null = null): UndoPlan {
  const plan: UndoPlan = { patch: {}, done: null, already: [], skipped: [] };
  const { itemKey, title } = step;
  const inTrash = Boolean(current.deleted);
  // Zotero marks an item in the trash with 1 and a collection with true
  const on = step.object === "collection" ? { object: "collection" as const } : {};
  const [trash, restore] = step.object === "collection" ? [true, false] : [1, 0];

  if (step.kind === "created" || step.kind === "restored") {
    if (inTrash) plan.already.push("already in the trash");
    else { plan.patch.deleted = trash; plan.done = { kind: "trashed", itemKey, title, ...on }; }
    return plan;
  }
  if (step.kind === "trashed") {
    if (!inTrash) plan.already.push("already out of the trash");
    else { plan.patch.deleted = restore; plan.done = { kind: "restored", itemKey, title, ...on }; }
    return plan;
  }
  if (step.kind === "fields") {
    const back: { field: string; from: unknown; to: unknown }[] = [];
    for (const { field, from, to } of step.changes) {
      if (sameValue(current[field], to)) {
        // A collection can only go back inside a collection that is still there
        if (step.object === "collection" && field === "parentCollection" && typeof from === "string" && collections && !collections.has(from)) {
          plan.skipped.push({ what: "where it sits", reason: `the collection it was in (${from}) no longer exists, so it was left where it is` });
          continue;
        }
        plan.patch[field] = from; back.push({ field, from: to, to: from });
      }
      else if (sameValue(current[field], from)) plan.already.push(`${describeField(step, field)} is already as it was`);
      else plan.skipped.push({ what: describeField(step, field), reason: CHANGED_SINCE });
    }
    // A collection renamed and then put back is named in the record by the name it had when the undo was made
    if (back.length > 0) plan.done = { kind: "fields", itemKey, title: step.object === "collection" && typeof current.name === "string" ? current.name : title, ...on, changes: back };
    return plan;
  }
  if (step.kind === "tags") {
    const have = Array.isArray(current.tags) ? (current.tags as TagRef[]) : [];
    const names = new Set(have.map(t => t.tag));
    const unwanted = new Set(step.added.map(t => t.tag));
    const takeOff = have.filter(t => unwanted.has(t.tag));
    const putBack = step.removed.filter(t => !names.has(t.tag));
    if (takeOff.length === 0 && putBack.length === 0) { plan.already.push("its tags are already as they were"); return plan; }
    plan.patch.tags = [...have.filter(t => !unwanted.has(t.tag)), ...putBack];
    plan.done = { kind: "tags", itemKey, title, added: putBack, removed: takeOff };
    return plan;
  }
  // collections
  const have = Array.isArray(current.collections) ? (current.collections as string[]) : [];
  const takeOut = step.added.filter(k => have.includes(k));
  const putBack: string[] = [];
  for (const key of step.removed) {
    if (have.includes(key)) continue;
    if (collections && !collections.has(key)) plan.skipped.push({ what: `collection ${key}`, reason: "this collection no longer exists, so the item was not put back in it" });
    else putBack.push(key);
  }
  if (takeOut.length === 0 && putBack.length === 0) {
    if (plan.skipped.length === 0) plan.already.push("its collections are already as they were");
    return plan;
  }
  plan.patch.collections = [...have.filter(k => !takeOut.includes(k)), ...putBack];
  plan.done = { kind: "collections", itemKey, title, added: putBack, removed: takeOut };
  return plan;
}

// ── Saying what a change did ──────────────────────────────────────────────────

const quoted = (value: unknown, max = 60): string => {
  const text = typeof value === "string" ? value
    : Array.isArray(value) ? value.map(v => (v && typeof v === "object" ? creatorName(v as Record<string, unknown>) : String(v))).join("; ")
    : value === undefined || value === null ? "" : String(value);
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "(empty)";
  return `“${flat.length > max ? `${flat.slice(0, max - 1)}…` : flat}”`;
};

const creatorName = (c: Record<string, unknown>): string =>
  typeof c.name === "string" ? c.name : [c.firstName, c.lastName].filter(Boolean).join(" ");

const names = (tags: TagRef[]): string => tags.map(t => t.tag).join(", ");

/** A field as it is called when something is said about it: a collection's parent is where it sits. */
const describeField = (step: Step, field: string): string => (step.object === "collection" && field === "parentCollection" ? "where it sits" : field);

/** Where a collection sits: inside another, named by its key, or at the top level, which Zotero stores as false. */
const place = (parent: unknown): string => (typeof parent === "string" && parent ? `inside ${parent}` : "the top level");

/** A note's text is too long to quote before and after, and its start is often the same in both: its length is said instead. */
const noteChange = (from: unknown, to: unknown): string => {
  const size = (v: unknown): string => (typeof v === "string" ? v.length : 0).toLocaleString("en-US");
  return `text changed, from ${size(from)} to ${size(to)} characters`;
};

/** One step in words: which item or collection, and what happened to it. */
export function describeStep(step: Step): string {
  const item = `${step.object === "collection" ? "collection " : ""}${step.itemKey} ${quoted(step.title)}`;
  switch (step.kind) {
    case "created":  return `${item}: ${step.object === "collection" ? "created" : "added to the library"}`;
    case "trashed":  return `${item}: moved to the trash`;
    case "restored": return `${item}: restored from the trash`;
    case "fields":   return `${item}: ${step.changes.map(c => (step.object === "collection" && c.field === "parentCollection"
      ? `moved from ${place(c.from)} to ${place(c.to)}` : c.field === "note" ? noteChange(c.from, c.to) : `${c.field} ${quoted(c.from)} → ${quoted(c.to)}`)).join("; ")}`;
    case "tags":     return `${item}: ${[step.added.length > 0 ? `tags added: ${names(step.added)}` : "", step.removed.length > 0 ? `tags removed: ${names(step.removed)}` : ""].filter(Boolean).join("; ")}`;
    case "collections": return `${item}: ${[step.added.length > 0 ? `added to ${step.added.join(", ")}` : "", step.removed.length > 0 ? `taken out of ${step.removed.join(", ")}` : ""].filter(Boolean).join("; ")}`;
  }
}

/** A change's steps in words, cut short when there are many. */
export function describeSteps(steps: Step[], max = 10): string[] {
  const lines = steps.slice(0, max).map(describeStep);
  return steps.length > max ? [...lines, `and ${steps.length - max} more`] : lines;
}
