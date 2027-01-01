"""
build_gps_circuits.py

Rebuilds circuit geometry from the real qualifying laps saved by
extract_gps_laps.py and writes it into src/data/circuits/*.json and
public/data/circuits/*.json (plus both index.json files).

  python scripts/build_gps_circuits.py --raw gps_raw [--check] [circuit_id ...]

--check prints the quality figures without writing anything.

Method
  1. Pool the GPS points of every quick lap and fit one closed line by
     repeatedly smoothing the sideways offset of the points from it. The public
     feed snaps every car to a single reference line, so this recovers that
     reference line, NOT the line drivers take: in quick chicanes it is far too
     tight (Jeddah would need 12 g).
  2. Find the racing line: the minimum-curvature path that stays within
     USABLE_HALF_WIDTH_M of the reference line, scaled to the distance the cars
     measured. Curvature, elevation and DRS zones are read off that line every STEP_M.
  3. The fastest lap's channels are placed on the line to give the reference
     telemetry, and its official sector times give the sector split points.
  4. Corner segments are the curved stretches, numbered from the official
     corner list. They are for display; the solver uses `geometry`.

Pole times come from src/data/poleReferences.json, never from this data.
"""

import argparse
import json
import os
import re

import numpy as np
from scipy import sparse
from scipy.sparse.linalg import splu

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
OUT_DIRS = [os.path.join(ROOT, "src", "data", "circuits"), os.path.join(ROOT, "public", "data", "circuits")]
STEP_M = 4.0
LINE_BANDWIDTHS_M = (25.0, 18.0, 12.0, 9.0, 9.0, 9.0)
CURVATURE_SMOOTH_M = 5.0
ELEVATION_SMOOTH_M = 35.0
CORNER_CURVATURE = 1 / 500.0
MIN_SEGMENT_M = 12.0
USABLE_HALF_WIDTH_M = 4.0


def smooth_periodic(values, sigma_m, step):
    """Gaussian smoothing of a periodic, evenly spaced signal."""
    n = len(values)
    freq = np.fft.rfftfreq(n, d=step)
    return np.fft.irfft(np.fft.rfft(values) * np.exp(-2 * (np.pi * freq * sigma_m) ** 2), n)


def kernel_mean(s, values, weights, grid_n, step, sigma_m):
    """Periodic kernel regression of scattered values onto the grid."""
    idx = s / step
    i0 = np.floor(idx).astype(int)
    frac = idx - i0
    num, den = np.zeros(grid_n), np.zeros(grid_n)
    for i, w in ((i0, 1 - frac), (i0 + 1, frac)):
        np.add.at(num, i % grid_n, w * weights * values)
        np.add.at(den, i % grid_n, w * weights)
    return smooth_periodic(num, sigma_m, step) / np.maximum(smooth_periodic(den, sigma_m, step), 1e-3)


def resample_closed(xy, step):
    """Evenly spaced points along a closed polyline, first point kept."""
    closed = np.vstack([xy, xy[:1]])
    s = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(closed, axis=0).T))])
    n = max(50, int(round(s[-1] / step)))
    grid = np.arange(n) * s[-1] / n
    return np.column_stack([np.interp(grid, s, closed[:, k]) for k in (0, 1)]), s[-1]


def frame(line):
    d = np.roll(line, -1, axis=0) - np.roll(line, 1, axis=0)
    tangent = d / np.hypot(*d.T)[:, None]
    return tangent, np.column_stack([-tangent[:, 1], tangent[:, 0]])


def project(points, guess, line, step, window_m=120.0):
    """Distance along the line and sideways offset for each point, searching
    only near its guessed progress so crossovers and hairpins stay separate."""
    n, w = len(line), int(window_m / step)
    centre = np.round(guess * n).astype(int)
    candidates = (centre[:, None] + np.arange(-w, w + 1)[None]) % n
    d2 = ((line[candidates] - points[:, None]) ** 2).sum(axis=2)
    nearest = candidates[np.arange(len(points)), d2.argmin(axis=1)]
    tangent, normal = frame(line)
    rel = points - line[nearest]
    along = (rel * tangent[nearest]).sum(axis=1)
    return ((nearest * step + along) % (n * step)), (rel * normal[nearest]).sum(axis=1)


