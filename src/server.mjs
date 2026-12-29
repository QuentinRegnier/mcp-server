import http from "node:http";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { TravelMcpRegistry } from "./mcp/gateway.mjs";
import { AirbnbProvider } from "./providers/airbnb.provider.mjs";
import { GoogleFlightsProvider } from "./providers/google-flights.provider.mjs";
import { SkyscannerProvider } from "./providers/skyscanner.provider.mjs";
import {
  VisualBoardStore,
  normalizeToolPayloadForCards,
  renderStandaloneBoardHtml,
} from "./ui/cards.mjs";
import { fetchNearbyPois } from "./services/pois.mjs";

const PORT = Number(process.env.PORT || 10000);
const STATELESS = process.env.MCP_STATELESS === "true";
const PUBLIC_BASE_URL =
  process.env.RENDER_EXTERNAL_URL ||
  process.env.PUBLIC_BASE_URL ||
  "https://mcp-server-havc.onrender.com";
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const boardStore = new VisualBoardStore();

const registry = new TravelMcpRegistry(
  [
    new AirbnbProvider(),
    new GoogleFlightsProvider(),
    new SkyscannerProvider(),
  ],
  { boardStore, publicBaseUrl: PUBLIC_BASE_URL }
);

const sessions = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions.entries()) {
    if (now - session.lastSeen > SESSION_TTL_MS) {
      session.transport.close().catch(() => {});
      session.server.close().catch(() => {});
      sessions.delete(id);
    }
  }
}, 5 * 60 * 1000).unref();

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID"
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, MCP-Protocol-Version");
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Payload trop volumineux"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (chunks.length === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Corps JSON invalide"));
      }
    });

    req.on("error", reject);
  });
}

function normalizeAcceptHeader(req) {
  if (req.method === "POST") {
    const accept = String(req.headers.accept || "");
    if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
      req.headers.accept = "application/json, text/event-stream";
    }
  }
}

async function handleMcpRequest(req, res) {
  normalizeAcceptHeader(req);

  if (STATELESS) {
    if (req.method !== "POST") {
      return sendJson(res, 405, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed in stateless mode" },
        id: null,
      });
    }

    const body = await readJsonBody(req);
    const server = registry.createServerInstance();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    return;
  }

  const sessionId = req.headers["mcp-session-id"];

  if (req.method === "POST") {
    const body = await readJsonBody(req);

    if (sessionId && sessions.has(sessionId)) {
      const session = sessions.get(sessionId);
      session.lastSeen = Date.now();
      await session.transport.handleRequest(req, res, body);
      return;
    }

    if (!sessionId && isInitializeRequest(body)) {
      const server = registry.createServerInstance();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (newId) => {
          sessions.set(newId, { transport, server, lastSeen: Date.now() });
        },
      });

      transport.onclose = () => {
        if (transport.sessionId) {
          sessions.delete(transport.sessionId);
        }
        server.close().catch(() => {});
      };

      await server.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }

    return sendJson(res, sessionId ? 404 : 400, {
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: sessionId
          ? "Session inconnue ou expiree, re-initialisation requise."
          : "Requete invalide : en-tete Mcp-Session-Id manquant.",
      },
      id: body?.id ?? null,
    });
  }

  if (req.method === "GET" || req.method === "DELETE") {
    if (!sessionId || !sessions.has(sessionId)) {
      return sendJson(res, sessionId ? 404 : 400, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Session invalide ou expiree." },
        id: null,
      });
    }

    const session = sessions.get(sessionId);
    session.lastSeen = Date.now();
    await session.transport.handleRequest(req, res);
    return;
  }

  return sendJson(res, 405, { error: "Method Not Allowed" });
}

