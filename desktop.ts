// Showing things in the Zotero program on the computer this server runs on.
//
// The Web API cannot reach the Zotero program, but the program answers links
// that begin zotero://: one kind selects an item or a collection in its
// window, another opens a file in its reader. This file knows how to hand
// such a link to the computer, and nothing else: the links are made in
// notes.ts and the tools in server.ts.
//
// It works only where the server and Zotero are on the same computer, which
// is the case when a desktop app starts the server. Only macOS is supported.
import { execFile } from "node:child_process";

/** Hands a link to the program that owns it. `focus` brings that program to the front. */
export type Opener = (link: string, options: { focus: boolean }) => Promise<void>;

/** Zotero names items and collections by keys of eight capitals and digits. */
export const isKey = (value: string): boolean => /^[A-Z0-9]{8}$/.test(value);

/** Only links of the kinds this app makes are opened: to select an item or a collection, or to open a file. */
export const isZoteroLink = (link: string): boolean =>
  /^zotero:\/\/(select\/(library|groups\/\d+)\/(items|collections)\/[A-Z0-9]{8}|open-pdf\/(library|groups\/\d+)\/items\/[A-Z0-9]{8}(\?page=\d+(&annotation=[A-Z0-9]{8})?|\?annotation=[A-Z0-9]{8})?)$/.test(link);

type Run = (file: string, args: string[], options: { timeout: number }, done: (error: Error | null) => void) => unknown;

/**
 * The way this computer opens a link, or nothing where this app does not know
 * one. On macOS it is the `open` command; `-g` leaves the program behind the
 * other windows. The link is passed as one argument, never through a shell.
 */
export function systemOpener(platform: NodeJS.Platform = process.platform, run: Run = execFile as unknown as Run): Opener | undefined {
  if (platform !== "darwin") return undefined;
  return (link, { focus }) => new Promise<void>((resolve, reject) => {
    if (!isZoteroLink(link)) { reject(new Error("Only links into Zotero are opened.")); return; }
    run("/usr/bin/open", [...(focus ? [] : ["-g"]), link], { timeout: 10_000 }, (error) => (error ? reject(error) : resolve()));
  });
}
