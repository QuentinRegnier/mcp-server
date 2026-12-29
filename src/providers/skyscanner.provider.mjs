import { assertIata, assertIsoDate, errorResult, jsonResult } from "./provider.mjs";

const RAPIDAPI_HOST = process.env.SKYSCANNER_RAPIDAPI_HOST || "sky-scrapper.p.rapidapi.com";
const FETCH_TIMEOUT_MS = 20000;

function toSkyscannerDate(isoDate) {
  // YYYY-MM-DD -> YYMMDD
  return isoDate.slice(2, 4) + isoDate.slice(5, 7) + isoDate.slice(8, 10);
}

function buildSkyscannerUrl({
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

export class SkyscannerProvider {
  constructor() {
    this.name = "skyscanner";
    this.airportCache = new Map(); // query -> { skyId, entityId, title }
    this.tools = [
      {
        name: "skyscanner_search_flights",
        description:
          "Search live flights on Skyscanner (requires RAPIDAPI_KEY env var for live prices; always returns a direct Skyscanner search URL).",
        inputSchema: {
          type: "object",
          properties: {
            origin: {
              type: "string",
              description: "Origin airport IATA code (3 letters, e.g. CDG, ORY, PAR).",
            },
            destination: {
              type: "string",
              description: "Destination airport IATA code (3 letters, e.g. ATH, VIE, LHR).",
            },
            departure_date: {
              type: "string",
              description: "Departure date in YYYY-MM-DD format.",
            },
            return_date: {
              type: "string",
              description: "Optional return date in YYYY-MM-DD format.",
            },
            adults: {
              type: "number",
              description: "Number of adults (default: 1).",
              default: 1,
            },
            children: {
              type: "number",
              description: "Number of children (default: 0).",
              default: 0,
            },
            cabin_class: {
              type: "string",
              enum: ["economy", "premium_economy", "business", "first"],
              default: "economy",
            },
            currency: {
              type: "string",
              description: "3-letter currency code (default: EUR).",
              default: "EUR",
            },
            limit: {
              type: "number",
              description: "Maximum itineraries to return (default: 10).",
              default: 10,
            },
          },
          required: ["origin", "destination", "departure_date"],
        },
      },
      {
        name: "skyscanner_search_airports",
        description:
          "Resolve a city or airport name to Skyscanner skyId and entityId (requires RAPIDAPI_KEY).",
        inputSchema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "City name or IATA code (e.g. Paris, Vienna, CDG).",
            },
          },
          required: ["query"],
        },
      },
      {
        name: "skyscanner_build_search_url",
        description:
          "Build a direct Skyscanner flight search URL for exact route, dates, cabin class, and passengers (works without API key).",
        inputSchema: {
          type: "object",
          properties: {
            origin: { type: "string", description: "Origin IATA code (e.g. CDG)." },
            destination: { type: "string", description: "Destination IATA code (e.g. ATH)." },
            departure_date: { type: "string", description: "Departure date (YYYY-MM-DD)." },
            return_date: { type: "string", description: "Optional return date (YYYY-MM-DD)." },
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

  async rapidApiGet(path, queryParams) {
    const url = new URL(`https://${RAPIDAPI_HOST}${path}`);
    for (const [k, v] of Object.entries(queryParams)) {
      if (v !== undefined && v !== null && v !== "") {
        url.searchParams.set(k, String(v));
      }
    }

    const res = await fetch(url, {
      method: "GET",
      headers: {
        "x-rapidapi-key": this.apiKey,
        "x-rapidapi-host": RAPIDAPI_HOST,
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        `RapidAPI Skyscanner HTTP ${res.status}: ${data?.message || res.statusText}`
      );
    }
    return data;
  }

  async resolveAirport(query) {
    const key = query.trim().toUpperCase();
    if (this.airportCache.has(key)) {
      return this.airportCache.get(key);
    }

    const data = await this.rapidApiGet("/api/v1/flights/searchAirport", {
      query: key,
      locale: "fr-FR",
    });

    const candidates = Array.isArray(data?.data) ? data.data : [];
    if (candidates.length === 0) {
      throw new Error(`Aucun aeroport Skyscanner trouve pour '${query}'.`);
    }

    const exact =
      candidates.find((c) => c?.skyId?.toUpperCase() === key) || candidates[0];

    const resolved = {
      skyId: exact.skyId,
      entityId: exact.entityId,
      title: exact?.presentation?.suggestionTitle || exact?.presentation?.title || key,
    };

    this.airportCache.set(key, resolved);
    return resolved;
  }

  async warmup() {
    if (this.apiKey) {
      console.log(`[skyscanner] Pret en mode LIVE via RapidAPI (${RAPIDAPI_HOST}).`);
    } else {
      console.log(
        "[skyscanner] Pret en mode deep-link (ajoute RAPIDAPI_KEY sur Render pour les prix live)."
      );
    }
  }

  async listTools() {
    return this.tools;
  }

  async callTool(toolName, args = {}) {
    try {
      if (toolName === "skyscanner_build_search_url") {
        const origin = assertIata(args.origin, "origin");
        const destination = assertIata(args.destination, "destination");
        const departureDate = assertIsoDate(args.departure_date, "departure_date");
        const returnDate = args.return_date
          ? assertIsoDate(args.return_date, "return_date")
          : undefined;
        const adults = Number.isFinite(Number(args.adults)) ? Number(args.adults) : 1;
        const children = Number.isFinite(Number(args.children)) ? Number(args.children) : 0;
        const cabinClass = args.cabin_class || "economy";

        return jsonResult({
          provider: "skyscanner",
          url: buildSkyscannerUrl({
            origin,
            destination,
            departureDate,
            returnDate,
            adults,
            children,
            cabinClass,
          }),
        });
      }

      if (toolName === "skyscanner_search_airports") {
        if (!this.apiKey) {
          return errorResult(
            "RAPIDAPI_KEY manquant dans les variables d'environnement Render pour interroger l'API Skyscanner en direct."
          );
        }
        const query = String(args.query || "").trim();
        if (!query) return errorResult("Parametre 'query' requis.");

        const data = await this.rapidApiGet("/api/v1/flights/searchAirport", {
          query,
          locale: "fr-FR",
        });

        const airports = (Array.isArray(data?.data) ? data.data : [])
          .slice(0, 10)
          .map((item) => ({
            skyId: item.skyId,
            entityId: item.entityId,
            title: item?.presentation?.suggestionTitle || item?.presentation?.title,
            subtitle: item?.presentation?.subtitle,
          }));

        return jsonResult({ provider: "skyscanner", query, airports });
      }

      if (toolName === "skyscanner_search_flights") {
        const origin = assertIata(args.origin, "origin");
        const destination = assertIata(args.destination, "destination");
        const departureDate = assertIsoDate(args.departure_date, "departure_date");
        const returnDate = args.return_date
          ? assertIsoDate(args.return_date, "return_date")
          : undefined;
        const adults = Number.isFinite(Number(args.adults)) ? Number(args.adults) : 1;
        const children = Number.isFinite(Number(args.children)) ? Number(args.children) : 0;
        const cabinClass = args.cabin_class || "economy";
        const currency = (args.currency || "EUR").toUpperCase();
        const limit = Number.isFinite(Number(args.limit)) ? Math.min(Number(args.limit), 20) : 10;

        const searchUrl = buildSkyscannerUrl({
          origin,
          destination,
          departureDate,
          returnDate,
          adults,
          children,
          cabinClass,
        });

        if (!this.apiKey) {
          return jsonResult({
            provider: "skyscanner",
            live_prices_enabled: false,
            note: "Configure la variable d'environnement RAPIDAPI_KEY sur Render (plan gratuit 'sky-scrapper' sur RapidAPI) pour activer les tarifs Skyscanner en direct.",
            search_url: searchUrl,
          });
        }

        const [origAirport, destAirport] = await Promise.all([
          this.resolveAirport(origin),
          this.resolveAirport(destination),
        ]);

        const raw = await this.rapidApiGet("/api/v2/flights/searchFlights", {
          originSkyId: origAirport.skyId,
          destinationSkyId: destAirport.skyId,
          originEntityId: origAirport.entityId,
          destinationEntityId: destAirport.entityId,
          date: departureDate,
          returnDate,
          cabinClass,
          adults,
          childrens: children > 0 ? children : undefined,
          sortBy: "best",
          currency,
          market: "fr-FR",
          countryCode: "FR",
        });

        const itineraries = (raw?.data?.itineraries ?? []).slice(0, limit).map((it) => ({
          id: it.id,
          price: it?.price?.formatted ?? it?.price?.raw,
          legs: (it.legs ?? []).map((leg) => ({
            origin: leg?.origin?.displayCode,
            destination: leg?.destination?.displayCode,
            departure: leg?.departure,
            arrival: leg?.arrival,
            duration_minutes: leg?.durationInMinutes,
            stops: leg?.stopCount,
            airlines: (leg?.carriers?.marketing ?? []).map((c) => c.name),
          })),
        }));

        return jsonResult({
          provider: "skyscanner",
          live_prices_enabled: true,
          route: {
            origin: origAirport,
            destination: destAirport,
            departure_date: departureDate,
            return_date: returnDate,
          },
          search_url: searchUrl,
          count: itineraries.length,
          itineraries,
        });
      }

      return errorResult(`Outil Skyscanner inconnu : ${toolName}`);
    } catch (err) {
      return errorResult(err.message, { provider: "skyscanner" });
    }
  }

  async close() {}

  status() {
    return {
      ready: true,
      livePricesEnabled: Boolean(this.apiKey),
      toolsCount: this.tools.length,
      rapidApiHost: RAPIDAPI_HOST,
    };
  }
}
