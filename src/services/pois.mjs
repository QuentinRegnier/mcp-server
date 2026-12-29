const OVERPASS_URL = "https://overpass-api.de/api/interpreter";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const MAX_CACHE_ENTRIES = 120;
const MAX_POIS = 24;

const poiCache = new Map(); // gridKey -> { expiresAt, pois }

const CATEGORY_META = {
  monument: { label: "Monument", color: "#d97706" },
  museum: { label: "Musée", color: "#7c3aed" },
  district: { label: "Quartier", color: "#0d9488" },
  beach: { label: "Plage", color: "#0284c7" },
  transit: { label: "Transport", color: "#475569" },
};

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
  return `[out:json][timeout:4];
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
    return { ok: true, cached: true, count: cached.pois.length, pois: cached.pois };
  }

  try {
    const body = new URLSearchParams({ data: buildOverpassQuery(lat, lng, roundedRadius) });
    const res = await fetch(OVERPASS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "unified-travel-mcp/2.1.0 (https://mcp-server-havc.onrender.com)",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!res.ok) {
      console.warn(`[pois] Overpass HTTP ${res.status} pour ${cacheKey}`);
      return { ok: true, cached: false, fallback: true, count: 0, pois: [] };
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
    const pois = candidates.slice(0, MAX_POIS).map(({ score, ...rest }) => rest);

    pruneCache();
    poiCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, pois });

    return { ok: true, cached: false, count: pois.length, pois };
  } catch (err) {
    console.warn(`[pois] Overpass fallback (${cacheKey}): ${err.message}`);
    return { ok: true, cached: false, fallback: true, count: 0, pois: [] };
  }
}
