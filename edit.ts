// Working out a change to an existing item before anything is sent to Zotero:
// which fields really change, which cannot be changed this way, and what the
// item's collections become. Nothing here talks to Zotero.

export interface EditCreator { creatorType: string; firstName?: string; lastName?: string; name?: string }

export interface FieldChange { field: string; from: string; to: string }
export interface Rejected { field: string; reason: string }

export interface EditPlan {
  /** What to send: only the fields that change */
  patch: Record<string, unknown>;
  changed: FieldChange[];
  rejected: Rejected[];
}

/** Fields with their own tools, or that Zotero keeps itself */
const NOT_EDITABLE: Record<string, string> = {
  key: "an item's key never changes",
  version: "Zotero sets the version itself",
  itemType: "changing an item's type is not supported here; do it in Zotero",
  tags: "use zotero_add_tags or zotero_remove_tags",
  collections: "use zotero_move_items",
  note: "use zotero_edit_note, which keeps what a note holds besides its words",
  relations: "relations are managed by Zotero",
  dateAdded: "Zotero sets this date itself",
  dateModified: "Zotero sets this date itself",
  parentItem: "moving an item under another is not supported here",
  creators: "give creators in `creators`, not in `fields`",
};

/** A creator as Zotero stores it, with empty parts dropped. Null when there is no name or no type. */
export function cleanCreator(input: EditCreator): EditCreator | null {
  const creatorType = (input.creatorType ?? "").trim() || "author";
  const name = (input.name ?? "").trim();
  const firstName = (input.firstName ?? "").trim();
  const lastName = (input.lastName ?? "").trim();
  if (name && !firstName && !lastName) return { creatorType, name };
  if (lastName && firstName) return { creatorType, firstName, lastName };
  // Half a two-part name is kept whole, as Zotero does for a single-field name
  if (lastName || firstName) return { creatorType, name: lastName || firstName };
  return null;
}

/** One creator as a person reads it: "Ada Lovelace" or "Ada Lovelace (editor)". */
export function creatorText(c: EditCreator): string {
  const name = c.name ?? [c.firstName, c.lastName].filter(Boolean).join(" ");
  return c.creatorType && c.creatorType !== "author" ? `${name} (${c.creatorType})` : name;
}

const creatorsText = (list: EditCreator[]): string => list.map(creatorText).join("; ");
const sameCreators = (a: EditCreator[], b: EditCreator[]): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Compares the changes asked for with the item as it is. A field the item's
 * type does not have, or one that is not changed this way, is refused with a
 * reason; a field given its present value is left out.
 */
export function planEdit(
  current: Record<string, unknown>,
  templateFields: string[] | null,
  changes: { fields?: Record<string, unknown>; creators?: EditCreator[] },
): EditPlan {
  const patch: Record<string, unknown> = {};
  const changed: FieldChange[] = [];
  const rejected: Rejected[] = [];
  const itemType = String(current.itemType ?? "item");

  for (const [field, value] of Object.entries(changes.fields ?? {})) {
    if (field in NOT_EDITABLE) { rejected.push({ field, reason: NOT_EDITABLE[field] }); continue; }
    if (templateFields ? !templateFields.includes(field) : !(field in current)) {
      rejected.push({ field, reason: `a ${itemType} has no field called ${field}` });
      continue;
    }
    if (typeof value !== "string" && typeof value !== "number") { rejected.push({ field, reason: "the value must be text" }); continue; }
    const to = String(value).trim();
    const from = typeof current[field] === "string" ? (current[field] as string) : "";
    if (to === from.trim()) continue;
    patch[field] = to;
    changed.push({ field, from, to });
  }

  if (changes.creators) {
    const next = changes.creators.map(cleanCreator).filter((c): c is EditCreator => c !== null);
    const before = (Array.isArray(current.creators) ? (current.creators as EditCreator[]) : []).map(cleanCreator).filter((c): c is EditCreator => c !== null);
    if (templateFields && !templateFields.includes("creators")) {
      rejected.push({ field: "creators", reason: `a ${itemType} has no creators` });
    } else if (!sameCreators(before, next)) {
      patch.creators = next;
      changed.push({ field: "creators", from: creatorsText(before), to: creatorsText(next) });
    }
  }
  return { patch, changed, rejected };
}

/** An item's collections after adding some and taking it out of others. Taking out wins over adding. */
export function planCollections(current: string[], addTo: string[], removeFrom: string[]): { next: string[]; added: string[]; removed: string[] } {
  const out = new Set(removeFrom);
  const added = [...new Set(addTo)].filter((k) => !current.includes(k) && !out.has(k));
  const removed = current.filter((k) => out.has(k));
  return { next: [...current.filter((k) => !out.has(k)), ...added], added, removed };
}
