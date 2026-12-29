const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];
const WIKIPEDIA_GEO_URL = "https://fr.wikipedia.org/w/api.php";
const USER_AGENT = "unified-travel-mcp/2.1.0 (+https://mcp-server-havc.onrender.com)";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const OVERPASS_TIMEOUT_MS = 3500;
const WIKIPEDIA_TIMEOUT_MS = 4500;
const MAX_CACHE_ENTRIES = 120;
const MAX_POIS = 24;

const poiCache = new Map(); // gridKey -> { expiresAt, pois, source }

const CATEGORY_META = {
  monument: { label: "Monument", color: "#d97706" },
  museum: { label: "Musée", color: "#7c3aed" },
  district: { label: "Quartier", color: "#0d9488" },
  beach: { label: "Plage", color: "#0284c7" },
  transit: { label: "Transport", color: "#475569" },
};

const WIKI_SKIP_RE = /\b(ministère|ambassade|consulat|préfecture|mairie|siège social|liste des|immeuble)\b/i;

function classifyElement(tags = {}) {
  if (tags.tourism === "museum" || tags.tourism === "gallery") return "museum";
  if (tags.natural === "beach") return "beach";
  if (
    tags.railway === "station" ||
    tags.aeroway === "aerodrome" ||
    tags.public_transport === "station"
  ) {
    return "transit";
  }
  if (tags.place === "suburb" || tags.place === "neighbourhood" || tags.place === "quarter") {
    return "district";
  }
  return "monument";
}

function classifyWikipediaTitle(title = "") {
  const t = title.toLowerCase();
  if (/musée|galerie|pinacothèque|bibliothèque/.test(t)) return "museum";
  if (/plage|baie|cap\b/.test(t)) return "beach";
  if (/gare|aéroport|station|métro|port\b/.test(t)) return "transit";
  if (/quartier|place|avenue|rue\b|parc|jardin/.test(t)) return "district";
  return "monument";
}

function scoreElement(tags = {}, category) {
  let score = 0;
  if (tags.wikidata || tags.wikipedia) score += 10;
  if (tags["name:fr"]) score += 3;
  if (category === "monument") score += 4;
  else if (category === "museum") score += 3;
  else if (category === "beach") score += 2;
  else if (category === "transit") score += 2;
  else score += 1;
  return score;
}

function buildOverpassQuery(lat, lng, radius) {
  return `[out:json][timeout:3];
(
  node["tourism"~"^(attraction|museum|viewpoint)$"]["name"](around:${radius},${lat},${lng});
  way["tourism"~"^(attraction|museum)$"]["name"]["wikidata"](around:${radius},${lat},${lng});
  node["historic"~"^(monument|memorial|archaeological_site|castle|ruins)$"]["name"](around:${radius},${lat},${lng});
  way["historic"~"^(archaeological_site|castle|monument)$"]["name"](around:${radius},${lat},${lng});
  node["natural"="beach"]["name"](around:${radius},${lat},${lng});
  node["railway"="station"]["name"]["wikidata"](around:${radius},${lat},${lng});
  node["place"~"^(neighbourhood|quarter)$"]["name"]["wikidata"](around:${radius},${lat},${lng});
);
out center 80;`;
}

function pruneCache() {
  const now = Date.now();
  for (const [k, v] of poiCache.entries()) {
    if (now >= v.expiresAt) poiCache.delete(k);
  }
  while (poiCache.size > MAX_CACHE_ENTRIES) {
    const oldest = poiCache.keys().next().value;
    poiCache.delete(oldest);
  }
}

