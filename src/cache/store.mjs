import fs from "node:fs";

const DEFAULT_SNAPSHOT_PATH = process.env.CACHE_SNAPSHOT_PATH || "/tmp/unified_travel_cache.json";
const MAX_ENTRIES = 500;

export class CacheStore {
  constructor({ snapshotPath = DEFAULT_SNAPSHOT_PATH } = {}) {
    this.snapshotPath = snapshotPath;
    this.memory = new Map(); // key -> { value, expiresAt }
    this.upstashUrl = process.env.UPSTASH_REDIS_REST_URL?.trim().replace(/\/$/, "") || "";
    this.upstashToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim() || "";
    this.loadSnapshot();
  }

  get backend() {
    return this.upstashUrl && this.upstashToken ? "upstash-redis+memory" : "memory+tmp";
  }

  loadSnapshot() {
    try {
      if (!fs.existsSync(this.snapshotPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.snapshotPath, "utf8"));
      const now = Date.now();
      for (const [key, entry] of Object.entries(raw || {})) {
        if (entry && entry.expiresAt > now) {
          this.memory.set(key, entry);
        }
      }
    } catch {
      // Snapshot corrompu ignore
    }
  }

  saveSnapshot() {
    try {
      this.prune();
      const obj = Object.fromEntries(this.memory.entries());
      fs.writeFileSync(this.snapshotPath, JSON.stringify(obj), "utf8");
    } catch {
      // Ecriture non bloquante
    }
  }

  prune() {
    const now = Date.now();
    for (const [k, entry] of this.memory.entries()) {
      if (!entry || entry.expiresAt <= now) {
        this.memory.delete(k);
      }
    }
    while (this.memory.size > MAX_ENTRIES) {
      const oldest = this.memory.keys().next().value;
      this.memory.delete(oldest);
    }
  }

  async upstashCommand(command) {
    if (!this.upstashUrl || !this.upstashToken) return null;
    try {
      const res = await fetch(this.upstashUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.upstashToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(command),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data?.result ?? null;
    } catch {
      return null;
    }
  }

  getSync(key) {
    const entry = this.memory.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.memory.delete(key);
      return undefined;
    }
    return entry.value;
  }

  async get(key) {
    const local = this.getSync(key);
    if (local !== undefined) return local;

    if (this.upstashUrl && this.upstashToken) {
      const remote = await this.upstashCommand(["GET", key]);
      if (typeof remote === "string") {
        try {
          const parsed = JSON.parse(remote);
          if (parsed && parsed.expiresAt > Date.now()) {
            this.memory.set(key, parsed);
            return parsed.value;
          }
        } catch {
          // Valeur distante invalide
        }
      }
    }
    return undefined;
  }

  async set(key, value, ttlMs) {
    const safeTtlMs = Math.max(1000, Number(ttlMs) || 60_000);
    const entry = { value, expiresAt: Date.now() + safeTtlMs };
    this.memory.set(key, entry);
    this.prune();
    this.saveSnapshot();

    if (this.upstashUrl && this.upstashToken) {
      const ttlSec = Math.max(1, Math.ceil(safeTtlMs / 1000));
      await this.upstashCommand(["SET", key, JSON.stringify(entry), "EX", String(ttlSec)]);
    }
  }

  stats() {
    this.prune();
    return {
      backend: this.backend,
      entries: this.memory.size,
      persistentKvEnabled: Boolean(this.upstashUrl && this.upstashToken),
    };
  }
}
