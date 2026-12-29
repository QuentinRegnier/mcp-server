import dataclasses
import datetime
import enum
import inspect
import json
import os
import re
import sys
from html.parser import HTMLParser
from urllib.parse import quote, urljoin

import fast_flights
from primp import Client as PrimpClient

try:
    from fast_flights.integrations.base import FetchIntegration
except ImportError:
    class FetchIntegration:  # type: ignore[no-redef]
        pass

try:
    from fast_flights.fetcher import URL as GOOGLE_FLIGHTS_URL
except ImportError:
    GOOGLE_FLIGHTS_URL = "https://www.google.com/travel/flights"

SOCS_CACHE_PATH = "/tmp/gflights_socs.txt"
DEFAULT_SOCS = "CAESHAgBEhJnd3NfMjAyNTAxMDEtMF9SQzIaAmVuIAEaBgiA_LyaBg"


class ConsentFormParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.forms = []
        self._current_form = None

    def handle_starttag(self, tag, attrs):
        attr_map = dict(attrs)
        if tag == "form":
            self._current_form = {
                "action": attr_map.get("action", ""),
                "method": attr_map.get("method", "GET").upper(),
                "inputs": {},
            }
        elif tag == "input" and self._current_form is not None:
            name = attr_map.get("name")
            if name:
                self._current_form["inputs"][name] = attr_map.get("value", "")

    def handle_endtag(self, tag):
        if tag == "form" and self._current_form is not None:
            self.forms.append(self._current_form)
            self._current_form = None


def load_cached_socs():
    try:
        if os.path.exists(SOCS_CACHE_PATH):
            val = open(SOCS_CACHE_PATH, "r", encoding="utf-8").read().strip()
            if val:
                return val
    except OSError:
        pass
    return DEFAULT_SOCS


def save_cached_socs(value):
    if not value:
        return
    try:
        with open(SOCS_CACHE_PATH, "w", encoding="utf-8") as fh:
            fh.write(value.strip())
    except OSError:
        pass


def create_primp_client():
    for profile in ("chrome_145", "chrome_133", "chrome_131", "chrome_128", None):
        try:
            if profile:
                return PrimpClient(
                    impersonate=profile,
                    impersonate_os="macos",
                    referer=True,
                    cookie_store=True,
                    follow_redirects=True,
                )
            return PrimpClient(cookie_store=True, follow_redirects=True)
        except Exception:
            continue
    return PrimpClient(cookie_store=True)


def is_consent_page(url, html):
    url_l = str(url or "").lower()
    if "consent.google." in url_l:
        return True
    return "consent.google.com/save" in html or "action=\"https://consent.google." in html


def extract_title(html):
    m = re.search(r"<title[^>]*>(.*?)</title>", html, re.IGNORECASE | re.DOTALL)
    return re.sub(r"\s+", " ", m.group(1)).strip() if m else ""


def extract_socs_from_response(res):
    try:
        cookies = getattr(res, "cookies", None)
        if isinstance(cookies, dict) and cookies.get("SOCS"):
            return str(cookies["SOCS"])
    except Exception:
        pass
    try:
        headers = getattr(res, "headers", None) or {}
        for k, v in headers.items():
            if str(k).lower() == "set-cookie" and "SOCS=" in str(v):
                m = re.search(r"SOCS=([^;\s]+)", str(v))
                if m:
                    return m.group(1)
    except Exception:
        pass
    return None


