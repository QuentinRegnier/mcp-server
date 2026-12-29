import { randomBytes } from "node:crypto";

export const MCP_APP_RESOURCE_URI = "ui://unified-travel/cards";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

const MAX_STORED_BOARDS = 100;
const BOARD_TTL_MS = 60 * 60 * 1000;

export class VisualBoardStore {
  constructor() {
    this.boards = new Map(); // id -> { createdAt, data }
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

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeHref(url) {
  const s = String(url || "").trim();
  if (/^https?:\/\//i.test(s)) return s;
  return "#";
}

function formatDuration(mins) {
  if (!Number.isFinite(Number(mins)) || Number(mins) <= 0) return "";
  const total = Number(mins);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}

export function normalizeToolPayloadForCards(toolName, rawPayload) {
  if (!rawPayload || typeof rawPayload !== "object") return null;

  if (toolName === "google_flights_search" && Array.isArray(rawPayload.flights)) {
    const route = rawPayload.route || {};
    return {
      kind: "flights",
      source: "Google Flights",
      title: `${route.origin || ""} → ${route.destination || ""}`,
      subtitle: [
        route.departure_date,
        route.return_date ? `→ ${route.return_date}` : "Aller simple",
        route.adults ? `${route.adults} adulte(s)` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      searchUrl: rawPayload.search_url,
      items: rawPayload.flights.map((f) => ({
        badge: f.is_best ? "Meilleur choix" : null,
        airline: f.airline || (Array.isArray(f.airlines) ? f.airlines.join(", ") : "Vol"),
        price: f.price_formatted || (f.price != null ? `${f.price} €` : "Prix sur site"),
        departure: f.departure_time || f.departure || "—",
        arrival: f.arrival_time || f.arrival || "—",
        duration: f.duration || formatDuration(f.duration_minutes) || "—",
        stops:
          f.stops === 0
            ? "Direct"
            : f.stops != null
              ? `${f.stops} escale(s)`
              : "—",
        url: rawPayload.search_url,
      })),
    };
  }

  if (toolName === "skyscanner_search_flights" && Array.isArray(rawPayload.itineraries)) {
    const route = rawPayload.route || {};
    const orig = route.origin?.skyId || route.origin || "";
    const dest = route.destination?.skyId || route.destination || "";
    return {
      kind: "flights",
      source: "Skyscanner",
      title: `${orig} → ${dest}`,
      subtitle: [
        route.departure_date,
        route.return_date ? `→ ${route.return_date}` : "Aller simple",
      ]
        .filter(Boolean)
        .join(" · "),
      searchUrl: rawPayload.search_url,
      items: rawPayload.itineraries.map((it) => {
        const leg = it.legs?.[0] || {};
        return {
          badge: it.legs?.length > 1 ? "Aller-retour" : "Aller simple",
          airline: (leg.airlines || []).join(", ") || "Skyscanner",
          price: it.price || "Voir tarif",
          departure: leg.departure ? String(leg.departure).slice(11, 16) : "—",
          arrival: leg.arrival ? String(leg.arrival).slice(11, 16) : "—",
          duration: formatDuration(leg.duration_minutes) || "—",
          stops:
            leg.stops === 0
              ? "Direct"
              : leg.stops != null
                ? `${leg.stops} escale(s)`
                : "—",
          url: rawPayload.search_url,
        };
      }),
    };
  }

  if (toolName === "airbnb_search" && Array.isArray(rawPayload.searchResults)) {
    return {
      kind: "stays",
      source: "Airbnb",
      title: "Sélection Airbnb",
      subtitle: `${rawPayload.searchResults.length} logement(s) trouvé(s)`,
      searchUrl: rawPayload.searchUrl,
      items: rawPayload.searchResults.slice(0, 15).map((item) => {
        const name =
          item?.demandStayListing?.description?.name?.localizedStringWithTranslationPreference ||
          item?.title ||
          "Logement Airbnb";
        const price =
          item?.structuredDisplayPrice?.primaryLine?.accessibilityLabel ||
          item?.structuredDisplayPrice?.primaryLine?.price ||
          item?.price ||
          "Voir tarif";
        const rating = item?.avgRatingA11yLabel || item?.rating || "";
        const details = item?.structuredContent?.primaryLine || "";
        const badges = item?.badges || "";
        const photo =
          item?.contextualPictures?.[0]?.picture ||
          item?.thumbnail ||
          null;
        return {
          title: name,
          price,
          rating,
          details,
          badges,
          photo,
          url: item?.url || rawPayload.searchUrl,
        };
      }),
    };
  }

  return null;
}

const SHARED_STYLES = `
:root {
  --bg: #0f1115;
  --surface: #181c23;
  --surface-hover: #1f2530;
  --border: rgba(255,255,255,0.08);
  --text: #f3f5f8;
  --muted: #98a2b3;
  --accent: #3b82f6;
  --accent-hover: #2563eb;
  --green: #10b981;
  --radius: 14px;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  padding: 20px;
  line-height: 1.45;
}
.container { max-width: 960px; margin: 0 auto; }
.header {
  display: flex; justify-content: space-between; align-items: center;
  flex-wrap: wrap; gap: 12px; margin-bottom: 18px;
  padding-bottom: 14px; border-bottom: 1px solid var(--border);
}
.badge-source {
  display: inline-block; font-size: 11px; font-weight: 600; letter-spacing: .04em;
  text-transform: uppercase; color: var(--accent);
  background: rgba(59,130,246,0.14); padding: 4px 10px; border-radius: 999px;
  margin-bottom: 6px;
}
h1 { font-size: 20px; font-weight: 700; }
.subtitle { color: var(--muted); font-size: 13px; margin-top: 2px; }
.grid {
  display: grid; gap: 14px;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
}
.flight-list { display: flex; flex-direction: column; gap: 12px; }
.card {
  background: var(--surface); border: 1px solid var(--border);
  border-radius: var(--radius); overflow: hidden;
  transition: transform .15s ease, background .15s ease;
}
.card:hover { background: var(--surface-hover); transform: translateY(-1px); }
.card-body { padding: 16px; display: flex; flex-direction: column; gap: 10px; }
.flight-row {
  display: flex; justify-content: space-between; align-items: center;
  flex-wrap: wrap; gap: 14px; padding: 16px 18px;
}
.flight-main { display: flex; flex-direction: column; gap: 4px; min-width: 200px; }
.airline { font-weight: 600; font-size: 15px; display: flex; align-items: center; gap: 8px; }
.pill {
  font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px;
  background: rgba(16,185,129,0.16); color: var(--green);
}
.times { font-size: 17px; font-weight: 700; letter-spacing: -.01em; }
.meta { font-size: 13px; color: var(--muted); }
.flight-cta { display: flex; align-items: center; gap: 14px; margin-left: auto; }
.price { font-size: 20px; font-weight: 800; color: #fff; white-space: nowrap; }
.btn {
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--accent); color: #fff; text-decoration: none;
  font-size: 13px; font-weight: 600; padding: 9px 15px; border-radius: 10px;
  white-space: nowrap; transition: background .15s ease;
}
.btn:hover { background: var(--accent-hover); }
.btn-ghost {
  background: transparent; border: 1px solid var(--border); color: var(--text);
}
.btn-ghost:hover { background: rgba(255,255,255,0.06); }
.stay-img {
  width: 100%; height: 170px; object-fit: cover; display: block;
  background: #232936;
}
.stay-title { font-size: 15px; font-weight: 600; }
.stay-footer {
  display: flex; justify-content: space-between; align-items: center;
  margin-top: auto; padding-top: 8px; border-top: 1px solid var(--border);
}
.empty {
  padding: 28px; text-align: center; color: var(--muted);
  background: var(--surface); border-radius: var(--radius); border: 1px solid var(--border);
}
`;

export function renderStandaloneBoardHtml(board) {
  const headerBtn = board.searchUrl
    ? `<a class="btn btn-ghost" href="${escapeHtml(safeHref(board.searchUrl))}" target="_blank" rel="noopener noreferrer">Ouvrir sur ${escapeHtml(board.source)} ↗</a>`
    : "";

  let contentHtml = "";
  if (!board.items || board.items.length === 0) {
    contentHtml = `<div class="empty">Aucun résultat trouvé pour ces critères.</div>`;
  } else if (board.kind === "flights") {
    contentHtml = `<div class="flight-list">${board.items
      .map(
        (f) => `
      <div class="card flight-row">
        <div class="flight-main">
          <div class="airline">
            <span>${escapeHtml(f.airline)}</span>
            ${f.badge ? `<span class="pill">${escapeHtml(f.badge)}</span>` : ""}
          </div>
          <div class="times">${escapeHtml(f.departure)} → ${escapeHtml(f.arrival)}</div>
          <div class="meta">${escapeHtml(f.duration)} · ${escapeHtml(f.stops)}</div>
        </div>
        <div class="flight-cta">
          <div class="price">${escapeHtml(f.price)}</div>
          <a class="btn" href="${escapeHtml(safeHref(f.url))}" target="_blank" rel="noopener noreferrer">Voir le vol</a>
        </div>
      </div>`
      )
      .join("")}</div>`;
  } else {
    contentHtml = `<div class="grid">${board.items
      .map(
        (s) => `
      <div class="card">
        ${s.photo ? `<img class="stay-img" src="${escapeHtml(safeHref(s.photo))}" alt="${escapeHtml(s.title)}" loading="lazy" />` : ""}
        <div class="card-body">
          <div class="stay-title">${escapeHtml(s.title)}</div>
          ${s.details ? `<div class="meta">${escapeHtml(s.details)}</div>` : ""}
          ${s.rating ? `<div class="meta">★ ${escapeHtml(s.rating)}</div>` : ""}
          ${s.badges ? `<span class="pill" style="align-self:flex-start">${escapeHtml(s.badges)}</span>` : ""}
          <div class="stay-footer">
            <div class="price" style="font-size:16px;">${escapeHtml(s.price)}</div>
            <a class="btn" href="${escapeHtml(safeHref(s.url))}" target="_blank" rel="noopener noreferrer">Voir l'annonce</a>
          </div>
        </div>
      </div>`
      )
      .join("")}</div>`;
  }

  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(board.source)} — ${escapeHtml(board.title)}</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div>
        <div class="badge-source">${escapeHtml(board.source)}</div>
        <h1>${escapeHtml(board.title)}</h1>
        <div class="subtitle">${escapeHtml(board.subtitle)}</div>
      </div>
      ${headerBtn}
    </div>
    ${contentHtml}
  </div>
</body>
</html>`;
}

export function renderMcpAppWidgetHtml() {
  // Vue interactive standard MCP Apps (SEP-1865) pour les hotes compatibles (Gemini Enterprise, Claude Desktop, Cursor, VS Code)
  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Travel Cards</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div id="root" class="container">
    <div class="empty">Chargement des cartes de voyage...</div>
  </div>
  <script>
    const root = document.getElementById("root");
    function esc(v) {
      return String(v ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }
    function safeHref(url) {
      const s = String(url || "").trim();
      return /^https?:\/\//i.test(s) ? s : "#";
    }
    function fmtDuration(mins) {
      if (!Number.isFinite(Number(mins)) || Number(mins) <= 0) return "";
      const total = Number(mins);
      const h = Math.floor(total / 60);
      const m = total % 60;
      return h > 0 ? h + "h " + String(m).padStart(2, "0") + "m" : m + "m";
    }
    function fmtStops(stops) {
      if (stops === 0) return "Direct";
      if (stops != null) return esc(stops) + " escale(s)";
      return "—";
    }
    function renderData(payload) {
      if (!payload || typeof payload !== "object") return;
      if (Array.isArray(payload.flights)) {
        const r = payload.route || {};
        const subtitle = [
          r.departure_date,
          r.return_date ? "→ " + r.return_date : "Aller simple",
          r.adults ? r.adults + " adulte(s)" : null,
        ].filter(Boolean).join(" · ");
        const searchUrl = safeHref(payload.search_url);
        root.innerHTML = \`
          <div class="header">
            <div>
              <div class="badge-source">Google Flights</div>
              <h1>\${esc(r.origin || "")} → \${esc(r.destination || "")}</h1>
              <div class="subtitle">\${esc(subtitle)}</div>
            </div>
            \${payload.search_url ? \`<a class="btn btn-ghost" href="\${esc(searchUrl)}" target="_blank" rel="noopener noreferrer">Ouvrir sur Google Flights ↗</a>\` : ""}
          </div>
          \${payload.flights.length === 0
            ? '<div class="empty">Aucun résultat trouvé pour ces critères.</div>'
            : \`<div class="flight-list">
              \${payload.flights.map(f => {
                const airline = f.airline || (Array.isArray(f.airlines) ? f.airlines.join(", ") : "Vol");
                const duration = f.duration || fmtDuration(f.duration_minutes) || "—";
                const price = f.price_formatted || (f.price != null ? f.price + " €" : "Prix sur site");
                return \`
                <div class="card flight-row">
                  <div class="flight-main">
                    <div class="airline"><span>\${esc(airline)}</span>\${f.is_best ? '<span class="pill">Meilleur choix</span>' : ""}</div>
                    <div class="times">\${esc(f.departure_time || f.departure || "—")} → \${esc(f.arrival_time || f.arrival || "—")}</div>
                    <div class="meta">\${esc(duration)} · \${fmtStops(f.stops)}</div>
                  </div>
                  <div class="flight-cta">
                    <div class="price">\${esc(price)}</div>
                    <a class="btn" href="\${esc(searchUrl)}" target="_blank" rel="noopener noreferrer">Voir le vol</a>
                  </div>
                </div>\`;
              }).join("")}
            </div>\`}\`;
        return;
      }
      if (Array.isArray(payload.itineraries)) {
        const r = payload.route || {};
        const subtitle = [
          r.departure_date,
          r.return_date ? "→ " + r.return_date : "Aller simple",
        ].filter(Boolean).join(" · ");
        const searchUrl = safeHref(payload.search_url);
        root.innerHTML = \`
          <div class="header">
            <div>
              <div class="badge-source">Skyscanner</div>
              <h1>\${esc(r.origin?.skyId || r.origin || "")} → \${esc(r.destination?.skyId || r.destination || "")}</h1>
              <div class="subtitle">\${esc(subtitle)}</div>
            </div>
            \${payload.search_url ? \`<a class="btn btn-ghost" href="\${esc(searchUrl)}" target="_blank" rel="noopener noreferrer">Ouvrir sur Skyscanner ↗</a>\` : ""}
          </div>
          \${payload.itineraries.length === 0
            ? '<div class="empty">Aucun résultat trouvé pour ces critères.</div>'
            : \`<div class="flight-list">
              \${payload.itineraries.map(it => {
                const leg = it.legs?.[0] || {};
                const badge = it.legs?.length > 1 ? "Aller-retour" : "Aller simple";
                return \`
                <div class="card flight-row">
                  <div class="flight-main">
                    <div class="airline"><span>\${esc((leg.airlines || []).join(", ") || "Skyscanner")}</span><span class="pill">\${esc(badge)}</span></div>
                    <div class="times">\${esc(leg.departure ? String(leg.departure).slice(11, 16) : "—")} → \${esc(leg.arrival ? String(leg.arrival).slice(11, 16) : "—")}</div>
                    <div class="meta">\${esc(fmtDuration(leg.duration_minutes) || "—")} · \${fmtStops(leg.stops)}</div>
                  </div>
                  <div class="flight-cta">
                    <div class="price">\${esc(it.price || "Voir tarif")}</div>
                    <a class="btn" href="\${esc(searchUrl)}" target="_blank" rel="noopener noreferrer">Voir le vol</a>
                  </div>
                </div>\`;
              }).join("")}
            </div>\`}\`;
        return;
      }
      if (Array.isArray(payload.searchResults)) {
        const searchUrl = safeHref(payload.searchUrl);
        root.innerHTML = \`
          <div class="header">
            <div>
              <div class="badge-source">Airbnb</div>
              <h1>Sélection Airbnb</h1>
              <div class="subtitle">\${payload.searchResults.length} logement(s) trouvé(s)</div>
            </div>
            \${payload.searchUrl ? \`<a class="btn btn-ghost" href="\${esc(searchUrl)}" target="_blank" rel="noopener noreferrer">Ouvrir sur Airbnb ↗</a>\` : ""}
          </div>
          \${payload.searchResults.length === 0
            ? '<div class="empty">Aucun résultat trouvé pour ces critères.</div>'
            : \`<div class="grid">
              \${payload.searchResults.slice(0, 15).map(s => {
                const name = s?.demandStayListing?.description?.name?.localizedStringWithTranslationPreference || s?.title || "Logement Airbnb";
                const price = s?.structuredDisplayPrice?.primaryLine?.accessibilityLabel || s?.structuredDisplayPrice?.primaryLine?.price || s?.price || "Voir tarif";
                const rating = s?.avgRatingA11yLabel || s?.rating || "";
                const details = s?.structuredContent?.primaryLine || "";
                const badges = s?.badges || "";
                const photo = s?.contextualPictures?.[0]?.picture || s?.thumbnail || "";
                const safePhoto = photo ? safeHref(photo) : "";
                const itemUrl = safeHref(s?.url || payload.searchUrl);
                return \`
                <div class="card">
                  \${safePhoto !== "#" && safePhoto ? \`<img class="stay-img" src="\${esc(safePhoto)}" alt="\${esc(name)}" loading="lazy" />\` : ""}
                  <div class="card-body">
                    <div class="stay-title">\${esc(name)}</div>
                    \${details ? \`<div class="meta">\${esc(details)}</div>\` : ""}
                    \${rating ? \`<div class="meta">★ \${esc(rating)}</div>\` : ""}
                    \${badges ? \`<span class="pill" style="align-self:flex-start">\${esc(badges)}</span>\` : ""}
                    <div class="stay-footer">
                      <div class="price" style="font-size:16px;">\${esc(price)}</div>
                      <a class="btn" href="\${esc(itemUrl)}" target="_blank" rel="noopener noreferrer">Voir l'annonce</a>
                    </div>
                  </div>
                </div>\`;
              }).join("")}
            </div>\`}\`;
      }
    }

    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.method === "ui/notifications/tool-result" && msg.params) {
        const textBlock = msg.params?.content?.find?.((c) => c.type === "text")?.text;
        if (textBlock) {
          try { renderData(JSON.parse(textBlock)); } catch {}
        }
      }
    });

    window.parent?.postMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/initialize",
      params: { appInfo: { name: "unified-travel-cards", version: "2.1.0" }, capabilities: {} }
    }, "*");
  </script>
</body>
</html>`;
}
