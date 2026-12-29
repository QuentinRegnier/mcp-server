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
    proxy = (
        os.environ.get("OUTBOUND_PROXY_URL")
        or os.environ.get("HTTPS_PROXY")
        or os.environ.get("HTTP_PROXY")
        or None
    )
    if proxy:
        proxy = proxy.strip() or None
    for profile in ("chrome_145", "chrome_133", "chrome_131", "chrome_128", None):
        try:
            kwargs = {"cookie_store": True, "follow_redirects": True}
            if proxy:
                kwargs["proxy"] = proxy
            if profile:
                return PrimpClient(
                    impersonate=profile,
                    impersonate_os="macos",
                    referer=True,
                    **kwargs,
                )
            return PrimpClient(**kwargs)
        except Exception:
            continue
    return PrimpClient(cookie_store=True)


def is_consent_page(url, html):
    url_l = str(url or "").lower()
    if "consent.google." in url_l:
        return True
    return "consent.google.com/save" in html or 'action="https://consent.google.' in html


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
        self.last_html = ""
        self.bypassed_consent = False

    def fetch_html(self, q):
        params = q.params() if hasattr(q, "params") else {"q": str(q)}
        params = dict(params)
        if not params.get("hl"):
            params["hl"] = "en"
        params.setdefault("gl", "fr")
        params.setdefault("tfu", "EgQIABABIgA")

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

        if is_consent_page(final_url, html):
            parser = ConsentFormParser()
            parser.feed(html)
            save_forms = [
                f for f in parser.forms
                if "consent.google." in f["action"] and f["inputs"]
            ]
            if save_forms:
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
                if "/travel/flights" in post_url and 'class="ds:1"' in post_res.text:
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
        self.last_html = html

        if is_consent_page(final_url, html):
            raise RuntimeError(
                f"Mur de consentement Google non contourne (HTTP {self.last_status}, url={final_url})."
            )
        if (
            "/sorry/" in final_url.lower()
            or "unusual traffic" in html.lower()
            or (self.last_title or "").strip().lower() == "verifying..."
        ):
            raise RuntimeError(
                "Google bloque temporairement l'IP du serveur (CAPTCHA / verification anti-bot)."
            )

        return html


def safe_get(obj, *indices, default=None):
    cur = obj
    for idx in indices:
        if isinstance(cur, (list, tuple)):
            if isinstance(idx, int) and -len(cur) <= idx < len(cur):
                cur = cur[idx]
            else:
                return default
        elif isinstance(cur, dict) and idx in cur:
            cur = cur[idx]
        else:
            return default
        if cur is None:
            return default
    return cur


def fmt_date(arr):
    if isinstance(arr, list) and len(arr) >= 3 and all(isinstance(x, int) for x in arr[:3]):
        return f"{arr[0]:04d}-{arr[1]:02d}-{arr[2]:02d}"
    return None


def fmt_time(arr):
    if isinstance(arr, list) and len(arr) >= 1 and any(isinstance(x, int) for x in arr[:2]):
        h = arr[0] if isinstance(arr[0], int) else 0
        m = arr[1] if len(arr) >= 2 and isinstance(arr[1], int) else 0
        return f"{h:02d}:{m:02d}"
    return None


def fmt_duration(minutes):
    if not isinstance(minutes, int) or minutes <= 0:
        return None
    h, m = divmod(minutes, 60)
    return f"{h}h {m:02d}m" if h else f"{m}m"


def decode_first_json_list(text):
    decoder = json.JSONDecoder()
    # 1. Cible prioritaire : data:[...] ou =[...]
    for pat in (r"data\s*:\s*\[", r"=\s*\["):
        match = re.search(pat, text)
        if match:
            idx = text.find("[", match.start())
            if idx != -1:
                try:
                    payload, _ = decoder.raw_decode(text, idx)
                    if isinstance(payload, list):
                        return payload if len(payload) >= 3 else None
                except json.JSONDecodeError:
                    pass

    # 2. Repli : premier tableau JSON valide de taille >= 3
    idx = text.find("[")
    while idx != -1:
        try:
            payload, _ = decoder.raw_decode(text, idx)
            if isinstance(payload, list) and len(payload) >= 3:
                return payload
        except json.JSONDecodeError:
            pass
        idx = text.find("[", idx + 1)
    return None


