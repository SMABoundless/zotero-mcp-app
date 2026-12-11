# Zotero Library MCP App

An MCP App that exposes your Zotero library to Claude via the [Zotero Web API](https://www.zotero.org/support/dev/web_api/v3/start). Browse collections, search items, read abstracts and notes, extract full-text from PDF attachments, and add new items — all from chat.

## Features

**Read**
- `zotero_list_collections` — browse the folder tree
- `zotero_search` — full-library or collection-scoped search, with tag/itemType filters
- `zotero_get_item` — fetch one item with notes + attachments
- `zotero_get_fulltext` — extracted PDF text (when Zotero has indexed the attachment)
- `zotero_list_libraries` — list configured personal + group libraries

**Write** (requires an API key with write permission)
- `zotero_cite` — formatted citations and a bibliography in any citation style (APA, Chicago, MLA, Vancouver, …), for chosen items or a whole collection; Zotero does the formatting
- `zotero_add_by_identifier` — add an item from its DOI, ISBN or PubMed ID; the details are looked up (DOI system and Crossref, PubMed, Open Library) and the item is not added twice
- `zotero_create_item` — add any item type (journalArticle, book, thesis, …)
- `zotero_add_note` — attach an HTML note to an existing item
- `zotero_add_tags` — tag an existing item
- `zotero_get_template` — get the blank schema for an item type

**View**
- `zotero_open` — opens a view inside the chat with the collection tree, search, item detail and an add-item form

The view:

- Collections are a tree whose branches open and close; with more than a dozen, a box finds one by name.
- The list shows ten items a page, and searches the collection chosen or the whole library.
- An item opens in full: abstract, DOI and link, tags, notes and attachments, with buttons to copy the DOI and the item key.
- Tags (several at once, separated by commas) and notes can be added from the item; new items from the form.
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
|---|---|
| not set | This computer only (`127.0.0.1`) |
| set (16 characters or more) | Any computer, but every request to `/mcp` and `/api` must carry the secret, as `Authorization: Bearer <secret>` or `?key=<secret>` |

`/health` answers without the secret and says only that the server is running. The stdio mode used by Claude Desktop is not affected.

## Deploy to Render

`render.yaml` is included. Push to a Git repo, create a new Web Service from the repo, and set the `ZOTERO_*` values and `MCP_AUTH_TOKEN` in the Render dashboard. On Render the server refuses to start without `MCP_AUTH_TOKEN`. Never put these values in `render.yaml` or commit `.env`.

## Usage patterns

**Research across your whole library**
> "Search my Zotero library for anything about advising and equity, then summarize the themes."

**Work inside a specific collection**
> "Open my Zotero library and show me the 'Dissertation — Lit Review' collection."
> "Using the collection key `ABCD1234`, pull every item and group them by methodology."

**Cite your sources**
> "Give me an APA reference list for the items in my 'Thesis' collection."
> "How do I cite item `ABCD1234` in Chicago style?"
> Claude calls `zotero_cite`. In the view, tick items and choose "Create bibliography", or open an item and choose "Show citation".

**Add a new source**
> "Add 10.1038/nature12373 to Zotero." (or an ISBN, or a PubMed ID)
> Claude calls `zotero_add_by_identifier`, which looks up the details and saves the item unless it is already there.
> "Add this article to Zotero: [paste citation]."
> Claude calls `zotero_create_item` with the parsed fields.

**Annotate with notes/tags**
> "On that last item, add a tag 'read-for-ch3' and a note with my key takeaways."

## Notes

- Full-text endpoints only return content if Zotero has run its indexer on the attachment — that happens automatically in the Zotero desktop/web clients.
- Write operations use `If-Unmodified-Since-Version` headers to avoid stomping concurrent edits.
- Attachments are excluded from search results by default; pass `includeAttachments: true` (via the tool) or `itemType: "attachment"` if you need them.

- Group libraries are listed by their names, looked up from Zotero when the server first needs them.
- A failed tool call is marked as an error, so the model does not mistake it for a result.
- Each tool tells the host whether it only reads or also writes. The three writing tools add to the library; none deletes or overwrites.

## Checking your work

```bash
npm test                          # 55 tests; none of them contacts Zotero or a lookup service
npm run build && npm run preview  # writes dist/preview/index.html
```

On GitHub the same three commands run on every pull request, on Node 22 and 24, and Dependabot proposes dependency updates once a week.

The preview page shows the view with a made-up library, so layout and colours can be checked in a browser without Claude or a Zotero account. Add `#dark` to its address for the dark theme. Nothing is saved.

The app uses version 2 of the MCP SDK (`@modelcontextprotocol/server`, `/node`, `/express`, and `/client` for the tests) and of the MCP Apps kit, with zod 4 and Express 5.

## Layout

```
zotero-mcp-app/
├── server.ts            # Zotero API client + MCP tool definitions
├── main.ts              # HTTP and stdio start-up
├── auth.ts              # who may reach the HTTP server
├── cite.ts              # takes apart the formatted references Zotero returns
├── lookup.ts            # finds a work's details from a DOI, ISBN or PubMed ID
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
└── .env.example
```
