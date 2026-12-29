import { randomBytes } from "node:crypto";
import {
  MCP_AIRBNB_MAP_RESOURCE_URI,
  MCP_APP_MIME_TYPE,
  MCP_FLIGHTS_RESOURCE_URI,
  buildAirbnbMapCspMeta,
  buildFlightsCspMeta,
} from "./widget-protocol.mjs";

export {
  MCP_AIRBNB_MAP_RESOURCE_URI,
  MCP_APP_MIME_TYPE,
  MCP_FLIGHTS_RESOURCE_URI,
  buildAirbnbMapCspMeta,
  buildFlightsCspMeta,
};

const MAX_STORED_BOARDS = 100;
const BOARD_TTL_MS = 60 * 60 * 1000;

export class VisualBoardStore {
  constructor() {
    this.boards = new Map();
  }

  save(data) {
    this.prune();
    const id = randomBytes(6).toString("hex");
    this.boards.set(id, { createdAt: Date.now(), data });
    if (this.boards.size > MAX_STORED_BOARDS) {
      const oldestKey = this.boards.keys().next().value;
      this.boards.delete(oldestKey);
    }
    return id;
  }

  get(id) {
    const entry = this.boards.get(id);
    if (!entry) return null;
    if (Date.now() - entry.createdAt > BOARD_TTL_MS) {
      this.boards.delete(id);
      return null;
    }
    return entry.data;
  }

  prune() {
    const now = Date.now();
    for (const [id, entry] of this.boards.entries()) {
      if (now - entry.createdAt > BOARD_TTL_MS) {
        this.boards.delete(id);
      }
    }
  }
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function formatDuration(mins) {
  const total = Number(mins);
  if (!Number.isFinite(total) || total <= 0) return "";
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}

function formatFrShortDate(isoOrDt) {
  if (!isoOrDt) return "";
  const str = String(isoOrDt).slice(0, 10);
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return "";
  const months = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  return monthIdx >= 0 && monthIdx < 12 ? `${day} ${months[monthIdx]}` : str;
}

function formatFrDayDate(isoOrDt) {
  if (!isoOrDt) return "";
  const str = String(isoOrDt).slice(0, 10);
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return "";
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(d.getTime())) return str;
  const days = ["dim.", "lun.", "mar.", "mer.", "jeu.", "ven.", "sam."];
  const months = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
  return `${days[d.getUTCDay()]} ${d.getUTCDate()} ${months[d.getUTCMonth()]}`;
}

function diffDays(depIso, retIso) {
  if (!depIso || !retIso) return null;
  const d1 = new Date(String(depIso).slice(0, 10) + "T00:00:00Z");
  const d2 = new Date(String(retIso).slice(0, 10) + "T00:00:00Z");
  if (Number.isNaN(d1.getTime()) || Number.isNaN(d2.getTime())) return null;
  const days = Math.round((d2 - d1) / 86400000);
  return days > 0 ? days : null;
}

function extractTime(val) {
  if (!val) return "—";
  const s = String(val);
  const isoMatch = s.match(/T(\d{2}:\d{2})/);
  if (isoMatch) return isoMatch[1];
  const spaceMatch = s.match(/\b(\d{2}:\d{2})\b/);
  if (spaceMatch) return spaceMatch[1];
  return s;
}

function formatRouteSubtitle(route = {}) {
  const parts = [];
  if (route.departure_date && route.return_date) {
    parts.push(`${formatFrShortDate(route.departure_date)} – ${formatFrShortDate(route.return_date)}`);
    const days = diffDays(route.departure_date, route.return_date);
    if (days) parts.push(`${days} jour${days > 1 ? "s" : ""}`);
  } else if (route.departure_date) {
    parts.push(`${formatFrShortDate(route.departure_date)} · Aller simple`);
  }
  const adults = Number(route.adults || 0);
  if (adults > 0) parts.push(`${adults} adulte${adults > 1 ? "s" : ""}`);
  return parts.join(" · ");
}

function formatRouteTitle(origLabel, origCode, destLabel, destCode) {
  const cleanOrig = origLabel && origCode && !origLabel.includes(origCode)
    ? `${origLabel.split(",")[0].trim()} (${origCode})`
    : origLabel || origCode || "";
  const cleanDest = destLabel && destCode && !destLabel.includes(destCode)
    ? `${destLabel.split(",")[0].trim()} (${destCode})`
    : destLabel || destCode || "";
  return `${cleanOrig} → ${cleanDest}`;
}

function extractCompactPrice(rawPrice) {
  if (rawPrice == null) return "Tarif";
  const s = String(rawPrice).replace(/\u00a0/g, " ").trim();
  // Match "€236 total", "236 €", "236 EUR", "1 234 €", etc.
  const leadCur = s.match(/^(€|\$|£)\s*(\d[\d\s.,]*)/);
  if (leadCur) {
    const num = leadCur[2].replace(/\s+/g, "").replace(/[.,]00$/, "");
    return leadCur[1] === "€" ? `${num} €` : `${leadCur[1]}${num}`;
  }
  const trailCur = s.match(/(\d[\d\s.,]*)\s*(€|EUR|\$|£)/i);
  if (trailCur) {
    const num = trailCur[1].replace(/\s+/g, "").replace(/[.,]00$/, "");
    const cur = trailCur[2].toUpperCase();
    return cur === "€" || cur === "EUR" ? `${num} €` : `${trailCur[2]}${num}`;
  }
  const numOnly = s.match(/(\d[\d\s.,]*)/);
  if (numOnly) {
    const num = numOnly[1].replace(/\s+/g, "").replace(/[.,]00$/, "");
    return `${num} €`;
  }
  return s.length > 10 ? s.slice(0, 10).trim() : s;
}

function normalizeFullPrice(rawPrice) {
  if (rawPrice == null) return "Voir tarif";
  const s = String(rawPrice).replace(/\u00a0/g, " ").trim();
  return s.replace(/^€\s*(\d[\d\s.,]*)/, "$1 €").replace(/\bEUR\b/gi, "€");
}

function translateRating(raw) {
  if (!raw) return "";
  const s = String(raw).trim();
  const m = s.match(/(\d+[.,]\d+|\d+)\s*(?:out of 5|sur 5)(?:[^0-9]*(\d[\d\s,]*)\s*(?:reviews?|avis))?/i);
  if (m) {
    const score = m[1].replace(".", ",");
    const count = m[2] ? m[2].replace(/[\s,]+/g, "") : null;
    return count ? `${score} (${count} avis)` : score;
  }
  return s;
}

function translateStayDetails(raw) {
  if (!raw) return "";
  return String(raw)
    .replace(/\bbedrooms?\b/gi, "ch.")
    .replace(/\b(\d+)\s+beds?\b/gi, (_, n) => `${n} lit${Number(n) > 1 ? "s" : ""}`)
    .replace(/\b(double|queen|king)\s+bed\b/gi, "lit double")
    .replace(/\bbaths?\b/gi, "sdb")
    .replace(/\bbathrooms?\b/gi, "sdb")
    .replace(/\bguests?\b/gi, "voyageurs")
    .replace(/\bprivate room\b/gi, "Chambre privée")
    .replace(/\bentire home\b/gi, "Logement entier");
}

