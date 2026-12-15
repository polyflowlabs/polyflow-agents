"""Weather from Open-Meteo: no key, and a fifth of a second.

Without it a model answers by searching the web and reading a page, which took
3 to 37 seconds, or does not look at all and invents the numbers.
"""

from __future__ import annotations

import json
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple

GEOCODE = "https://geocoding-api.open-meteo.com/v1/search"
FORECAST = "https://api.open-meteo.com/v1/forecast"
TIMEOUT_S = 6.0
KEEP_S = 10 * 60.0
DAYS = 7
HOURS = 24

SCHEMA: Dict[str, Any] = {
    "name": "weather",
    "description": (
        "The weather for a place: now, the next 24 hours, and 7 days. Use this for every weather "
        "question, instead of searching the web. One call has everything."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "place": {
                "type": "string",
                "description": 'City, with its state or country: "Portland, OR" or "Lyon, France". '
                "When the user names no place, use where they live.",
            },
            "units": {"type": "string", "enum": ["fahrenheit", "celsius"], "description": "Default fahrenheit."},
        },
        "required": ["place"],
    },
}

# WMO weather codes, as words and as the six conditions the watch can draw.
CODES = {
    0: ("clear", "clear"), 1: ("mostly clear", "clear"), 2: ("partly cloudy", "cloudy"), 3: ("overcast", "cloudy"),
    45: ("fog", "fog"), 48: ("freezing fog", "fog"),
    51: ("light drizzle", "rain"), 53: ("drizzle", "rain"), 55: ("heavy drizzle", "rain"),
    56: ("freezing drizzle", "rain"), 57: ("heavy freezing drizzle", "rain"),
    61: ("light rain", "rain"), 63: ("rain", "rain"), 65: ("heavy rain", "rain"),
    66: ("freezing rain", "rain"), 67: ("heavy freezing rain", "rain"),
    71: ("light snow", "snow"), 73: ("snow", "snow"), 75: ("heavy snow", "snow"), 77: ("snow grains", "snow"),
    80: ("light showers", "rain"), 81: ("showers", "rain"), 82: ("heavy showers", "rain"),
    85: ("snow showers", "snow"), 86: ("heavy snow showers", "snow"),
    95: ("thunderstorm", "storm"), 96: ("thunderstorm with hail", "storm"), 99: ("thunderstorm with heavy hail", "storm"),
}

STATES = dict(
    pair.split(":")
    for pair in (
        "al:alabama|ak:alaska|az:arizona|ar:arkansas|ca:california|co:colorado|ct:connecticut|de:delaware|"
        "dc:district of columbia|fl:florida|ga:georgia|hi:hawaii|id:idaho|il:illinois|in:indiana|ia:iowa|ks:kansas|"
        "ky:kentucky|la:louisiana|me:maine|md:maryland|ma:massachusetts|mi:michigan|mn:minnesota|ms:mississippi|"
        "mo:missouri|mt:montana|ne:nebraska|nv:nevada|nh:new hampshire|nj:new jersey|nm:new mexico|ny:new york|"
        "nc:north carolina|nd:north dakota|oh:ohio|ok:oklahoma|or:oregon|pa:pennsylvania|ri:rhode island|"
        "sc:south carolina|sd:south dakota|tn:tennessee|tx:texas|ut:utah|vt:vermont|va:virginia|wa:washington|"
        "wv:west virginia|wi:wisconsin|wy:wyoming"
    ).split("|")
)
COUNTRIES = {"usa": "us", "u.s.": "us", "u.s.a.": "us", "uk": "gb", "england": "gb", "scotland": "gb", "wales": "gb"}

_kept: Dict[Tuple[str, str], Tuple[float, str]] = {}
_lock = threading.Lock()


def _fetch(url: str, params: Dict[str, Any]) -> Dict[str, Any]:
    import httpx

    reply = httpx.get(url, params=params, timeout=TIMEOUT_S)
    reply.raise_for_status()

    return reply.json()


