export const ORIGIN_REGIONS = {
  "la rochelle": [
    { iata: "LRH", name: "La Rochelle - Île de Ré", drive_km: 5, drive_minutes: 12, indicative: true },
    { iata: "BOD", name: "Bordeaux-Mérignac", drive_km: 190, drive_minutes: 120, indicative: true },
    { iata: "NTE", name: "Nantes Atlantique", drive_km: 145, drive_minutes: 95, indicative: true },
  ],
  paris: [
    { iata: "CDG", name: "Paris Charles de Gaulle", drive_km: 30, drive_minutes: 40, indicative: true },
    { iata: "ORY", name: "Paris Orly", drive_km: 18, drive_minutes: 25, indicative: true },
    { iata: "BVA", name: "Paris Beauvais", drive_km: 85, drive_minutes: 75, indicative: true },
  ],
  lyon: [
    { iata: "LYS", name: "Lyon Saint-Exupéry", drive_km: 25, drive_minutes: 30, indicative: true },
    { iata: "GVA", name: "Genève", drive_km: 150, drive_minutes: 110, indicative: true },
  ],
  marseille: [
    { iata: "MRS", name: "Marseille Provence", drive_km: 28, drive_minutes: 30, indicative: true },
    { iata: "NCE", name: "Nice Côte d'Azur", drive_km: 200, drive_minutes: 135, indicative: true },
    { iata: "MPL", name: "Montpellier Méditerranée", drive_km: 170, drive_minutes: 120, indicative: true },
  ],
};

export const AIRPORT_LABELS = {
  LRH: "La Rochelle (LRH)",
  BOD: "Bordeaux (BOD)",
  NTE: "Nantes (NTE)",
  CDG: "Paris CDG (CDG)",
  ORY: "Paris Orly (ORY)",
  BVA: "Beauvais (BVA)",
  LYS: "Lyon (LYS)",
  GVA: "Genève (GVA)",
  MRS: "Marseille (MRS)",
  NCE: "Nice (NCE)",
  MPL: "Montpellier (MPL)",
  ATH: "Athènes (ATH)",
};

function normalizeRegionKey(str) {
  return String(str || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

export function resolveOriginCandidates({ origins, originRegion } = {}) {
  if (Array.isArray(origins) && origins.length > 0) {
    return origins
      .map((code) => String(code || "").trim().toUpperCase())
      .filter((code) => /^[A-Z]{3}$/.test(code))
      .map((iata) => ({
        iata,
        name: AIRPORT_LABELS[iata] || iata,
        drive_km: null,
        drive_minutes: null,
        indicative: false,
      }));
  }

  if (originRegion) {
    const key = normalizeRegionKey(originRegion);
    for (const [regionName, list] of Object.entries(ORIGIN_REGIONS)) {
      if (key.includes(normalizeRegionKey(regionName)) || normalizeRegionKey(regionName).includes(key)) {
        return list.map((item) => ({ ...item }));
      }
    }
  }

  return [];
}