def car_distance(car):
    v = car[:, 1] / 3.6
    return np.concatenate([[0], np.cumsum(np.diff(car[:, 0]) * (v[1:] + v[:-1]) / 2)])


def fit_line(laps):
    """One closed line through the pooled GPS points of all laps."""
    pts, progress = [], []
    for lap in laps:
        dist = car_distance(lap["car"])
        d0, d1 = np.interp([0, lap["time"]], lap["car"][:, 0], dist)
        inside = (lap["pos"][:, 0] >= 0) & (lap["pos"][:, 0] < lap["time"])
        pts.append(lap["pos"][inside])
        progress.append((np.interp(pts[-1][:, 0], lap["car"][:, 0], dist) - d0) / (d1 - d0))
    pts, progress = np.vstack(pts), np.clip(np.concatenate(progress), 0, 0.99999)

    # coarse start: average position against progress
    n0 = 1200
    start = np.column_stack([kernel_mean(progress * n0, pts[:, k], np.ones(len(pts)), n0, 1.0, 4.0) for k in (1, 2)])
    line, length = resample_closed(start, STEP_M)
    for bandwidth in LINE_BANDWIDTHS_M:
        step = length / len(line)
        s, off = project(pts[:, 1:3], progress, line, step)
        centre = kernel_mean(s, off, np.ones(len(s)), len(line), step, 25.0)
        good = np.abs(off - np.interp(s, np.arange(len(line)) * step, centre)) < 12.0
        correction = kernel_mean(s[good], off[good], np.ones(good.sum()), len(line), step, bandwidth)
        line, length = resample_closed(line + frame(line)[1] * correction[:, None], STEP_M)

    # put s = 0 on the timing line: where cars are at t = 0 of each lap
    at_start = np.median([[np.interp(0, l["pos"][:, 0], l["pos"][:, k]) for k in (1, 2)] for l in laps], axis=0)
    line = np.roll(line, -int(np.hypot(*(line - at_start).T).argmin()), axis=0)
    step = length / len(line)
    return line, length, pts, project(pts[:, 1:3], progress, line, step)[0]


def curvature_of(line, step):
    x, y = (smooth_periodic(line[:, k], CURVATURE_SMOOTH_M, step) for k in (0, 1))
    d1 = lambda a: (np.roll(a, -1) - np.roll(a, 1)) / (2 * step)
    d2 = lambda a: (np.roll(a, -1) - 2 * a + np.roll(a, 1)) / step ** 2
    dx, dy = d1(x), d1(y)
    return (dx * d2(y) - dy * d2(x)) / np.maximum((dx ** 2 + dy ** 2) ** 1.5, 1e-9)


def bounded_least_squares(a, target, bound, start, rho=2e-5, iterations=400):
    """min |a x - target|^2 with |x| <= bound, by ADMM (one factorisation)."""
    solve = splu((a.T @ a + (rho + 1e-8) * sparse.identity(a.shape[1])).tocsc()).solve
    rhs, z, u = a.T @ target, np.clip(start, -bound, bound), np.zeros(len(start))
    for _ in range(iterations):
        x = solve(rhs + rho * (z - u))
        z = np.clip(x + u, -bound, bound)
        u += x - z
    return z


def racing_line(line, half_width):
    """Minimum-curvature path within +/- half_width of the reference line.
    Returns points matching `line` one to one."""
    if half_width <= 0:
        return line
    n = len(line)
    offset, normal = np.zeros(n), frame(line)[1]
    for _ in range(4):
        path = line + normal * offset[:, None]
        ahead, behind = np.roll(path, -1, axis=0), np.roll(path, 1, axis=0)
        h = np.hypot(*(ahead - behind).T) / 2
        second = (ahead - 2 * path + behind) / h[:, None] ** 2
        across = frame(path)[1]
        base = (second * across).sum(axis=1)
        # curvature is linear in the offset change for a fixed heading
        i = np.arange(n)
        dot = lambda j: (normal[j % n] * across).sum(axis=1) / h ** 2
        a = sparse.csr_matrix((np.concatenate([dot(i - 1), -2 * dot(i), dot(i + 1)]),
                               (np.tile(i, 3), np.concatenate([(i - 1) % n, i, (i + 1) % n]))), shape=(n, n))
        target = a @ offset - base
        solved = bounded_least_squares(a, target, half_width, offset)
        offset = 0.3 * offset + 0.7 * solved
    return line + normal * offset[:, None]