def is_ds1_error_block(text):
    return "errorHasStatus: true" in text or "travel.frontend.flights.ErrorResponse" in text


def extract_ds1_payload(html):
    # Format principal Google Flights : <script class="ds:1">var data = [...];</script>
    tag_match = re.search(
        r"<script\b[^>]*\bclass=['\"][^'\"]*\bds:1\b[^'\"]*['\"][^>]*>(.*?)</script>",
        html,
        re.IGNORECASE | re.DOTALL,
    )
    if tag_match:
        script_body = tag_match.group(1)
        if is_ds1_error_block(script_body):
            return None, "ds1_error_response"
        payload = decode_first_json_list(script_body)
        if payload is not None:
            return payload, "script_class_ds1"

    # Format secondaire : AF_initDataCallback({key: 'ds:1', ..., data: [...]})
    cb_match = re.search(
        r"AF_initDataCallback\(\{\s*key:\s*['\"]ds:1['\"].*?data\s*:",
        html,
        re.DOTALL,
    )
    if cb_match:
        snippet = html[cb_match.end():cb_match.end() + 2_000_000]
        end_script = snippet.find("</script>")
        if end_script != -1:
            snippet = snippet[:end_script]
        if is_ds1_error_block(snippet):
            return None, "ds1_error_response"
        payload = decode_first_json_list(snippet)
        if payload is not None:
            return payload, "af_init_callback_ds1"

    return None, "no_ds1_found"


def extract_price(entry):
    price_block = safe_get(entry, 1)
    if not isinstance(price_block, list):
        return None
    inner = safe_get(price_block, 0)
    if isinstance(inner, list):
        for candidate in (safe_get(inner, 1), safe_get(inner, -1), safe_get(inner, 0)):
            if isinstance(candidate, (int, float)) and candidate > 0:
                return candidate
    if isinstance(inner, (int, float)) and inner > 0:
        return inner
    return None


def parse_single_itinerary(entry, is_best, currency):
    flight_info = safe_get(entry, 0)
    if not isinstance(flight_info, list):
        return None

    airline_code = safe_get(flight_info, 0)
    airline_names = safe_get(flight_info, 1)
    if isinstance(airline_names, list) and airline_names:
        airlines = [x for x in airline_names if isinstance(x, str) and x.strip()]
    elif isinstance(airline_code, str) and airline_code.strip():
        airlines = [airline_code.strip()]
    else:
        airlines = []

    raw_legs = safe_get(flight_info, 2, default=[])
    legs = []
    if isinstance(raw_legs, list):
        for seg in raw_legs:
            if not isinstance(seg, list):
                continue
            carrier_code = safe_get(seg, 22, 0)
            flight_num = safe_get(seg, 22, 1)
            carrier_name = safe_get(seg, 22, 3)
            legs.append(
                {
                    "departure_airport": safe_get(seg, 3),
                    "departure_airport_name": safe_get(seg, 4),
                    "arrival_airport": safe_get(seg, 6),
                    "arrival_airport_name": safe_get(seg, 5),
                    "departure_date": fmt_date(safe_get(seg, 20)),
                    "departure_time": fmt_time(safe_get(seg, 8)),
                    "arrival_date": fmt_date(safe_get(seg, 21)),
                    "arrival_time": fmt_time(safe_get(seg, 10)),
                    "duration_minutes": safe_get(seg, 11),
                    "airline": carrier_name or carrier_code,
                    "flight_number": f"{carrier_code} {flight_num}".strip() if (carrier_code or flight_num) else None,
                    "aircraft": safe_get(seg, 17),
                }
            )

    dep_date = fmt_date(safe_get(flight_info, 4)) or (legs[0]["departure_date"] if legs else None)
    dep_time = fmt_time(safe_get(flight_info, 5)) or (legs[0]["departure_time"] if legs else None)
    arr_date = fmt_date(safe_get(flight_info, 7)) or (legs[-1]["arrival_date"] if legs else None)
    arr_time = fmt_time(safe_get(flight_info, 8)) or (legs[-1]["arrival_time"] if legs else None)
    duration_min = safe_get(flight_info, 9)
    if not isinstance(duration_min, int) and legs:
        mins = [l["duration_minutes"] for l in legs if isinstance(l.get("duration_minutes"), int)]
        duration_min = sum(mins) if mins else None

    price_val = extract_price(entry)
    stops = max(0, len(legs) - 1) if legs else None
    if not airlines and legs:
        airlines = list(dict.fromkeys(l["airline"] for l in legs if l.get("airline")))

    if not airlines and not legs and price_val is None:
        return None

    return {
        "is_best": is_best,
        "airline": ", ".join(airlines) if airlines else "Compagnie inconnue",
        "airlines": airlines,
        "departure": f"{dep_date} {dep_time}".strip() if (dep_date or dep_time) else None,
        "arrival": f"{arr_date} {arr_time}".strip() if (arr_date or arr_time) else None,
        "departure_time": dep_time,
        "arrival_time": arr_time,
        "duration_minutes": duration_min,
        "duration": fmt_duration(duration_min),
        "stops": stops,
        "price": price_val,
        "currency": currency,
        "price_formatted": f"{int(price_val)} {currency}" if isinstance(price_val, (int, float)) else None,
        "legs": legs,
    }


