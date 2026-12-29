import { assertIata, assertIsoDate, errorResult, jsonResult } from "../provider.mjs";
import { resolveOriginCandidates } from "../../domain/airports.mjs";
import { resolveTravelers } from "../../domain/travelers.mjs";
import { buildGoogleFlightsCanonicalOffers, computeSameAirportOk } from "../../domain/flight.mjs";
import { buildSkyscannerUrl } from "../skyscanner.provider.mjs";

function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function generateWindows(windowStart, windowEnd, durationNights) {
  const windows = [];
  let cursor = windowStart;
  while (true) {
    const ret = addDays(cursor, durationNights);
    if (ret > windowEnd) break;
    windows.push({ departure_date: cursor, return_date: ret });
    cursor = addDays(cursor, 1);
  }
  return windows;
}

function parseOrder() {
  const raw = process.env.FLIGHT_PROVIDERS_ORDER || "google_flights,travelpayouts,serpapi,skyscanner";
  return raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export class FlightRouterProvider {
  constructor({
    googleFlights,
    skyscanner,
    skyscannerDirect,
    travelpayouts,
    serpapi,
    airbnb = null,
    cacheStore = null,
  }) {
    this.name = "flight_router";
    this.googleFlights = googleFlights;
    this.skyscanner = skyscanner;
    this.skyscannerDirect = skyscannerDirect;
    this.travelpayouts = travelpayouts;
    this.serpapi = serpapi;
    this.airbnb = airbnb;
    this.cacheStore = cacheStore;
    this.tools = [
      {
        name: "flights_compare_origins",
        description:
          "Compare round-trip or one-way flight prices across multiple departure airports (e.g. La Rochelle region: LRH, BOD, NTE) with strict same-airport round-trip constraint, traveler profiles, and quota guard.",
        inputSchema: {
          type: "object",
          properties: {
            origins: { type: "array", items: { type: "string" }, description: "IATA airport codes (e.g. ['LRH','BOD','NTE'])." },
            origin_region: { type: "string", description: "Region name (e.g. 'La Rochelle', 'Paris', 'Lyon', 'Marseille')." },
            destination: { type: "string", description: "Destination IATA code (e.g. 'ATH')." },
            departure_date: { type: "string", description: "YYYY-MM-DD." },
            return_date: { type: "string", description: "Optional YYYY-MM-DD." },
            adults: { type: "number", default: 1 },
            children: { type: "number", default: 0 },
            travelers: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  label: { type: "string" },
                  age: { type: "number" },
                  is_student: { type: "boolean" },
                },
              },
            },
            same_airport: { type: "boolean", default: true, description: "Require outbound origin === return destination." },
            provider: { type: "string", enum: ["auto", "google_flights", "travelpayouts", "serpapi", "skyscanner"], default: "auto" },
            max_skyscanner_calls: { type: "number", default: 0, description: "Conservative default 0 in multi-airport compare to protect RapidAPI quota." },
            force_quota: { type: "boolean", default: false },
            dry_run: { type: "boolean", default: false },
          },
          required: ["destination", "departure_date"],
        },
      },
      {
        name: "flights_search_flexible_window",
        description:
          "Scan consecutive stay windows (duration_nights) inside [window_start, window_end] using the lowest-quota provider strategy, returning a bar-chart + slider dataset and optional Airbnb summary.",
        inputSchema: {
          type: "object",
          properties: {
            window_start: { type: "string", description: "Start of window (YYYY-MM-DD)." },
            window_end: { type: "string", description: "End of window (YYYY-MM-DD)." },
            duration_nights: { type: "number", description: "Length of stay in nights (e.g. 7)." },
            origins: { type: "array", items: { type: "string" } },
            origin_region: { type: "string" },
            destination: { type: "string" },
            adults: { type: "number", default: 1 },
            children: { type: "number", default: 0 },
            travelers: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  label: { type: "string" },
                  age: { type: "number" },
                  is_student: { type: "boolean" },
                },
              },
            },
            same_airport: { type: "boolean", default: true },
            include_airbnb: { type: "boolean", default: false },
            airbnb_location: { type: "string" },
            min_bedrooms: { type: "number" },
            top_windows: { type: "number", default: 3 },
            provider: { type: "string", enum: ["auto", "google_flights", "travelpayouts", "serpapi", "skyscanner"], default: "auto" },
            max_skyscanner_calls: { type: "number", default: 0 },
            force_quota: { type: "boolean", default: false },
            dry_run: { type: "boolean", default: false },
          },
          required: ["window_start", "window_end", "duration_nights", "destination"],
        },
      },
    ];
  }

  async warmup() {}

  async listTools() {
    return this.tools;
  }

  async close() {}

  async searchSingleOrigin({
    origin,
    destination,
    departureDate,
    returnDate,
    groupInfo,
    sameAirport = true,
    preferredProvider = "auto",
    maxSkyscannerCalls = 0,
    forceQuota = false,
  }) {
    const order = preferredProvider === "auto" ? parseOrder() : [preferredProvider];
    const deepLink = buildSkyscannerUrl({
      origin,
      destination,
      departureDate,
      returnDate,
      adults: groupInfo.api_adults,
      children: groupInfo.api_children,
    });

    let remainingSkyCalls = maxSkyscannerCalls;

    for (const providerName of order) {
      if (providerName === "google_flights" && this.googleFlights) {
        const res = await this.googleFlights.callTool("google_flights_search", {
          origin,
          destination,
          departure_date: departureDate,
          return_date: returnDate,
          adults: groupInfo.api_adults,
          children: groupInfo.api_children,
          limit: 8,
        });
        const txt = res?.content?.[0]?.text;
        if (txt && !res.isError) {
          try {
            const parsed = JSON.parse(txt);
            const offers = buildGoogleFlightsCanonicalOffers(parsed, groupInfo);
            const filtered = sameAirport
              ? offers.filter((o) => o.same_airport_ok !== false)
              : offers;
            if (filtered.length > 0) {
              return { ok: true, provider: "google_flights", offers: filtered, search_url: parsed.search_url || deepLink, skyCallsUsed: 0 };
            }
          } catch {}
        }
      }

      if (providerName === "travelpayouts" && this.travelpayouts?.configured) {
        const tp = await this.travelpayouts.searchFlights({
          origin,
          destination,
          departureDate,
          returnDate,
          adults: groupInfo.api_adults,
          limit: 8,
        });
        if (tp.ok && tp.offers.length > 0) {
          const filtered = sameAirport
            ? tp.offers.filter((o) => o.same_airport_ok !== false)
            : tp.offers;
          if (filtered.length > 0) {
            return { ok: true, provider: "travelpayouts", is_indicative: true, offers: filtered, search_url: tp.search_url || deepLink, skyCallsUsed: 0 };
          }
        }
      }

      if (providerName === "serpapi" && this.serpapi?.configured) {
        const sp = await this.serpapi.searchFlights({
          origin,
          destination,
          departureDate,
          returnDate,
          adults: groupInfo.api_adults,
          children: groupInfo.api_children,
          limit: 8,
        });
        if (sp.ok && sp.offers.length > 0) {
          const filtered = sameAirport
            ? sp.offers.filter((o) => o.same_airport_ok !== false)
            : sp.offers;
          if (filtered.length > 0) {
            return { ok: true, provider: "serpapi", offers: filtered, search_url: sp.search_url || deepLink, skyCallsUsed: 0 };
          }
        }
      }

      if (providerName === "skyscanner" && this.skyscanner?.configured && remainingSkyCalls > 0) {
        const res = await this.skyscanner.callTool("skyscanner_search_flights", {
          origin,
          destination,
          departure_date: departureDate,
          return_date: returnDate,
          adults: groupInfo.api_adults,
          children: groupInfo.api_children,
          travelers: groupInfo.profiles || undefined,
          limit: 8,
          max_skyscanner_calls: remainingSkyCalls,
          force_quota: forceQuota,
        });
        const txt = res?.content?.[0]?.text;
        if (txt && !res.isError) {
          try {
            const parsed = JSON.parse(txt);
            const used = parsed.cached || parsed.quota_guard_triggered ? 0 : 1;
            remainingSkyCalls = Math.max(0, remainingSkyCalls - used);
            const offers = Array.isArray(parsed.offers) ? parsed.offers : [];
            const filtered = sameAirport
              ? offers.filter((o) => computeSameAirportOk(o.legs, origin, destination) !== false)
              : offers;
            if (filtered.length > 0) {
              return { ok: true, provider: "skyscanner", offers: filtered, search_url: parsed.search_url || deepLink, skyCallsUsed: used };
            }
          } catch {}
        }
      }
    }

    return {
      ok: true,
      provider: "deep_link_only",
      offers: [],
      search_url: deepLink,
      skyCallsUsed: 0,
      note: "Aucun tarif live disponible sans depasser le quota. Utilise search_url pour consulter les tarifs directs.",
    };
  }

  async callTool(toolName, args = {}) {
    try {
      if (toolName === "flights_compare_origins") {
        const dest = assertIata(args.destination, "destination");
        const depDate = assertIsoDate(args.departure_date, "departure_date");
        const retDate = args.return_date ? assertIsoDate(args.return_date, "return_date") : undefined;
        const candidates = resolveOriginCandidates({ origins: args.origins, originRegion: args.origin_region });
        if (candidates.length === 0) {
          return errorResult("Fournis 'origins' (codes IATA) ou 'origin_region' (ex: 'La Rochelle').");
        }
        const groupInfo = resolveTravelers({ travelers: args.travelers, adults: args.adults, children: args.children });
        const sameAirport = args.same_airport !== false;
        const preferredProvider = args.provider || "auto";
        const maxSkyCalls = Number.isFinite(Number(args.max_skyscanner_calls)) ? Number(args.max_skyscanner_calls) : 0;
        const forceQuota = Boolean(args.force_quota);
        const dryRun = Boolean(args.dry_run);

        if (dryRun) {
          const estimates = [];
          for (const c of candidates) {
            const calls = this.skyscanner ? await this.skyscanner.estimateCalls(c.iata, dest) : 0;
            estimates.push({
              origin: c.iata,
              name: c.name,
              estimated_skyscanner_calls: calls,
              deep_link: buildSkyscannerUrl({
                origin: c.iata,
                destination: dest,
                departureDate: depDate,
                returnDate: retDate,
                adults: groupInfo.api_adults,
                children: groupInfo.api_children,
              }),
            });
          }
          return jsonResult({
            dry_run: true,
            destination: dest,
            departure_date: depDate,
            return_date: retDate,
            same_airport: sameAirport,
            travelers: groupInfo,
            estimated_total_skyscanner_calls: estimates.reduce((s, e) => s + e.estimated_skyscanner_calls, 0),
            plan: estimates,
          });
        }

        let remainingSky = maxSkyCalls;
        const byOrigin = {};
        const allOffers = [];
        const comparisonRows = [];

        for (const c of candidates) {
          const res = await this.searchSingleOrigin({
            origin: c.iata,
            destination: dest,
            departureDate: depDate,
            returnDate: retDate,
            groupInfo,
            sameAirport,
            preferredProvider,
            maxSkyscannerCalls: remainingSky,
            forceQuota,
          });
          remainingSky = Math.max(0, remainingSky - (res.skyCallsUsed || 0));

          const sorted = [...res.offers].sort(
            (a, b) => (a.price_total_base ?? 1e9) - (b.price_total_base ?? 1e9)
          );
          const best = sorted[0] || null;
          byOrigin[c.iata] = {
            origin: c,
            provider: res.provider,
            count: sorted.length,
            search_url: res.search_url,
            offers: sorted,
            note: res.note || null,
          };
          allOffers.push(...sorted.map((o) => ({ ...o, origin_iata: c.iata, origin_label: c.name })));

          comparisonRows.push({
            airport: c.iata,
            airport_name: c.name,
            drive_estimate: c.drive_km != null ? `~${c.drive_km} km (~${c.drive_minutes} min, indicatif)` : null,
            best_price_total: best?.price_total_base ?? null,
            price_per_person: best?.price_per_person ?? null,
            currency: best?.currency || "EUR",
            airline: best?.legs?.[0]?.airlines?.join(", ") || null,
            outbound_duration_min: best?.legs?.[0]?.duration_minutes ?? null,
            return_duration_min: best?.legs?.[1]?.duration_minutes ?? null,
            outbound_stops: best?.legs?.[0]?.stops ?? null,
            return_stops: best?.legs?.[1]?.stops ?? null,
            same_airport_ok: best ? best.same_airport_ok : sameAirport,
            provider: res.provider,
            is_indicative: Boolean(best?.is_indicative),
            booking_url: best?.booking_url || res.search_url,
          });
        }

        const withPrice = allOffers.filter((o) => o.price_total_base != null);
        withPrice.sort((a, b) => a.price_total_base - b.price_total_base);
        const bestOverall = withPrice[0] || null;
        const bestDirect = withPrice.find((o) => (o.legs || []).every((l) => l.stops === 0)) || null;

        return jsonResult({
          provider: "flight_router",
          tool: "flights_compare_origins",
          route: {
            origins: candidates.map((c) => c.iata),
            origin_region: args.origin_region || null,
            destination: dest,
            departure_date: depDate,
            return_date: retDate,
            same_airport: sameAirport,
            adults: groupInfo.api_adults,
            children: groupInfo.api_children,
          },
          travelers: groupInfo,
          comparison_rows: comparisonRows,
          best_overall: bestOverall,
          best_direct: bestDirect,
          by_origin: byOrigin,
          offers: allOffers,
          count: allOffers.length,
        });
      }

      if (toolName === "flights_search_flexible_window") {
        const winStart = assertIsoDate(args.window_start, "window_start");
        const winEnd = assertIsoDate(args.window_end, "window_end");
        const duration = Math.max(1, Math.floor(Number(args.duration_nights || 7)));
        const dest = assertIata(args.destination, "destination");
        const candidates = resolveOriginCandidates({ origins: args.origins, originRegion: args.origin_region });
        if (candidates.length === 0) {
          return errorResult("Fournis 'origins' (codes IATA) ou 'origin_region' (ex: 'La Rochelle').");
        }
        const groupInfo = resolveTravelers({ travelers: args.travelers, adults: args.adults, children: args.children });
        const sameAirport = args.same_airport !== false;
        const topN = Math.min(Math.max(1, Number(args.top_windows || 3)), 5);
        const maxSkyCalls = Number.isFinite(Number(args.max_skyscanner_calls)) ? Number(args.max_skyscanner_calls) : 0;
        const forceQuota = Boolean(args.force_quota);
        const dryRun = Boolean(args.dry_run);
        const windows = generateWindows(winStart, winEnd, duration);

        if (windows.length === 0) {
          return errorResult("La fenetre [window_start, window_end] est trop courte pour duration_nights.");
        }

        const estimatedCalls = windows.length * candidates.length;
        if (dryRun) {
          return jsonResult({
            dry_run: true,
            windows_count: windows.length,
            origins: candidates.map((c) => c.iata),
            destination: dest,
            duration_nights: duration,
            estimated_live_calls_if_skyscanner: estimatedCalls,
            travelers: groupInfo,
            windows: windows.map((w) => ({
              ...w,
              links: Object.fromEntries(
                candidates.map((c) => [
                  c.iata,
                  buildSkyscannerUrl({
                    origin: c.iata,
                    destination: dest,
                    departureDate: w.departure_date,
                    returnDate: w.return_date,
                    adults: groupInfo.api_adults,
                    children: groupInfo.api_children,
                  }),
                ])
              ),
            })),
          });
        }

        let remainingSky = maxSkyCalls;
        const windowResults = [];

        for (const w of windows) {
          const originSummaries = [];
          const windowOffers = [];
          for (const c of candidates) {
            const res = await this.searchSingleOrigin({
              origin: c.iata,
              destination: dest,
              departureDate: w.departure_date,
              returnDate: w.return_date,
              groupInfo,
              sameAirport,
              preferredProvider: args.provider || "auto",
              maxSkyscannerCalls: remainingSky,
              forceQuota,
            });
            remainingSky = Math.max(0, remainingSky - (res.skyCallsUsed || 0));
            const sorted = [...res.offers].sort((a, b) => (a.price_total_base ?? 1e9) - (b.price_total_base ?? 1e9));
            const best = sorted[0] || null;
            originSummaries.push({
              origin: c.iata,
              origin_name: c.name,
              best_price: best?.price_total_base ?? null,
              price_per_person: best?.price_per_person ?? null,
              provider: res.provider,
              search_url: best?.booking_url || res.search_url,
            });
            windowOffers.push(...sorted.map((o) => ({ ...o, origin_iata: c.iata, origin_label: c.name })));
          }

          const priced = windowOffers.filter((o) => o.price_total_base != null).sort((a, b) => a.price_total_base - b.price_total_base);
          windowResults.push({
            departure_date: w.departure_date,
            return_date: w.return_date,
            duration_nights: duration,
            best_price: priced[0]?.price_total_base ?? null,
            price_per_person: priced[0]?.price_per_person ?? null,
            best_origin: priced[0]?.origin_iata ?? null,
            origins: originSummaries,
            offers: windowOffers.slice(0, 6),
            airbnb_summary: null,
          });
        }

        const ranked = [...windowResults]
          .filter((w) => w.best_price != null)
          .sort((a, b) => a.best_price - b.best_price);
        const topWindows = ranked.slice(0, topN);

        if (args.include_airbnb && this.airbnb && args.airbnb_location) {
          for (const tw of topWindows) {
            try {
              const ab = await this.airbnb.callTool("airbnb_search_group", {
                location: args.airbnb_location,
                checkin: tw.departure_date,
                checkout: tw.return_date,
                travelers: groupInfo.profiles || undefined,
                adults: groupInfo.api_adults,
                children: groupInfo.api_children,
                min_bedrooms: args.min_bedrooms,
                max_pages: 2,
              });
              const parsed = JSON.parse(ab?.content?.[0]?.text || "{}");
              if (parsed.count > 0 && parsed.matches?.[0]) {
                tw.airbnb_summary = {
                  matches_count: parsed.count,
                  cheapest_total: parsed.matches[0].price_total ?? null,
                  cheapest_per_night: parsed.matches[0].price_per_night ?? null,
                  url: parsed.matches[0].url || parsed.searchUrl,
                };
              }
            } catch {}
          }
        }

        return jsonResult({
          provider: "flight_router",
          tool: "flights_search_flexible_window",
          destination: dest,
          origins: candidates.map((c) => c.iata),
          window_start: winStart,
          window_end: winEnd,
          duration_nights: duration,
          same_airport: sameAirport,
          travelers: groupInfo,
          windows_count: windowResults.length,
          windows: windowResults,
          top_windows: topWindows,
        });
      }

      return errorResult(`Outil FlightRouter inconnu : ${toolName}`);
    } catch (err) {
      return errorResult(err.message, { provider: "flight_router" });
    }
  }

  status() {
    return {
      ready: true,
      order: parseOrder(),
      providers: {
        google_flights: this.googleFlights?.status(),
        travelpayouts: this.travelpayouts?.status(),
        serpapi: this.serpapi?.status(),
        skyscanner: this.skyscanner?.status(),
        skyscanner_direct: this.skyscannerDirect?.status(),
      },
    };
  }
}