async function queryOverpass(endpoint, lat, lng, radius) {
  const body = new URLSearchParams({ data: buildOverpassQuery(lat, lng, radius) });
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
    },
    body: body.toString(),
    signal: AbortSignal.timeout(OVERPASS_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const data = await res.json();
  const elements = Array.isArray(data?.elements) ? data.elements : [];

  const seen = new Set();
  const candidates = [];
  for (const el of elements) {
    const tags = el?.tags || {};
    const name = (tags["name:fr"] || tags.name || tags["name:en"] || "").trim();
    if (!name || name.length < 2) continue;
    const normName = name.toLowerCase();
    if (seen.has(normName)) continue;

    const elLat = el.lat ?? el.center?.lat;
    const elLng = el.lon ?? el.center?.lon;
    if (!Number.isFinite(elLat) || !Number.isFinite(elLng)) continue;

    seen.add(normName);
    const category = classifyElement(tags);
    const meta = CATEGORY_META[category] || CATEGORY_META.monument;
    candidates.push({
      id: `${el.type || "node"}-${el.id}`,
      name,
      category,
      categoryLabel: meta.label,
      color: meta.color,
      lat: Number(elLat.toFixed(6)),
      lng: Number(elLng.toFixed(6)),
      score: scoreElement(tags, category),
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, MAX_POIS).map(({ score, ...rest }) => rest);
}

async function queryWikipediaGeosearch(lat, lng, radius) {
  const url = new URL(WIKIPEDIA_GEO_URL);
  url.searchParams.set("action", "query");
  url.searchParams.set("list", "geosearch");
  url.searchParams.set("gscoord", `${lat}|${lng}`);
  url.searchParams.set("gsradius", String(Math.min(radius, 10000)));
  url.searchParams.set("gslimit", "40");
  url.searchParams.set("format", "json");

  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(WIKIPEDIA_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Wikipedia HTTP ${res.status}`);
  }
  const data = await res.json();
  const list = Array.isArray(data?.query?.geosearch) ? data.query.geosearch : [];

  const seen = new Set();
  const pois = [];
  for (const item of list) {
    const title = String(item?.title || "").trim();
    if (!title || WIKI_SKIP_RE.test(title)) continue;
    const norm = title.toLowerCase();
    if (seen.has(norm)) continue;
    if (!Number.isFinite(item.lat) || !Number.isFinite(item.lon)) continue;

    seen.add(norm);
    const category = classifyWikipediaTitle(title);
    const meta = CATEGORY_META[category] || CATEGORY_META.monument;
    pois.push({
      id: `wiki-${item.pageid}`,
      name: title,
      category,
      categoryLabel: meta.label,
      color: meta.color,
      lat: Number(item.lat.toFixed(6)),
      lng: Number(item.lon.toFixed(6)),
    });
    if (pois.length >= MAX_POIS) break;
  }
  return pois;
}

export async function fetchNearbyPois(latRaw, lngRaw, radiusRaw = 3500) {
  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return { ok: false, error: "Parametres lat/lng invalides.", pois: [] };
  }

  const radius = Math.min(Math.max(Number.isFinite(Number(radiusRaw)) ? Number(radiusRaw) : 3500, 500), 10000);
  const roundedRadius = Math.round(radius / 500) * 500;
  const cacheKey = `${lat.toFixed(2)}:${lng.toFixed(2)}:${roundedRadius}`;

  const cached = poiCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { ok: true, cached: true, source: cached.source, count: cached.pois.length, pois: cached.pois };
  }

  // 1. Overpass primary + mirror
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const pois = await queryOverpass(endpoint, lat, lng, roundedRadius);
      if (pois.length > 0) {
        pruneCache();
        poiCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, pois, source: "overpass" });
        return { ok: true, cached: false, source: "overpass", count: pois.length, pois };
      }
    } catch (err) {
      console.warn(`[pois] Overpass (${endpoint}) echec: ${err.message}`);
    }
  }

  // 2. Fallback rapide Wikipedia Geosearch FR (sans cle API)
  try {
    const pois = await queryWikipediaGeosearch(lat, lng, roundedRadius);
    if (pois.length > 0) {
      pruneCache();
      poiCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, pois, source: "wikipedia" });
      return { ok: true, cached: false, source: "wikipedia", count: pois.length, pois };
    }
  } catch (err) {
    console.warn(`[pois] Wikipedia Geosearch echec (${cacheKey}): ${err.message}`);
  }

  return { ok: true, cached: false, source: "none", fallback: true, count: 0, pois: [] };
}
