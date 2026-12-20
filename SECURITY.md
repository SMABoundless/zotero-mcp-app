# Security

## Reporting a problem

Please report a security problem privately, not in a public issue: on GitHub, open this repository's **Security** tab and choose **Report a vulnerability**. Include what you found, how to reproduce it, and which version (`package.json`) you ran.

You can expect a reply within a week. This is a one-person project, so a fix may take longer; you will be told what is planned.

## What to report

Anything that could expose a user's credentials or data, or let someone else use them, for example:

- The Zotero API key (`ZOTERO_API_KEY`) appearing in output, logs, a view, an error message or the change log (`changes.jsonl`), or being sent anywhere but Zotero.
- The HTTP transport answering requests from another computer without `MCP_AUTH_TOKEN`, or a web page being able to call it.
- A view running script or loading content it should not.

The API key is read from `.env` or the environment. The change log used for undo stays on your computer, is readable only by its owner, and holds titles and field values from your library but never the key. A way to change or delete library data that gets around the write limits (see "What the app may change" in the README) is also worth reporting.

## Supported versions

Only the latest commit on `main` gets fixes.
