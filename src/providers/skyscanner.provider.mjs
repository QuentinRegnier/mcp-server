import fs from "node:fs";
import { assertIata, assertIsoDate, errorResult, jsonResult } from "./provider.mjs";
import { buildSkyscannerCanonicalOffers } from "../domain/flight.mjs";
import { resolveTravelers } from "../domain/travelers.mjs";

const RAPIDAPI_HOST = process.env.SKYSCANNER_RAPIDAPI_HOST || "sky-scrapper.p.rapidapi.com";
const FETCH_TIMEOUT_MS = 25000;
const MIN_REQUEST_INTERVAL_MS = 1350;
const MAX_429_RETRIES = 2;
const AIRPORT_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CALENDAR_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const RESULT_CACHE_TTL_MS = 30 * 60 * 1000;
const AIRPORT_CACHE_FILE = "/tmp/skyscanner_airports_cache.json";
const QUOTA_RESERVE_FLOOR = 2;

const VERIFIED_AIRPORTS = {
  CDG: { skyId: "CDG", entityId: "95565041", title: "Paris Charles de Gaulle (CDG)" },
  ATH: { skyId: "ATH", entityId: "95673624", title: "Athens International (ATH)" },
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toSkyscannerDate(isoDate) {
  return isoDate.slice(2, 4) + isoDate.slice(5, 7) + isoDate.slice(8, 10);
}

export function buildSkyscannerUrl({
  origin,
  destination,
  departureDate,
  returnDate,
  adults = 1,
  children = 0,
  cabinClass = "economy",
  domain = "www.skyscanner.fr",
}) {
  const dep = toSkyscannerDate(departureDate);
  const ret = returnDate ? `/${toSkyscannerDate(returnDate)}` : "";
  const params = new URLSearchParams({
    adults: String(adults),
    adultsv2: String(adults),
    cabinclass: cabinClass,
    rtn: returnDate ? "1" : "0",
    preferdirects: "false",
    outboundaltsenabled: "false",
    inboundaltsenabled: "false",
  });
  if (children > 0) {
    params.set("children", String(children));
  }
  return `https://${domain}/transport/vols/${origin.toLowerCase()}/${destination.toLowerCase()}/${dep}${ret}/?${params.toString()}`;
}

function formatItineraries(raw, limit) {
  const list = Array.isArray(raw?.data?.itineraries) ? raw.data.itineraries : [];
  return list.slice(0, limit).map((it) => ({
    id: it.id,
    price: it?.price?.formatted ?? it?.price?.raw ?? null,
    price_raw: it?.price?.raw ?? null,
    score: it?.score ?? null,
    legs: (it.legs ?? []).map((leg) => ({
      origin: leg?.origin?.displayCode ?? leg?.origin?.id,
      origin_name: leg?.origin?.name,
      destination: leg?.destination?.displayCode ?? leg?.destination?.id,
      destination_name: leg?.destination?.name,
      departure: leg?.departure,
      arrival: leg?.arrival,
      duration_minutes: leg?.durationInMinutes,
      stops: leg?.stopCount,
      airlines: (leg?.carriers?.marketing ?? []).map((c) => c.name),
      airline_logos: (leg?.carriers?.marketing ?? []).map((c) => c.logoUrl).filter(Boolean),
    })),
  }));
}

export class SkyscannerProvider {
  constructor({ cacheStore = null } = {}) {
    this.name = "skyscanner";
    this.cacheStore = cacheStore;
    this.airportCache = this.loadAirportCache();
    this.searchCache = new Map();
    this.requestQueue = Promise.resolve();
    this.lastRequestAt = 0;
    this.lastQuota = null;
    this.lastError = null;
    this.tools = [
      {
        name: "skyscanner_search_flights",
        description:
          "Search live flights on Skyscanner (uses RapidAPI quota — prefer google_flights_search or free alternatives first). Supports travelers profiles, dry_run, max_skyscanner_calls, and strict reserve guard.",
        inputSchema: {
          type: "object",
          properties: {
            origin: { type: "string", description: "Origin airport IATA code (3 letters, e.g. CDG)." },
            destination: { type: "string", description: "Destination airport IATA code (3 letters, e.g. ATH)." },
            departure_date: { type: "string", description: "Departure date (YYYY-MM-DD)." },
            return_date: { type: "string", description: "Optional return date (YYYY-MM-DD)." },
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
            cabin_class: {
              type: "string",
              enum: ["economy", "premium_economy", "business", "first"],
              default: "economy",
            },
            currency: { type: "string", default: "EUR" },
            limit: { type: "number", default: 10 },
            max_skyscanner_calls: { type: "number", default: 1, description: "Max RapidAPI calls allowed (0 = deep-link only)." },
            force_quota: { type: "boolean", default: false, description: "Allow consuming the last 2 reserved requests." },
            dry_run: { type: "boolean", default: false, description: "Estimate API calls without calling RapidAPI." },
          },
          required: ["origin", "destination", "departure_date"],
        },
      },
      {
        name: "skyscanner_search_airports",
        description: "Resolve a city or airport name to Skyscanner skyId and entityId (requires RAPIDAPI_KEY).",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "City name or IATA code (e.g. Paris, Vienna, CDG)." },
          },
          required: ["query"],
        },
      },
      {
        name: "skyscanner_build_search_url",
        description: "Build a direct Skyscanner flight search URL (0 quota).",
        inputSchema: {
          type: "object",
          properties: {
            origin: { type: "string" },
            destination: { type: "string" },
            departure_date: { type: "string" },
            return_date: { type: "string" },
            adults: { type: "number", default: 1 },
            children: { type: "number", default: 0 },
            cabin_class: {
              type: "string",
              enum: ["economy", "premium_economy", "business", "first"],
              default: "economy",
            },
          },
          required: ["origin", "destination", "departure_date"],
        },
      },
    ];
  }

  get apiKey() {
    return process.env.RAPIDAPI_KEY?.trim() || "";
  }

  get configured() {
    return Boolean(this.apiKey);
  }

  loadAirportCache() {
    const cache = new Map(Object.entries(VERIFIED_AIRPORTS));
    try {
      if (fs.existsSync(AIRPORT_CACHE_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(AIRPORT_CACHE_FILE, "utf8"));
        for (const [k, v] of Object.entries(parsed)) {
          cache.set(k, v);
        }
      }
    } catch {
      // Ignore cache corrompu
    }
    return cache;
  }

  saveAirportCache() {
    try {
      fs.writeFileSync(
        AIRPORT_CACHE_FILE,
        JSON.stringify(Object.fromEntries(this.airportCache.entries())),
        "utf8"
      );
    } catch {
      // Non bloquant
    }
  }

  enqueue(task) {
    const run = this.requestQueue.then(async () => {
      const elapsed = Date.now() - this.lastRequestAt;
      if (elapsed < MIN_REQUEST_INTERVAL_MS) {
        await sleep(MIN_REQUEST_INTERVAL_MS - elapsed);
      }
      this.lastRequestAt = Date.now();
      return task();
    });
    this.requestQueue = run.catch(() => {});
    return run;
  }

  captureQuotaHeaders(headers) {
    const remaining = headers.get("x-ratelimit-requests-remaining");
    const limit = headers.get("x-ratelimit-requests-limit");
    const reset = headers.get("x-ratelimit-requests-reset");
    if (remaining !== null || limit !== null) {
      this.lastQuota = {
        remaining: remaining !== null ? Number(remaining) : null,
        limit: limit !== null ? Number(limit) : null,
        resetSeconds: reset !== null ? Number(reset) : null,
        updatedAt: new Date().toISOString(),
      };
    }
  }

  assertQuotaAllowed({ needed = 1, maxCalls = 1, forceQuota = false } = {}) {
    if (maxCalls <= 0) {
      return { allowed: false, reason: "max_skyscanner_calls=0 (appels live RapidAPI desactives pour cette requete)." };
    }
    if (needed > maxCalls) {
      return {
        allowed: false,
        reason: `Cout estime (${needed} appel(s)) superieur a max_skyscanner_calls (${maxCalls}).`,
      };
    }
    const rem = this.lastQuota?.remaining;
    if (rem != null && rem <= 0) {
      return { allowed: false, reason: `Quota RapidAPI epuise (remaining=0/${this.lastQuota?.limit ?? "?"}).` };
    }
    if (rem != null && rem <= QUOTA_RESERVE_FLOOR && !forceQuota) {
      return {
        allowed: false,
        reason: `Garde-fou quota actif : il ne reste que ${rem} requete(s) (reserve de securite=${QUOTA_RESERVE_FLOOR}). Passe force_quota: true pour forcer.`,
      };
    }
    return { allowed: true };
  }

  async estimateCalls(origin, destination) {
    let calls = 1; // searchFlights v2
    const origCached = this.airportCache.has(origin) || Boolean(await this.cacheStore?.get(`sky:airport:${origin}`));
    const destCached = this.airportCache.has(destination) || Boolean(await this.cacheStore?.get(`sky:airport:${destination}`));
    if (!origCached) calls += 1;
    if (!destCached) calls += 1;
    return calls;
  }

  async rapidApiGet(path, queryParams, attempt = 0) {
    const url = new URL(`https://${RAPIDAPI_HOST}${path}`);
    for (const [k, v] of Object.entries(queryParams)) {
      if (v !== undefined && v !== null && v !== "") {
        url.searchParams.set(k, String(v));
      }
    }

    const res = await this.enqueue(() =>
      fetch(url, {
        method: "GET",
        headers: {
          "x-rapidapi-key": this.apiKey,
          "x-rapidapi-host": RAPIDAPI_HOST,
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
    );

    this.captureQuotaHeaders(res.headers);
    const data = await res.json().catch(() => ({}));

    if (res.status === 429) {
      const remaining = this.lastQuota?.remaining;
      if (remaining != null && remaining <= 0) {
        const err = new Error(`Quota RapidAPI mensuel epuise (remaining=0/${this.lastQuota?.limit ?? "?"}).`);
        err.statusCode = 429;
        throw err;
      }

      if (attempt < MAX_429_RETRIES) {
        const retryAfterSec = Number(res.headers.get("retry-after"));
        const delayMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 6000)
            : 2000 * (attempt + 1);
        await sleep(delayMs);
        return this.rapidApiGet(path, queryParams, attempt + 1);
      }

      const err = new Error(`RapidAPI Skyscanner HTTP 429: ${data?.message || "Rate limit depasse"}`);
      err.statusCode = 429;
      throw err;
    }

    if (!res.ok) {
      const err = new Error(`RapidAPI Skyscanner HTTP ${res.status}: ${data?.message || res.statusText}`);
      err.statusCode = res.status;
      throw err;
    }

    return data;
  }

  async resolveAirport(query) {
    const key = query.trim().toUpperCase();
    if (this.airportCache.has(key)) {
      return this.airportCache.get(key);
    }
    if (this.cacheStore) {
      const remote = await this.cacheStore.get(`sky:airport:${key}`);
      if (remote) {
        this.airportCache.set(key, remote);
        return remote;
      }
    }

    const data = await this.rapidApiGet("/api/v1/flights/searchAirport", {
      query: key,
      locale: "en-US",
    });

    const candidates = Array.isArray(data?.data) ? data.data : [];
    if (candidates.length === 0) {
      throw new Error(
        `Aucun aeroport Skyscanner trouve pour '${query}' (api_message=${JSON.stringify(data?.message ?? null)}).`
      );
    }

    const exact =
      candidates.find((c) => c?.skyId?.toUpperCase() === key) ||
      candidates.find((c) => c?.navigation?.relevantFlightParams?.skyId?.toUpperCase() === key) ||
      candidates[0];

    const flightParams = exact?.navigation?.relevantFlightParams || {};
    const resolved = {
      skyId: flightParams.skyId || exact.skyId,
      entityId: flightParams.entityId || exact.entityId,
      title: exact?.presentation?.suggestionTitle || exact?.presentation?.title || key,
    };

    this.airportCache.set(key, resolved);
    this.saveAirportCache();
    if (this.cacheStore) {
      await this.cacheStore.set(`sky:airport:${key}`, resolved, AIRPORT_CACHE_TTL_MS);
    }
    return resolved;
  }

  async getPriceCalendar({ origin, destination, fromDate, currency = "EUR", maxCalls = 1, forceQuota = false }) {
    if (!this.apiKey) {
      return { ok: false, error: "RAPIDAPI_KEY manquant", days: [] };
    }
    const cacheKey = `sky:cal:${origin}:${destination}:${fromDate}:${currency}`;
    if (this.cacheStore) {
      const cached = await this.cacheStore.get(cacheKey);
      if (cached) return { ...cached, cached: true };
    }
    const guard = this.assertQuotaAllowed({ needed: 1, maxCalls, forceQuota });
    if (!guard.allowed) {
      return { ok: false, blockedByQuota: true, error: guard.reason, days: [] };
    }
    const orig = await this.resolveAirport(origin);
    const dest = await this.resolveAirport(destination);
    const data = await this.rapidApiGet("/api/v1/flights/getPriceCalendar", {
      originSkyId: orig.skyId,
      destinationSkyId: dest.skyId,
      fromDate,
      currency,
    });
    const days = Array.isArray(data?.data?.flights?.days) ? data.data.flights.days : [];
    const result = { ok: true, count: days.length, days, quota: this.lastQuota };
    if (this.cacheStore && days.length > 0) {
      await this.cacheStore.set(cacheKey, result, CALENDAR_CACHE_TTL_MS);
    }
    return result;
  }

  async executeFlightSearch(flightParams) {
    // Endpoint v2 confirme fonctionnel en benchmark (evite de gaspiller 1 requete sur v1)
    const endpoints = ["/api/v2/flights/searchFlights"];

    let lastRaw = null;
    let usedEndpoint = null;

    for (const ep of endpoints) {
      try {
        const res = await this.rapidApiGet(ep, flightParams);
        lastRaw = res;
        usedEndpoint = ep;

        const hasData = Array.isArray(res?.data?.itineraries) && res.data.itineraries.length > 0;
        if (res?.status !== false || hasData) {
          break;
        }
        if (this.lastQuota?.remaining != null && this.lastQuota.remaining <= 2) {
          break;
        }
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          continue;
        }
        throw err;
      }
    }

    if (!lastRaw) {
      throw new Error("Aucun endpoint Skyscanner disponible sur cet hote RapidAPI.");
    }

    const ctx = lastRaw?.data?.context || {};
    const initialCount = Array.isArray(lastRaw?.data?.itineraries)
      ? lastRaw.data.itineraries.length
      : 0;
    const canPoll =
      initialCount === 0 &&
      lastRaw?.status !== false &&
      ctx.status === "incomplete" &&
      ctx.sessionId &&
      (this.lastQuota?.remaining == null || this.lastQuota.remaining > 2);

    if (canPoll) {
      await sleep(2500);
      try {
        const polled = await this.rapidApiGet("/api/v1/flights/searchIncomplete", {
          sessionId: ctx.sessionId,
          currency: flightParams.currency,
          market: flightParams.market,
          countryCode: flightParams.countryCode,
        });
        if (Array.isArray(polled?.data?.itineraries) && polled.data.itineraries.length > 0) {
          lastRaw = polled;
          usedEndpoint = `${usedEndpoint} -> searchIncomplete`;
        }
      } catch {
        // Conserve la premiere reponse
      }
    }

    return { raw: lastRaw, endpoint: usedEndpoint };
  }

  async warmup() {
    if (this.apiKey) {
      console.log(`[skyscanner] Pret en mode LIVE via RapidAPI (${RAPIDAPI_HOST}).`);
    } else {
      console.log("[skyscanner] Pret en mode deep-link (RAPIDAPI_KEY absent).");
    }
  }

  async listTools() {
    return this.tools;
  }

  async callTool(toolName, args = {}) {
    let fallbackSearchUrl = null;
    try {
      if (toolName === "skyscanner_build_search_url") {
        const origin = assertIata(args.origin, "origin");
        const destination = assertIata(args.destination, "destination");
        const departureDate = assertIsoDate(args.departure_date, "departure_date");
        const returnDate = args.return_date ? assertIsoDate(args.return_date, "return_date") : undefined;
        const groupInfo = resolveTravelers({ travelers: args.travelers, adults: args.adults, children: args.children });
        const cabinClass = args.cabin_class || "economy";

        return jsonResult({
          provider: "skyscanner",
          travelers: groupInfo,
          url: buildSkyscannerUrl({
            origin,
            destination,
            departureDate,
            returnDate,
            adults: groupInfo.api_adults,
            children: groupInfo.api_children,
            cabinClass,
          }),
        });
      }

      if (toolName === "skyscanner_search_airports") {
        if (!this.apiKey) {
          return errorResult("RAPIDAPI_KEY manquant dans les variables d'environnement.");
        }
        const query = String(args.query || "").trim();
        if (!query) return errorResult("Parametre 'query' requis.");
        const guard = this.assertQuotaAllowed({ needed: 1, maxCalls: 1, forceQuota: Boolean(args.force_quota) });
        if (!guard.allowed) {
          return errorResult(guard.reason, { provider: "skyscanner", quota: this.lastQuota });
        }

        const data = await this.rapidApiGet("/api/v1/flights/searchAirport", { query, locale: "en-US" });
        const airports = (Array.isArray(data?.data) ? data.data : []).slice(0, 10).map((item) => ({
          skyId: item.skyId,
          entityId: item.entityId,
          title: item?.presentation?.suggestionTitle || item?.presentation?.title,
          subtitle: item?.presentation?.subtitle,
        }));

        return jsonResult({ provider: "skyscanner", query, quota: this.lastQuota, airports });
      }

      if (toolName === "skyscanner_search_flights") {
        const origin = assertIata(args.origin, "origin");
        const destination = assertIata(args.destination, "destination");
        const departureDate = assertIsoDate(args.departure_date, "departure_date");
        const returnDate = args.return_date ? assertIsoDate(args.return_date, "return_date") : undefined;
        const groupInfo = resolveTravelers({ travelers: args.travelers, adults: args.adults, children: args.children });
        const cabinClass = args.cabin_class || "economy";
        const currency = (args.currency || "EUR").toUpperCase();
        const limit = Number.isFinite(Number(args.limit)) ? Math.min(Number(args.limit), 20) : 10;
        const maxCalls = Number.isFinite(Number(args.max_skyscanner_calls)) ? Number(args.max_skyscanner_calls) : 1;
        const forceQuota = Boolean(args.force_quota);
        const dryRun = Boolean(args.dry_run);

        fallbackSearchUrl = buildSkyscannerUrl({
          origin,
          destination,
          departureDate,
          returnDate,
          adults: groupInfo.api_adults,
          children: groupInfo.api_children,
          cabinClass,
        });

        if (dryRun) {
          const estimatedCalls = await this.estimateCalls(origin, destination);
          return jsonResult({
            provider: "skyscanner",
            dry_run: true,
            estimated_api_calls: estimatedCalls,
            quota: this.lastQuota,
            search_url: fallbackSearchUrl,
          });
        }

        if (!this.apiKey) {
          return jsonResult({
            provider: "skyscanner",
            live_prices_enabled: false,
            note: "Configure RAPIDAPI_KEY pour activer les tarifs Skyscanner en direct.",
            search_url: fallbackSearchUrl,
            travelers: groupInfo,
          });
        }

        const cacheKey = `sky:flights:${origin}:${destination}:${departureDate}:${returnDate || ""}:${groupInfo.api_adults}:${groupInfo.api_children}:${cabinClass}:${currency}`;
        const memCached = this.searchCache.get(cacheKey);
        if (memCached && memCached.expiresAt > Date.now()) {
          return jsonResult({ ...memCached.payload, cached: true });
        }
        if (this.cacheStore) {
          const remoteCached = await this.cacheStore.get(cacheKey);
          if (remoteCached) {
            return jsonResult({ ...remoteCached, cached: true });
          }
        }

        const estimatedCalls = await this.estimateCalls(origin, destination);
        const guard = this.assertQuotaAllowed({ needed: estimatedCalls, maxCalls, forceQuota });
        if (!guard.allowed) {
          return jsonResult({
            provider: "skyscanner",
            live_prices_enabled: false,
            quota_guard_triggered: true,
            note: guard.reason,
            estimated_api_calls: estimatedCalls,
            quota: this.lastQuota,
            search_url: fallbackSearchUrl,
            travelers: groupInfo,
          });
        }

        const origAirport = await this.resolveAirport(origin);
        const destAirport = await this.resolveAirport(destination);

        const flightParams = {
          originSkyId: origAirport.skyId,
          destinationSkyId: destAirport.skyId,
          originEntityId: origAirport.entityId,
          destinationEntityId: destAirport.entityId,
          date: departureDate,
          returnDate,
          cabinClass,
          adults: groupInfo.api_adults,
          childrens: groupInfo.api_children > 0 ? groupInfo.api_children : undefined,
          sortBy: "best",
          currency,
          market: "en-US",
          countryCode: "FR",
        };

        const { raw, endpoint } = await this.executeFlightSearch(flightParams);
        const itineraries = formatItineraries(raw, limit);
        const apiContextStatus = raw?.data?.context?.status ?? null;

        const basePayload = {
          provider: "skyscanner",
          endpoint_used: endpoint,
          api_ok: raw?.status ?? null,
          api_status: apiContextStatus,
          ...(raw?.status === false || itineraries.length === 0 ? { api_message: raw?.message ?? null } : {}),
          live_prices_enabled: true,
          quota: this.lastQuota,
          currency,
          travelers: groupInfo,
          route: {
            origin: origAirport,
            destination: destAirport,
            departure_date: departureDate,
            return_date: returnDate,
            adults: groupInfo.api_adults,
            children: groupInfo.api_children,
          },
          search_url: fallbackSearchUrl,
          count: itineraries.length,
          itineraries,
        };
        const offers = buildSkyscannerCanonicalOffers(basePayload, groupInfo);
        const payload = { ...basePayload, offers };

        if (itineraries.length > 0) {
          this.searchCache.set(cacheKey, { expiresAt: Date.now() + RESULT_CACHE_TTL_MS, payload });
          if (this.cacheStore) {
            await this.cacheStore.set(cacheKey, payload, RESULT_CACHE_TTL_MS);
          }
        }

        this.lastError = null;
        return jsonResult(payload);
      }

      return errorResult(`Outil Skyscanner inconnu : ${toolName}`);
    } catch (err) {
      this.lastError = err.message;
      return errorResult(err.message, {
        provider: "skyscanner",
        quota: this.lastQuota,
        ...(fallbackSearchUrl ? { search_url: fallbackSearchUrl } : {}),
      });
    }
  }

  async close() {}

  status() {
    return {
      configured: this.configured,
      ready: true,
      livePricesEnabled: this.configured,
      toolsCount: this.tools.length,
      rapidApiHost: RAPIDAPI_HOST,
      cachedAirports: this.airportCache.size,
      lastQuota: this.lastQuota,
      lastError: this.lastError,
      quotaReserveFloor: QUOTA_RESERVE_FLOOR,
    };
  }
}