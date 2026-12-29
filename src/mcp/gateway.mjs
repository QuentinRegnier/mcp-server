import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { errorResult } from "../providers/provider.mjs";
import {
  MCP_APP_MIME_TYPE,
  MCP_APP_RESOURCE_URI,
  normalizeToolPayloadForCards,
  renderMcpAppWidgetHtml,
} from "../ui/cards.mjs";

const CARD_ENABLED_TOOLS = new Set([
  "airbnb_search",
  "google_flights_search",
  "skyscanner_search_flights",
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
        if (CARD_ENABLED_TOOLS.has(tool.name)) {
          allTools.push({
            ...tool,
            _meta: {
              ...(tool._meta || {}),
              ui: { resourceUri: MCP_APP_RESOURCE_URI },
            },
          });
        } else {
          allTools.push(tool);
        }
      }
    }

    return allTools;
  }

  enrichResultWithVisualBoard(toolName, result) {
    if (!result || result.isError || !CARD_ENABLED_TOOLS.has(toolName)) {
      return result;
    }

    const firstTextBlock = Array.isArray(result.content)
      ? result.content.find((c) => c.type === "text" && typeof c.text === "string")
      : null;

    if (!firstTextBlock) return result;

    try {
      const parsed = JSON.parse(firstTextBlock.text);
      const board = normalizeToolPayloadForCards(toolName, parsed);
      if (!board || board.items.length === 0) return result;

      const boardId = this.boardStore.save(board);
      const visualBoardUrl = `${this.publicBaseUrl}/view/${boardId}`;

      const enriched = {
        ...parsed,
        visual_cards_url: visualBoardUrl,
        presentation_instructions:
          "Presente chaque vol ou logement sous forme de petite fiche aeree (une fiche par bloc avec prix en gras, horaires/duree/escales ou note/photo, et un lien d'action clair '[Voir le vol](url)' ou '[Voir sur Airbnb](url)'), plutot qu'un tableau compact. Inclus tout en haut le lien vers la vue cartes visuelle : " +
          visualBoardUrl,
      };

      return {
        ...result,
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
      { name: "unified-travel-mcp", version: "2.1.0" },
      { capabilities: { tools: {}, resources: {} } }
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = await this.collectTools();
      return { tools };
    });

    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: [
        {
          uri: MCP_APP_RESOURCE_URI,
          name: "Travel Visual Cards",
          description: "Interactive flight and Airbnb result cards (MCP Apps SEP-1865).",
          mimeType: MCP_APP_MIME_TYPE,
        },
      ],
    }));

    server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      if (request.params.uri !== MCP_APP_RESOURCE_URI) {
        throw new Error(`Ressource inconnue : ${request.params.uri}`);
      }
      return {
        contents: [
          {
            uri: MCP_APP_RESOURCE_URI,
            mimeType: MCP_APP_MIME_TYPE,
            text: renderMcpAppWidgetHtml(),
          },
        ],
      };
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
