import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { errorResult } from "../providers/provider.mjs";
import {
  MCP_AIRBNB_MAP_RESOURCE_URI,
  MCP_APP_MIME_TYPE,
  MCP_FLIGHTS_RESOURCE_URI,
  buildAirbnbMapCspMeta,
  buildFlightsCspMeta,
  buildToolUiMeta,
} from "../ui/widget-protocol.mjs";
import {
  normalizeToolPayloadForCards,
  renderAirbnbMapWidgetHtml,
  renderFlightsWidgetHtml,
} from "../ui/cards.mjs";

const TOOL_TO_RESOURCE_URI = new Map([
  ["google_flights_search", MCP_FLIGHTS_RESOURCE_URI],
  ["skyscanner_search_flights", MCP_FLIGHTS_RESOURCE_URI],
  ["flights_compare_origins", MCP_FLIGHTS_RESOURCE_URI],
  ["flights_search_flexible_window", MCP_FLIGHTS_RESOURCE_URI],
  ["airbnb_search", MCP_AIRBNB_MAP_RESOURCE_URI],
  ["airbnb_search_group", MCP_AIRBNB_MAP_RESOURCE_URI],
]);

export class TravelMcpRegistry {
  constructor(providers, { boardStore, publicBaseUrl }) {
    this.providers = providers;
    this.boardStore = boardStore;
    this.publicBaseUrl = publicBaseUrl.replace(/\/$/, "");
    this.toolToProvider = new Map();
  }

  async warmupAll() {
    await Promise.allSettled(this.providers.map((p) => p.warmup()));
    await this.collectTools();
  }

  async collectTools() {
    const results = await Promise.allSettled(
      this.providers.map(async (provider) => ({
        provider,
        tools: await provider.listTools(),
      }))
    );

    const allTools = [];
    this.toolToProvider.clear();

    for (const res of results) {
      if (res.status !== "fulfilled") continue;
      const { provider, tools } = res.value;
      for (const tool of tools) {
        this.toolToProvider.set(tool.name, provider);
        const resourceUri = TOOL_TO_RESOURCE_URI.get(tool.name);
        if (resourceUri) {
          allTools.push({
            ...tool,
            _meta: buildToolUiMeta(resourceUri, tool._meta),
          });
        } else {
          allTools.push(tool);
        }
      }
    }

    return allTools;
  }

  enrichResultWithVisualBoard(toolName, result) {
    if (!result || result.isError || !TOOL_TO_RESOURCE_URI.has(toolName)) {
      return result;
    }

    const firstTextBlock = Array.isArray(result.content)
      ? result.content.find((c) => c.type === "text" && typeof c.text === "string")
      : null;

    if (!firstTextBlock) return result;

    try {
      const parsed = JSON.parse(firstTextBlock.text);
      const board = normalizeToolPayloadForCards(toolName, parsed);
      if (!board) return result;
      const hasItems =
        (Array.isArray(board.items) && board.items.length > 0) ||
        (Array.isArray(board.windows) && board.windows.length > 0);
      if (!hasItems) return result;

      const boardId = this.boardStore.save(board);
      const visualBoardUrl = `${this.publicBaseUrl}/view/${boardId}`;
      const isAirbnb = toolName === "airbnb_search" || toolName === "airbnb_search_group";

      const enriched = {
        ...parsed,
        visual_cards_url: visualBoardUrl,
        presentation_instructions: isAirbnb
          ? "Presente les logements sous forme de fiches aerees (prix total, prix/nuit/pers., note, chambres/lits/sdb, badges, lien '[Voir sur Airbnb](url)') et place en premier le lien vers la carte interactive avec POIs : " +
            visualBoardUrl
          : "Presente les vols sous forme de fiches claires ou de tableau comparatif (aller et retour, prix groupe et par personne, durees, escales, lien '[Voir le vol](url)') et inclus tout en haut le lien vers la vue interactive : " +
            visualBoardUrl,
      };

      return {
        ...result,
        structuredContent: {
          board,
          visual_cards_url: visualBoardUrl,
        },
        content: [
          {
            type: "text",
            text: JSON.stringify(enriched, null, 2),
          },
        ],
      };
    } catch {
      return result;
    }
  }

  createServerInstance() {
    const server = new Server(
      { name: "unified-travel-mcp", version: "3.0.0" },
      { capabilities: { tools: {}, resources: {} } }
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = await this.collectTools();
      return { tools };
    });

    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: [
        {
          uri: MCP_FLIGHTS_RESOURCE_URI,
          name: "Flights Carousel & Flexible Slider",
          description: "Interactive horizontal carousel with multi-airport tabs and flexible date window slider (MCP Apps SEP-1865).",
          mimeType: MCP_APP_MIME_TYPE,
          _meta: buildFlightsCspMeta(),
        },
        {
          uri: MCP_AIRBNB_MAP_RESOURCE_URI,
          name: "Airbnb Interactive Map",
          description: "Interactive OpenStreetMap Leaflet map with normalized price pills, synced cards, and clickable POIs (MCP Apps SEP-1865).",
          mimeType: MCP_APP_MIME_TYPE,
          _meta: buildAirbnbMapCspMeta(this.publicBaseUrl),
        },
      ],
    }));

    server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      const uri = request.params.uri;
      if (uri === MCP_FLIGHTS_RESOURCE_URI) {
        return {
          contents: [
            {
              uri,
              mimeType: MCP_APP_MIME_TYPE,
              text: renderFlightsWidgetHtml(),
              _meta: buildFlightsCspMeta(),
            },
          ],
        };
      }
      if (uri === MCP_AIRBNB_MAP_RESOURCE_URI) {
        return {
          contents: [
            {
              uri,
              mimeType: MCP_APP_MIME_TYPE,
              text: renderAirbnbMapWidgetHtml({ publicBaseUrl: this.publicBaseUrl }),
              _meta: buildAirbnbMapCspMeta(this.publicBaseUrl),
            },
          ],
        };
      }
      throw new Error(`Ressource inconnue : ${uri}`);
    });

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      let provider = this.toolToProvider.get(name);
      if (!provider) {
        await this.collectTools();
        provider = this.toolToProvider.get(name);
      }

      if (!provider) {
        return errorResult(`Outil MCP introuvable : ${name}`);
      }

      const result = await provider.callTool(name, args ?? {});
      return this.enrichResultWithVisualBoard(name, result);
    });

    return server;
  }

  status() {
    return Object.fromEntries(this.providers.map((p) => [p.name, p.status()]));
  }

  async closeAll() {
    await Promise.allSettled(this.providers.map((p) => p.close()));
  }
}
