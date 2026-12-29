import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export class AirbnbProvider {
  constructor() {
    this.name = "airbnb";
    this.client = null;
    this.transport = null;
    this.connecting = null;
    this.lastError = null;
    this.toolMap = new Map(); // exposedName -> upstreamName
    this.cachedTools = [];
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
          { name: "unified-gateway-airbnb", version: "2.0.0" },
          { capabilities: {} }
        );

        transport.onclose = () => {
          console.warn("[airbnb] Processus stdio ferme, reconnexion au prochain appel.");
          this.client = null;
          this.transport = null;
        };

        transport.onerror = (err) => {
          console.error("[airbnb] Erreur transport:", err.message);
          this.lastError = err.message;
        };

        await client.connect(transport);
        const { tools } = await client.listTools();

        this.toolMap.clear();
        this.cachedTools = tools.map((tool) => {
          const exposedName = tool.name.startsWith("airbnb_")
            ? tool.name
            : `airbnb_${tool.name}`;
          this.toolMap.set(exposedName, tool.name);
          return {
            ...tool,
            name: exposedName,
          };
        });

        this.client = client;
        this.transport = transport;
        this.lastError = null;
        console.log(`[airbnb] Pret (${this.cachedTools.length} outils charges).`);
        return client;
      } catch (err) {
        this.lastError = err.message;
        this.client = null;
        this.transport = null;
        console.error("[airbnb] Echec de demarrage:", err.message);
        throw err;
      } finally {
        this.connecting = null;
      }
    })();

    return this.connecting;
  }

  async warmup() {
    await this.ensureConnected();
  }

  async listTools() {
    await this.ensureConnected();
    return this.cachedTools;
  }

  async callTool(exposedName, args) {
    const client = await this.ensureConnected();
    const realName = this.toolMap.get(exposedName) ?? exposedName;
    try {
      return await client.callTool({ name: realName, arguments: args ?? {} });
    } catch (err) {
      this.client = null;
      this.transport = null;
      throw err;
    }
  }

  async close() {
    if (this.transport) {
      await this.transport.close().catch(() => {});
      this.transport = null;
      this.client = null;
    }
  }

  status() {
    return {
      ready: Boolean(this.client),
      toolsCount: this.cachedTools.length,
      lastError: this.lastError,
    };
  }
}
