# Zotero Library MCP App

[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.25474341.svg)](https://doi.org/10.5281/zenodo.25474341)

An MCP App that exposes your Zotero library to Claude via the [Zotero Web API](https://www.zotero.org/support/dev/web_api/v3/start). Browse collections, search items, read abstracts and notes, extract full-text from PDF attachments, and add new items — all from chat.

## Features

**Read**
- `zotero_list_collections` — browse the folder tree; collections in Zotero's trash are left out, or with `inTrash` listed instead
- `zotero_search` — full-library or collection-scoped search, with tag/itemType filters; with `inTrash`, searches or lists Zotero's trash
- `zotero_get_item` — fetch one item with notes + attachments
- `zotero_get_notes` — an item's notes in full, each with its version, and the highlights, underlines and comments made on its PDFs in Zotero's reader, in reading order with their pages
- `zotero_search_fulltext` — search inside the files (PDFs, web snapshots, EPUBs) and get the passages where the words occur, each with its place in the file's text; across the library, in one collection, or in chosen items
- `zotero_get_fulltext` — the text Zotero has indexed for a file, whole or a part of it from a given place
- `zotero_list_libraries` — list configured personal + group libraries
- `zotero_status` — whether Zotero can be reached, whose key this is, every library the key can reach with what it may do there, and whether undo is recording; lists anything wrong with what to do about it

**Write** (requires an API key with write permission)
- `zotero_list_tags` — the tags in use in a library or collection, most used first
- `zotero_list_duplicates` — sets of likely duplicate items, found by the rules of Zotero's own Duplicate Items view; each set says what linked it
- `zotero_cite` — formatted citations and a bibliography in any citation style (APA, Chicago, MLA, Vancouver, …), for chosen items or a whole collection; Zotero does the formatting
- `zotero_export` — chosen items or a whole collection as RIS, BibTeX, BibLaTeX, CSL JSON or CSV; Zotero does the converting
- `zotero_add_by_identifier` — add an item from its DOI, ISBN or PubMed ID; the details are looked up (DOI system and Crossref, PubMed, Open Library) and the item is not added twice
- `zotero_add_items` — add up to 50 works in one call, each from an identifier or typed in; works already in the library, or repeated in the list, are left out, and the answer has a line for each saying what became of it. Works are looked up one at a time from each service, as Crossref requires, so a list of 50 DOIs may need a second call for the last few
- `zotero_create_item` — add any item type (journalArticle, book, thesis, …)
- `zotero_add_note` — attach a note to an existing item; HTML, or plain text, which is turned into paragraphs
- `zotero_edit_note` — add to the end of a note, or replace it; a replace needs the version the note was read at, so an edit made since is never overwritten
- `zotero_add_tags` — tag an existing item
- `zotero_update_item` — change an item's fields and creators (a note's text goes through `zotero_edit_note`); reports each value before and after, and saves nothing if the item changed elsewhere in the meantime
- `zotero_move_items` — add items to collections or take them out (taking out never deletes)
- `zotero_add_collection` — create a collection, at the top level or inside another
- `zotero_update_collection` — rename a collection, or move it inside another or to the top level; its items and subcollections stay in it
- `zotero_remove_tags` — take tags off an item
- `zotero_rename_tags` — rename a tag across the library, or merge several into one; `preview` says what would change without changing anything
- `zotero_delete_tags` — delete tags from a library, by taking each off every item that carries it; the items stay, `preview` says what would change, and undo puts the tags back
- `zotero_trash` — move items, collections or both to Zotero's trash; a collection goes with its subcollections, and its items stay in the library. Nothing is deleted
- `zotero_restore_from_trash` — bring items and collections back from the trash
- `zotero_get_template` — the list of item types, or for one type the fields it takes with the names Zotero shows, the creator types it takes (the usual one first), and a blank item

**In the Zotero program** (when the server runs on the same Mac as Zotero)
- `zotero_select` — show an item, or a collection, in Zotero's window
- `zotero_open` — open a PDF, EPUB or saved web page in Zotero's reader, at a page or at an annotation; an item opens its best file

**Undo**
- `zotero_list_changes` — the changes this app has made, newest first, with values before and after and the id that undoes each
- `zotero_undo` — reverse a change: the most recent one still in effect, or one chosen by its id; see "Undo" below

**View**
- `zotero_view` — opens a view inside the chat with the collection tree, search, item detail and an add-item form

The view:

- Collections are a tree whose branches open and close; with more than a dozen, a box finds one by name.
- The list shows ten items a page, and searches the collection chosen or the whole library.
- An item opens in full: abstract, DOI and link, tags, notes and attachments, with buttons to copy the DOI and the item key.
- Tags (several at once, separated by commas) and notes can be added from the item; new items from the form.
- A file with annotations has a "Show annotations" button, which lists each highlight and comment with its colour and page.
- It follows the house style shared with the author's other MCP apps, with a dark red accent, in light and dark. Every text colour meets WCAG AA contrast; a test checks it.

This is an unofficial app. It is not made or endorsed by Zotero.

Supports personal libraries and multiple group libraries. Switch between them from a dropdown in the UI, or via the `library` argument on any tool call (`"user"` or a group ID string).

## Setup

### 1. Get your Zotero credentials

1. Go to https://www.zotero.org/settings/keys
2. Note your **userID** (shown at the top as "Your userID for use in API calls")
3. Click **Create new private key**:
   - Name it anything (e.g. "Claude MCP")
   - Check **Allow library access** + **Allow notes access** + **Allow write access** (for write tools)
   - For group libraries: check **All groups — Read/Write** or pick specific groups
4. Copy the generated key.

### 2. Configure environment

```bash
cp .env.example .env
```

Then edit `.env`:

```
ZOTERO_API_KEY=P9aB…
ZOTERO_USER_ID=1234567
ZOTERO_GROUP_IDS=9876543,5555555     # optional
ZOTERO_DEFAULT_LIBRARY=user          # or a group ID
MCP_AUTH_TOKEN=                      # optional; see "Who can reach the server"
ZOTERO_CHANGE_LOG=                   # optional; see "Undo"
ZOTERO_WRITE_LIBRARIES=              # optional; see "What the app may change"
ZOTERO_ALLOW_CHANGES=                # optional; see "What the app may change"
ZOTERO_READ_ONLY=                    # optional; see "What the app may change"
```

### 3. Install + run

```bash
npm install
npm run build
npm start                # HTTP server on :3001 (MCP at /mcp)
# OR
npm run start:stdio      # stdio transport for local MCP clients
```

The server logs which libraries it can see on startup.

### 4. Connect it to Claude

- **Claude Desktop and other stdio clients (Claude Code, etc.):** launch with `node dist/main.js --stdio` and pass your env vars, for example with `node --env-file=.env dist/main.js --stdio`.
- **Over HTTP:** point the client at `http://localhost:3001/mcp`, or your deployed address.

## Who can reach the server

The server can read and change your library, so over HTTP it is closed by default.

| `MCP_AUTH_TOKEN` | Who can connect |
| `LIBKEY_LIBRARY_ID`, `LINK_RESOLVER_URL`, `FULL_TEXT_LINKS`, `FULL_TEXT_LINK_NAME` | Where "Full text" links go; see below |
|---|---|
| not set | This computer only (`127.0.0.1`) |
| set (16 characters or more) | Any computer, but every request to `/mcp` and `/api` must carry the secret, as `Authorization: Bearer <secret>` or `?key=<secret>` |

`/health` answers without the secret and says only that the server is running. The stdio mode used by Claude Desktop is not affected.

## What the app may change

Your API key decides what Zotero allows. Within that, the app tells two kinds of change apart, and treats them differently in every library, your personal one and each group:

| Kind | What it covers | When the server starts |
|---|---|---|
| **Additions** | New items, notes, tags and collections; putting items into a collection; adding to the end of a note; restoring from the trash | On |
| **Changes and removals** | Editing an item's fields (`zotero_update_item`); renaming or moving a collection; renaming, removing or deleting tags; taking items out of a collection; replacing a note; moving anything to the trash | Off |

Two switches at the top of the view, **Additions** and **Changes and removals**, turn each on or off for the library that is open. They are yours to work: the tool behind them is marked for the view only, so Claude is not offered it, and when Claude is asked to change something that is switched off it says so and can show you the view. A switch stays as you set it until the server starts again (in Claude Desktop, until you quit and reopen it), and then goes back to the table above. The switches hold for the view's own buttons too, which are hidden while their kind of change is off.

Reading is never affected: every library the key can read can still be searched, read, cited and exported.

Three settings draw the outer limits. All are optional.

| Setting | Value | What it does |
|---|---|---|
| `ZOTERO_WRITE_LIBRARIES` | not set, or `all` | Every library the key allows can be added to, and has the two switches |
| | `user,1234567` | Only the libraries listed (`user` for your personal library, and group numbers). The others are read only, with no switches |
| `ZOTERO_ALLOW_CHANGES` | not set, or `0` | Changes and removals start switched off |
| | `1` | They start switched on. For a client that shows no view, where there is nothing to switch them on with |
| `ZOTERO_READ_ONLY` | not set | The app may make changes, except over HTTP with `MCP_AUTH_TOKEN` set, where other computers can reach the server: there it is read only |
| | `1` | Read only: the tools that change a library are not offered at all, so Claude never lists them, and the view has no switches |
| | `0` | The app may make changes, also where other computers can reach the server |

- A tool whose kind of change is off refuses before it asks Zotero for anything, and says which switch or setting would allow it. A preview is refused too, because it would promise a change that cannot be made yet.
- A move between collections takes the item out of one, so it needs **Changes and removals**; neither half is done without it.
- `zotero_undo` works whatever is switched off, and in a library that has been taken off the list, because it only puts back what the app itself changed. Undoing an undo makes the first change again, so that needs the switch for its kind. A read-only server has no undo.
- A read-only server keeps the 15 tools that read and the two that show things in the Zotero program. The view opens without its editing controls.
- A setting that cannot be understood falls on the careful side: a name on the list that is not a library is left out, and a switch setting that is neither on nor off counts as the careful one. `zotero_status` reports this, and says for each library whether additions and changes are on now.
- On a server that several people reach, a switch is the server's, not one person's: it holds for everyone until the server starts again.
- Start the server again after changing a setting. In Claude Desktop that means quitting and reopening it.

These limits are this app's own. They do not change what the key itself may do: for that, make a key with narrower permissions at [zotero.org/settings/keys](https://www.zotero.org/settings/keys).

## Undo

Zotero's Web API has no undo, so the app keeps its own. Every tool that changes a library writes down what it did, with the values before and after, and answers with a `changeId`. `zotero_undo` reverses a change from that record:

| The change | What undo does |
|---|---|
| Fields or creators edited (`zotero_update_item`) | Puts the earlier values back |
| Tags added or removed | Takes off what was added, puts back what was removed; a tag Zotero made from the source's keywords stays that kind |
| Items added to or taken out of collections (`zotero_move_items`) | Puts each item back where it was |
| An item or note added (`zotero_create_item`, `zotero_add_by_identifier`, `zotero_add_note`) | Moves it to Zotero's trash, where it can be restored. Nothing is ever deleted for good |
| Several items added in one call (`zotero_add_items`) | Moves all the items that call added to Zotero's trash |
| A collection created (`zotero_add_collection`) | Moves the collection to Zotero's trash; any items put in it since stay in the library |
| A collection renamed or moved (`zotero_update_collection`) | Puts its earlier name and place back. If the collection it was in is gone, it is left where it is |
| Items or collections moved to the trash (`zotero_trash`) | Restores exactly the ones that change moved, and nothing that was in the trash before |
| Items or collections restored (`zotero_restore_from_trash`) | Moves the same ones to the trash again |
| Tags renamed or merged (`zotero_rename_tags`) | Gives each item the call changed its old tags back, and takes the new name off where the item did not have it before |
| Tags deleted (`zotero_delete_tags`) | Puts each tag back on the items that call took it off, as the kind of tag it was |
| A note added to or replaced (`zotero_edit_note`) | Puts the earlier text back, unless the note was edited again since |
| An undo | Puts the change back: give the undo's own `changeId` |

- With no `changeId`, `zotero_undo` reverses the most recent change still in effect. Calling it again goes one change further back.
- Only what the change did is reversed, and only where the item is still as the change left it. A field edited again since, in Zotero or anywhere else, is left alone and reported, never overwritten.
- `preview: true` reports what would be reversed without changing anything.
- Changes made in the view are recorded too, because the view uses the same tools.
- If the connection fails partway through a change to many items, what was already changed is recorded and can be undone, and the answer says what was not reached.
- If Zotero's answer to a change never arrives, the change is recorded as "not confirmed by Zotero". Undoing it is safe either way: each item is looked at first, and one that was never changed is left alone. The exception is something newly added (an item, a note or a collection): its key comes with the answer, so without the answer it cannot be recorded. Look for it in the library, and remove it there if it is not wanted. For `zotero_add_items`, calling again with the same list finds what was saved and adds only the rest.
- An undo that stops partway is finished by asking for it again.

**What undo covers.** The record is a file on the computer the server runs on: `changes.jsonl` in the app's folder, beside `.env`. So undo covers changes made through this app on this computer. It does not cover changes made in Zotero itself, or by a copy of the app running somewhere else (a hosted server keeps its own record, which is lost when the host replaces its disk). If the file is lost, the changes stay but can no longer be undone here.

| `ZOTERO_CHANGE_LOG` | Where changes are recorded |
|---|---|
| not set | `changes.jsonl` in the app's folder |
| a path | That file. `~/` is your home folder; any other relative path starts at the app's folder |
| `off` | Nowhere: changes are made without undo |

The record holds titles and field values from your library, so it is readable only by you and is left out of Git. It never holds the API key. If the record cannot be written, a tool refuses to change anything and says why, so that no change is made that could not be undone.

## Full-text links

Each item with a DOI has a "Full text" link that sends the reader to a copy through a library. It is a plain link: nothing is loaded or sent until someone clicks it. The settings are the same as in the OpenAlex, ERIC and Scopus apps.

| To get | Set | A link looks like |
|---|---|---|
| LibKey, each reader choosing their own library (the default) | nothing | `https://libkey.io/10.7717/peerj.4375` |
| LibKey for one library | `LIBKEY_LIBRARY_ID=603` | `https://libkey.io/libraries/603/10.7717/peerj.4375` |
| Your library's link resolver | `LINK_RESOLVER_URL=https://resolver.example.edu/openurl` | that address with the item's details added (OpenURL) |
| A proxy or any other address | `LINK_RESOLVER_URL=https://ezproxy.example.edu/login?url=https://doi.org/{doi}` | the template filled in |
| No links | `FULL_TEXT_LINKS=off` | — |

- **LibKey** is a service libraries subscribe to. With no library number, a reader picks their library the first time and LibKey remembers it in their browser. Your library's number is the one after `/libraries/` in the LibKey or BrowZine addresses your library uses. LibKey links need a DOI, so items without one have no link.
- **A link resolver** can also look an item up by its title, so items without a DOI get a link too. A template may use `{doi}`, `{doi_url}`, `{pmid}`, `{title}`, `{journal}`, `{year}`, `{author}`, `{volume}`, `{issue}` and `{page}`.
- **`FULL_TEXT_LINK_NAME`** is what the link calls its destination, e.g. `Example University Library`.
- A setting the app cannot use is ignored, and the server says so in its log when it starts.

## Deploy to Render

`render.yaml` is included. Push to a Git repo, create a new Web Service from the repo, and set the `ZOTERO_*` values and `MCP_AUTH_TOKEN` in the Render dashboard. On Render the server refuses to start without `MCP_AUTH_TOKEN`. A server set up this way is read only; set `ZOTERO_READ_ONLY=0` there if it should change your library, and `ZOTERO_WRITE_LIBRARIES` to say which libraries. Never put these values in `render.yaml` or commit `.env`.

## Usage patterns

**Research across your whole library**
> "Search my Zotero library for anything about advising and equity, then summarize the themes."

**Work inside a specific collection**
> "Open my Zotero library and show me the 'Dissertation — Lit Review' collection."
> "Using the collection key `ABCD1234`, pull every item and group them by methodology."

**Sort, filter and browse tags**
> "Show me the books in my 'Thesis' collection tagged 'methods', newest first."
> Claude calls `zotero_search` with `itemType`, `tag` and `sort`, and `zotero_list_tags` to find a tag's exact name. In the view, use "Sort", "Type" and "Tags" above the list, or click a tag on any item.

**Edit and organise**
> "Fix the title of item `ABCD1234`: it should end with a question mark."
> "Move the three newest items in 'Inbox' to 'Thesis › Chapter 2'."
> Claude calls `zotero_update_item` or `zotero_move_items`, and says what changed. In the view, open an item for "Edit details", "Remove tags" and its collections; tick items in the list for "Add to collection" and "Take out of this collection".

Nothing here deletes an item. An edit is refused if the item was changed somewhere else after it was read.

**Undo a change**
> "Undo that."
> "What have you changed in my library today? Undo the tag you removed from the Lovelace article."
> Claude calls `zotero_undo`, or `zotero_list_changes` to find the change first, and says what was put back and what was left alone.

**Cite your sources**
> "Give me an APA reference list for the items in my 'Thesis' collection."
> "How do I cite item `ABCD1234` in Chicago style?"
> Claude calls `zotero_cite`. In the view, tick items and choose "Create bibliography", or open an item and choose "Show citation".

**Export**
> "Export my 'Thesis' collection as BibTeX."
> Claude calls `zotero_export`. In the view, tick items and choose "Export", or use "Export collection"; then "Download file" or copy the text.

**Add a new source**
> "Add 10.1038/nature12373 to Zotero." (or an ISBN, or a PubMed ID)
> Claude calls `zotero_add_by_identifier`, which looks up the details and saves the item unless it is already there.
> "Add this article to Zotero: [paste citation]."
> Claude calls `zotero_create_item` with the parsed fields.
> "Add everything on this reading list to my 'Thesis' collection: [paste list]."
> Claude calls `zotero_add_items`, which adds what is new in one go and says what became of each work.

**Read your own notes and highlights**
> "What did I highlight in the Kucsko paper, and what did I write about it?"
> "Summarise my annotations across the items in 'Thesis › Chapter 2'."
> Claude calls `zotero_get_notes` with the items' keys. Annotations come from Zotero's reader and reach the app once Zotero has synced them.

**Find what a source says**
> "Which of my PDFs mention 'soil organic matter', and what do they say about it?"
> "Find the passage in the Field article where she defines carbon stock."
> Claude calls `zotero_search_fulltext`, which returns the passages around the words, and `zotero_get_fulltext` to read more around one of them. Put a phrase in "quotes" to keep its words together.

**Check what an item type takes**
> "What fields does a book section have, and who can be credited on a film?"
> Claude calls `zotero_get_template`. With no type it lists the item types; with one it gives the fields, the creator types and a blank item. Nothing is read from your library.

**See it in Zotero**
> "Show me that article in Zotero." / "Open its PDF at page 12." / "Open the PDF where I highlighted the definition."
> Claude calls `zotero_select` or `zotero_open`, and Zotero comes to the front with the item selected or the file open. In the view, an item has "Show in Zotero", a file has "Open in Zotero", and each annotation has "Open here in Zotero".

**Organise collections**
> "Make a collection called 'Chapter 3' inside 'Thesis' and put these five items in it."
> "Rename 'Misc' to 'To sort', and move it under 'Archive'."
> Claude calls `zotero_add_collection` or `zotero_update_collection`, then `zotero_move_items` for the items. Each answers with a `changeId`, so "undo that" puts it back.

**Use the trash**
> "Move these three duplicates to the trash." / "Trash the 'Old drafts' collection."
> "What is in my Zotero trash?" / "Restore the article about river deltas from the trash."
> Claude calls `zotero_trash` or `zotero_restore_from_trash`, and `zotero_search` with `inTrash` to see what is there. Each change answers with a `changeId`, so "undo that" reverses it.

**Tidy tags**
> "Rename the tag 'methods' to 'research methods'." / "Merge 'Methods', 'methods' and 'methodology' into 'methodology'."
> Claude calls `zotero_rename_tags` with `preview` first and tells you how many items would change, then, on your go-ahead, without it. "Undo that" puts the old tags back.

> "Delete the tags 'todo' and 'old project'."
> Claude calls `zotero_delete_tags` the same way: a preview first, then the change. The tags come off every item that carries them, the items stay, and "undo that" puts them back.

**Find duplicates**
> "Do I have duplicates in my library?" / "Show me the next twenty sets."
> Claude calls `zotero_list_duplicates`. The first call reads the whole library and can take most of a minute in a large one; if it is not done in 40 seconds the answer says how far it has come, and asking again gives the sets.

**Annotate with notes/tags**
> "Add to my note on that article that the sample was only 40 people." / "Rewrite that note as three bullet points."
> Claude calls `zotero_edit_note`, reading the note first with `zotero_get_notes` when it is to be replaced.
> "On that last item, add a tag 'read-for-ch3' and a note with my key takeaways."

## Notes

- Full-text endpoints only return content if Zotero has run its indexer on the attachment — that happens automatically in the Zotero desktop/web clients.
- Full-text search is a word search. Every word must be in the file, in any order, with capitals and accents ignored; it does not search by meaning. Use whole words: Zotero's index matches the start of a word only sometimes (`librar` found files with `library`, `libra` did not). Zotero's index says which files match, and the app reads each file's text to find where.
- Zotero's index names at most 300 files for a word or phrase, however many have it, and a collection is searched from that same list. A search on a common word can therefore leave files out; the answer then has `mayBeIncomplete` and names the word. A search kept to chosen items (`itemKeys`, up to 25) does not use the index: the app reads those files and searches them itself, so it leaves none out.
- A passage has no page number, because the text Zotero keeps has no page breaks: its `offset` is its place in that text. A file that Zotero matched by its name, or whose words are split across lines, is listed without passages and says why. A PDF with no text layer (a scan that was never run through OCR) cannot be found.
- `zotero_select` and `zotero_open` change nothing in the library. They hand a `zotero://` link to the Zotero program with the Mac's `open` command, which works when a desktop app starts the server (`--stdio`) on a Mac that has Zotero; Zotero is started if it is not running. Run over HTTP, or on another system, the server opens nothing: the tools answer with the link instead, which does the same when followed on a computer with Zotero. Only links the app builds itself, from keys it has first looked up in the library, are opened. Zotero does not answer back, so the tools cannot confirm what its window shows, and an item that has not yet synced to that computer cannot be shown.
- `zotero_rename_tags` changes many items at once. Zotero's Web API cannot rename a tag, so every item that carries it is given the new name in its place, 50 items a request, each at the version it was read at. Names are exact, capitals included; Zotero's own tag filter ignores capitals, so the app reads the items and compares the names itself. Notes, files and items in the trash are changed too, as they are when a tag is renamed in Zotero. A tag Zotero made from a source's keywords stays that kind under its new name. One call changes at most 500 items and, after its first request, starts no new one once 40 seconds have passed; the answer then says there are more, and calling again takes up the rest. Each call is one change to undo. A tag's colour belongs to its name in Zotero's settings and does not follow: the answer says so when a renamed tag has one.
- `zotero_delete_tags` works the same way and has the same limits. A tag exists in Zotero only while an item carries it, so the app takes it off every item that does, and the tag is gone when the last one has lost it. It does not use the Web API's own request for deleting tags, which could not be undone. A colour stays in Zotero's settings, and Zotero goes on listing a coloured tag until the colour is removed there: the answer says so. There is no way to ask for every tag at once: each is named.
- `zotero_list_duplicates` only reads. Zotero's Web API has no duplicate search, so the app reads the library's top-level items (100 a request) and compares them itself, by the rules of the Duplicate Items view in the Zotero program: the same DOI; the same ISBN on books, an ISBN-10 and its ISBN-13 counting as the same; or the same title, with capitals, accents and punctuation set aside, unless the DOIs differ, the ISBNs differ, the years are more than one apart, or the items share no author (family name and first initial). One difference: a DOI written as a link or with `doi:` in front is recognised here. Notes, files and items in the trash are left out. What was read is kept in memory while the server runs, per library, so later calls ask Zotero only for what changed since; `rescan` reads everything again. A set is a suggestion to check, not a verdict: a preprint and its published article can share a title and authors. The app does not merge items. Moving one of a set to the trash takes its notes and files with it, whereas merging in Zotero keeps them.
- A note cannot be changed while the item it belongs to is in the trash.
- `zotero_edit_note` writes a note only if it is still at the version it was read at. To replace a note it must be given that version, from `zotero_get_notes`; to add to the end, the version is optional. Added text goes inside the wrapper that Zotero's note editor puts around a note, and a replacement keeps that wrapper. A replacement that would leave out an image the note holds is refused: Zotero's program erases for good an image its note no longer shows, and undo could not bring it back. A replacement that leaves out citations or highlights goes through and says so, because undo restores them with the earlier text. Zotero takes notes of up to 500,000 characters. Undo compares the note's text exactly, so a note edited again since, even slightly, is left as it is and reported.
- Annotations are read, never written. Drawings and image selections are listed without their picture. Each annotation and note carries a `zotero://` link that opens it in the Zotero program on a computer that has it. A page is given twice: `page` counts the file's pages from 1, and `pageLabel` is the number printed on the page.
- The app moves things to Zotero's trash and never empties it: it does not use the Web API's delete requests at all. Zotero itself removes what has been in the trash longer than its setting allows ("Automatically remove items in the trash deleted more than 30 days ago", on unless you changed it), and after that neither restore nor undo can bring it back.
- An item goes to the trash with its notes and files, which are not marked themselves and come back with it. A note or file moved to the trash on its own stays there when its item is restored, until it is named too. A collection goes with every collection inside it, as in Zotero, and comes back with them; the items it held stay in the library throughout. Annotations are not moved to the trash.
- Write operations use `If-Unmodified-Since-Version` headers to avoid stomping concurrent edits.
- The app keeps to the pace Zotero asks of its clients: at most four requests at a time, and at most 50 items in one write. When Zotero asks it to wait (a `Backoff` header, or a `429` or `503` reply with `Retry-After`), it waits and sends the request again, up to three times and 20 seconds in all. If Zotero asks for longer than that, the tool stops and says how long to wait, and nothing more is sent until that time is up.
- Zotero has 30 seconds to answer each request. After that the tool stops and says so. If the request was a change, the message adds that the change may or may not have been made, because Zotero may have carried it out without the answer arriving: check the library before trying again, or undo it (see "Undo").
- Attachments are excluded from search results by default; pass `includeAttachments: true` (via the tool) or `itemType: "attachment"` if you need them.

- Group libraries are listed by their names, looked up from Zotero when the server first needs them.
- A failed tool call is marked as an error, so the model does not mistake it for a result.
- Each tool tells the host whether it only reads or also writes, and whether it alters what is already there. None deletes an item, a note, a file or a collection: `zotero_trash`, and undoing an addition, move things to Zotero's trash. `zotero_delete_tags` takes tags off items, which undo puts back.
- Each tool has a title, which is what you see when Claude asks to use it. A title that begins with Add, Update, Move, Remove, Rename, Restore or Undo changes the library; the others (List, Search, Get, Read, Format, Export, Check, View) only read.
- Rules that hold for every tool (which library a tool works on, asking before overwriting, undo, what to do when Zotero asks the app to wait) are sent once, as the server's instructions, when it connects. They are kept under 2,000 characters however the server is set up, because a host may cut what runs longer; the detail is in each tool's description and in what a tool answers when it refuses.
- `zotero_status` reaches every group your key can see, not only those in `ZOTERO_GROUP_IDS`: any of them can be used by passing its ID as `library`. `ZOTERO_GROUP_IDS` decides which appear in the view.

## Checking your work

```bash
npm test                          # 273 tests; none of them contacts Zotero or a lookup service
npm run typecheck:test            # type-checks the view, the server, the tests and the scripts, without building
npm run build && npm run preview  # writes dist/preview/index.html
```

The build starts with that type-check, so a type error in a test or a script stops it. On GitHub `npm test`, `npm run build` and `npm run preview` run on every pull request, on Node 22 and 24, and Dependabot proposes dependency updates once a week.

The preview page shows the view with a made-up library, so layout and colours can be checked in a browser without Claude or a Zotero account. Add `#dark` to its address for the dark theme, `#changes` to start with changes and removals switched on, `#group` to open a library the settings leave out, and `#readonly` for a server that changes nothing. Nothing is saved.

The app uses version 2 of the MCP SDK (`@modelcontextprotocol/server`, `/node`, `/express`, and `/client` for the tests) and of the MCP Apps kit, with zod 4 and Express 5.

## Layout

```
zotero-mcp-app/
├── server.ts            # Zotero API client + MCP tool definitions
├── main.ts              # HTTP and stdio start-up
├── auth.ts              # who may reach the HTTP server
├── cite.ts              # takes apart the formatted references Zotero returns
├── edit.ts              # works out a change to an item before anything is sent
├── changes.ts           # the record of changes the app has made, and how each is reversed
├── desktop.ts           # hands a zotero:// link to the Zotero program on this computer (macOS)
├── rate-limit.ts        # keeps every request to the pace Zotero asks for: four at a time, waiting when told to
├── export.ts            # export formats, and joining the pages of a long export
├── full-text.ts         # where "Full text" links go (LibKey, or a library's link resolver)
├── lookup.ts            # finds a work's details from a DOI, ISBN or PubMed ID
├── write-limits.ts      # what the app may change: the settings, and the two kinds of change
├── duplicates.ts        # the rules for telling likely duplicates, as in Zotero's Duplicate Items view
├── notes.ts             # notes and reader annotations as a tool returns them, links into the Zotero program, and how text is added to a note or put in its place
├── passages.ts          # finds where a search's words occur in a file's text, and cuts out the passages around them
├── mcp-app.html         # view entry (bundled by Vite into one file)
├── src/mcp-app.tsx      # the view (React)
├── src/lib.ts           # the view's pure helpers
├── src/copy.ts          # copying to the clipboard inside a sandboxed frame
├── src/styles/base.css  # the house style's tokens; this app's accent is set at the top
├── src/styles/app.css   # this app's layout and components
├── src/fonts/           # Inter, Fraunces and JetBrains Mono, with their licences
├── scripts/preview.ts   # the preview page
├── test/                # contrast, helpers, server, access and end-to-end tests
├── render.yaml
├── LICENSE
├── SECURITY.md
└── .env.example
```

## Citing

To cite the app, use the DOI [10.5281/zenodo.25474341](https://doi.org/10.5281/zenodo.25474341), which always resolves to the latest release; each release on [Zenodo](https://doi.org/10.5281/zenodo.25474341) also has a DOI of its own. GitHub's "Cite this repository" button gives the same record from [CITATION.cff](CITATION.cff).

## License

MIT; see [LICENSE](LICENSE). The bundled fonts (Fraunces, Inter, JetBrains Mono) are under the SIL Open Font License; see `src/fonts/`.
