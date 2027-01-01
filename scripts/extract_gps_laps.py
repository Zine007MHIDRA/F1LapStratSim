"""
extract_gps_laps.py

Downloads real qualifying laps (GPS position + car channels) from the public
OpenF1 API and stores them as one .npz per circuit. These files are the input
of build_gps_circuits.py. Needs numpy and certifi.

  python scripts/extract_gps_laps.py --out gps_raw [circuit_id ...]

Requests are spaced to respect OpenF1's free limit of 30 per minute, so all 24
circuits take roughly ten minutes. Circuits already in --out are skipped.

All sessions are 2025 qualifying except two that use 2024 (same layouts):
Las Vegas, whose 2025 session was wet, and Baku, whose 2025 lap times are
missing from OpenF1.
"""

import argparse
import json
import os
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

import certifi
import numpy as np

TLS = ssl.create_default_context(cafile=certifi.where())
API = "https://api.openf1.org/v1/"
CORNERS_API = "https://api.multiviewer.app/api/v1/circuits/{key}/{year}"
REQUEST_SPACING_S = 2.1
N_DRIVERS = 6
QUICK_LAP_RATIO = 1.03

# circuit id -> (year, OpenF1 circuit_short_name)
SESSIONS = {
    "bahrain": (2025, "Sakhir"), "jeddah": (2025, "Jeddah"),
    "albert_park": (2025, "Melbourne"), "suzuka": (2025, "Suzuka"),
    "shanghai": (2025, "Shanghai"), "miami": (2025, "Miami"),
    "imola": (2025, "Imola"), "monaco": (2025, "Monte Carlo"),
    "montreal": (2025, "Montreal"), "barcelona": (2025, "Catalunya"),
    "red_bull_ring": (2025, "Spielberg"), "silverstone": (2025, "Silverstone"),
    "hungaroring": (2025, "Hungaroring"), "spa": (2025, "Spa-Francorchamps"),
    "zandvoort": (2025, "Zandvoort"), "monza": (2025, "Monza"),
    "baku": (2024, "Baku"), "singapore": (2025, "Singapore"),
    "cota": (2025, "Austin"), "mexico_city": (2025, "Mexico City"),
    "interlagos": (2025, "Interlagos"), "las_vegas": (2024, "Las Vegas"),
    "lusail": (2025, "Lusail"), "yas_marina": (2025, "Yas Marina Circuit"),
}

_last_request = 0.0


def fetch(url):
    request = urllib.request.Request(url, headers={"User-Agent": "lap-sim-track-builder"})
    with urllib.request.urlopen(request, timeout=60, context=TLS) as response:
        return json.load(response)


def openf1(endpoint, **params):
    global _last_request
    for attempt in range(5):
        time.sleep(max(0.0, _last_request + REQUEST_SPACING_S - time.time()))
        _last_request = time.time()
        try:
            return fetch(API + endpoint + "?" + urllib.parse.urlencode(params))
        except urllib.error.HTTPError as exc:
            if exc.code not in (429, 500, 502, 503, 504):
                raise
            time.sleep(15 * (attempt + 1))
    raise RuntimeError(f"OpenF1 kept refusing {endpoint} {params}")


def stamp(text):
    return datetime.fromisoformat(text).timestamp()


def extract(circuit_id, out_path, sessions_by_year):
    year, short_name = SESSIONS[circuit_id]
    if year not in sessions_by_year:
        sessions_by_year[year] = openf1("sessions", session_name="Qualifying", year=year)
    session = next(s for s in sessions_by_year[year] if s["circuit_short_name"] == short_name)
    key = session["session_key"]

    laps = [l for l in openf1("laps", session_key=key)
            if l["lap_duration"] and l["date_start"] and not l["is_pit_out_lap"]]
    laps.sort(key=lambda l: l["lap_duration"])
    codes = {d["driver_number"]: d["name_acronym"] for d in openf1("drivers", session_key=key)}
    weather = openf1("weather", session_key=key)

    drivers = list(dict.fromkeys(l["driver_number"] for l in laps))[:N_DRIVERS]
    limit = laps[0]["lap_duration"] * QUICK_LAP_RATIO
    data, kept = {"year": year, "session_key": key}, []
    for driver in drivers:
        loc = openf1("location", session_key=key, driver_number=driver)
        car = openf1("car_data", session_key=key, driver_number=driver)
        pos = np.array([[stamp(p["date"]), p["x"] / 10, p["y"] / 10, p["z"] / 10] for p in loc])
        chan = np.array([[stamp(c["date"]), c["speed"], c["throttle"], c["brake"], c["n_gear"],
                          c["drs"] or 0] for c in car], dtype=float)
        for lap in laps:
            if lap["driver_number"] != driver or lap["lap_duration"] > limit:
                continue
            t0, duration = stamp(lap["date_start"]), lap["lap_duration"]
            # one second of margin each side so the loop can be closed cleanly
            p = pos[(pos[:, 0] > t0 - 1) & (pos[:, 0] < t0 + duration + 1)].copy()
            c = chan[(chan[:, 0] > t0 - 1) & (chan[:, 0] < t0 + duration + 1)].copy()
            if len(p) < 2.5 * duration or len(c) < 2.5 * duration:
                continue
            p[:, 0] -= t0
            c[:, 0] -= t0
            kept.append((duration, lap["duration_sector_1"] or np.nan, lap["duration_sector_2"] or np.nan,
                         codes.get(driver, str(driver)), p, c))

    kept.sort(key=lambda k: k[0])
    for i, (duration, s1, s2, code, p, c) in enumerate(kept):
        data[f"lap{i:02d}"] = np.array([duration, s1, s2], dtype=float)
        data[f"drv{i:02d}"], data[f"pos{i:02d}"], data[f"car{i:02d}"] = code, p, c
    data["n"] = len(kept)
    data["weather"] = np.array([np.mean([w[k] for w in weather])
                                for k in ("air_temperature", "track_temperature", "pressure")])
    data["rain"] = any(w["rainfall"] for w in weather)
    corners = fetch(CORNERS_API.format(key=session["circuit_key"], year=year))["corners"]
    data["corners"] = np.array([[c["number"], c["trackPosition"]["x"] / 10, c["trackPosition"]["y"] / 10]
                                for c in corners], dtype=float)
    np.savez_compressed(out_path, **data)
    print(f"{circuit_id:14s} {year} laps {len(kept):2d} fastest {kept[0][3]} {kept[0][0]:.3f} "
          f"air/track/hPa {np.round(data['weather'], 1)} rain {data['rain']} corners {len(corners)}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("circuits", nargs="*")
    parser.add_argument("--out", default="gps_raw")
    args = parser.parse_args()
    os.makedirs(args.out, exist_ok=True)
    sessions = {}
    for cid in args.circuits or SESSIONS:
        path = os.path.join(args.out, f"{cid}.npz")
        if os.path.exists(path):
            continue
        try:
            extract(cid, path, sessions)
        except Exception as exc:
            print("FAILED", cid, repr(exc), flush=True)
