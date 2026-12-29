import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveTravelers } from "../domain/travelers.mjs";
import { errorResult, jsonResult } from "./provider.mjs";

const GROUP_TOOL_DEF = {
  name: "airbnb_search_group",
  description:
    "Search Airbnb listings for a group across multiple pages, parsing bedrooms/beds/baths from primaryLine and calculating total, per-night, and per-person pricing. Returns strict matches plus relaxed_matches when needed.",
  inputSchema: {
    type: "object",
    properties: {
      location: { type: "string", description: "City or area (e.g. 'Athens, Greece')." },
      checkin: { type: "string", description: "Check-in date (YYYY-MM-DD)." },
      checkout: { type: "string", description: "Check-out date (YYYY-MM-DD)." },
      adults: { type: "number", default: 1 },
      children: { type: "number", default: 0 },
      travelers: {
        type: "array",
        description: "Optional traveler profiles [{label, age, is_student}].",
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            age: { type: "number" },
            is_student: { type: "boolean" },
          },
        },
      },
      min_bedrooms: { type: "number", description: "Minimum number of bedrooms." },
      min_beds: { type: "number", description: "Minimum number of beds." },
      min_bathrooms: { type: "number", description: "Minimum number of bathrooms." },
      max_price_total: { type: "number", description: "Maximum total stay price." },
      property_type: { type: "string", description: "Optional keyword filter (e.g. 'apartment', 'villa', 'house')." },
      max_pages: { type: "number", default: 3, description: "Number of pages to scan sequentially (1-5)." },
    },
    required: ["location", "checkin", "checkout"],
  },
};

function formatRssMb() {
  return `${Math.round(process.memoryUsage().rss / (1024 * 1024))}MB`;
}

function nightsBetween(checkin, checkout) {
  const d1 = new Date(`${checkin}T00:00:00Z`);
  const d2 = new Date(`${checkout}T00:00:00Z`);
  if (Number.isNaN(d1.getTime()) || Number.isNaN(d2.getTime())) return 1;
  return Math.max(1, Math.round((d2 - d1) / 86400000));
}

function parseRoomCounts(primaryLine) {
  const text = String(primaryLine || "").toLowerCase();
  const bedRoomMatch = text.match(/(\d+)\s*(?:bedrooms?|chambres?|ch\.)/);
  const bedMatch = text.match(/(\d+)\s*(?:beds?|lits?)\b/);
  const bathMatch = text.match(/(\d+(?:[.,]\d+)?)\s*(?:baths?|bathrooms?|salles?\s*de\s*bain|sdb)/);
  const studio = /\bstudio\b/.test(text);
  return {
    bedrooms_parsed: bedRoomMatch ? Number(bedRoomMatch[1]) : studio ? 0 : null,
    beds_parsed: bedMatch ? Number(bedMatch[1]) : null,
    baths_parsed: bathMatch ? Number(bathMatch[1].replace(",", ".")) : null,
  };
}

