export function jsonResult(payload) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function errorResult(message, details = {}) {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({ error: message, ...details }, null, 2),
      },
    ],
  };
}

export function assertIata(code, fieldName) {
  const normalized = String(code || "").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(normalized)) {
    throw new Error(`Code IATA invalide pour '${fieldName}' (3 lettres attendues, ex: CDG, ATH) : ${code}`);
  }
  return normalized;
}

export function assertIsoDate(dateStr, fieldName) {
  const value = String(dateStr || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`Date invalide pour '${fieldName}' (format YYYY-MM-DD attendu) : ${dateStr}`);
  }
  return value;
}