def tolerant_parse_html(html, currency):
    payload, source_tag = extract_ds1_payload(html)
    if not isinstance(payload, list):
        return [], source_tag

    flights = []
    buckets = [
        (safe_get(payload, 2, 0, default=[]), True),
        (safe_get(payload, 3, 0, default=[]), False),
    ]

    for bucket, is_best in buckets:
        if not isinstance(bucket, list):
            continue
        for entry in bucket:
            try:
                parsed = parse_single_itinerary(entry, is_best, currency)
                if parsed:
                    flights.append(parsed)
            except Exception:
                continue

    flights.sort(key=lambda f: (f["price"] is None, f["price"] if f["price"] is not None else 10**9))
    return flights, source_tag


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
    segments = flight_dict.get("legs") or flight_dict.get("flights")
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
        legs = [
            FlightQuery(
                **filter_kwargs(
                    FlightQuery,
                    {"date": departure_date, "from_airport": origin, "to_airport": destination},
                )
            )
        ]
        if return_date:
            legs.append(
                FlightQuery(
                    **filter_kwargs(
                        FlightQuery,
                        {"date": return_date, "from_airport": destination, "to_airport": origin},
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
                    "language": "en",
                },
            )
        )

        # Build canonical tfs deep-link so the CTA opens the exact pre-filled search
        tfs_str = query.to_str() if hasattr(query, "to_str") else None
        tfs_url = (
            f"https://www.google.com/travel/flights?tfs={quote(tfs_str, safe='')}"
            f"&tfu=EgQIABABIgA&hl=fr&curr={quote(currency, safe='')}&gl=fr"
            if tfs_str
            else None
        )

        html = fetcher.fetch_html(query)
        tolerant_flights, source_tag = tolerant_parse_html(html, currency)
        if tolerant_flights:
            return tolerant_flights, trip, f"tolerant:{source_tag}", None, tfs_url

        debug_info = {
            "source_tag": source_tag,
            "http_status": fetcher.last_status,
            "title": fetcher.last_title,
            "html_len": len(html),
            "has_ds1_literal": "ds:1" in html,
            "bypassed_consent": fetcher.bypassed_consent,
            "note": (
                "Google Flights sert une page d'accueil generique ou bloque le SSR depuis "
                "certaines IP cloud/datacenter sans proxy residentiel. Utilise search_url "
                "pour ouvrir la recherche pre-remplie ou skyscanner_search_flights."
            ),
        }
        return [], trip, f"empty:{source_tag}", debug_info, tfs_url

    # Fallback v2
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
    return fast_flights.get_flights(**kwargs), trip, "v2_native", None, None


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
        result, trip, parser_used, debug_info, tfs_url = run_search(req)
        if tfs_url:
            search_url = tfs_url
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
        "parser": parser_used,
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
        **({"debug": debug_info} if debug_info else {}),
    }
    print(json.dumps(output, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False))