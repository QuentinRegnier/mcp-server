import dataclasses
import datetime
import enum
import inspect
import json
import sys
from urllib.parse import quote

import fast_flights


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

    # API fast-flights v3 (FlightQuery + create_query)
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
        return fast_flights.get_flights(query), trip

    # Fallback API fast-flights v2 (FlightData)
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
    return fast_flights.get_flights(**kwargs), trip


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

    result, trip = run_search(req)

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
        "search_url": build_google_flights_url(origin, destination, departure_date, return_date),
        "count": len(flights[:limit]),
        "flights": flights[:limit],
    }
    print(json.dumps(output, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False))
