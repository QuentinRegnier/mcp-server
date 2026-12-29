import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assertIata, assertIsoDate, errorResult, jsonResult } from "./provider.mjs";

const WORKER_PATH = fileURLToPath(new URL("./google_flights_worker.py", import.meta.url));
const WORKER_TIMEOUT_MS = 25000;

function runPython(args, stdinPayload = null, timeoutMs = WORKER_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        return reject(new Error(`Timeout Google Flights (${timeoutMs / 1000}s)`));
      }
      if (code !== 0) {
        return reject(new Error(stderr.trim() || `Worker Python arrete avec le code ${code}`));
      }
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    });

    if (stdinPayload !== null) {
      child.stdin.write(JSON.stringify(stdinPayload));
    }
    child.stdin.end();
  });
}

export class GoogleFlightsProvider {
  constructor() {
    this.name = "google_flights";
    this.ready = false;
    this.lastError = null;
    this.tools = [
      {
        name: "google_flights_search",
        description:
          "Search live flights on Google Flights (one-way or round-trip) with real prices, airlines, durations, stops, and direct booking link.",
        inputSchema: {
          type: "object",
          properties: {
            origin: {
              type: "string",
              description: "Origin airport IATA code (3 letters, e.g. CDG, ORY, PAR).",
            },
            destination: {
              type: "string",
              description: "Destination airport IATA code (3 letters, e.g. ATH, VIE, NYC).",
            },
            departure_date: {
              type: "string",
              description: "Departure date in YYYY-MM-DD format.",
            },
            return_date: {
              type: "string",
              description: "Optional return date in YYYY-MM-DD format for round-trip flights.",
            },
            adults: {
              type: "number",
              description: "Number of adult passengers (default: 1).",
              default: 1,
            },
            children: {
              type: "number",
              description: "Number of child passengers (default: 0).",
              default: 0,
            },
            seat: {
              type: "string",
              enum: ["economy", "premium-economy", "business", "first"],
              description: "Cabin class (default: economy).",
              default: "economy",
            },
            max_stops: {
              type: "number",
              description: "Maximum number of stops (0 for nonstop only).",
            },
            limit: {
              type: "number",
              description: "Maximum number of flights to return (default: 15).",
              default: 15,
            },
          },
          required: ["origin", "destination", "departure_date"],
        },
      },
    ];
  }

  async warmup() {
    try {
      await runPython(["-c", "import fast_flights"], null, 10000);
      this.ready = true;
      this.lastError = null;
      console.log("[google_flights] Pret (worker Python fast-flights operationnel).");
    } catch (err) {
      this.ready = false;
      this.lastError = err.message;
      console.error("[google_flights] Echec verification Python:", err.message);
    }
  }

  async listTools() {
    return this.tools;
  }

  async callTool(toolName, args = {}) {
    if (toolName !== "google_flights_search") {
      return errorResult(`Outil Google Flights inconnu : ${toolName}`);
    }

    try {
      const payload = {
        origin: assertIata(args.origin, "origin"),
        destination: assertIata(args.destination, "destination"),
        departure_date: assertIsoDate(args.departure_date, "departure_date"),
        return_date: args.return_date
          ? assertIsoDate(args.return_date, "return_date")
          : undefined,
        adults: Number.isFinite(Number(args.adults)) ? Number(args.adults) : 1,
        children: Number.isFinite(Number(args.children)) ? Number(args.children) : 0,
        seat: args.seat || "economy",
        max_stops:
          args.max_stops !== undefined && args.max_stops !== null
            ? Number(args.max_stops)
            : undefined,
        limit: Number.isFinite(Number(args.limit)) ? Math.min(Number(args.limit), 30) : 15,
      };

      const { stdout } = await runPython([WORKER_PATH], payload);
      const parsed = JSON.parse(stdout);

      if (!parsed.ok) {
        return errorResult(parsed.error || "Erreur Google Flights", {
          provider: "google_flights",
        });
      }

      return jsonResult(parsed);
    } catch (err) {
      return errorResult(err.message, { provider: "google_flights" });
    }
  }

  async close() {}

  status() {
    return {
      ready: this.ready,
      toolsCount: this.tools.length,
      lastError: this.lastError,
    };
  }
}