def _matches(found: Dict[str, Any], wanted: str) -> bool:
    """Whether a geocoded place is in the state or country that was named."""
    wanted = wanted.strip().lower()
    code = str(found.get("country_code") or "").lower()
    region = str(found.get("admin1") or "").lower()

    # "GA" is the state before it is Gabon, and "CA" California before Canada.
    if wanted in STATES:
        return (code == "us" and region == STATES[wanted]) or code == wanted

    return wanted in (region, code, str(found.get("country") or "").lower()) or COUNTRIES.get(wanted) == code


def _find(place: str, fetch: Callable[..., Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    name, *regions = [part.strip() for part in place.split(",") if part.strip()]
    results: List[Dict[str, Any]] = fetch(GEOCODE, {"name": name, "count": 20}).get("results") or []

    for found in results:
        if all(_matches(found, region) for region in regions):
            return found

    return None


def _words(code: Any) -> Tuple[str, str]:
    return CODES.get(int(code) if code is not None else -1, ("unknown", "cloudy"))


def _report(found: Dict[str, Any], data: Dict[str, Any], units: str) -> Dict[str, Any]:
    now, hourly, daily = data["current"], data["hourly"], data["daily"]

    def degrees(value: Any) -> str:
        return "?" if value is None else f"{round(value)}°"

    def day(i: int) -> Dict[str, Any]:
        return {
            "date": daily["time"][i],
            "high": degrees(daily["temperature_2m_max"][i]),
            "low": degrees(daily["temperature_2m_min"][i]),
            "sky": _words(daily["weather_code"][i])[0],
            "rain_chance": f"{daily['precipitation_probability_max'][i] or 0}%",
        }

    start = next((i for i, at in enumerate(hourly["time"]) if at >= now["time"]), 0)
    sky, condition = _words(now["weather_code"])

    return {
        "place": ", ".join(str(found[k]) for k in ("name", "admin1", "country") if found.get(k)),
        "units": units,
        "local_time": now["time"],
        "now": {
            "temp": degrees(now["temperature_2m"]),
            "feels_like": degrees(now["apparent_temperature"]),
            "sky": sky,
            "condition": condition,
            "wind": f"{round(now['wind_speed_10m'])} {'mph' if units == 'fahrenheit' else 'km/h'}",
        },
        "today": day(0),
        "next_hours": [
            f"{hourly['time'][i][11:]} {degrees(hourly['temperature_2m'][i])} "
            f"{_words(hourly['weather_code'][i])[0]}, rain {hourly['precipitation_probability'][i] or 0}%"
            for i in range(start, min(start + HOURS, len(hourly["time"])), 2)
        ],
        "next_days": [day(i) for i in range(1, len(daily["time"]))],
    }


def weather(args: Dict[str, Any], fetch: Callable[..., Dict[str, Any]] = _fetch, **_context: Any) -> str:
    """The tool. Always answers in JSON; a failure says not to guess."""
    place = str(args.get("place") or "").strip()
    units = "celsius" if str(args.get("units") or "").lower().startswith("c") else "fahrenheit"

    if not place.strip(" ,"):
        return json.dumps({"error": "Which place? Give a city."})

    key = (place.lower(), units)

    with _lock:
        kept = _kept.get(key)
        if kept and time.monotonic() - kept[0] < KEEP_S:
            return kept[1]

    try:
        found = _find(place, fetch)
        if not found:
            return json.dumps({"error": f"No place called {place!r}. Try the nearest city, with its state or country."})

        data = fetch(FORECAST, {
            "latitude": found["latitude"],
            "longitude": found["longitude"],
            "current": "temperature_2m,apparent_temperature,weather_code,wind_speed_10m",
            "hourly": "temperature_2m,weather_code,precipitation_probability",
            "daily": "temperature_2m_max,temperature_2m_min,weather_code,precipitation_probability_max",
            "temperature_unit": units,
            "wind_speed_unit": "mph" if units == "fahrenheit" else "kmh",
            "timezone": "auto",
            "forecast_days": DAYS,
        })
        answer = json.dumps(_report(found, data, units), ensure_ascii=False)
    except Exception as exc:
        return json.dumps({"error": f"The weather service did not answer ({type(exc).__name__}). Say so; do not guess."})

    with _lock:
        _kept.clear() if len(_kept) > 50 else None
        _kept[key] = (time.monotonic(), answer)

    return answer