def place_on_line(lap, line, step):
    """Line distance of each car sample in a lap: integrated speed gives the
    shape, GPS fixes remove its slow drift."""
    length = len(line) * step
    car = lap["car"]
    dist = car_distance(car)
    d0, d1 = np.interp([0, lap["time"]], car[:, 0], dist)
    s_car = (dist - d0) / (d1 - d0) * length
    pos = lap["pos"][(lap["pos"][:, 0] > 0) & (lap["pos"][:, 0] < lap["time"])]
    guess = np.interp(pos[:, 0], car[:, 0], s_car)
    s_gps, _ = project(pos[:, 1:3], np.clip(guess / length, 0, 0.99999), line, step)
    drift = (s_gps - guess + length / 2) % length - length / 2
    weights = np.exp(-0.5 * ((car[:, 0][:, None] - pos[:, 0][None]) / 3.0) ** 2)
    return s_car + (weights * drift).sum(axis=1) / weights.sum(axis=1)


def runs(mask):
    """(start, end) index pairs of True stretches on a closed lap."""
    n = len(mask)
    if mask.all() or not mask.any():
        return [(0, n)] if mask.all() else []
    shift = int(np.argmin(mask))
    edges = np.diff(np.concatenate([[0], np.roll(mask, -shift).astype(int), [0]]))
    return [(int(a) + shift, int(b) + shift) for a, b in zip(np.where(edges == 1)[0], np.where(edges == -1)[0])]


def old_corner_names(segments):
    names = {}
    for seg in segments:
        m = re.match(r"^Turn (\d+)(?:\s*[-/&]\s*\d+)?\s+(.*)$", seg["name"])
        if seg["kind"] == "corner" and m:
            label = re.sub(r"\((entry|exit|apex|[^)]*)\)", "", m.group(2)).strip(" -·")
            generic = re.search(r"\b(left|right|entry|exit|braking|sweeper|sweepers|link|part)\b", label, re.I)
            if label and label[0].isupper() and not generic:
                names.setdefault(int(m.group(1)), label)
    return names


def build_segments(kappa, drs, step, corners, line, names):
    n = len(kappa)
    label = np.where(np.abs(kappa) < CORNER_CURVATURE, 0, np.sign(kappa)).astype(int)
    # drop stretches too short to be a real corner or straight
    for _ in range(3):
        for value in (0, 1, -1):
            for a, b in runs(label == value):
                if (b - a) * step < MIN_SEGMENT_M:
                    label[np.arange(a, b) % n] = label[(a - 1) % n]
    # cut at the timing line so the list runs from s = 0
    cuts = [0] + [i for i in range(1, n) if label[i] != label[i - 1]] + [n]
    numbers = {}
    for number, x, y in corners:
        i = int(np.hypot(line[:, 0] - x, line[:, 1] - y).argmin())
        best = min(((min(abs(i - j), n - abs(i - j)), k) for k in range(len(cuts) - 1)
                    if label[cuts[k]] for j in range(cuts[k], cuts[k + 1])), default=None)
        if best and best[0] * step < 80:
            numbers.setdefault(best[1], []).append(int(number))
    segments, previous = [], None
    for k in range(len(cuts) - 1):
        a, b = cuts[k], cuts[k + 1]
        kind = "corner" if label[a] else "straight"
        nums = sorted(set(numbers.get(k, [])))
        if nums:
            previous = nums[-1]
            name = "Turn " + (str(nums[0]) if len(nums) == 1 else f"{nums[0]}-{nums[-1]}")
            nickname = next((names[i] for i in nums if i in names), None)
            name += f" {nickname}" if nickname else ""
        elif k == 0 and kind == "straight":
            name = "Start/Finish straight"
        elif kind == "straight":
            name = f"Straight after Turn {previous}" if previous else "Opening straight"
        else:
            name = f"Curve after Turn {previous}" if previous else "Opening curve"
        segments.append({
            "kind": kind, "length": round((b - a) * step, 1), "name": name,
            "radius": round(float(1 / np.abs(kappa[a:b]).max()), 1) if kind == "corner" else 0,
            "direction": int(-label[a]),  # +1 right, -1 left
            "drs": bool(kind == "straight" and drs[a:b].mean() > 0.4)})
    return segments


