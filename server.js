import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const UI_URI = "ui://riftbound-card/base-v4.html";
const html = readFileSync(new URL("./public/card.html", import.meta.url), "utf8");
const CARD_API = "https://api.rifthunt.com";
const ERRATA_API = "https://openrift.app";
// RiftHunt serves its own card images; the snapshot links to Riot's image host.
const IMAGE_ORIGINS = ["https://images.rifthunt.com", "https://cmsassets.rgpub.io"];
const HEADERS = { accept: "application/json", "user-agent": "RiftboundCardMCP/0.4 (public card lookup)" };
const snapshot = JSON.parse(readFileSync(new URL("./base-cards.json", import.meta.url), "utf8"));

const normalize = s => s.toLocaleLowerCase().replace(/[^a-z0-9]/g, "");

// Promo reprints come in sets of their own; a regular set printing is preferred.
const PROMO_SETS = new Set(["PR", "OPP", "JDG"]);
const isPromo = c => PROMO_SETS.has(c.set_id.toUpperCase());

// Ordinary printings, regular sets first, optionally limited to a set given by ID ("RAD") or name ("Radiance").
export function basePrintings(printings, requestedSet) {
  const wanted = requestedSet && normalize(requestedSet);
  return printings
    // Tokens, runes and promos have no variant; every special art version has one.
    .filter(c => c.variant === "base" || c.variant === null)
    .filter(c => !wanted || [c.set_id, c.set].some(v => normalize(v) === wanted))
    .sort((a, b) => isPromo(a) - isPromo(b) || (a.variant === null) - (b.variant === null) ||
      a.riftbound_id.localeCompare(b.riftbound_id));
}

// Search words only: punctuation, a leading "-" and and/or/not are operators in RiftHunt's search.
export function searchQuery(name) {
  return name.replace(/[^\p{L}\p{N}'’-]+/gu, " ").split(" ")
    .map(word => word.replace(/^-+|-+$/g, ""))
    .filter(word => word && !/^(and|or|not)$/i.test(word)).join(" ");
}

async function searchCards(name) {
  const query = searchQuery(name);
  if (!query) return [];
  const url = new URL("/cards/search", CARD_API);
  url.searchParams.set("q", query);
  url.searchParams.set("unique", "prints");
  const response = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(10000) });
  if (response.status === 404) return []; // no such name; not an outage
  if (!response.ok) throw new Error("Card lookup service returned " + response.status);
  const { data } = await response.json();
  if (!Array.isArray(data)) throw new Error("Card lookup service sent an unexpected answer");
  return data.map(c => ({
    name: c.name, base_name: c.oracle_name ?? c.name, riftbound_id: c.riftbound_id,
    set: c.set_name, set_id: c.set, variant: c.variant ?? null,
    image_url: c.images?.large, text: c.rules_text ?? ""
  }));
}

// OpenRift marks reminder text as italic, "_(reminder)_". Remove only those marks; ":rb_might:" keeps its "_".
export const removeItalicMarks = text => text.replace(/_(\(.*?\))_/gs, "$1");

// RiftHunt shows printed text for many cards that have errata, so errata come from OpenRift.
// A failed check is reported as "unavailable", never as "none listed".
export async function findErrata(name) {
  try {
    const url = new URL("/api/v1/search/named", ERRATA_API);
    // "Annie, Dark Child (Starter)" is "Dark Child, Starter" in OpenRift.
    url.searchParams.set("exact", name.replace(" - ", ", ").replace(/^.*?, (.*) \(Starter\)$/, "$1, Starter"));
    const response = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(6000) });
    if (!response.ok) return { errata_check: "unavailable" };
    const card = Object.values((await response.json()).cards ?? {})
      // OpenRift lists a legend by its title alone, such as "Nine-Tailed Fox".
      .find(c => normalize(name).endsWith(normalize(c.name)));
    if (!Array.isArray(card?.errata)) return { errata_check: "unavailable" };
    const latest = card.errata.filter(e => e.language === "EN" && (e.correctedRulesText || e.correctedEffectText))
      .sort((a, b) => (b.effectiveDate ?? "").localeCompare(a.effectiveDate ?? ""))[0];
    if (!latest) return { errata_check: "none listed" };
    return {
      errata_check: "found",
      errata: {
        text: removeItalicMarks([latest.correctedRulesText, latest.correctedEffectText].filter(Boolean).join("\n")),
        document: latest.source,
        ...(latest.effectiveDate ? { date: latest.effectiveDate } : {}),
        ...(latest.sourceUrl ? { official_url: latest.sourceUrl } : {}),
        unofficial_source: "OpenRift"
      }
    };
  } catch {
    return { errata_check: "unavailable" };
  }
}

