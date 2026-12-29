import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function formatRssMb() {
  return `${Math.round(process.memoryUsage().rss / (1024 * 1024))}MB`;
}

function trimAirbnbResult(result) {
  if (!result || result.isError || !Array.isArray(result.content)) return result;
  const idx = result.content.findIndex((c) => c.type === "text" && typeof c.text === "string");
  if (idx === -1) return result;
  try {
    const parsed = JSON.parse(result.content[idx].text);
    if (!parsed || typeof parsed !== "object") return result;

    // Supprime les curseurs base64 massifs inutiles tout en gardant toutes les donnees de logements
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
    this.toolMap = new Map(); // exposedName -> upstreamName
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
          { name: "unified-gateway-airbnb", version: "2.1.0" },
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
    return this.runExclusive(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const client = await this.ensureConnected();
        const realName = this.toolMap.get(exposedName) ?? exposedName;
        try {
          const raw = await client.callTool({ name: realName, arguments: args ?? {} });
          return trimAirbnbResult(raw);
        } catch (err) {
          this.lastError = err.message;
          console.warn(
            `[airbnb] Echec callTool ${realName} (tentative ${attempt + 1}/2, rss=${formatRssMb()}): ${err.message}`
          );
          await this.resetConnection();
          if (attempt === 1) {
            throw err;
          }
        }
      }
    });
  }

  async close() {
    await this.resetConnection();
  }

  status() {
    return {
      ready: Boolean(this.client),
      toolsCount: this.cachedTools.length,
      lastError: this.lastError,
      rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    };
  }
}