const httpServer = http.createServer(async (req, res) => {
  const startedAt = Date.now();
  setCorsHeaders(res);

  res.on("finish", () => {
    const ms = Date.now() - startedAt;
    const sid = req.headers["mcp-session-id"] || "-";
    console.log(`[HTTP] ${req.method} ${req.url} -> ${res.statusCode} (${ms}ms) sid=${sid}`);
  });

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  try {
    if (url.pathname === "/" && req.method === "GET") {
      return sendJson(res, 200, {
        status: "ok",
        service: "unified-travel-mcp",
        version: "2.1.0",
        mode: STATELESS ? "stateless" : "stateful",
        endpoint: "/mcp",
        activeSessions: sessions.size,
        providers: registry.status(),
      });
    }

    if (url.pathname === "/api/pois" && req.method === "GET") {
      const lat = url.searchParams.get("lat");
      const lng = url.searchParams.get("lng");
      const radius = url.searchParams.get("radius") || "3500";
      const result = await fetchNearbyPois(lat, lng, radius);
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (url.pathname === "/preview/flights" && req.method === "GET") {
      const samplePayload = {
        provider: "skyscanner",
        route: {
          origin: { skyId: "CDG", title: "Paris Charles de Gaulle (CDG)" },
          destination: { skyId: "ATH", title: "Athens International (ATH)" },
          departure_date: "2027-01-05",
          return_date: "2027-01-12",
          adults: 1,
        },
        search_url: "https://www.skyscanner.fr/transport/vols/cdg/ath/270105/270112/?adults=1&cabinclass=economy&rtn=1",
        itineraries: [
          {
            id: "preview-1",
            price: "275 €",
            legs: [
              { origin: "CDG", destination: "ATH", departure: "2027-01-05T14:05:00", arrival: "2027-01-05T18:15:00", duration_minutes: 190, stops: 0, airlines: ["SKY express"], airline_logos: ["https://logos.skyscnr.com/images/airlines/favicon/GQ.png"] },
              { origin: "ATH", destination: "CDG", departure: "2027-01-12T10:30:00", arrival: "2027-01-12T13:05:00", duration_minutes: 215, stops: 0, airlines: ["SKY express"], airline_logos: ["https://logos.skyscnr.com/images/airlines/favicon/GQ.png"] },
            ],
          },
          {
            id: "preview-2",
            price: "282 €",
            legs: [
              { origin: "CDG", destination: "ATH", departure: "2027-01-05T09:00:00", arrival: "2027-01-05T13:15:00", duration_minutes: 195, stops: 0, airlines: ["Volotea"], airline_logos: ["https://logos.skyscnr.com/images/airlines/favicon/V7.png"] },
              { origin: "ATH", destination: "CDG", departure: "2027-01-12T16:00:00", arrival: "2027-01-12T18:40:00", duration_minutes: 220, stops: 0, airlines: ["SKY express"], airline_logos: ["https://logos.skyscnr.com/images/airlines/favicon/GQ.png"] },
            ],
          },
          {
            id: "preview-3",
            price: "300 €",
            legs: [
              { origin: "CDG", destination: "ATH", departure: "2027-01-05T11:20:00", arrival: "2027-01-05T15:30:00", duration_minutes: 190, stops: 0, airlines: ["Volotea"], airline_logos: ["https://logos.skyscnr.com/images/airlines/favicon/V7.png"] },
              { origin: "ATH", destination: "CDG", departure: "2027-01-12T12:15:00", arrival: "2027-01-12T14:55:00", duration_minutes: 220, stops: 0, airlines: ["Volotea"], airline_logos: ["https://logos.skyscnr.com/images/airlines/favicon/V7.png"] },
            ],
          },
          {
            id: "preview-4",
            price: "312 €",
            legs: [
              { origin: "CDG", destination: "ATH", departure: "2027-01-05T07:10:00", arrival: "2027-01-05T11:25:00", duration_minutes: 195, stops: 0, airlines: ["Aegean"], airline_logos: ["https://logos.skyscnr.com/images/airlines/favicon/A3.png"] },
              { origin: "ATH", destination: "CDG", departure: "2027-01-12T19:00:00", arrival: "2027-01-12T21:35:00", duration_minutes: 215, stops: 0, airlines: ["Aegean"], airline_logos: ["https://logos.skyscnr.com/images/airlines/favicon/A3.png"] },
            ],
          },
          {
            id: "preview-5",
            price: "345 €",
            legs: [
              { origin: "CDG", destination: "ATH", departure: "2027-01-05T13:00:00", arrival: "2027-01-05T17:10:00", duration_minutes: 190, stops: 0, airlines: ["Air France"] },
              { origin: "ATH", destination: "CDG", departure: "2027-01-12T08:00:00", arrival: "2027-01-12T10:40:00", duration_minutes: 220, stops: 0, airlines: ["Air France"] },
            ],
          },
        ],
      };
      const board = normalizeToolPayloadForCards("skyscanner_search_flights", samplePayload);
      return sendHtml(res, 200, renderStandaloneBoardHtml(board, { publicBaseUrl: PUBLIC_BASE_URL }));
    }

    if (url.pathname.startsWith("/view/") && req.method === "GET") {
      const boardId = url.pathname.slice("/view/".length).trim();
      const board = boardStore.get(boardId);
      if (!board) {
        return sendHtml(
          res,
          404,
          "<!DOCTYPE html><html lang='fr'><body style='background:#f6f7f9;color:#111827;font-family:sans-serif;padding:40px;text-align:center'><h2>Cette vue cartes a expiré</h2><p>Relance une recherche depuis Gemini pour générer de nouvelles cartes.</p></body></html>"
        );
      }
      return sendHtml(res, 200, renderStandaloneBoardHtml(board, { publicBaseUrl: PUBLIC_BASE_URL }));
    }

    if (url.pathname === "/mcp") {
      await handleMcpRequest(req, res);
      return;
    }

    sendJson(res, 404, { error: "Not Found" });
  } catch (err) {
    console.error("[HTTP] Erreur non geree:", err);
    if (!res.headersSent) {
      sendJson(res, 500, {
        jsonrpc: "2.0",
        error: { code: -32603, message: err.message || "Internal Server Error" },
        id: null,
      });
    }
  }
});

await registry.warmupAll();

httpServer.listen(PORT, "0.0.0.0", () => {
  console.log(`Serveur MCP unifie pret sur http://0.0.0.0:${PORT}/mcp`);
});

async function shutdown(signal) {
  console.log(`[SERVER] Arret propre (${signal})...`);
  httpServer.close();
  for (const session of sessions.values()) {
    await session.transport.close().catch(() => {});
    await session.server.close().catch(() => {});
  }
  sessions.clear();
  await registry.closeAll();
  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
