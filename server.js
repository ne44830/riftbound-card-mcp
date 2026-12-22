import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const UI_URI = "ui://riftbound-card/base-v2.html";
const html = readFileSync(new URL("./public/card.html", import.meta.url), "utf8");
const API = "https://api.riftcodex.com";
const IMAGE_ORIGIN = "https://cmsassets.rgpub.io";
const snapshot = JSON.parse(readFileSync(new URL("./base-cards.json", import.meta.url), "utf8"));

const normalize = s => s.toLocaleLowerCase().replace(/[^a-z0-9]/g, "");

// Riftcodex files promo reprints as ordinary printings in sets of their own.
const PROMO_SETS = new Set(["PR", "OPP", "JDG"]);
const isPromo = c => PROMO_SETS.has(c.set?.set_id?.toUpperCase());

// Ordinary base printings, promos last, optionally limited to a set given by ID ("UNL") or name ("Unleashed").
export function basePrintings(items, requestedSet) {
  const base = items.filter(c => c?.metadata?.alternate_art === false &&
    c?.metadata?.overnumbered === false && c?.metadata?.signature === false);
  const wanted = requestedSet && normalize(requestedSet);
  const candidates = wanted
    ? base.filter(c => [c.set?.set_id, c.set?.label].some(v => v && normalize(v) === wanted))
    : base;
  return candidates.sort((a, b) => isPromo(a) - isPromo(b) || a.riftbound_id.localeCompare(b.riftbound_id));
}

export function chooseCard(items, requestedSet) {
  return basePrintings(items, requestedSet)[0];
}

// Riftcodex returns HTML entities in its plain text.
const ENTITIES = { quot: '"', "#39": "'", "#x27": "'", lt: "<", gt: ">", nbsp: " ", amp: "&" };
const decodeEntities = s => s.replace(/&(quot|#39|#x27|lt|gt|nbsp|amp);/g, (_, e) => ENTITIES[e]);

async function cardsByName(name, fuzzy) {
  const url = new URL("/cards/name", API);
  url.searchParams.set(fuzzy ? "fuzzy" : "exact", name);
  const response = await fetch(url, { headers: { accept: "application/json", "user-agent": "RiftboundCardMCP/0.3 (public card lookup)" }, signal: AbortSignal.timeout(10000) });
  if (response.status === 404) return []; // no such name; not an outage
  if (!response.ok) throw new Error("Card lookup service returned " + response.status);
  const data = await response.json();
  return Array.isArray(data.items) ? data.items : [];
}

export async function findCard(name, set) {
  let candidates, cached = false;
  try {
    candidates = await cardsByName(name, false);
    if (!candidates.length) candidates = await cardsByName(name, true);
  } catch (error) {
    // Some cloud-hosting IP ranges receive HTTP 403 from the public API.
    // Keep card display available from a dated snapshot of card metadata.
    if (!snapshot.cards.length) {
      const reason = error instanceof Error ? error.message : "unknown error";
      return { error: "Card lookup is unavailable (" + reason + ") and no metadata snapshot is installed. This does not mean the card does not exist." };
    }
    cached = true;
    candidates = snapshot.cards.filter(c => normalize(c.name).includes(normalize(name))).map(c => ({
      ...c, set: { label: c.set, set_id: c.set_id },
      media: { image_url: c.image_url }, text: { plain: c.text },
      metadata: { alternate_art: false, overnumbered: false, signature: false }
    }));
  }
  const dated = cached ? { metadata_snapshot_utc: snapshot.generated_utc } : {};
  const search = normalize(name);
  const same = candidates.filter(c => normalize(c.name) === search);
  const containing = candidates.filter(c => search && normalize(c.name).includes(search));
  // Fuzzy search also returns unrelated cards; never show one in place of the request.
  if (!same.length && !containing.length) {
    const closest = [...new Set(candidates.map(c => c.name))].slice(0, 5).join(", ");
    return { error: "No card with this name in Riftcodex, which may not cover the newest set." +
      (closest ? " Closest names: " + closest + "." : ""), ...dated };
  }
  const printings = basePrintings(same.length ? same : containing, set);
  if (!printings.length) return { error: "No ordinary base printing found for this name and set.", ...dated };
  const names = [...new Set(printings.map(c => c.name))];
  if (!same.length && names.length > 1) {
    return { error: "Name is ambiguous: " + names.slice(0, 8).join(", "), ...dated };
  }
  const card = printings[0];
  const others = printings.slice(1).map(c => ({ riftbound_id: c.riftbound_id, set: c.set.label }));
  const image = new URL(card.media?.image_url);
  if (image.origin !== IMAGE_ORIGIN) return { error: "Card image host is not allowed.", ...dated };
  return {
    name: card.name,
    riftbound_id: card.riftbound_id,
    set: card.set.label,
    image_url: image.href,
    text: decodeEntities(card.text?.plain ?? ""),
    unofficial_source: "Riftcodex",
    ...(others.length ? { other_base_printings: others } : {}),
    ...dated
  };
}

function makeServer() {
  const server = new McpServer({ name: "riftbound-card-mcp", version: "0.3.0" });
  registerAppResource(server, "riftbound-base-card", UI_URI, {}, async () => ({
    contents: [{
      uri: UI_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: html,
      _meta: {
        ui: {
          prefersBorder: false,
          csp: { resourceDomains: [IMAGE_ORIGIN], connectDomains: [] }
        },
        "openai/ui": { availableDisplayModes: ["inline"] }
      }
    }]
  }));
  registerAppTool(server, "show_base_card", {
    title: "Show Riftbound base card",
    description: "Look up a Riftbound card by printed name in Riftcodex and display its ordinary base printing inline. Call once when a card image is requested, including alongside a ruling. The card database is unofficial; verify disputed wording with official rules.",
    inputSchema: { name: z.string().min(1).max(120), set: z.string().max(20).optional() },
    _meta: { ui: { resourceUri: UI_URI } },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
  }, async ({ name, set }) => {
    try {
      const card = await findCard(name.trim(), set);
      return {
        structuredContent: card,
        content: [{ type: "text", text: card.error ?? JSON.stringify(card) }],
        isError: Boolean(card.error)
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown lookup error";
      return { structuredContent: { error: message }, content: [{ type: "text", text: message }], isError: true };
    }
  });
  return server;
}

const port = Number(process.env.PORT ?? 8787);
// Local by default. Render sets RENDER; on another hosting service set HOST=0.0.0.0.
const host = process.env.HOST ?? (process.env.RENDER ? "0.0.0.0" : "127.0.0.1");
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/plain" }).end("Riftbound card MCP");
      return;
    }
    if (url.pathname === "/mcp" && req.method === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS", "Access-Control-Allow-Headers": "content-type,mcp-session-id", "Access-Control-Expose-Headers": "Mcp-Session-Id" }).end();
      return;
    }
    if (url.pathname !== "/mcp" || !["GET", "POST", "DELETE"].includes(req.method)) {
      res.writeHead(404).end("Not found");
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
    const server = makeServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close(); server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      console.error(error);
      if (!res.headersSent) res.writeHead(500).end("Internal server error");
    }
  }).listen(port, host, () => console.log(`Riftbound card MCP on http://${host}:${port}/mcp`));
}