function parseNumericPrice(item) {
  const raw =
    item?.structuredDisplayPrice?.primaryLine?.price ||
    item?.structuredDisplayPrice?.primaryLine?.accessibilityLabel ||
    item?.price ||
    "";
  const m = String(raw).replace(/\u00a0/g, " ").match(/(\d[\d\s.,]*)/);
  if (!m) return null;
  const cleaned = m[1].replace(/\s+/g, "").replace(",", ".");
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function trimAirbnbResult(result) {
  if (!result || result.isError || !Array.isArray(result.content)) return result;
  const idx = result.content.findIndex((c) => c.type === "text" && typeof c.text === "string");
  if (idx === -1) return result;
  try {
    const parsed = JSON.parse(result.content[idx].text);
    if (!parsed || typeof parsed !== "object") return result;

    if (parsed.paginationInfo && typeof parsed.paginationInfo === "object") {
      const { pageCursors, ...restPagination } = parsed.paginationInfo;
      parsed.paginationInfo = restPagination;
    }

    const updatedContent = [...result.content];
    updatedContent[idx] = {
      ...updatedContent[idx],
      text: JSON.stringify(parsed),
    };
    return { ...result, content: updatedContent };
  } catch {
    return result;
  }
}

export class AirbnbProvider {
  constructor() {
    this.name = "airbnb";
    this.client = null;
    this.transport = null;
    this.connecting = null;
    this.callQueue = Promise.resolve();
    this.lastError = null;
    this.toolMap = new Map();
    this.cachedTools = [];
  }

  runExclusive(task) {
    const next = this.callQueue.then(task, task);
    this.callQueue = next.catch(() => {});
    return next;
  }

  async ensureConnected() {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      try {
        const transport = new StdioClientTransport({
          command: "mcp-server-airbnb",
          args: ["--ignore-robots-txt"],
          env: { ...process.env },
          stderr: "pipe",
        });

        if (transport.stderr) {
          transport.stderr.on("data", (chunk) => {
            const msg = chunk.toString().trim();
            if (msg) console.error(`[airbnb:stderr] ${msg}`);
          });
        }

        const client = new Client(
          { name: "unified-gateway-airbnb", version: "3.0.0" },
          { capabilities: {} }
        );

        transport.onclose = () => {
          console.warn(`[airbnb] Processus stdio ferme (rss=${formatRssMb()}), reconnexion au prochain appel.`);
          this.client = null;
          this.transport = null;
        };

        transport.onerror = (err) => {
          console.error(`[airbnb] Erreur transport (rss=${formatRssMb()}):`, err.message);
          this.lastError = err.message;
        };

        await client.connect(transport);
        const { tools } = await client.listTools();

        this.toolMap.clear();
        const upstreamTools = tools.map((tool) => {
          const exposedName = tool.name.startsWith("airbnb_") ? tool.name : `airbnb_${tool.name}`;
          this.toolMap.set(exposedName, tool.name);
          return { ...tool, name: exposedName };
        });

        this.cachedTools = [...upstreamTools, GROUP_TOOL_DEF];
        this.client = client;
        this.transport = transport;
        this.lastError = null;
        console.log(`[airbnb] Pret (${this.cachedTools.length} outils charges, rss=${formatRssMb()}).`);
        return client;
      } catch (err) {
        this.lastError = err.message;
        this.client = null;
        this.transport = null;
        console.error(`[airbnb] Echec de demarrage (rss=${formatRssMb()}):`, err.message);
        throw err;
      } finally {
        this.connecting = null;
      }
    })();

    return this.connecting;
  }

  async resetConnection() {
    const oldTransport = this.transport;
    this.client = null;
    this.transport = null;
    if (oldTransport) {
      await oldTransport.close().catch(() => {});
    }
  }

  async callUpstreamRaw(realName, args) {
    return this.runExclusive(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const client = await this.ensureConnected();
        try {
          return await client.callTool({ name: realName, arguments: args ?? {} });
        } catch (err) {
          this.lastError = err.message;
          console.warn(
            `[airbnb] Echec callTool ${realName} (tentative ${attempt + 1}/2, rss=${formatRssMb()}): ${err.message}`
          );
          await this.resetConnection();
          if (attempt === 1) throw err;
        }
      }
    });
  }

  async runGroupSearch(args = {}) {
    const location = String(args.location || "").trim();
    const checkin = String(args.checkin || "").trim();
    const checkout = String(args.checkout || "").trim();
    if (!location || !checkin || !checkout) {
      return errorResult("Parametres location, checkin et checkout requis.");
    }

    const groupInfo = resolveTravelers({
      travelers: args.travelers,
      adults: args.adults,
      children: args.children,
    });
    const nights = nightsBetween(checkin, checkout);
    const maxPages = Math.min(Math.max(1, Math.floor(Number(args.max_pages || 3))), 5);
    const minBedrooms = args.min_bedrooms != null ? Number(args.min_bedrooms) : null;
    const minBeds = args.min_beds != null ? Number(args.min_beds) : null;
    const minBaths = args.min_bathrooms != null ? Number(args.min_bathrooms) : null;
    const maxPriceTotal = args.max_price_total != null ? Number(args.max_price_total) : null;
    const propFilter = args.property_type ? String(args.property_type).trim().toLowerCase() : null;

    await this.ensureConnected();
    const realSearchName = this.toolMap.get("airbnb_search") || "airbnb_search";

    const seenIds = new Set();
    const allListings = [];
    let cursor = undefined;
    let searchUrl = null;
    let pagesScanned = 0;

    for (let page = 0; page < maxPages; page++) {
      const pageArgs = {
        location,
        checkin,
        checkout,
        adults: groupInfo.api_adults,
        children: groupInfo.api_children,
        ...(cursor ? { cursor } : {}),
      };
      const raw = await this.callUpstreamRaw(realSearchName, pageArgs);
      pagesScanned += 1;
      const text = raw?.content?.[0]?.text;
      if (!text || raw.isError) break;
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        break;
      }
      if (!searchUrl && parsed.searchUrl) searchUrl = parsed.searchUrl;

      const results = Array.isArray(parsed.searchResults) ? parsed.searchResults : [];
      for (const item of results) {
        const id = String(item?.id || "");
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);

        const rooms = parseRoomCounts(item?.structuredContent?.primaryLine);
        const priceTotal = parseNumericPrice(item);
        const enriched = {
          ...item,
          ...rooms,
          price_total: priceTotal,
          price_per_night: priceTotal != null ? Math.round((priceTotal / nights) * 100) / 100 : null,
          price_per_person: priceTotal != null ? Math.round((priceTotal / groupInfo.group_size) * 100) / 100 : null,
        };
        allListings.push(enriched);
      }

      const nextCursor = parsed?.paginationInfo?.nextPageCursor;
      if (!nextCursor || results.length === 0) break;
      cursor = nextCursor;
    }

    const strictMatches = allListings.filter((item) => {
      if (minBedrooms != null && (item.bedrooms_parsed == null || item.bedrooms_parsed < minBedrooms)) return false;
      if (minBeds != null && (item.beds_parsed == null || item.beds_parsed < minBeds)) return false;
      if (minBaths != null && (item.baths_parsed == null || item.baths_parsed < minBaths)) return false;
      if (maxPriceTotal != null && (item.price_total == null || item.price_total > maxPriceTotal)) return false;
      if (propFilter) {
        const title = String(item?.demandStayListing?.description?.name?.localizedStringWithTranslationPreference || item?.title || "").toLowerCase();
        const primary = String(item?.structuredContent?.primaryLine || "").toLowerCase();
        if (!title.includes(propFilter) && !primary.includes(propFilter)) return false;
      }
      return true;
    });

    strictMatches.sort((a, b) => (a.price_total ?? 1e9) - (b.price_total ?? 1e9));

    const strictIds = new Set(strictMatches.map((x) => x.id));
    const relaxedMatches = strictMatches.length < 5
      ? allListings
          .filter((x) => !strictIds.has(x.id))
          .sort((a, b) => (a.price_total ?? 1e9) - (b.price_total ?? 1e9))
          .slice(0, 8)
      : [];

    const displayResults = strictMatches.length > 0 ? strictMatches : relaxedMatches;

    return jsonResult({
      provider: "airbnb",
      tool: "airbnb_search_group",
      location,
      checkin,
      checkout,
      nights,
      travelers: groupInfo,
      filters: {
        min_bedrooms: minBedrooms,
        min_beds: minBeds,
        min_bathrooms: minBaths,
        max_price_total: maxPriceTotal,
        property_type: propFilter,
      },
      pages_scanned: pagesScanned,
      total_scanned: allListings.length,
      count: strictMatches.length,
      relaxed_count: relaxedMatches.length,
      searchUrl,
      matches: strictMatches,
      relaxed_matches: relaxedMatches,
      searchResults: displayResults,
    });
  }

  async warmup() {
    await this.ensureConnected();
  }

  async listTools() {
    return this.runExclusive(async () => {
      await this.ensureConnected();
      return this.cachedTools;
    });
  }

  async callTool(exposedName, args) {
    if (exposedName === "airbnb_search_group") {
      try {
        return await this.runGroupSearch(args);
      } catch (err) {
        return errorResult(err.message, { provider: "airbnb" });
      }
    }
    const realName = this.toolMap.get(exposedName) ?? exposedName;
    const raw = await this.callUpstreamRaw(realName, args);
    return trimAirbnbResult(raw);
  }

  async close() {
    await this.resetConnection();
  }

  status() {
    return {
      configured: true,
      ready: Boolean(this.client),
      toolsCount: this.cachedTools.length,
      lastError: this.lastError,
      rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    };
  }
}