class ConsentAwareFetchIntegration(FetchIntegration):
    def __init__(self):
        self.last_url = None
        self.last_status = None
        self.last_title = None
        self.bypassed_consent = False

    def fetch_html(self, q):
        params = q.params() if hasattr(q, "params") else {"q": str(q)}
        params = dict(params)
        params.setdefault("hl", "en")

        client = create_primp_client()
        socs = load_cached_socs()

        res = client.get(
            GOOGLE_FLIGHTS_URL,
            params=params,
            headers={
                "Accept-Language": "en-US,en;q=0.9",
                "Cookie": f"CONSENT=YES+cb.20240101-00-p0.en+FX+999; SOCS={socs}",
            },
        )
        html = res.text
        final_url = str(getattr(res, "url", GOOGLE_FLIGHTS_URL))

        # Si Google renvoie malgre tout le mur GDPR, on valide le formulaire dynamiquement
        if is_consent_page(final_url, html):
            parser = ConsentFormParser()
            parser.feed(html)
            save_forms = [
                f for f in parser.forms
                if "consent.google." in f["action"] and f["inputs"]
            ]
            if save_forms:
                # On choisit le premier formulaire de validation/refus disponible
                form = save_forms[0]
                action_url = urljoin(final_url, form["action"])
                post_res = client.post(
                    action_url,
                    data=form["inputs"],
                    headers={
                        "Accept-Language": "en-US,en;q=0.9",
                        "Origin": "https://consent.google.com",
                        "Referer": final_url,
                    },
                )
                new_socs = extract_socs_from_response(post_res)
                if new_socs:
                    save_cached_socs(new_socs)

                self.bypassed_consent = True
                post_url = str(getattr(post_res, "url", ""))
                if "/travel/flights" in post_url and "AF_initDataCallback" in post_res.text:
                    res = post_res
                    html = post_res.text
                    final_url = post_url
                else:
                    res = client.get(
                        GOOGLE_FLIGHTS_URL,
                        params=params,
                        headers={"Accept-Language": "en-US,en;q=0.9"},
                    )
                    html = res.text
                    final_url = str(getattr(res, "url", GOOGLE_FLIGHTS_URL))

        self.last_url = final_url
        self.last_status = getattr(res, "status_code", None)
        self.last_title = extract_title(html)

        if is_consent_page(final_url, html):
            raise RuntimeError(
                f"Mur de consentement Google non contourne (HTTP {self.last_status}, url={final_url})."
            )
        if "/sorry/" in final_url.lower() or "unusual traffic" in html.lower():
            raise RuntimeError(
                "Google bloque temporairement l'IP du serveur Render (CAPTCHA / unusual traffic)."
            )

        return html


def build_google_flights_url(origin, destination, departure_date, return_date=None):
    if return_date:
        query = f"Flights to {destination} from {origin} on {departure_date} through {return_date}"
    else:
        query = f"Flights to {destination} from {origin} on {departure_date} one way"
    return f"https://www.google.com/travel/flights?q={quote(query)}"


def to_jsonable(obj):
    if obj is None or isinstance(obj, (bool, int, float, str)):
        return obj
    if isinstance(obj, (datetime.datetime, datetime.date, datetime.time)):
        return obj.isoformat()
    if isinstance(obj, enum.Enum):
        return obj.value
    if dataclasses.is_dataclass(obj) and not isinstance(obj, type):
        return {f.name: to_jsonable(getattr(obj, f.name)) for f in dataclasses.fields(obj)}
    if hasattr(obj, "model_dump") and callable(obj.model_dump):
        return to_jsonable(obj.model_dump())
    if isinstance(obj, dict):
        return {str(k): to_jsonable(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple, set)):
        return [to_jsonable(item) for item in obj]
    if hasattr(obj, "__dict__"):
        return {k: to_jsonable(v) for k, v in vars(obj).items() if not k.startswith("_")}
    return str(obj)


def parse_stops(flight_dict):
    raw_stops = flight_dict.get("stops")
    if isinstance(raw_stops, int):
        return raw_stops
    if raw_stops is not None:
        text = str(raw_stops).strip().lower()
        if "nonstop" in text or "direct" in text:
            return 0
        digits = "".join(ch for ch in text if ch.isdigit())
        if digits:
            return int(digits)
    segments = flight_dict.get("flights")
    if isinstance(segments, list) and len(segments) > 0:
        return max(0, len(segments) - 1)
    return None


def filter_kwargs(callable_obj, kwargs):
    try:
        sig = inspect.signature(callable_obj)
    except (TypeError, ValueError):
        return kwargs
    params = sig.parameters
    if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
        return kwargs
    return {k: v for k, v in kwargs.items() if k in params and v is not None}


