import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { errorResult } from "../providers/provider.mjs";

export class TravelMcpRegistry {
  constructor(providers) {
    this.providers = providers;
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
        allTools.push(tool);
      }
    }

    return allTools;
  }

  createServerInstance() {
    const server = new Server(
      { name: "unified-travel-mcp", version: "2.0.0" },
      { capabilities: { tools: {} } }
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = await this.collectTools();
      return { tools };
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

      return provider.callTool(name, args ?? {});
    });

    return server;
  }

  status() {
    return Object.fromEntries(
      this.providers.map((p) => [p.name, p.status()])
    );
  }

  async closeAll() {
    await Promise.allSettled(this.providers.map((p) => p.close()));
  }
}
