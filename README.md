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
- `zotero_create_item` — add any item type (journalArticle, book, thesis, …)
- `zotero_add_note` — attach an HTML note to an existing item
- `zotero_add_tags` — tag an existing item
- `zotero_get_template` — get the blank schema for an item type

**UI**
- `zotero_open` — opens a React UI with collection tree, search, item detail, add-item form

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

- **claude.ai / Claude Desktop with remote MCP:** point at `http://localhost:3001/mcp` (or your deployed URL).
- **stdio MCP clients (Claude Code, etc.):** launch with `node dist/main.js --stdio` and pass your env vars.

## Deploy to Render

`render.yaml` is included. Push to a Git repo, create a new Web Service from the repo, and set the three `ZOTERO_*` secrets in the Render dashboard.

## Usage patterns

**Research across your whole library**
> "Search my Zotero library for anything about advising and equity, then summarize the themes."

**Work inside a specific collection**
> "Open my Zotero library and show me the 'Dissertation — Lit Review' collection."
> "Using the collection key `ABCD1234`, pull every item and group them by methodology."

**Add a new source**
> "Add this article to Zotero: [paste citation or DOI]."
> Claude calls `zotero_create_item` with the parsed fields.

**Annotate with notes/tags**
> "On that last item, add a tag 'read-for-ch3' and a note with my key takeaways."

## Notes

- Full-text endpoints only return content if Zotero has run its indexer on the attachment — that happens automatically in the Zotero desktop/web clients.
- Write operations use `If-Unmodified-Since-Version` headers to avoid stomping concurrent edits.
- Attachments are excluded from search results by default; pass `includeAttachments: true` (via the tool) or `itemType: "attachment"` if you need them.

## Layout

```
zotero-mcp-app/
├── server.ts          # Zotero API client + MCP tool definitions
├── main.ts            # Express bootstrap (HTTP + stdio)
├── mcp-app.html       # UI entry (bundled by Vite)
├── src/mcp-app.tsx    # React UI
├── vite.config.ts
├── tsconfig.*.json
├── render.yaml
└── .env.example
```