def run_search(req):
    origin = req["origin"].upper()
    destination = req["destination"].upper()
    departure_date = req["departure_date"]
    return_date = req.get("return_date")
    adults = int(req.get("adults", 1))
    children = int(req.get("children", 0))
    infants_in_seat = int(req.get("infants_in_seat", 0))
    infants_on_lap = int(req.get("infants_on_lap", 0))
    seat = req.get("seat", "economy")
    max_stops = req.get("max_stops")
    currency = req.get("currency", "EUR")
    trip = "round-trip" if return_date else "one-way"

    passengers = fast_flights.Passengers(
        adults=adults,
        children=children,
        infants_in_seat=infants_in_seat,
        infants_on_lap=infants_on_lap,
    )

    fetcher = ConsentAwareFetchIntegration()

    if hasattr(fast_flights, "create_query") and hasattr(fast_flights, "FlightQuery"):
        FlightQuery = fast_flights.FlightQuery
        leg_common = {"max_stops": int(max_stops)} if max_stops is not None else {}

        legs = [
            FlightQuery(
                **filter_kwargs(
                    FlightQuery,
                    {
                        "date": departure_date,
                        "from_airport": origin,
                        "to_airport": destination,
                        **leg_common,
                    },
                )
            )
        ]
        if return_date:
            legs.append(
                FlightQuery(
                    **filter_kwargs(
                        FlightQuery,
                        {
                            "date": return_date,
                            "from_airport": destination,
                            "to_airport": origin,
                            **leg_common,
                        },
                    )
                )
            )

        query = fast_flights.create_query(
            **filter_kwargs(
                fast_flights.create_query,
                {
                    "flights": legs,
                    "trip": trip,
                    "seat": seat,
                    "passengers": passengers,
                    "currency": currency,
                },
            )
        )
        return fast_flights.get_flights(query, integration=fetcher), trip, fetcher

    FlightData = fast_flights.FlightData
    legs = [FlightData(date=departure_date, from_airport=origin, to_airport=destination)]
    if return_date:
        legs.append(FlightData(date=return_date, from_airport=destination, to_airport=origin))

    kwargs = filter_kwargs(
        fast_flights.get_flights,
        {
            "flight_data": legs,
            "trip": trip,
            "seat": seat,
            "passengers": passengers,
            "fetch_mode": "common",
        },
    )
    return fast_flights.get_flights(**kwargs), trip, fetcher


def main():
    raw_input = sys.stdin.read().strip()
    if not raw_input:
        print(json.dumps({"ok": False, "error": "Payload JSON vide"}))
        return

    req = json.loads(raw_input)
    origin = req["origin"].upper()
    destination = req["destination"].upper()
    departure_date = req["departure_date"]
    return_date = req.get("return_date")
    adults = int(req.get("adults", 1))
    children = int(req.get("children", 0))
    seat = req.get("seat", "economy")
    max_stops = req.get("max_stops")
    limit = int(req.get("limit", 15))
    search_url = build_google_flights_url(origin, destination, departure_date, return_date)

    try:
        result, trip, fetcher = run_search(req)
    except Exception as exc:
        print(
            json.dumps(
                {
                    "ok": False,
                    "error": f"{type(exc).__name__}: {exc}",
                    "search_url": search_url,
                },
                ensure_ascii=False,
            )
        )
        return

    if isinstance(result, list):
        raw_flights = result
        price_level = None
    else:
        raw_flights = getattr(result, "flights", None)
        if raw_flights is None:
            raw_flights = list(result) if hasattr(result, "__iter__") else []
        price_level = getattr(result, "current_price", None)

    flights = []
    for item in raw_flights or []:
        serialized = to_jsonable(item)
        if isinstance(serialized, dict) and max_stops is not None:
            stops_num = parse_stops(serialized)
            if stops_num is not None and stops_num > int(max_stops):
                continue
        flights.append(serialized)

    output = {
        "ok": True,
        "provider": "google_flights",
        "route": {
            "origin": origin,
            "destination": destination,
            "departure_date": departure_date,
            "return_date": return_date,
            "trip": trip,
            "seat": seat,
            "adults": adults,
            "children": children,
        },
        "price_level": to_jsonable(price_level),
        "search_url": search_url,
        "count": len(flights[:limit]),
        "flights": flights[:limit],
    }
    print(json.dumps(output, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False))