def build(cid, raw_dir, pole, half_width=USABLE_HALF_WIDTH_M):
    raw = np.load(os.path.join(raw_dir, f"{cid}.npz"))
    laps = [{"time": float(raw[f"lap{i:02d}"][0]), "s1": float(raw[f"lap{i:02d}"][1]),
             "s2": float(raw[f"lap{i:02d}"][2]), "driver": str(raw[f"drv{i:02d}"]),
             "pos": raw[f"pos{i:02d}"], "car": raw[f"car{i:02d}"]} for i in range(int(raw["n"]))]
    # drop laps with feed dropouts: their integrated distance is off
    driven = np.array([np.diff(np.interp([0, l["time"]], l["car"][:, 0], car_distance(l["car"])))[0] for l in laps])
    laps = [l for l, d in zip(laps, driven) if abs(d / np.median(driven) - 1) < 0.02]
    driven_length = float(np.median(driven))
    line, length, pts, s_pts = fit_line(laps)
    ref_step = length / len(line)

    # racing line, evenly resampled; to_line converts reference distance to it
    path = racing_line(line, half_width)
    along = np.concatenate([[0], np.cumsum(np.hypot(*(np.roll(path, -1, axis=0) - path).T))])
    ref_grid = np.arange(len(line) + 1) * ref_step
    to_line = lambda s: np.interp(s, ref_grid, along)
    line_r, path_length = resample_closed(path, STEP_M)
    n = len(line_r)
    # the computed line cuts corners a little more than drivers do; scale it to
    # the distance the cars measured, which keeps speed, distance and time consistent
    scale = driven_length / path_length
    along *= scale
    length = driven_length
    step = length / n
    grid = np.arange(n) * step
    kappa = curvature_of(line_r, path_length / n) / scale
    z = kernel_mean(to_line(s_pts), pts[:, 3], np.ones(len(pts)), n, step, ELEVATION_SMOOTH_M)
    grade = (np.roll(z, -1) - np.roll(z, 1)) / (2 * step)

    votes = []
    for lap in laps:
        s = to_line(place_on_line(lap, line, ref_step))
        votes.append(np.interp(grid, s, (lap["car"][:, 5] >= 10).astype(float)))
    drs = np.median(votes, axis=0) > 0.5
    for a, b in runs(drs):
        if (b - a) * step < 100:
            drs[np.arange(a, b) % n] = False

    # the pole lap itself when present, otherwise the quickest lap
    best = next((l for l in laps if l["driver"] == pole["driver"] and abs(l["time"] - pole["time"]) < 0.002), laps[0])
    s = to_line(place_on_line(best, line, ref_step))
    line = line_r
    speed = np.interp(grid, s, best["car"][:, 1])
    nearest = np.clip(np.searchsorted(s, grid), 1, len(s) - 1)
    nearest -= (grid - s[nearest - 1]) < (s[nearest] - grid)
    channel = lambda k: np.interp(grid, s, best["car"][:, k])
    sectors = [float(np.interp(t, best["car"][:, 0], s) / length) for t in (best["s1"], best["s1"] + best["s2"])]

    smooth_speed = smooth_periodic(speed / 3.6, 8.0, step)
    lat_g = smooth_speed ** 2 * np.abs(kappa) / 9.81
    report = {
        "laps": len(laps), "length": length, "scale": scale, "lat_gmax": float(lat_g.max()),
        "trace_time": float((step / np.maximum(speed / 3.6, 5)).sum()), "lap_time": best["time"],
        "lat_g99": float(np.percentile(lat_g, 99)), "rmin": float(1 / np.abs(kappa).max()),
        "grade": float(np.abs(grade).max() * 100), "sectors": sectors,
        "drs_zones": len(runs(drs)), "driver": best["driver"], "rain": bool(raw["rain"]),
        "turn": float(abs(kappa.sum() * step / (2 * np.pi)))}
    ints = lambda a: [int(round(float(v))) for v in a]
    one = lambda a: [round(float(v), 1) for v in a]
    telemetry = {"distance": one(grid), "speed": one(speed), "throttle": one(np.clip(channel(2), 0, 100)),
                 "brake": ints(best["car"][nearest, 3]), "gear": ints(best["car"][nearest, 4]),
                 "drs": ints(drs), "x": one(line[:, 0]), "y": one(line[:, 1]),
                 "z": [round(float(v), 2) for v in z]}
    geometry = {"lengthM": round(float(length), 2), "stepM": float(step),
                "curvature": [round(float(v), 6) for v in np.abs(kappa)],
                "grade": [round(float(v), 5) for v in grade], "drs": ints(drs)}
    return report, telemetry, geometry, (kappa, drs, step, raw["corners"], line), raw


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("circuits", nargs="*")
    parser.add_argument("--raw", default="gps_raw")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    with open(os.path.join(ROOT, "src", "data", "poleReferences.json"), encoding="utf-8") as f:
        poles = json.load(f)["circuits"]
    with open(os.path.join(OUT_DIRS[0], "index.json"), encoding="utf-8") as f:
        index = json.load(f)
    for summary in index:
        cid = summary["id"]
        if (args.circuits and cid not in args.circuits) or not os.path.exists(os.path.join(args.raw, f"{cid}.npz")):
            continue
        rep, telemetry, geometry, seg_args, raw = build(cid, args.raw, poles[cid]["dry"])
        path = os.path.join(OUT_DIRS[0], f"{cid}.json")
        with open(path, encoding="utf-8") as f:
            circuit = json.load(f)
        pole = poles[cid]
        segments = build_segments(*seg_args, old_corner_names(circuit["segments"]))
        print(f"{cid:14s} laps {rep['laps']:2d} line {rep['length']:6.0f} (x{rep['scale']:.3f}) official {pole['officialLengthM']:5d} "
              f"trace {rep['trace_time']:6.2f}s lap {rep['lap_time']:.3f} {rep['driver']} "
              f"ref {pole['dry']['time']:.3f} latG99/max {rep['lat_g99']:.1f}/{rep['lat_gmax']:.1f} Rmin {rep['rmin']:4.0f} grade {rep['grade']:4.1f}% "
              f"turns {rep['turn']:.2f} DRS {rep['drs_zones']} sectors {rep['sectors'][0]:.2f}/{rep['sectors'][1]:.2f} "
              f"corners {sum(s['kind'] == 'corner' for s in segments)}/{len(raw['corners'])} rain {rep['rain']}")
        if args.check:
            continue
        circuit.update({
            "lapLengthM": pole["officialLengthM"], "drsZoneCount": rep["drs_zones"],
            "poleDriver": pole["dry"]["driver"], "poleLapTime": pole["dry"]["time"], "poleYear": pole["dry"]["year"],
            "pole2026": pole["y2026"], "topSpeedKmh": max(telemetry["speed"]),
            "sectorFractions": [round(v, 4) for v in rep["sectors"]],
            "airTempC": round(float(raw["weather"][0]), 1), "trackTempC": round(float(raw["weather"][1]), 1),
            "telemetryLap": {"year": int(raw["year"]), "driver": rep["driver"], "time": round(rep["lap_time"], 3)},
            "segments": segments, "geometry": geometry, "telemetry": telemetry})
        for key in summary:
            summary[key] = circuit[key]
        for out in OUT_DIRS:
            with open(os.path.join(out, f"{cid}.json"), "w", encoding="utf-8", newline="\n") as f:
                json.dump(circuit, f, ensure_ascii=False, separators=(",", ":"))
    if not args.check:
        for out in OUT_DIRS:
            with open(os.path.join(out, "index.json"), "w", encoding="utf-8", newline="\n") as f:
                json.dump(index, f, indent=2, ensure_ascii=False)
