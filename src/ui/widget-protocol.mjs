export const MCP_FLIGHTS_RESOURCE_URI = "ui://unified-travel/flights-carousel";
export const MCP_AIRBNB_MAP_RESOURCE_URI = "ui://unified-travel/airbnb-map";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

export function isOpenAiWidgetMetaEnabled() {
  return String(process.env.ENABLE_OPENAI_WIDGET_META ?? "true").toLowerCase() !== "false";
}

export function buildToolUiMeta(resourceUri, existingMeta = {}) {
  const meta = {
    ...existingMeta,
    ui: {
      ...(existingMeta?.ui || {}),
      resourceUri,
    },
  };
  if (isOpenAiWidgetMetaEnabled()) {
    meta["openai/outputTemplate"] = resourceUri;
  }
  return meta;
}

export function buildFlightsCspMeta() {
  return {
    ui: {
      csp: {
        resourceDomains: ["https://logos.skyscnr.com"],
        connectDomains: [],
      },
    },
  };
}

export function buildAirbnbMapCspMeta(publicBaseUrl = "https://mcp-server-havc.onrender.com") {
  const origin = String(publicBaseUrl || "").replace(/\/$/, "");
  const connectDomains = [
    "https://tile.openstreetmap.org",
    "https://*.tile.openstreetmap.fr",
    "https://overpass-api.de",
    "https://overpass.kumi.systems",
    "https://fr.wikipedia.org",
  ];
  if (/^https?:\/\//i.test(origin)) {
    connectDomains.push(origin);
  }
  return {
    ui: {
      csp: {
        resourceDomains: [
          "https://unpkg.com",
          "https://tile.openstreetmap.org",
          "https://*.tile.openstreetmap.fr",
          "https://a0.muscache.com",
          "https://*.muscache.com",
        ],
        connectDomains,
      },
    },
  };
}