function normalizeBadges(rawBadges) {
  if (!rawBadges) return [];
  if (Array.isArray(rawBadges)) {
    return rawBadges.map((b) => (typeof b === "string" ? b.trim() : b?.text || "")).filter(Boolean);
  }
  if (typeof rawBadges === "string") {
    return rawBadges.split(/[·,|]/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function translateBadge(badge) {
  const low = badge.toLowerCase();
  if (low === "guest favorite" || low === "guest favourite") return "Coup de cœur";
  if (low === "superhost") return "Superhost";
  return badge;
}

export function normalizeToolPayloadForCards(toolName, rawPayload) {
  if (!rawPayload || typeof rawPayload !== "object") return null;

  if (toolName === "google_flights_search" && Array.isArray(rawPayload.flights)) {
    const route = rawPayload.route || {};
    const orig = route.origin || "";
    const dest = route.destination || "";
    const routeTitle = `${orig} → ${dest}`;
    const subtitle = formatRouteSubtitle(route);

    return {
      kind: "flights",
      source: "Google Flights",
      providerKey: "google_flights",
      ctaLabel: "Voir sur Google Flights",
      title: routeTitle,
      subtitle,
      searchUrl: rawPayload.search_url || null,
      items: rawPayload.flights.map((f, idx) => {
        const airline = f.airline || (Array.isArray(f.airlines) ? f.airlines.join(", ") : "Vol");
        const rawLegs = Array.isArray(f.legs) && f.legs.length > 0 ? f.legs : null;
        const legs = rawLegs
          ? [
              {
                origin: rawLegs[0].departure_airport || orig,
                destination: rawLegs[rawLegs.length - 1].arrival_airport || dest,
                dateLabel: formatFrDayDate(rawLegs[0].departure_date || route.departure_date),
                depTime: extractTime(rawLegs[0].departure_time || f.departure_time || f.departure),
                arrTime: extractTime(rawLegs[rawLegs.length - 1].arrival_time || f.arrival_time || f.arrival),
                duration: f.duration || formatDuration(f.duration_minutes) || "",
                stops: f.stops ?? Math.max(0, rawLegs.length - 1),
                airline,
                logo: Array.isArray(f.airline_logos) ? f.airline_logos[0] || null : null,
              },
            ]
          : [
              {
                origin: orig,
                destination: dest,
                dateLabel: formatFrDayDate(f.departure || route.departure_date),
                depTime: extractTime(f.departure_time || f.departure),
                arrTime: extractTime(f.arrival_time || f.arrival),
                duration: f.duration || formatDuration(f.duration_minutes) || "",
                stops: f.stops ?? null,
                airline,
                logo: Array.isArray(f.airline_logos) ? f.airline_logos[0] || null : null,
              },
            ];

        return {
          id: `gf-${idx}`,
          isBest: Boolean(f.is_best),
          routeTitle,
          subtitle,
          price: f.price_formatted || (f.price != null ? `${f.price} €` : "Voir tarif"),
          legs,
          url: rawPayload.search_url || null,
        };
      }),
    };
  }

  if (toolName === "skyscanner_search_flights" && Array.isArray(rawPayload.itineraries)) {
    const route = rawPayload.route || {};
    const origCode = route.origin?.skyId || (typeof route.origin === "string" ? route.origin : "");
    const destCode = route.destination?.skyId || (typeof route.destination === "string" ? route.destination : "");
    const origName = (route.origin?.title || "").replace(/\s*\([A-Z]{3}\)\s*$/, "");
    const destName = (route.destination?.title || "").replace(/\s*\([A-Z]{3}\)\s*$/, "");
    const routeTitle = formatRouteTitle(origName, origCode, destName, destCode);
    const subtitle = formatRouteSubtitle(route);

    return {
      kind: "flights",
      source: "Skyscanner",
      providerKey: "skyscanner",
      ctaLabel: "Voir les dates sur Skyscanner",
      title: routeTitle,
      subtitle,
      searchUrl: rawPayload.search_url || null,
      items: rawPayload.itineraries.map((it, idx) => {
        const legs = Array.isArray(it.legs)
          ? it.legs.map((leg) => ({
              origin: leg.origin || origCode,
              destination: leg.destination || destCode,
              dateLabel: formatFrDayDate(leg.departure),
              depTime: extractTime(leg.departure),
              arrTime: extractTime(leg.arrival),
              duration: formatDuration(leg.duration_minutes),
              stops: leg.stops ?? null,
              airline: Array.isArray(leg.airlines) && leg.airlines.length > 0
                ? leg.airlines.join(", ")
                : "Compagnie",
              logo: Array.isArray(leg.airline_logos) && leg.airline_logos.length > 0
                ? leg.airline_logos[0]
                : null,
            }))
          : [];

        return {
          id: it.id || `sky-${idx}`,
          isBest: idx === 0,
          routeTitle,
          subtitle,
          price: it.price || (it.price_raw != null ? `${Math.round(it.price_raw)} €` : "Voir tarif"),
          legs,
          url: rawPayload.search_url || null,
        };
      }),
    };
  }

  if (toolName === "flights_compare_origins" && Array.isArray(rawPayload.offers)) {
    const route = rawPayload.route || {};
    const dest = route.destination || "";
    const origins = Array.isArray(route.origins) ? route.origins : [];
    const subtitle = formatRouteSubtitle({
      departure_date: route.departure_date,
      return_date: route.return_date,
      adults: route.adults,
    });
    const items = rawPayload.offers.map((o, idx) => ({
      id: o.id || `cmp-${idx}`,
      originIata: o.origin_iata || o.legs?.[0]?.origin || "",
      routeTitle: `${o.origin_label || o.origin_iata || ""} → ${dest}`,
      subtitle: `${subtitle}${o.is_indicative ? " · Indicatif" : ""}`,
      price: o.price_total_base != null ? `${Math.round(o.price_total_base)} €` : "Voir tarif",
      pricePerPerson: o.price_per_person != null ? `${Math.round(o.price_per_person)} € / pers.` : null,
      provider: o.provider,
      legs: (o.legs || []).map((leg) => ({
        origin: leg.origin || o.origin_iata || "",
        destination: leg.destination || dest,
        dateLabel: formatFrDayDate(leg.departure),
        depTime: extractTime(leg.departure),
        arrTime: extractTime(leg.arrival),
        duration: formatDuration(leg.duration_minutes),
        stops: leg.stops ?? null,
        airline: Array.isArray(leg.airlines) && leg.airlines.length > 0 ? leg.airlines.join(", ") : "Compagnie",
        logo: Array.isArray(leg.airline_logos) && leg.airline_logos.length > 0 ? leg.airline_logos[0] : null,
      })),
      url: o.booking_url || rawPayload.by_origin?.[o.origin_iata]?.search_url || null,
    }));

    return {
      kind: "flights",
      source: "Comparateur multi-aéroports",
      providerKey: "multi",
      ctaLabel: "Voir ce vol",
      title: `${origins.join(" / ")} → ${dest}`,
      subtitle,
      origins,
      comparisonRows: rawPayload.comparison_rows || [],
      items,
    };
  }

  if (toolName === "flights_search_flexible_window" && Array.isArray(rawPayload.windows)) {
    return {
      kind: "flexible_flights",
      source: "Fenêtre glissante",
      providerKey: "flexible",
      ctaLabel: "Voir ce vol",
      title: `${(rawPayload.origins || []).join(" / ")} → ${rawPayload.destination || ""}`,
      subtitle: `${formatFrShortDate(rawPayload.window_start)} – ${formatFrShortDate(rawPayload.window_end)} · ${rawPayload.duration_nights} nuits`,
      origins: rawPayload.origins || [],
      durationNights: rawPayload.duration_nights,
      groupSize: rawPayload.travelers?.group_size || 1,
      windows: rawPayload.windows.map((w) => ({
        departure_date: w.departure_date,
        return_date: w.return_date,
        label: formatFrShortDate(w.departure_date),
        best_price: w.best_price,
        price_per_person: w.price_per_person,
        best_origin: w.best_origin,
        origins: w.origins || [],
        airbnb_summary: w.airbnb_summary || null,
        items: (w.offers || []).map((o, idx) => ({
          id: o.id || `fw-${w.departure_date}-${idx}`,
          originIata: o.origin_iata || o.legs?.[0]?.origin || "",
          routeTitle: `${o.origin_label || o.origin_iata || ""} → ${rawPayload.destination || ""}`,
          subtitle: `${formatFrShortDate(w.departure_date)} – ${formatFrShortDate(w.return_date)} · ${rawPayload.duration_nights} nuits`,
          price: o.price_total_base != null ? `${Math.round(o.price_total_base)} €` : "Voir tarif",
          pricePerPerson: o.price_per_person != null ? `${Math.round(o.price_per_person)} € / pers.` : null,
          legs: (o.legs || []).map((leg) => ({
            origin: leg.origin || "",
            destination: leg.destination || "",
            dateLabel: formatFrDayDate(leg.departure),
            depTime: extractTime(leg.departure),
            arrTime: extractTime(leg.arrival),
            duration: formatDuration(leg.duration_minutes),
            stops: leg.stops ?? null,
            airline: Array.isArray(leg.airlines) && leg.airlines.length > 0 ? leg.airlines.join(", ") : "Compagnie",
            logo: Array.isArray(leg.airline_logos) && leg.airline_logos.length > 0 ? leg.airline_logos[0] : null,
          })),
          url: o.booking_url || null,
        })),
      })),
      items: [],
    };
  }

  if ((toolName === "airbnb_search" || toolName === "airbnb_search_group") && Array.isArray(rawPayload.searchResults)) {
    const items = rawPayload.searchResults.slice(0, 24).map((item, idx) => {
      const name =
        item?.demandStayListing?.description?.name?.localizedStringWithTranslationPreference ||
        item?.title ||
        "Logement Airbnb";
      const priceFull = normalizeFullPrice(
        item?.structuredDisplayPrice?.primaryLine?.accessibilityLabel ||
        item?.structuredDisplayPrice?.primaryLine?.price ||
        item?.price ||
        "Voir tarif"
      );
      const priceShort = extractCompactPrice(
        item?.structuredDisplayPrice?.primaryLine?.price || priceFull
      );
      const priceDetails =
        item?.structuredDisplayPrice?.explanationData?.priceDetails ||
        item?.structuredDisplayPrice?.secondaryLine?.accessibilityLabel ||
        "";
      const rating = translateRating(item?.avgRatingA11yLabel || item?.rating || "");
      const details = translateStayDetails(item?.structuredContent?.primaryLine || "");
      const secondary = translateStayDetails(item?.structuredContent?.secondaryLine || "");
      const badges = normalizeBadges(item?.badges).map(translateBadge);
      const photo =
        item?.contextualPictures?.[0]?.picture ||
        item?.thumbnail ||
        null;
      const coord = item?.demandStayListing?.location?.coordinate;
      const lat = Number(coord?.latitude);
      const lng = Number(coord?.longitude);

      return {
        id: String(item?.id || `stay-${idx}`),
        title: name,
        price: priceFull,
        priceShort,
        priceDetails,
        rating,
        details,
        secondary,
        badges,
        photo,
        lat: Number.isFinite(lat) ? lat : null,
        lng: Number.isFinite(lng) ? lng : null,
        url: item?.url || rawPayload.searchUrl || null,
      };
    });

    return {
      kind: "stays",
      source: "Airbnb",
      providerKey: "airbnb",
      title: "Sélection Airbnb",
      subtitle: `${rawPayload.searchResults.length} logement(s) trouvé(s)`,
      searchUrl: rawPayload.searchUrl || null,
      items,
    };
  }

  return null;
}

const FLIGHTS_STYLES = `
:root {
  --bg: #f6f7f9;
  --card: #ffffff;
  --text: #111827;
  --muted: #6b7280;
  --border: #e5e7eb;
  --divider: #f1f3f5;
  --blue: #0062e3;
  --blue-hover: #004eb5;
  --green-bg: #ecfdf5;
  --green-text: #047857;
  --amber-bg: #fffbeb;
  --amber-text: #b45309;
  --shadow: 0 4px 18px rgba(17,24,39,0.06);
  --nav-bg: #ffffff;
}
[data-theme="dark"] {
  --bg: #0f1115;
  --card: #181c23;
  --text: #f3f4f6;
  --muted: #9ca3af;
  --border: #2a303c;
  --divider: #232833;
  --green-bg: rgba(16,185,129,0.16);
  --green-text: #34d399;
  --amber-bg: rgba(245,158,11,0.16);
  --amber-text: #fbbf24;
  --shadow: 0 8px 24px rgba(0,0,0,0.35);
  --nav-bg: #1f2530;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #0f1115;
    --card: #181c23;
    --text: #f3f4f6;
    --muted: #9ca3af;
    --border: #2a303c;
    --divider: #232833;
    --green-bg: rgba(16,185,129,0.16);
    --green-text: #34d399;
    --amber-bg: rgba(245,158,11,0.16);
    --amber-text: #fbbf24;
    --shadow: 0 8px 24px rgba(0,0,0,0.35);
    --nav-bg: #1f2530;
  }
}
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  padding: 16px;
  line-height: 1.4;
}
.wrap { max-width: 1080px; margin: 0 auto; position: relative; }
.topbar {
  display: flex; align-items: center; justify-content: space-between;
  gap: 12px; margin-bottom: 12px;
}
.provider-chip {
  display: inline-flex; align-items: center; gap: 7px;
  font-size: 13px; font-weight: 700; color: var(--text);
}
.provider-dot {
  width: 22px; height: 22px; border-radius: 7px;
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--blue); color: #fff; font-size: 12px; font-weight: 800;
}
.provider-dot.google { background: #1a73e8; }
.theme-btn {
  background: var(--card); color: var(--muted); border: 1px solid var(--border);
  border-radius: 999px; width: 32px; height: 32px; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; font-size: 14px;
}
.carousel-shell { position: relative; }
.carousel {
  display: flex; gap: 14px; overflow-x: auto; scroll-snap-type: x mandatory;
  padding: 4px 2px 12px; scrollbar-width: none; scroll-behavior: smooth;
}
.carousel::-webkit-scrollbar { display: none; }
.f-card {
  flex: 0 0 min(420px, 86vw);
  scroll-snap-align: start;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 18px;
  box-shadow: var(--shadow);
  display: flex; flex-direction: column; gap: 14px;
}
.f-head {
  display: flex; justify-content: space-between; align-items: flex-start; gap: 12px;
}
.f-route { font-size: 15px; font-weight: 700; color: var(--text); line-height: 1.3; }
.f-sub { font-size: 12.5px; color: var(--muted); margin-top: 3px; }
.f-price-box { text-align: right; flex-shrink: 0; }
.f-from { font-size: 11px; color: var(--muted); font-weight: 500; }
.f-price { font-size: 24px; font-weight: 800; letter-spacing: -0.02em; line-height: 1.1; color: var(--text); }
.f-pp { font-size: 11px; color: var(--muted); }
.divider { height: 1px; background: var(--divider); }
.legs { display: flex; flex-direction: column; gap: 12px; }
.leg {
  display: flex; align-items: center; gap: 11px;
}
.airline-logo {
  width: 34px; height: 34px; border-radius: 9px; object-fit: contain;
  border: 1px solid var(--border); background: #fff; flex-shrink: 0; padding: 3px;
}
.airline-mono {
  width: 34px; height: 34px; border-radius: 9px; flex-shrink: 0;
  background: #e8f0fe; color: #0062e3; font-weight: 800; font-size: 12px;
  display: flex; align-items: center; justify-content: center;
}
.leg-info { flex: 1; min-width: 0; }
.leg-time { font-size: 13.5px; font-weight: 700; color: var(--text); }
.leg-meta { font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.stop-badge {
  font-size: 11px; font-weight: 700; padding: 3px 9px; border-radius: 999px;
  white-space: nowrap; flex-shrink: 0;
}
.stop-direct { background: var(--green-bg); color: var(--green-text); }
.stop-layover { background: var(--amber-bg); color: var(--amber-text); }
.cta-pill {
  margin-top: auto;
  display: flex; align-items: center; justify-content: center;
  width: 100%; height: 42px; border-radius: 999px;
  background: var(--blue); color: #fff; text-decoration: none;
  font-size: 13.5px; font-weight: 700; transition: background .15s ease;
}
.cta-pill:hover { background: var(--blue-hover); }
.nav-btn {
  position: absolute; top: 50%; transform: translateY(-50%);
  width: 38px; height: 38px; border-radius: 999px;
  background: var(--nav-bg); color: var(--text); border: 1px solid var(--border);
  box-shadow: 0 4px 12px rgba(0,0,0,0.12); cursor: pointer;
  display: flex; align-items: center; justify-content: center; font-size: 16px; font-weight: 700;
  z-index: 5;
}
.nav-btn.prev { left: -12px; }
.nav-btn.next { right: -12px; }
@media (max-width: 600px) { .nav-btn { display: none; } }
.empty {
  padding: 28px; text-align: center; color: var(--muted);
  background: var(--card); border-radius: 16px; border: 1px solid var(--border);
}
.filter-tabs { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 12px; }
.tab-btn {
  border: 1px solid var(--border); background: var(--card); color: var(--text);
  border-radius: 999px; padding: 5px 12px; font-size: 12px; font-weight: 700; cursor: pointer;
}
.tab-btn.active { background: var(--blue); color: #fff; border-color: var(--blue); }
.flex-box {
  background: var(--card); border: 1px solid var(--border); border-radius: 16px;
  padding: 14px 16px; margin-bottom: 14px; box-shadow: var(--shadow);
}
.flex-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
.flex-title { font-size: 14px; font-weight: 700; }
.flex-meta { font-size: 12px; color: var(--muted); }
.bars { display: flex; align-items: flex-end; gap: 6px; height: 74px; margin-bottom: 8px; }
.bar-col { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 3px; cursor: pointer; }
.bar-fill { width: 100%; border-radius: 6px 6px 2px 2px; background: #cbd5e1; min-height: 8px; transition: background .15s; }
.bar-col.active .bar-fill { background: var(--blue); }
.bar-price { font-size: 10px; font-weight: 700; color: var(--muted); white-space: nowrap; }
.bar-col.active .bar-price { color: var(--blue); }
.flex-slider { width: 100%; accent-color: var(--blue); cursor: pointer; }
.airbnb-pill {
  margin-top: 8px; font-size: 12px; color: var(--text); background: var(--green-bg);
  border-radius: 10px; padding: 6px 10px; display: inline-flex; gap: 8px; align-items: center;
}
`;

const FLIGHTS_CLIENT_SCRIPT = `
let __flBoard = null;
let __flOrigin = "ALL";
let __flWinIdx = 0;

function esc(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function safeHref(url) {
  const s = String(url || "").trim();
  return /^https?:\\/\\//i.test(s) ? s : "#";
}
function initials(name) {
  const words = String(name || "V").trim().split(/\\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return (words[0] || "V").slice(0, 2).toUpperCase();
}
function stopBadge(stops) {
  if (stops === 0) return '<span class="stop-badge stop-direct">Direct</span>';
  if (stops === 1) return '<span class="stop-badge stop-layover">1 escale</span>';
  if (stops != null && stops > 1) return '<span class="stop-badge stop-layover">' + esc(stops) + ' escales</span>';
  return '';
}
function toggleTheme() {
  const root = document.documentElement;
  const cur = root.getAttribute("data-theme");
  const isDark = cur === "dark" || (!cur && window.matchMedia("(prefers-color-scheme: dark)").matches);
  root.setAttribute("data-theme", isDark ? "light" : "dark");
}
function selectOrigin(code) {
  __flOrigin = code;
  if (__flBoard) renderFlightsBoard(__flBoard);
}
function selectWindow(idx) {
  __flWinIdx = Number(idx) || 0;
  if (__flBoard) renderFlightsBoard(__flBoard);
}
function buildCardsHtml(items, board, ctaText) {
  return items.map((item) => {
    const legsHtml = (item.legs || []).map((leg) => {
      const safeLogo = leg.logo ? safeHref(leg.logo) : "#";
      const logoHtml = safeLogo !== "#"
        ? '<img class="airline-logo" src="' + esc(safeLogo) + '" alt="' + esc(leg.airline) + '" loading="lazy" onerror="this.style.display=\\'none\\'" />'
        : '<div class="airline-mono">' + esc(initials(leg.airline)) + '</div>';
      const datePart = leg.dateLabel ? esc(leg.dateLabel) + " · " : "";
      const metaParts = [esc(leg.origin) + " → " + esc(leg.destination) + " avec " + esc(leg.airline)];
      if (leg.duration) metaParts.push(esc(leg.duration));
      return '<div class="leg">' + logoHtml +
        '<div class="leg-info">' +
          '<div class="leg-time">' + datePart + esc(leg.depTime) + ' → ' + esc(leg.arrTime) + '</div>' +
          '<div class="leg-meta">' + metaParts.join(" · ") + '</div>' +
        '</div>' +
        stopBadge(leg.stops) +
      '</div>';
    }).join("");
    const href = safeHref(item.url || board.searchUrl);
    const ppLabel = item.pricePerPerson ? esc(item.pricePerPerson) : "Par personne";
    return '<article class="f-card">' +
      '<div class="f-head">' +
        '<div>' +
          '<div class="f-route">' + esc(item.routeTitle || board.title) + '</div>' +
          '<div class="f-sub">' + esc(item.subtitle || board.subtitle) + '</div>' +
        '</div>' +
        '<div class="f-price-box">' +
          '<div class="f-from">Dès</div>' +
          '<div class="f-price">' + esc(item.price) + '</div>' +
          '<div class="f-pp">' + ppLabel + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="divider"></div>' +
      '<div class="legs">' + legsHtml + '</div>' +
      '<a class="cta-pill" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + esc(ctaText) + '</a>' +
    '</article>';
  }).join("");
}
function renderFlightsBoard(board) {
  __flBoard = board;
  const mount = document.getElementById("root");
  if (!board) {
    mount.innerHTML = '<div class="empty">Aucun vol trouvé pour ces critères.</div>';
    return;
  }

  let items = Array.isArray(board.items) ? board.items : [];
  let flexHtml = "";

  if (board.kind === "flexible_flights" && Array.isArray(board.windows) && board.windows.length > 0) {
    if (__flWinIdx >= board.windows.length) __flWinIdx = 0;
    const activeWin = board.windows[__flWinIdx];
    items = activeWin.items || [];
    const prices = board.windows.map((w) => w.best_price).filter((p) => typeof p === "number" && p > 0);
    const maxP = prices.length ? Math.max(...prices) : 100;
    const barsHtml = board.windows.map((w, i) => {
      const h = w.best_price ? Math.max(14, Math.round((w.best_price / maxP) * 56)) : 10;
      const pTxt = w.best_price ? Math.round(w.best_price) + "€" : "—";
      return '<div class="bar-col ' + (i === __flWinIdx ? "active" : "") + '" onclick="selectWindow(' + i + ')">' +
        '<div class="bar-price">' + esc(pTxt) + '</div>' +
        '<div class="bar-fill" style="height:' + h + 'px"></div>' +
        '<div class="bar-price">' + esc(w.label) + '</div>' +
      '</div>';
    }).join("");
    const abHtml = activeWin.airbnb_summary
      ? '<div class="airbnb-pill">🏠 Airbnb dès <strong>' + esc(activeWin.airbnb_summary.cheapest_total || "?") + ' €</strong> (' + esc(activeWin.airbnb_summary.matches_count) + ' dispo.)</div>'
      : "";
    flexHtml = '<div class="flex-box">' +
      '<div class="flex-head">' +
        '<div class="flex-title">Départ ' + esc(activeWin.departure_date) + ' → ' + esc(activeWin.return_date) + ' (' + esc(board.durationNights) + ' nuits)</div>' +
        '<div class="flex-meta">' + (activeWin.best_price ? 'Meilleur prix : <strong>' + esc(Math.round(activeWin.best_price)) + ' €</strong> (' + esc(activeWin.best_origin || "") + ')' : 'Aucun tarif live sur ce créneau') + '</div>' +
      '</div>' +
      '<div class="bars">' + barsHtml + '</div>' +
      '<input class="flex-slider" type="range" min="0" max="' + (board.windows.length - 1) + '" value="' + __flWinIdx + '" oninput="selectWindow(this.value)" />' +
      abHtml +
    '</div>';
  }

  const origins = Array.isArray(board.origins) ? board.origins : [];
  if (__flOrigin !== "ALL" && origins.includes(__flOrigin)) {
    items = items.filter((it) => it.originIata === __flOrigin);
  }

  const tabsHtml = origins.length > 1
    ? '<div class="filter-tabs">' +
        '<button class="tab-btn ' + (__flOrigin === "ALL" ? "active" : "") + '" onclick="selectOrigin(\\'ALL\\')">Tous</button>' +
        origins.map((c) => '<button class="tab-btn ' + (__flOrigin === c ? "active" : "") + '" onclick="selectOrigin(\\'' + esc(c) + '\\')">' + esc(c) + '</button>').join("") +
      '</div>'
    : "";

  const isGoogle = board.providerKey === "google_flights";
  const ctaText = board.ctaLabel || (isGoogle ? "Voir sur Google Flights" : "Voir les dates sur Skyscanner");
  const cardsHtml = items.length > 0
    ? buildCardsHtml(items, board, ctaText)
    : '<div class="empty">Aucun vol live sur cette sélection.</div>';

  mount.innerHTML =
    '<div class="topbar">' +
      '<div class="provider-chip">' +
        '<span class="provider-dot ' + (isGoogle ? "google" : "") + '">' + (isGoogle ? "G" : "S") + '</span>' +
        '<span>' + esc(board.source || "Vols") + '</span>' +
      '</div>' +
      '<button class="theme-btn" type="button" onclick="toggleTheme()" title="Clair / Sombre">◐</button>' +
    '</div>' +
    flexHtml +
    tabsHtml +
    '<div class="carousel-shell">' +
      '<button class="nav-btn prev" type="button" aria-label="Précédent" onclick="scrollCarousel(-1)">←</button>' +
      '<div class="carousel" id="carousel">' + cardsHtml + '</div>' +
      '<button class="nav-btn next" type="button" aria-label="Suivant" onclick="scrollCarousel(1)">→</button>' +
    '</div>';
}
function scrollCarousel(dir) {
  const el = document.getElementById("carousel");
  if (!el) return;
  el.scrollBy({ left: dir * 434, behavior: "smooth" });
}
`;

const AIRBNB_MAP_STYLES = `
:root {
  --bg: #f6f7f9;
  --card: #ffffff;
  --text: #111827;
  --muted: #6b7280;
  --border: #e5e7eb;
  --blue: #0062e3;
  --blue-hover: #004eb5;
  --accent-bg: #eff6ff;
  --pill-bg: #ffffff;
  --pill-text: #111827;
  --pill-active-bg: #111827;
  --pill-active-text: #ffffff;
  --badge-bg: #f3f4f6;
  --badge-text: #374151;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { height: 100%; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); }
.app { display: flex; flex-direction: column; height: 100vh; min-height: 520px; }
.topbar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 10px 16px; background: var(--card); border-bottom: 1px solid var(--border);
  flex-shrink: 0; flex-wrap: wrap;
}
.brand { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 14px; }
.brand-dot { width: 22px; height: 22px; border-radius: 7px; background: #ff385c; color: #fff; display: inline-flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 800; }
.subtitle { font-size: 12px; color: var(--muted); font-weight: 400; }
.poi-bar {
  display: none; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 8px 16px; background: var(--accent-bg); border-bottom: 1px solid #bfdbfe;
  font-size: 12.5px; flex-shrink: 0;
}
.poi-bar.active { display: flex; }
.radius-chip {
  border: 1px solid #bfdbfe; background: #fff; color: #1e40af;
  border-radius: 999px; padding: 3px 9px; font-size: 11.5px; font-weight: 600; cursor: pointer;
}
.radius-chip.active { background: #0062e3; color: #fff; border-color: #0062e3; }
.reset-btn {
  margin-left: auto; border: 1px solid var(--border); background: #fff; color: var(--text);
  border-radius: 999px; padding: 3px 10px; font-size: 11.5px; font-weight: 600; cursor: pointer;
}
.main { display: flex; flex: 1; min-height: 0; }
.map-pane { flex: 0 0 60%; position: relative; min-height: 240px; }
#map { width: 100%; height: 100%; }
.list-pane {
  flex: 1; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 12px;
  border-left: 1px solid var(--border); background: var(--bg);
}
.s-card {
  background: var(--card); border: 1.5px solid var(--border); border-radius: 14px;
  overflow: hidden; cursor: pointer; transition: border-color .15s ease, box-shadow .15s ease;
  display: flex; flex-direction: column;
}
.s-card:hover { border-color: #93c5fd; }
.s-card.active { border-color: #111827; box-shadow: 0 4px 16px rgba(17,24,39,0.12); }
.s-img { width: 100%; height: 145px; object-fit: cover; display: block; background: #e5e7eb; }
.s-body { padding: 13px; display: flex; flex-direction: column; gap: 6px; }
.s-badges { display: flex; flex-wrap: wrap; gap: 5px; }
.s-badge {
  font-size: 10.5px; font-weight: 700; padding: 2px 8px; border-radius: 999px;
  background: var(--badge-bg); color: var(--badge-text);
}
.s-badge.fav { background: #fef2f2; color: #be123c; }
.s-badge.dist { background: #eff6ff; color: #1d4ed8; }
.s-title { font-size: 14px; font-weight: 700; line-height: 1.3; }
.s-meta { font-size: 12px; color: var(--muted); }
.s-footer {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  margin-top: 6px; padding-top: 8px; border-top: 1px solid #f1f3f5;
}
.s-price { font-size: 15px; font-weight: 800; color: var(--text); }
.s-price-sub { font-size: 11px; color: var(--muted); }
.s-btn {
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--blue); color: #fff; text-decoration: none;
  font-size: 12px; font-weight: 700; padding: 7px 13px; border-radius: 999px; white-space: nowrap;
}
.s-btn:hover { background: var(--blue-hover); }
.price-pill {
  background: var(--pill-bg); color: var(--pill-text); border: 1.5px solid rgba(17,24,39,0.16);
  border-radius: 999px; padding: 4px 9px; font-size: 12px; font-weight: 800;
  white-space: nowrap; box-shadow: 0 2px 8px rgba(0,0,0,0.18);
  transition: transform .12s ease, background .12s ease;
}
.price-pill.active {
  background: var(--pill-active-bg); color: var(--pill-active-text);
  transform: scale(1.12); border-color: #111827; z-index: 900 !important;
}
.poi-pin {
  width: 24px; height: 24px; border-radius: 999px; border: 2px solid #fff;
  box-shadow: 0 2px 6px rgba(0,0,0,0.28); display: flex; align-items: center; justify-content: center;
  color: #fff; font-size: 11px; font-weight: 800;
}
.poi-status {
  font-size: 11px; font-weight: 600; color: var(--muted);
  background: #f3f4f6; padding: 3px 8px; border-radius: 999px; white-space: nowrap;
}
.poi-status.ok { background: #ecfdf5; color: #047857; }
.poi-status.err { background: #fef2f2; color: #b91c1c; }
.link-ghost {
  font-size: 12px; font-weight: 600; color: var(--blue); text-decoration: none;
  border: 1px solid #bfdbfe; padding: 5px 11px; border-radius: 999px; background: #fff;
}
.empty { padding: 24px; text-align: center; color: var(--muted); font-size: 13px; }
@media (max-width: 760px) {
  .main { flex-direction: column; }
  .map-pane { flex: 0 0 50%; width: 100%; }
  .list-pane {
    flex: 1; flex-direction: row; overflow-x: auto; overflow-y: hidden;
    scroll-snap-type: x mandatory; border-left: none; border-top: 1px solid var(--border);
  }
  .s-card { flex: 0 0 80vw; scroll-snap-align: start; overflow-y: auto; }
  .price-pill { padding: 3px 7px; font-size: 11px; }
}
`;

const AIRBNB_MAP_CLIENT_SCRIPT = `
function esc(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function safeHref(url) {
  const s = String(url || "").trim();
  return /^https?:\\/\\//i.test(s) ? s : "#";
}
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (d) => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
let state = {
  board: null,
  map: null,
  stayMarkers: new Map(),
  poiMarkers: [],
  activeStayId: null,
  activePoi: null,
  radiusKm: 0,
  radiusCircle: null,
  apiBase: "",
};

function jitterCoords(items) {
  const placed = [];
  return items.map((it) => {
    if (it.lat == null || it.lng == null) return { ...it, mapLat: null, mapLng: null };
    let mapLat = it.lat;
    let mapLng = it.lng;
    let tries = 0;
    while (tries < 14 && placed.some((p) => Math.abs(p.lat - mapLat) < 0.0012 && Math.abs(p.lng - mapLng) < 0.0019)) {
      tries++;
      const angle = tries * 2.39996; // golden angle spiral
      const rLat = 0.0013 * Math.sqrt(tries);
      const rLng = 0.0020 * Math.sqrt(tries);
      mapLat = it.lat + Math.sin(angle) * rLat;
      mapLng = it.lng + Math.cos(angle) * rLng;
    }
    placed.push({ lat: mapLat, lng: mapLng });
    return { ...it, mapLat, mapLng };
  });
}

function getFilteredStays() {
  const items = state.board?.items || [];
  if (!state.activePoi) return items;
  const withDist = items.map((it) => ({
    ...it,
    distanceKm: (it.lat != null && it.lng != null)
      ? haversineKm(state.activePoi.lat, state.activePoi.lng, it.lat, it.lng)
      : null,
  }));
  withDist.sort((a, b) => (a.distanceKm ?? 999) - (b.distanceKm ?? 999));
  if (state.radiusKm > 0) {
    return withDist.filter((it) => it.distanceKm != null && it.distanceKm <= state.radiusKm);
  }
  return withDist;
}

function renderCards() {
  const pane = document.getElementById("list-pane");
  if (!pane) return;
  const stays = getFilteredStays();
  if (stays.length === 0) {
    pane.innerHTML = '<div class="empty">Aucun logement dans ce rayon. Élargis la sélection ou clique sur Réinitialiser.</div>';
    return;
  }
  pane.innerHTML = stays.map((s) => {
    const safePhoto = s.photo ? safeHref(s.photo) : "#";
    const imgHtml = safePhoto !== "#" ? '<img class="s-img" src="' + esc(safePhoto) + '" alt="' + esc(s.title) + '" loading="lazy" />' : '';
    const badgesHtml = (s.badges || []).map((b) =>
      '<span class="s-badge ' + (/coup|fav/i.test(b) ? "fav" : "") + '">' + esc(b) + '</span>'
    ).join("") + (s.distanceKm != null ? '<span class="s-badge dist">à ' + s.distanceKm.toFixed(1).replace(".", ",") + ' km</span>' : "");
    return '<article class="s-card ' + (state.activeStayId === s.id ? "active" : "") + '" data-id="' + esc(s.id) + '">' +
      imgHtml +
      '<div class="s-body">' +
        (badgesHtml ? '<div class="s-badges">' + badgesHtml + '</div>' : '') +
        '<div class="s-title">' + esc(s.title) + '</div>' +
        (s.details ? '<div class="s-meta">' + esc(s.details) + '</div>' : '') +
        (s.secondary ? '<div class="s-meta">' + esc(s.secondary) + '</div>' : '') +
        (s.rating ? '<div class="s-meta">★ ' + esc(s.rating) + '</div>' : '') +
        '<div class="s-footer">' +
          '<div><div class="s-price">' + esc(s.price) + '</div>' +
            (s.priceDetails ? '<div class="s-price-sub">' + esc(s.priceDetails) + '</div>' : '') +
          '</div>' +
          '<a class="s-btn" href="' + esc(safeHref(s.url || state.board?.searchUrl)) + '" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">Voir sur Airbnb</a>' +
        '</div>' +
      '</div>' +
    '</article>';
  }).join("");

  pane.querySelectorAll(".s-card").forEach((el) => {
    el.addEventListener("click", () => selectStay(el.getAttribute("data-id"), true));
  });
}

function selectStay(id, panMap) {
  state.activeStayId = id;
  document.querySelectorAll(".s-card").forEach((el) => {
    const active = el.getAttribute("data-id") === id;
    el.classList.toggle("active", active);
    if (active && !panMap) el.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
  });
  state.stayMarkers.forEach((entry, key) => {
    const isActive = key === id;
    entry.marker.setZIndexOffset(isActive ? 1000 : 0);
    const el = entry.marker.getElement()?.querySelector(".price-pill");
    if (el) el.classList.toggle("active", isActive);
    if (isActive && panMap) {
      entry.marker.openPopup();
      if (state.map) state.map.panTo(entry.marker.getLatLng(), { animate: true });
    }
  });
}

function updatePoiBar() {
  const bar = document.getElementById("poi-bar");
  if (!bar) return;
  if (!state.activePoi) {
    bar.classList.remove("active");
    if (state.radiusCircle && state.map) {
      state.map.removeLayer(state.radiusCircle);
      state.radiusCircle = null;
    }
    return;
  }
  bar.classList.add("active");
  const nameEl = document.getElementById("poi-name");
  if (nameEl) nameEl.textContent = state.activePoi.name;
  document.querySelectorAll(".radius-chip").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.getAttribute("data-km")) === state.radiusKm);
  });
  if (state.radiusCircle && state.map) {
    state.map.removeLayer(state.radiusCircle);
    state.radiusCircle = null;
  }
  if (state.radiusKm > 0 && state.map) {
    state.radiusCircle = L.circle([state.activePoi.lat, state.activePoi.lng], {
      radius: state.radiusKm * 1000,
      color: "#0062e3", fillColor: "#3b82f6", fillOpacity: 0.1, weight: 1.5,
    }).addTo(state.map);
  }
}

function setRadius(km) {
  state.radiusKm = km;
  updatePoiBar();
  renderCards();
}

function resetPoi() {
  state.activePoi = null;
  state.radiusKm = 0;
  updatePoiBar();
  renderCards();
}

function setPoiStatus(text, kind) {
  const el = document.getElementById("poi-status");
  if (!el) return;
  el.textContent = text;
  el.className = "poi-status" + (kind ? " " + kind : "");
}

async function loadPois(lat, lng) {
  if (!state.map) return;
  setPoiStatus("POIs…", "");
  try {
    const base = state.apiBase || "";
    const res = await fetch(base + "/api/pois?lat=" + encodeURIComponent(lat) + "&lng=" + encodeURIComponent(lng) + "&radius=3500");
    if (!res.ok) {
      setPoiStatus("POIs indisponibles", "err");
      return;
    }
    const data = await res.json();
    const pois = Array.isArray(data?.pois) ? data.pois : [];
    if (pois.length === 0) {
      setPoiStatus("POIs indisponibles", "err");
      return;
    }
    setPoiStatus(pois.length + " POIs", "ok");
    const symbols = { monument: "M", museum: "A", district: "Q", beach: "P", transit: "T" };
    pois.forEach((poi) => {
      const icon = L.divIcon({
        className: "",
        html: '<div class="poi-pin" style="background:' + esc(poi.color || "#d97706") + '" title="' + esc(poi.name) + '">' + esc(symbols[poi.category] || "★") + '</div>',
        iconSize: [24, 24],
        iconAnchor: [12, 12],
      });
      const marker = L.marker([poi.lat, poi.lng], { icon, zIndexOffset: 200 }).addTo(state.map);
      marker.bindTooltip(esc(poi.name) + " · " + esc(poi.categoryLabel || "POI"));
      marker.on("click", () => {
        state.activePoi = poi;
        if (state.radiusKm === 0) state.radiusKm = 3;
        updatePoiBar();
        renderCards();
      });
      state.poiMarkers.push(marker);
    });
  } catch {
    setPoiStatus("POIs indisponibles", "err");
  }
}

function renderAirbnbBoard(board, apiBase) {
  state.board = board;
  state.apiBase = apiBase || "";
  state.activePoi = null;
  state.radiusKm = 0;
  state.activeStayId = null;

  const mount = document.getElementById("root");
  const openBtn = board.searchUrl
    ? '<a class="link-ghost" href="' + esc(safeHref(board.searchUrl)) + '" target="_blank" rel="noopener noreferrer">Ouvrir sur Airbnb ↗</a>'
    : '';

  mount.innerHTML =
    '<div class="app">' +
      '<div class="topbar">' +
        '<div class="brand"><span class="brand-dot">A</span><span>' + esc(board.title || "Sélection Airbnb") + '</span><span class="subtitle">' + esc(board.subtitle || "") + '</span><span class="poi-status" id="poi-status"></span></div>' +
        openBtn +
      '</div>' +
      '<div class="poi-bar" id="poi-bar">' +
        '<span>Logements près de : <strong id="poi-name"></strong></span>' +
        '<button class="radius-chip" data-km="1" onclick="setRadius(1)">1 km</button>' +
        '<button class="radius-chip active" data-km="3" onclick="setRadius(3)">3 km</button>' +
        '<button class="radius-chip" data-km="5" onclick="setRadius(5)">5 km</button>' +
        '<button class="radius-chip" data-km="0" onclick="setRadius(0)">Tous</button>' +
        '<button class="reset-btn" onclick="resetPoi()">Réinitialiser</button>' +
      '</div>' +
      '<div class="main">' +
        '<div class="map-pane"><div id="map"></div></div>' +
        '<div class="list-pane" id="list-pane"></div>' +
      '</div>' +
    '</div>';

  renderCards();

  if (typeof L === "undefined") {
    document.getElementById("map").innerHTML = '<div class="empty">Carte Leaflet indisponible.</div>';
    return;
  }

  const withCoords = jitterCoords(board.items || []).filter((it) => it.mapLat != null && it.mapLng != null);
  const map = L.map("map", { zoomControl: true });
  state.map = map;
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19,
  }).addTo(map);

  if (withCoords.length > 0) {
    const bounds = [];
    let sumLat = 0, sumLng = 0;
    withCoords.forEach((s) => {
      sumLat += s.lat;
      sumLng += s.lng;
      const icon = L.divIcon({
        className: "",
        html: '<div class="price-pill">' + esc(s.priceShort || s.price) + '</div>',
        iconSize: null,
        iconAnchor: [22, 12],
      });
      const marker = L.marker([s.mapLat, s.mapLng], { icon }).addTo(map);
      marker.bindPopup(
        '<div style="font-family:sans-serif;min-width:170px">' +
          '<strong>' + esc(s.title) + '</strong><br/>' +
          '<span style="color:#6b7280;font-size:12px">' + esc(s.details || "") + '</span><br/>' +
          '<strong>' + esc(s.price) + '</strong> · <a href="' + esc(safeHref(s.url || board.searchUrl)) + '" target="_blank" rel="noopener noreferrer">Voir</a>' +
        '</div>'
      );
      marker.on("click", () => selectStay(s.id, false));
      state.stayMarkers.set(s.id, { marker, data: s });
      bounds.push([s.mapLat, s.mapLng]);
    });
    map.fitBounds(bounds, { padding: [36, 36], maxZoom: 15 });
    loadPois(sumLat / withCoords.length, sumLng / withCoords.length);
  } else {
    map.setView([37.9838, 23.7275], 12);
  }
}
`;

export function renderStandaloneBoardHtml(board, { publicBaseUrl = "" } = {}) {
  const safeData = safeJsonForScript(board);
  if (board?.kind === "stays") {
    return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${board.source || "Airbnb"} — Carte interactive</title>
  <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" crossorigin="" />
  <style>${AIRBNB_MAP_STYLES}</style>
</head>
<body>
  <div id="root"></div>
  <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" crossorigin=""></script>
  <script>${AIRBNB_MAP_CLIENT_SCRIPT}</script>
  <script>
    const INITIAL_BOARD = ${safeData};
    renderAirbnbBoard(INITIAL_BOARD, ${safeJsonForScript("")});
  </script>
</body>
</html>`;
  }

  return `<!DOCTYPE html>
<html lang="fr" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Vols — ${board?.source || "Comparateur"}</title>
  <style>${FLIGHTS_STYLES}</style>
</head>
<body>
  <div id="root" class="wrap"></div>
  <script>${FLIGHTS_CLIENT_SCRIPT}</script>
  <script>
    renderFlightsBoard(${safeData});
  </script>
</body>
</html>`;
}

export function renderFlightsWidgetHtml() {
  return `<!DOCTYPE html>
<html lang="fr" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Flights Cards</title>
  <style>${FLIGHTS_STYLES}</style>
</head>
<body>
  <div id="root" class="wrap"><div class="empty">Chargement des vols...</div></div>
  <script>${FLIGHTS_CLIENT_SCRIPT}</script>
  <script>
    function handlePayload(p) {
      if (!p || typeof p !== "object") return;
      if (p.board && (p.board.kind === "flights" || p.board.kind === "flexible_flights")) { renderFlightsBoard(p.board); return; }
      if (p.kind === "flights" || p.kind === "flexible_flights") { renderFlightsBoard(p); return; }
    }
    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.method === "ui/notifications/tool-result" && msg.params) {
        if (msg.params.structuredContent) { handlePayload(msg.params.structuredContent); return; }
        const textBlock = msg.params?.content?.find?.((c) => c.type === "text")?.text;
        if (textBlock) { try { handlePayload(JSON.parse(textBlock)); } catch {} }
      }
    });
    window.parent?.postMessage({
      jsonrpc: "2.0", id: 1, method: "ui/initialize",
      params: { appInfo: { name: "unified-travel-flights-carousel", version: "3.0.0" }, capabilities: {} }
    }, "*");
  </script>
</body>
</html>`;
}

export function renderAirbnbMapWidgetHtml({ publicBaseUrl = "https://mcp-server-havc.onrender.com" } = {}) {
  const apiBase = String(publicBaseUrl || "").replace(/\/$/, "");
  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Airbnb Interactive Map</title>
  <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" crossorigin="" />
  <style>${AIRBNB_MAP_STYLES}</style>
</head>
<body>
  <div id="root"><div class="empty">Chargement de la carte Airbnb...</div></div>
  <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" crossorigin=""></script>
  <script>${AIRBNB_MAP_CLIENT_SCRIPT}</script>
  <script>
    const API_BASE = ${safeJsonForScript(apiBase)};
    function handlePayload(p) {
      if (!p || typeof p !== "object") return;
      if (p.board && p.board.kind === "stays") { renderAirbnbBoard(p.board, API_BASE); return; }
      if (p.kind === "stays") { renderAirbnbBoard(p, API_BASE); return; }
    }
    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.method === "ui/notifications/tool-result" && msg.params) {
        if (msg.params.structuredContent) { handlePayload(msg.params.structuredContent); return; }
        const textBlock = msg.params?.content?.find?.((c) => c.type === "text")?.text;
        if (textBlock) { try { handlePayload(JSON.parse(textBlock)); } catch {} }
      }
    });
    window.parent?.postMessage({
      jsonrpc: "2.0", id: 1, method: "ui/initialize",
      params: { appInfo: { name: "unified-travel-airbnb-map", version: "3.0.0" }, capabilities: {} }
    }, "*");
  </script>
</body>
</html>`;
}
