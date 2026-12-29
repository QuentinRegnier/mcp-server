import inspect
import json
import sys
from urllib.parse import quote

from fast_flights import FlightData, Passengers, get_flights


def build_google_flights_url(origin, destination, departure_date, return_date=None):
    if return_date:
        query = f"Flights to {destination} from {origin} on {departure_date} through {return_date}"
    else:
        query = f"Flights to {destination} from {origin} on {departure_date} one way"
    return f"https://www.google.com/travel/flights?q={quote(query)}"


def parse_stops(raw_stops):
    if isinstance(raw_stops, int):
        return raw_stops
    if raw_stops is None:
        return None
    text = str(raw_stops).strip().lower()
    if "nonstop" in text or "direct" in text:
        return 0
    digits = "".join(ch for ch in text if ch.isdigit())
    return int(digits) if digits else None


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
    infants_in_seat = int(req.get("infants_in_seat", 0))
    infants_on_lap = int(req.get("infants_on_lap", 0))
    seat = req.get("seat", "economy")
    max_stops = req.get("max_stops")
    limit = int(req.get("limit", 15))

    flight_data = [
        FlightData(
            date=departure_date,
            from_airport=origin,
            to_airport=destination,
        )
    ]
    trip = "one-way"

    if return_date:
        flight_data.append(
            FlightData(
                date=return_date,
                from_airport=destination,
                to_airport=origin,
            )
        )
        trip = "round-trip"

    passengers = Passengers(
        adults=adults,
        children=children,
        infants_in_seat=infants_in_seat,
        infants_on_lap=infants_on_lap,
    )

    kwargs = {
        "flight_data": flight_data,
        "trip": trip,
        "seat": seat,
        "passengers": passengers,
    }

    sig = inspect.signature(get_flights)
    if "fetch_mode" in sig.parameters:
        kwargs["fetch_mode"] = "common"

    result = get_flights(**kwargs)

    flights = []
    for f in getattr(result, "flights", []) or []:
        stops_num = parse_stops(getattr(f, "stops", None))
        if max_stops is not None and stops_num is not None and stops_num > int(max_stops):
            continue

        flights.append(
            {
                "is_best": bool(getattr(f, "is_best", False)),
                "airline": getattr(f, "name", None),
                "departure": getattr(f, "departure", None),
                "arrival": getattr(f, "arrival", None),
                "arrival_time_ahead": getattr(f, "arrival_time_ahead", None),
                "duration": getattr(f, "duration", None),
                "stops": getattr(f, "stops", None),
                "delay": getattr(f, "delay", None),
                "price": getattr(f, "price", None),
            }
        )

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
        "price_level": getattr(result, "current_price", None),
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
