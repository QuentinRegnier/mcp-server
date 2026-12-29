import { normalizeCanonicalFlightOffer } from "../../domain/flight.mjs";

const SERPAPI_URL = "https://serpapi.com/search.json";
const CACHE_TTL_MS = 30 * 60 * 1000;
const TIMEOUT_MS = 18000;

export class SerpApiFlightsProvider {
  constructor({ cacheStore } = {}) {
    this.name = "serpapi";
    this.cacheStore = cacheStore;
    this.lastError = null;
  }

  get apiKey() {
    return process.env.SERPAPI_API_KEY?.trim() || "";
  }

  get configured() {
    return Boolean(this.apiKey);
  }

  async searchFlights({
    origin,
    destination,
    departureDate,
    returnDate,
    adults = 1,
    children = 0,
    currency = "EUR",
    limit = 10,
  }) {
    if (!this.configured) {
      return { ok: false, configured: false, provider: this.name, offers: [], error: "SERPAPI_API_KEY non configure." };
    }

    const cacheKey = `serp:${origin}:${destination}:${departureDate}:${returnDate || ""}:${adults}:${children}:${currency}`;
    if (this.cacheStore) {
      const cached = await this.cacheStore.get(cacheKey);
      if (cached) return { ...cached, cached: true };
    }

    try {
      const url = new URL(SERPAPI_URL);
      url.searchParams.set("engine", "google_flights");
      url.searchParams.set("departure_id", origin);
      url.searchParams.set("arrival_id", destination);
      url.searchParams.set("outbound_date", departureDate);
      if (returnDate) {
        url.searchParams.set("return_date", returnDate);
        url.searchParams.set("type", "1");
      } else {
        url.searchParams.set("type", "2");
      }
      url.searchParams.set("adults", String(adults));
      if (children > 0) url.searchParams.set("children", String(children));
      url.searchParams.set("currency", currency.toUpperCase());
      url.searchParams.set("hl", "fr");
      url.searchParams.set("gl", "fr");
      url.searchParams.set("api_key", this.apiKey);

      const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) {
        const msg = `SerpApi HTTP ${res.status}`;
        this.lastError = msg;
        return { ok: false, configured: true, provider: this.name, offers: [], error: msg };
      }

      const data = await res.json();
      const rawList = [
        ...(Array.isArray(data?.best_flights) ? data.best_flights.map((f) => ({ ...f, _best: true })) : []),
        ...(Array.isArray(data?.other_flights) ? data.other_flights.map((f) => ({ ...f, _best: false })) : []),
      ].slice(0, limit);

      const bookingUrl = data?.search_metadata?.google_flights_url || null;
      const groupSize = Math.max(1, Number(adults) + Number(children));

      const offers = rawList.map((entry, idx) => {
        const segs = Array.isArray(entry.flights) ? entry.flights : [];
        const legs = segs.length > 0
          ? [
              {
                origin: segs[0]?.departure_airport?.id || origin,
                origin_name: segs[0]?.departure_airport?.name || null,
                destination: segs[segs.length - 1]?.arrival_airport?.id || destination,
                destination_name: segs[segs.length - 1]?.arrival_airport?.name || null,
                departure: segs[0]?.departure_airport?.time?.replace(" ", "T") || departureDate,
                arrival: segs[segs.length - 1]?.arrival_airport?.time?.replace(" ", "T") || null,
                duration_minutes: entry.total_duration ?? null,
                stops: Math.max(0, segs.length - 1),
                airlines: [...new Set(segs.map((s) => s.airline).filter(Boolean))],
                airline_logos: entry.airline_logo ? [entry.airline_logo] : [],
                flight_numbers: segs.map((s) => s.flight_number).filter(Boolean),
              },
            ]
          : [];

        return normalizeCanonicalFlightOffer({
          id: `serp-${idx}`,
          provider: this.name,
          priceTotalBase: entry.price ?? null,
          currency,
          groupSize,
          score: entry._best ? 1 : null,
          legs,
          bookingUrl,
          isIndicative: false,
          requestedOrigin: origin,
          requestedDestination: destination,
        });
      });

      this.lastError = null;
      const result = { ok: true, configured: true, provider: this.name, is_indicative: false, count: offers.length, offers, search_url: bookingUrl };
      if (this.cacheStore && offers.length > 0) {
        await this.cacheStore.set(cacheKey, result, CACHE_TTL_MS);
      }
      return result;
    } catch (err) {
      this.lastError = err.message;
      return { ok: false, configured: true, provider: this.name, offers: [], error: err.message };
    }
  }

  status() {
    return { configured: this.configured, ready: this.configured, lastError: this.lastError, freeTierNote: "250 req/mois" };
  }
}
