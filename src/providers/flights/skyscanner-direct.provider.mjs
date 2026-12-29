export class SkyscannerDirectProvider {
  constructor() {
    this.name = "skyscanner_direct";
    this.lastError = null;
  }

  get mode() {
    return (process.env.SKYSCANNER_MODE || "rapidapi").trim().toLowerCase();
  }

  get configured() {
    return this.mode === "direct" || this.mode === "auto";
  }

  async searchFlights({ origin, destination, departureDate, returnDate }) {
    if (!this.configured) {
      return {
        ok: false,
        configured: false,
        provider: this.name,
        offers: [],
        error: "SKYSCANNER_MODE=rapidapi (adaptateur direct desactive sur IP datacenter en raison de PerimeterX).",
      };
    }

    // Point d'extension propre pour IP residentielle : ne tente aucun contournement CAPTCHA/PerimeterX.
    const msg =
      "L'acces direct Skyscanner sans navigateur est protege par PerimeterX/CAPTCHA sur la majorite des IP datacenter. " +
      "Bascule sur SKYSCANNER_MODE=rapidapi, configure OUTBOUND_PROXY_URL avec une IP residentielle, ou utilise un provider API alternatif (travelpayouts/serpapi).";
    this.lastError = msg;
    return {
      ok: false,
      configured: true,
      provider: this.name,
      offers: [],
      error: msg,
      route: { origin, destination, departure_date: departureDate, return_date: returnDate },
    };
  }

  status() {
    return {
      configured: this.configured,
      ready: false,
      mode: this.mode,
      note: "Desactive par defaut sur Render (PerimeterX). Pret pour test sur IP residentielle via SKYSCANNER_MODE=direct.",
      lastError: this.lastError,
    };
  }
}
