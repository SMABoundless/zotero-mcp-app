import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { NextFunction, Request, Response } from "express";
import { accessSettings, isAllowed, presentedToken } from "./auth.js";
import { systemOpener } from "./desktop.js";
import { describeFullTextConfig, fullTextConfig } from "./full-text.js";
import {
  changeLogFile,
  createServer,
  currentWriteLimits,
  setOpenToOtherComputers,
  writeLimitsSaid,
  collectionRows,
  listCollections,
  searchItems,
  getItem,
  getFullText,
  listConfiguredLibraries,
  listLibraries,
  type LibraryInput,
} from "./server.js";

// A full-text setting that cannot be used is said once, on the error stream, and then ignored
{
  const fullText = fullTextConfig();
  for (const warning of fullText.warnings) console.error(warning);
  if (fullText.mode !== "libkey" || fullText.libraryId) console.error(describeFullTextConfig(fullText));
}

// Where changes are recorded for undo is said when it is not the usual place, or when it is off
{
  const setting = (process.env.ZOTERO_CHANGE_LOG ?? "").trim();
  const file = changeLogFile();
  if (!file) console.error("Undo is off (ZOTERO_CHANGE_LOG): changes to the library are made without a record.");
  else if (setting) console.error(`Changes to the library are recorded for undo in ${file}`);
}

function setCors(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization");
}

function libParam(req: Request): LibraryInput | undefined {
  const lib = req.query.library;
  if (typeof lib === "string" && lib.length > 0) return lib;
  return undefined;
}

async function startStreamableHTTPServer(): Promise<void> {
  const port = parseInt(process.env.PORT ?? "3001", 10);
  const access = accessSettings(process.env);
  if (access.problem) throw new Error(access.problem);
  // A server other computers can reach changes nothing unless its settings say it may (ZOTERO_READ_ONLY=0)
  setOpenToOtherComputers(access.token !== null);
  const app  = createMcpExpressApp({ host: access.host });

  // Everything that reads or changes the library needs the secret, when one is set
  const requireSecret = (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === "OPTIONS" || isAllowed(access.token, presentedToken(req.headers.authorization, req.query.key))) {
      next();
      return;
    }
    setCors(res);
    res.status(401).json({ error: "This server needs its secret: send it as 'Authorization: Bearer <secret>' or '?key=<secret>'." });
  };
  app.use("/api", requireSecret);
  app.use("/mcp", requireSecret);

  // Says only that the server is running; safe to leave open
  app.get("/health", (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  app.options("/api/*path", (_req: Request, res: Response) => {
    setCors(res);
    res.sendStatus(204);
  });

  // ── Read-only REST proxy for UI/artifacts ─────────────────────────────────────
  app.get("/api/libraries", async (_req: Request, res: Response) => {
    setCors(res);
    res.json({ libraries: await listLibraries() });
  });

  app.get("/api/collections", async (req: Request, res: Response) => {
    setCors(res);
    try {
      res.json({
        collections: collectionRows(await listCollections(libParam(req))),
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/search", async (req: Request, res: Response) => {
    setCors(res);
    try {
      const out = await searchItems(libParam(req), {
        q:             req.query.q ? String(req.query.q) : undefined,
        qmode:         req.query.qmode === "titleCreatorYear" ? "titleCreatorYear" : "everything",
        itemType:      req.query.itemType ? String(req.query.itemType) : undefined,
        tag:           req.query.tag ? String(req.query.tag) : undefined,
        collectionKey: req.query.collectionKey ? String(req.query.collectionKey) : undefined,
        limit:         req.query.limit ? parseInt(String(req.query.limit), 10) : 25,
        start:         req.query.start ? parseInt(String(req.query.start), 10) : 0,
      });
      res.json(out);
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/item/:key", async (req: Request, res: Response) => {
    setCors(res);
    try {
      const { item, children, raw } = await getItem(libParam(req), String(req.params.key), { withChildren: true });
      const notes = (children ?? []).filter(c => c.itemType === "note");
      const attachments = (children ?? []).filter(c => c.itemType === "attachment");
      res.json({ item, notes, attachments, raw: raw.data });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  app.get("/api/fulltext/:key", async (req: Request, res: Response) => {
    setCors(res);
    try {
      res.json(await getFullText(libParam(req), String(req.params.key)));
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // ── MCP endpoint ─────────────────────────────────────────────────────────────
  app.all("/mcp", async (req: Request, res: Response) => {
    const server    = createServer();
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("MCP error:", error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error:   { code: -32603, message: "Internal server error" },
          id:      null,
        });
      }
    }
  });

  const httpServer = app.listen(port, access.host, () => {
    console.log(`Zotero MCP App listening on http://localhost:${port}/mcp`);
    console.log(access.token
      ? "Access: every request must carry the secret in MCP_AUTH_TOKEN."
      : "Access: this computer only. Set MCP_AUTH_TOKEN to allow other computers.");
    const limits = currentWriteLimits();
    for (const problem of limits.problems) console.warn(`WARNING: ${problem}`);
    console.log(`Changes: ${writeLimitsSaid(limits)}`);
    const libs = listConfiguredLibraries();
    if (!libs.length) {
      console.warn("WARNING: no libraries configured. Set ZOTERO_USER_ID and/or ZOTERO_GROUP_IDS.");
    } else {
      console.log("Configured libraries:");
      for (const l of libs) console.log(`  • ${l.label} (${l.type} ${l.id})`);
    }
  });

  const shutdown = () => {
    console.log("\nShutting down…");
    httpServer.close(() => process.exit(0));
  };
  process.on("SIGINT",  shutdown);
  process.on("SIGTERM", shutdown);
}

async function startStdioServer(): Promise<void> {
  // Started this way, the server is on the user's own computer, so it may hand links to the Zotero program there.
  // Over HTTP it may be anywhere, and it is given no way to open them.
  // What limits its changes is said on the error stream when it is read only or a setting could not be understood.
  const limits = currentWriteLimits();
  for (const problem of limits.problems) console.error(problem);
  if (limits.readOnly) console.error(writeLimitsSaid(limits));
  await createServer({ open: systemOpener() }).connect(new StdioServerTransport());
}

async function main() {
  if (process.argv.includes("--stdio")) {
    await startStdioServer();
  } else {
    await startStreamableHTTPServer();
  }
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
