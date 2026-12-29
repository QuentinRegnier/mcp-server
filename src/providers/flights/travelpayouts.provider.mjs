import { normalizeCanonicalFlightOffer } from "../../domain/flight.mjs";

const API_URL = "https://api.travelpayouts.com/aviasales/v3/prices_for_dates";
const CACHE_TTL_MS = 30 * 60 * 1000;
const TIMEOUT_MS = 10000;

export class TravelpayoutsProvider {
  constructor({ cacheStore } = {}) {
    this.name = "travelpayouts";
    this.cacheStore = cacheStore;
    this.lastError = null;
  }

  get token() {
    return process.env.TRAVELPAYOUTS_TOKEN?.trim() || "";
  }

  get configured() {
    return Boolean(this.token);
  }

  async searchFlights({
    origin,
    destination,
    departureDate,
    returnDate,
    currency = "EUR",
    adults = 1,
    limit = 10,
  }) {
    if (!this.configured) {
      return { ok: false, configured: false, provider: this.name, offers: [], error: "TRAVELPAYOUTS_TOKEN non configure." };
    }

    const cacheKey = `tp:v3:${origin}:${destination}:${departureDate}:${returnDate || ""}:${currency}`;
    if (this.cacheStore) {
      const cached = await this.cacheStore.get(cacheKey);
      if (cached) return { ...cached, cached: true };
    }

    try {
      const url = new URL(API_URL);
      url.searchParams.set("origin", origin);
      url.searchParams.set("destination", destination);
      url.searchParams.set("departure_at", departureDate);
      if (returnDate) url.searchParams.set("return_at", returnDate);
      url.searchParams.set("currency", currency.toLowerCase());
      url.searchParams.set("sorting", "price");
      url.searchParams.set("limit", String(Math.min(limit, 30)));
      url.searchParams.set("one_way", returnDate ? "false" : "true");

      const res = await fetch(url, {
        headers: { "X-Access-Token": this.token },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        const msg = `Travelpayouts HTTP ${res.status}`;
        this.lastError = msg;
        return { ok: false, configured: true, provider: this.name, offers: [], error: msg };
      }

      const data = await res.json();
      const rows = Array.isArray(data?.data) ? data.data : [];
      const bookingUrl = `https://www.aviasales.com/search/${origin}${departureDate.slice(8, 10)}${departureDate.slice(5, 7)}${destination}${returnDate ? returnDate.slice(8, 10) + returnDate.slice(5, 7) : ""}${adults}`;

      const offers = rows.map((row, idx) => {
        const unitPrice = Number(row.price);
        const totalPrice = Number.isFinite(unitPrice) ? unitPrice * Math.max(1, Number(adults) || 1) : null;
        const legs = [
          {
            origin: row.origin_airport || row.origin || origin,
            destination: row.destination_airport || row.destination || destination,
            departure: row.departure_at || departureDate,
            arrival: null,
            duration_minutes: row.duration_to ?? (returnDate ? null : row.duration) ?? null,
            stops: row.transfers ?? null,
            airlines: row.airline ? [row.airline] : [],
            airline_logos: [],
            flight_numbers: row.flight_number ? [`${row.airline || ""}${row.flight_number}`] : [],
          },
        ];
        if (returnDate && row.return_at) {
          legs.push({
            origin: row.destination_airport || row.destination || destination,
            destination: row.origin_airport || row.origin || origin,
            departure: row.return_at,
            arrival: null,
            duration_minutes: row.duration_back ?? null,
            stops: row.return_transfers ?? null,
            airlines: row.airline ? [row.airline] : [],
            airline_logos: [],
            flight_numbers: [],
          });
        }
        return normalizeCanonicalFlightOffer({
          id: `tp-${idx}-${row.airline || "xx"}-${row.flight_number || ""}`,
          provider: this.name,
          priceTotalBase: totalPrice,
          currency: (row.currency || currency).toUpperCase(),
          groupSize: Math.max(1, Number(adults) || 1),
          legs,
          bookingUrl,
          isIndicative: true, // Donnees issues du cache Aviasales (jusqu'a 7 jours)
          requestedOrigin: origin,
          requestedDestination: destination,
        });
      });

      this.lastError = null;
      const result = { ok: true, configured: true, provider: this.name, is_indicative: true, count: offers.length, offers, search_url: bookingUrl };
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
    return { configured: this.configured, ready: this.configured, lastError: this.lastError, isIndicative: true };
  }
}
