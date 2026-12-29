export function computeSameAirportOk(legs, requestedOrigin, requestedDestination) {
  if (!Array.isArray(legs) || legs.length === 0) return null;
  const outbound = legs[0];
  const orig = (requestedOrigin || outbound?.origin || "").toUpperCase();
  const dest = (requestedDestination || outbound?.destination || "").toUpperCase();
  if (legs.length === 1) return true;
  const ret = legs[legs.length - 1];
  const outOrig = (outbound?.origin || "").toUpperCase();
  const outDest = (outbound?.destination || "").toUpperCase();
  const retOrig = (ret?.origin || "").toUpperCase();
  const retDest = (ret?.destination || "").toUpperCase();
  if (!outOrig || !retDest) return null;
  const origMatch = orig ? outOrig === orig && retDest === orig : outOrig === retDest;
  const destMatch = dest ? outDest === dest && retOrig === dest : (!outDest || !retOrig || outDest === retOrig);
  return origMatch && destMatch;
}

export function normalizeCanonicalFlightOffer({
  id,
  provider,
  priceTotalBase,
  currency = "EUR",
  groupSize = 1,
  score = null,
  legs = [],
  bookingUrl = null,
  isIndicative = false,
  requestedOrigin = null,
  requestedDestination = null,
  discountNotes = [],
}) {
  const numericTotal = Number.isFinite(Number(priceTotalBase)) ? Number(priceTotalBase) : null;
  const safeGroup = Math.max(1, Number(groupSize) || 1);
  const pricePerPerson = numericTotal !== null ? Math.round((numericTotal / safeGroup) * 100) / 100 : null;
  const sameAirportOk = computeSameAirportOk(legs, requestedOrigin, requestedDestination);

  return {
    id: String(id || `${provider}-${Math.random().toString(36).slice(2, 9)}`),
    provider,
    price_total_base: numericTotal,
    price_per_person: pricePerPerson,
    currency: String(currency || "EUR").toUpperCase(),
    score,
    legs: legs.map((leg) => ({
      origin: leg.origin || null,
      origin_name: leg.origin_name || null,
      destination: leg.destination || null,
      destination_name: leg.destination_name || null,
      departure: leg.departure || null,
      arrival: leg.arrival || null,
      duration_minutes: Number.isFinite(Number(leg.duration_minutes)) ? Number(leg.duration_minutes) : null,
      stops: Number.isFinite(Number(leg.stops)) ? Number(leg.stops) : null,
      airlines: Array.isArray(leg.airlines) ? leg.airlines.filter(Boolean) : [],
      airline_logos: Array.isArray(leg.airline_logos) ? leg.airline_logos.filter(Boolean) : [],
      flight_numbers: Array.isArray(leg.flight_numbers) ? leg.flight_numbers.filter(Boolean) : [],
    })),
    same_airport_ok: sameAirportOk,
    booking_url: bookingUrl || null,
    is_indicative: Boolean(isIndicative),
    discount_notes: discountNotes,
  };
}

export function buildSkyscannerCanonicalOffers(rawPayload, groupInfo = {}) {
  const itineraries = Array.isArray(rawPayload?.itineraries) ? rawPayload.itineraries : [];
  const origCode = rawPayload?.route?.origin?.skyId || rawPayload?.route?.origin || null;
  const destCode = rawPayload?.route?.destination?.skyId || rawPayload?.route?.destination || null;
  const currency = rawPayload?.currency || "EUR";
  const bookingUrl = rawPayload?.search_url || null;
  const groupSize = groupInfo.group_size || 1;

  return itineraries.map((it, idx) =>
    normalizeCanonicalFlightOffer({
      id: it.id || `sky-${idx}`,
      provider: "skyscanner",
      priceTotalBase: it.price_raw ?? parseNumericPrice(it.price),
      currency,
      groupSize,
      score: it.score ?? null,
      legs: it.legs || [],
      bookingUrl,
      isIndicative: false,
      requestedOrigin: origCode,
      requestedDestination: destCode,
      discountNotes: groupInfo.discount_notes || [],
    })
  );
}

export function buildGoogleFlightsCanonicalOffers(rawPayload, groupInfo = {}) {
  const flights = Array.isArray(rawPayload?.flights) ? rawPayload.flights : [];
  const origCode = rawPayload?.route?.origin || null;
  const destCode = rawPayload?.route?.destination || null;
  const bookingUrl = rawPayload?.search_url || null;
  const groupSize = groupInfo.group_size || 1;

  return flights.map((f, idx) => {
    const rawLegs = Array.isArray(f.legs) && f.legs.length > 0 ? f.legs : null;
    const legs = rawLegs
      ? [
          {
            origin: rawLegs[0].departure_airport || origCode,
            origin_name: rawLegs[0].departure_airport_name || null,
            destination: rawLegs[rawLegs.length - 1].arrival_airport || destCode,
            destination_name: rawLegs[rawLegs.length - 1].arrival_airport_name || null,
            departure: `${rawLegs[0].departure_date || rawPayload?.route?.departure_date || ""}T${rawLegs[0].departure_time || f.departure_time || "00:00"}:00`.replace(/^T/, ""),
            arrival: `${rawLegs[rawLegs.length - 1].arrival_date || rawPayload?.route?.departure_date || ""}T${rawLegs[rawLegs.length - 1].arrival_time || f.arrival_time || "00:00"}:00`.replace(/^T/, ""),
            duration_minutes: f.duration_minutes ?? null,
            stops: f.stops ?? Math.max(0, rawLegs.length - 1),
            airlines: Array.isArray(f.airlines) ? f.airlines : f.airline ? [f.airline] : [],
            airline_logos: Array.isArray(f.airline_logos) ? f.airline_logos : [],
            flight_numbers: rawLegs.map((l) => l.flight_number).filter(Boolean),
          },
        ]
      : [
          {
            origin: origCode,
            destination: destCode,
            departure: f.departure || rawPayload?.route?.departure_date || null,
            arrival: f.arrival || null,
            duration_minutes: f.duration_minutes ?? null,
            stops: f.stops ?? null,
            airlines: Array.isArray(f.airlines) ? f.airlines : f.airline ? [f.airline] : [],
            airline_logos: [],
            flight_numbers: [],
          },
        ];

    return normalizeCanonicalFlightOffer({
      id: `gf-${idx}`,
      provider: f.provider || "google_flights",
      priceTotalBase: f.price ?? parseNumericPrice(f.price_formatted),
      currency: f.currency || "EUR",
      groupSize,
      score: f.is_best ? 1 : null,
      legs,
      bookingUrl,
      isIndicative: Boolean(f.is_indicative),
      requestedOrigin: origCode,
      requestedDestination: destCode,
      discountNotes: groupInfo.discount_notes || [],
    });
  });
}

function parseNumericPrice(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (!val) return null;
  const cleaned = String(val).replace(/[^\d.,]/g, "").replace(",", ".");
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : null;
}