export async function findCard(name, set) {
  let candidates, cached = false;
  try {
    candidates = await searchCards(name);
  } catch (error) {
    // Keep card display available from a dated snapshot of card metadata.
    if (!snapshot.cards.length) {
      const reason = error instanceof Error ? error.message : "unknown error";
      return { error: "Card lookup is unavailable (" + reason + ") and no metadata snapshot is installed. This does not mean the card does not exist." };
    }
    cached = true;
    candidates = snapshot.cards.map(c => ({ ...c, base_name: c.name, variant: "base" }));
  }
  const dated = cached ? { metadata_snapshot_utc: snapshot.generated_utc } : {};
  const search = normalize(name);
  const same = candidates.filter(c => search && [c.name, c.base_name].some(n => normalize(n) === search));
  const containing = candidates.filter(c => search && normalize(c.name).includes(search));
  // Search also returns cards that only mention the words; never show one in place of the request.
  if (!same.length && !containing.length) {
    if (cached) return { error: "Live card lookup is unavailable and the saved card list has no card with this name. The list may not cover the newest set.", ...dated };
    const closest = [...new Set(candidates.map(c => c.base_name))].slice(0, 5).join(", ");
    return { error: "No card with this name in RiftHunt." + (closest ? " Closest names: " + closest + "." : "") };
  }
  const printings = basePrintings(same.length ? same : containing, set);
  if (!printings.length) return { error: "No ordinary base printing found for this name and set.", ...dated };
  const names = [...new Set(printings.map(c => c.base_name))];
  if (!same.length && names.length > 1) {
    return { error: "Name is ambiguous: " + names.slice(0, 8).join(", "), ...dated };
  }
  const card = printings[0];
  const others = printings.slice(1).map(c => ({ riftbound_id: c.riftbound_id, set: c.set }));
  if (!URL.canParse(card.image_url)) return { error: "No image is available for this card.", ...dated };
  const image = new URL(card.image_url);
  if (!IMAGE_ORIGINS.includes(image.origin)) return { error: "Card image host is not allowed.", ...dated };
  return {
    name: card.name,
    riftbound_id: card.riftbound_id,
    set: card.set,
    image_url: image.href,
    text: card.text,
    unofficial_source: cached ? "Riftcodex" : "RiftHunt",
    ...await findErrata(card.name.endsWith("(Starter)") ? card.name : card.base_name),
    ...(others.length ? { other_base_printings: others } : {}),
    ...dated
  };
}

function makeServer() {
  const server = new McpServer({ name: "riftbound-card-mcp", version: "0.4.1" });
  registerAppResource(server, "riftbound-base-card", UI_URI, {}, async () => ({
    contents: [{
      uri: UI_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: html,
      _meta: {
        ui: {
          prefersBorder: false,
          csp: { resourceDomains: IMAGE_ORIGINS, connectDomains: [] }
        },
        "openai/ui": { availableDisplayModes: ["inline"] }
      }
    }]
  }));
  registerAppTool(server, "show_base_card", {
    title: "Show Riftbound base card",
    description: "Look up a Riftbound card by name in RiftHunt and display its ordinary base printing inline, with any errata OpenRift lists for it. Call once when a card image is requested, including alongside a ruling. text may be the printed wording; errata.text replaces it. If errata_check is unavailable, say errata were not checked. Both databases are unofficial; verify disputed wording with official rules.",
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
