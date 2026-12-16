// What the app may change, from its settings.
//
// The API key decides what Zotero allows. Within that, the app tells two kinds
// of change apart:
//
//   adding     a new item, note, tag or collection; putting an item into a
//              collection; adding to the end of a note; restoring from the trash.
//              Nothing that was in the library is lost. On when the server starts.
//   changing   overwriting or removing what is already there: a field's value,
//              a tag, a collection's name or place, a note's text, moving
//              something to the trash. Off when the server starts.
//
// The user turns either on or off for a library with the switches in the view
// (server.ts keeps them), and they go back to these defaults when the server
// starts again. Three settings draw the outer limits:
//
//   ZOTERO_READ_ONLY        1: the app offers no tool that changes a library.
//                           Not set: off, except when the server can be reached
//                           from other computers, where it is on.
//   ZOTERO_WRITE_LIBRARIES  the only libraries the app may change at all: "user",
//                           group numbers, or "all". Not set: every library.
//   ZOTERO_ALLOW_CHANGES    1: changing starts switched on as well, for a client
//                           that shows no view to switch it on in.

/** The two kinds of change the app tells apart */
export type ChangeKind = "add" | "change";

export interface WriteLimits {
  /** True when the app offers no tool that changes a library */
  readOnly: boolean;
  /** Why it is read only: the setting says so, the server is open to other computers, or the setting could not be understood */
  readOnlyBecause?: "setting" | "hosted" | "unclear";
  /** The libraries that may be changed at all: "all", or a list of "user" and group numbers */
  libraries: "all" | string[];
  /** True when ZOTERO_WRITE_LIBRARIES is not set, so that no library is left out */
  byDefault: boolean;
  /** True when changing and removing start switched on (ZOTERO_ALLOW_CHANGES=1). Adding always does. */
  changesAtStart: boolean;
  /** Settings that could not be understood, each with what was done about it */
  problems: string[];
}

const ON = new Set(["1", "true", "yes", "on"]);
const OFF = new Set(["0", "false", "no", "off"]);

/**
 * Reads the settings. `hosted` is true when the server accepts requests from
 * other computers. A setting that cannot be understood always falls on the
 * careful side.
 */
export function writeLimits(env: Record<string, string | undefined>, where: { hosted: boolean }): WriteLimits {
  const problems: string[] = [];

  let readOnly = where.hosted;
  let readOnlyBecause: WriteLimits["readOnlyBecause"] = where.hosted ? "hosted" : undefined;
  const asked = (env.ZOTERO_READ_ONLY ?? "").trim().toLowerCase();
  if (ON.has(asked)) {
    readOnly = true;
    readOnlyBecause = "setting";
  } else if (OFF.has(asked)) {
    readOnly = false;
    readOnlyBecause = undefined;
  } else if (asked) {
    readOnly = true;
    readOnlyBecause = "unclear";
    problems.push(`ZOTERO_READ_ONLY is “${(env.ZOTERO_READ_ONLY ?? "").trim()}”, which is neither on nor off. Until it is 1 or 0, the app changes nothing.`);
  }

  const start = (env.ZOTERO_ALLOW_CHANGES ?? "").trim().toLowerCase();
  const changesAtStart = ON.has(start);
  if (start && !changesAtStart && !OFF.has(start)) {
    problems.push(`ZOTERO_ALLOW_CHANGES is “${(env.ZOTERO_ALLOW_CHANGES ?? "").trim()}”, which is neither on nor off. Until it is 1 or 0, changes and removals start switched off.`);
  }

  const named = (env.ZOTERO_WRITE_LIBRARIES ?? "").split(",").map(s => s.trim()).filter(Boolean);
  if (named.length === 0) return { readOnly, readOnlyBecause, libraries: "all", byDefault: true, changesAtStart, problems };

  const user = (env.ZOTERO_USER_ID ?? "").trim();
  const libraries: string[] = [];
  let all = false;
  for (const name of named) {
    const lower = name.toLowerCase();
    if (lower === "all" || name === "*") all = true;
    else if (lower === "user" || (user && name === user)) libraries.push("user");
    else if (/^\d+$/.test(name)) libraries.push(name);
    else problems.push(`ZOTERO_WRITE_LIBRARIES names “${name}”, which is not "user", "all" or a group's number. It was left out.`);
  }
  return { readOnly, readOnlyBecause, libraries: all ? "all" : [...new Set(libraries)], byDefault: false, changesAtStart, problems };
}

/** Whether the settings let the app change this library at all ("user" or a group's number). The key must allow it too. */
export function withinLimits(limits: WriteLimits, library: string): boolean {
  return !limits.readOnly && (limits.libraries === "all" || limits.libraries.includes(library));
}

/** What is switched on for one library */
export interface Switches {
  /** Adding: new items, notes, tags and collections, and the like */
  additions: boolean;
  /** Changing and removing what is already there */
  changes: boolean;
}

/**
 * What may be done in a library now: nothing outside the limits; inside them,
 * what the user has switched, or else the state the server starts in.
 */
export function switchesFor(limits: WriteLimits, library: string, switched: Partial<Switches> | undefined): Switches {
  if (!withinLimits(limits, library)) return { additions: false, changes: false };
  return { additions: switched?.additions ?? true, changes: switched?.changes ?? limits.changesAtStart };
}
