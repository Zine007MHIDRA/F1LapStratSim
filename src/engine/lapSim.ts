/**
 * lapSim.ts
 * Quasi-Static Point-Mass Forward-Backward Speed Profile Solver with ERS Energy Tracking.
 * Complete client-side implementation of validated lap_sim.py.
 */

import { CarParams, CircuitData, CircuitGeometry, LapSimulationResult, Segment } from './types';
import {
  G,
  maxCornerSpeed,
  maxTractionAccel,
  maxBrakeDecel,
  downforceForce,
  driveAccel,
  engineAccel,
  flatEquivalentRadius,
  mgukPowerLimitW,
  resistanceAccel,
} from './carModel';
import { segmentBanking } from './banking';
import { computeTrackElevation } from './trackElevation';

const DRS_MIN_STRAIGHT_M = 150.0;
const DRS_SPEED_THRESHOLD_KMH = 200.0;
const N_SWEEPS = 3;
const ERS_ITERS = 3;
const ERS_ITERS_RACE = 12;
const SOC_TOLERANCE_J = 20_000;

export interface DiscretizedTrack {
  s: number[];
  radius: number[];
  segIdx: number[];
  dsArr: number[];
  lapLengthM: number;
}

/**
 * Discretizes circuit segments into equidistant spatial points along the lap.
 */
export function buildDistanceAxis(segments: Segment[], step: number = 3.0): DiscretizedTrack {
  const s: number[] = [];
  const radius: number[] = [];
  const segIdx: number[] = [];

  let cumDist = 0.0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const nPoints = Math.max(1, Math.round(seg.length / step));
    const delta = seg.length / nPoints;

    for (let k = 0; k < nPoints; k++) {
      s.push(cumDist);
      radius.push(seg.kind === 'corner' ? seg.radius : Infinity);
      segIdx.push(i);
      cumDist += delta;
    }
  }

  const n = s.length;
  const dsArr = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const nextDist = i === n - 1 ? cumDist : s[i + 1];
    dsArr[i] = Math.max(0.1, nextDist - s[i]);
  }

  return { s, radius, segIdx, dsArr, lapLengthM: cumDist };
}

/** Below this curvature the line is treated as straight (radius over 2 km). */
const STRAIGHT_CURVATURE = 1 / 2000;
const X_MODE_MIN_RADIUS_M = 500.0;
const X_MODE_MIN_LENGTH_M = 200.0;

/**
 * Samples the measured racing line along the lap. Segments only label the
 * points here; corner radius comes from the line itself.
 */
export function buildMeasuredAxis(
  geometry: CircuitGeometry,
  segments: Segment[],
  step: number = 3.0,
): DiscretizedTrack {
  const { lengthM, stepM, curvature } = geometry;
  const n = Math.max(50, Math.round(lengthM / step));
  const ds = lengthM / n;
  const s = new Array<number>(n);
  const radius = new Array<number>(n);
  const segIdx = new Array<number>(n);

  // Averaging over each cell keeps tight corners from being skipped when the
  // step is coarser than the data.
  const m = curvature.length;
  const samples = Math.max(1, Math.ceil(ds / stepM));
  let seg = 0;
  let segEnd = segments[0]?.length ?? lengthM;

  for (let i = 0; i < n; i++) {
    s[i] = i * ds;
    let k = 0;
    for (let j = 0; j < samples; j++) {
      const at = (s[i] + ((j + 0.5) / samples - 0.5) * ds + lengthM) / stepM;
      const lo = Math.floor(at);
      const frac = at - lo;
      k += curvature[lo % m] * (1 - frac) + curvature[(lo + 1) % m] * frac;
    }
    k /= samples;
    radius[i] = k > STRAIGHT_CURVATURE ? 1 / k : Infinity;
    while (s[i] >= segEnd && seg < segments.length - 1) segEnd += segments[++seg].length;
    segIdx[i] = seg;
  }

  return { s, radius, segIdx, dsArr: new Array<number>(n).fill(ds), lapLengthM: lengthM };
}

/** Low-drag zones: marked DRS zones in 2025, every real straight in 2026. */
function measuredLowDrag(geometry: CircuitGeometry, s: number[], radius: number[], car: CarParams): boolean[] {
  const m = geometry.drs.length;
  if (car.era === '2026') {
    const flat = radius.map((r) => r > X_MODE_MIN_RADIUS_M);
    const n = flat.length;
    const start = flat.indexOf(false);
    const zone = new Array<boolean>(n).fill(start < 0);
    const minPoints = X_MODE_MIN_LENGTH_M / (geometry.lengthM / n);
    for (let k = 1, run = 0; start >= 0 && k <= n; k++) {
      if (flat[(start + k) % n]) run++;
      else {
        if (run >= minPoints) for (let j = 1; j <= run; j++) zone[(start + k - j) % n] = true;
        run = 0;
      }
    }
    return zone;
  }
  return s.map((d) => car.drsAvailable && geometry.drs[Math.round(d / geometry.stepM) % m] === 1);
}

function drsEligibility(
  segments: Segment[],
  segIdx: number[],
  car: CarParams,
): boolean[] {
  if (!car.drsAvailable && car.era !== '2026') {
    return new Array(segIdx.length).fill(false);
  }
  const explicit = segments.some((s) => s.kind === 'straight' && s.drs);
  return segIdx.map((idx) => {
    const seg = segments[idx];
    if (seg.kind !== 'straight') return false;
    return explicit ? !!seg.drs : seg.length >= DRS_MIN_STRAIGHT_M;
  });
}

function lateralG(v: number, r: number): number {
  if (!isFinite(r) || r <= 0) return 0.0;
  return (v * v) / (r * G);
}

function edgeDt(vProfile: number[], dsArr: number[]): number[] {
  const n = vProfile.length;
  const dt = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const nextV = vProfile[(i + 1) % n];
    dt[i] = (2.0 * dsArr[i]) / Math.max(vProfile[i] + nextV, 1e-4);
  }
  return dt;
}

function edgeAccel(vProfile: number[], dsArr: number[]): number[] {
  const n = vProfile.length;
  const a = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const nextV = vProfile[(i + 1) % n];
    a[i] = (nextV * nextV - vProfile[i] * vProfile[i]) / (2.0 * Math.max(dsArr[i], 1e-4));
  }
  return a;
}

function integrateErs(
  vProfile: number[],
  dsArr: number[],
  dtArr: number[],
  car: CarParams,
  radius: number[],
  drsEligible: boolean[],
  gradeAngleRad: number[],
  previousErsPower: number[],
  socStartJ: number,
) {
  const n = vProfile.length;
  const m = car.totalMass;
  const aEdge = edgeAccel(vProfile, dsArr);

  const ersPower = new Array<number>(n).fill(0);
  const socTrace = new Array<number>(n).fill(0);
  const clipFlags = new Array<boolean>(n).fill(false);

  const cap = car.batteryCapacityJ;
  let battery = socStartJ;
  const budget = car.mgukDeployBudgetJ;
  let deployedJ = 0.0;
  let harvestedJ = 0.0;
  const regenW = car.mgukPowerW * car.regenEfficiency;
  const recoveryLimit = car.recoveryLimitJ ?? Infinity;

  for (let i = 0; i < n; i++) {
    const dt = dtArr[i];
    const speed = Math.max(1.0, vProfile[i]);
    const latG = lateralG(speed, radius[i]);
    const isDrs = drsEligible[i] && speed * 3.6 > DRS_SPEED_THRESHOLD_KMH;
    const demandA = aEdge[i] + resistanceAccel(speed, car, isDrs, gradeAngleRad[i]);

    if (demandA > 0) {
      // On throttle. Only power the rear tyres can use is drawn from the battery.
      const usableW = driveAccel(speed, car, latG, null) * m * speed - car.icePowerW;
      const fullThrottle = demandA >= 0.95 * driveAccel(speed, car, latG, previousErsPower[i]);
      const wantW = fullThrottle ? usableW : demandA * m * speed - car.icePowerW;
      const limitW = Math.max(0, Math.min(mgukPowerLimitW(speed, car), wantW));
      const wantJ = limitW * dt;
      let availJ = wantJ;
      if (budget !== null) {
        availJ = Math.min(availJ, Math.max(budget - deployedJ, 0.0));
      }
      if (car.era === '2026') {
        availJ = Math.min(availJ, Math.max(battery, 0.0));
      }
      const frac = wantJ > 1e-9 ? availJ / wantJ : 1.0;
      ersPower[i] = limitW * frac;
      deployedJ += availJ;
      battery -= availJ;

      if (fullThrottle && speed * 3.6 > 150.0 && wantJ > 1e-9 && frac < 0.9) clipFlags[i] = true;
    } else {
      // Braking -> harvest, up to what the brakes absorb and the lap limit allows
      const harvJ = Math.min(
        regenW * dt,
        -demandA * m * speed * dt,
        Math.max(recoveryLimit - harvestedJ, 0.0),
        car.era === '2026' ? Math.max(cap - battery, 0.0) : Infinity,
      );
      battery += harvJ;
      harvestedJ += harvJ;
    }

    if (car.era === '2025') {
      battery = cap; // MGU-H keeps battery replenished continuously
    }
    socTrace[i] = battery;
  }

  let clipDistanceM = 0;
  for (let i = 0; i < n; i++) {
    if (clipFlags[i]) clipDistanceM += dsArr[i];
  }

  let minSocJ = socStartJ;
  for (let i = 0; i < n; i++) {
    if (socTrace[i] < minSocJ) minSocJ = socTrace[i];
  }

  return {
    ersPower,
    diagnostics: {
      deployedJ,
      harvestedJ,
      socTrace,
      minSocJ,
      socStartJ,
      clipDistanceM,
      energySolved: true,
    },
  };
}

function forwardPass(
  vCeiling: number[],
  dsArr: number[],
  radius: number[],
  drsEligible: boolean[],
  car: CarParams,
  ersPower: number[],
  gradeAngleRad: number[],
): number[] {
  const n = vCeiling.length;
  const v = [...vCeiling];

  let seed = 0;
  for (let i = 1; i < n; i++) {
    if (v[i] < v[seed]) seed = i;
  }

  for (let offset = 1; offset <= n; offset++) {
    const i = (seed + offset) % n;
    const prev = (i - 1 + n) % n;
    const ds = dsArr[prev];
    const vPrev = v[prev];
    const latGDemand = lateralG(vPrev, radius[prev]);
    const isDrs = drsEligible[prev] && vPrev * 3.6 > DRS_SPEED_THRESHOLD_KMH;
    const grade = gradeAngleRad[prev] || 0.0;
    const a = maxTractionAccel(vPrev, car, latGDemand, isDrs, ersPower[prev], grade);
    const vPossible = Math.sqrt(Math.max(vPrev * vPrev + 2.0 * a * ds, 0.0));
    v[i] = Math.min(vPossible, vCeiling[i]);
  }
  return v;
}

function backwardPass(
  vCeiling: number[],
  dsArr: number[],
  radius: number[],
  car: CarParams,
  gradeAngleRad: number[],
): number[] {
  const n = vCeiling.length;
  const v = [...vCeiling];

  let seed = 0;
  for (let i = 1; i < n; i++) {
    if (v[i] < v[seed]) seed = i;
  }

  for (let offset = 1; offset <= n; offset++) {
    const i = (seed - offset + n) % n;
    const next = (i + 1) % n;
    const ds = dsArr[i];
    const vNext = v[next];
    const latGDemand = lateralG(vNext, radius[i]);
    const grade = gradeAngleRad[i] || 0.0;
    const aBrake = maxBrakeDecel(vNext, car, latGDemand, grade);
    const vPossible = Math.sqrt(Math.max(vNext * vNext + 2.0 * aBrake * ds, 0.0));
    v[i] = Math.min(vPossible, vCeiling[i]);
  }
  return v;
}

function converge(
  vCap: number[],
  dsArr: number[],
  radius: number[],
  drsEligible: boolean[],
  car: CarParams,
  ersPower: number[],
  gradeAngleRad: number[],
  sweeps: number = N_SWEEPS,
): number[] {
  let v = [...vCap];
  for (let s = 0; s < sweeps; s++) {
    const vFwd = forwardPass(v, dsArr, radius, drsEligible, car, ersPower, gradeAngleRad);
    for (let i = 0; i < v.length; i++) v[i] = Math.min(v[i], vFwd[i]);

    const vBwd = backwardPass(v, dsArr, radius, car, gradeAngleRad);
    for (let i = 0; i < v.length; i++) v[i] = Math.min(v[i], vBwd[i]);
  }
  return v;
}

function derivePedals(
  vProfile: number[],
  dsArr: number[],
  radius: number[],
  drsEligible: boolean[],
  car: CarParams,
  ersPower: number[],
  gradeAngleRad: number[],
) {
  const n = vProfile.length;
  const throttlePct = new Array<number>(n).fill(0);
  const brakePct = new Array<number>(n).fill(0);
  const gear = new Array<number>(n).fill(1);

  for (let i = 1; i < n; i++) {
    const ds = dsArr[i - 1];
    const vPrev = vProfile[i - 1];
    const vCur = vProfile[i];
    const aActual = (vCur * vCur - vPrev * vPrev) / (2.0 * Math.max(ds, 1e-4));
    const latGDemand = lateralG(vPrev, radius[i - 1]);
    const isDrs = drsEligible[i - 1] && vPrev * 3.6 > DRS_SPEED_THRESHOLD_KMH;

    // Force the driver must ask for = what the car did + what drag and grade took.
    // Measured against the engine, so a traction-limited exit reads as part throttle.
    const demand = aActual + resistanceAccel(vPrev, car, isDrs, gradeAngleRad[i - 1]);
    if (demand >= 0) {
      const available = engineAccel(vPrev, car, ersPower[i - 1]);
      throttlePct[i] = Math.min(100, (demand / Math.max(available, 1e-3)) * 100);
    } else {
      const aBrake = maxBrakeDecel(vPrev, car, latGDemand, gradeAngleRad[i - 1]);
      brakePct[i] = Math.min(100, (-aActual / Math.max(aBrake, 1e-3)) * 100);
    }

    // Realistic F1 8-speed gearbox logic based on speed (km/h)
    const spdKmh = vCur * 3.6;
    if (spdKmh < 105) gear[i] = 1;
    else if (spdKmh < 138) gear[i] = 2;
    else if (spdKmh < 178) gear[i] = 3;
    else if (spdKmh < 218) gear[i] = 4;
    else if (spdKmh < 258) gear[i] = 5;
    else if (spdKmh < 292) gear[i] = 6;
    else if (spdKmh < 326) gear[i] = 7;
    else gear[i] = 8;
  }

  if (n > 1) {
    throttlePct[0] = throttlePct[1];
    brakePct[0] = brakePct[1];
    gear[0] = gear[1];
  }

  return { throttlePct, brakePct, gear };
}

/**
 * Main simulation function for a single flying lap.
 */
export function simulateLap(
  circuit: CircuitData,
  car: CarParams,
  options: {
    step?: number;
    gripMultiplier?: number;
    energySolve?: boolean;
    fuelMassKg?: number;
  } = {},
): LapSimulationResult {
  const step = options.step ?? 3.0;
  const gripMult = options.gripMultiplier ?? 1.0;
  const doEnergySolve = options.energySolve ?? true;
  const fuel = options.fuelMassKg ?? car.fuelMass;

  // Clone car with adjusted fuel and tyre grip
  const effCar: CarParams = {
    ...car,
    fuelMass: fuel,
    totalMass: car.massEmpty + fuel,
    tyreMu: car.tyreMu * gripMult,
  };

  const { s, radius: roadRadius, segIdx, dsArr, lapLengthM } = circuit.geometry
    ? buildMeasuredAxis(circuit.geometry, circuit.segments, step)
    : buildDistanceAxis(circuit.segments, step);
  const { elevationM, gradeAngleRad, gradePct } = computeTrackElevation(circuit, s, lapLengthM);
  const n = s.length;

  // What the tyres feel: banked corners act like wider flat ones
  const banking = segmentBanking(circuit);
  const radius = roadRadius.map((r, i) => flatEquivalentRadius(r, banking[segIdx[i]], effCar));

  // 1. Calculate corner and mechanical top-speed ceilings
  const vCap = new Array<number>(n);
  const maxV = effCar.topSpeedKmh / 3.6;
  for (let i = 0; i < n; i++) {
    vCap[i] = Math.min(maxV, maxCornerSpeed(radius[i], effCar));
  }

  const drsEligible = circuit.geometry
    ? measuredLowDrag(circuit.geometry, s, roadRadius, effCar)
    : drsEligibility(circuit.segments, segIdx, effCar);

  // 2. Unconstrained speed profile (full MGU-K)
  let ersPower = new Array<number>(n).fill(effCar.mgukPowerW);
  let v = converge(vCap, dsArr, radius, drsEligible, effCar, ersPower, gradeAngleRad, N_SWEEPS);
  const vFree = [...v];

  // 3. ERS integration and convergence loop
  let ersDiagnostics = {
    deployedJ: 0,
    harvestedJ: 0,
    socTrace: new Array<number>(n).fill(effCar.batteryCapacityJ),
    minSocJ: effCar.batteryCapacityJ,
    socStartJ: effCar.batteryCapacityJ,
    clipDistanceM: 0,
    energySolved: false,
  };

  if (doEnergySolve) {
    // A qualifying lap starts full and may end empty. A race lap in 2026 has to
    // hand over as much charge as it was given, so solve for that level.
    const sustaining = effCar.era === '2026' && effCar.trim === 'race';
    let socStartJ = effCar.batteryCapacityJ;
    for (let iter = 0; iter < (sustaining ? ERS_ITERS_RACE : ERS_ITERS); iter++) {
      const dtTmp = edgeDt(v, dsArr);
      const res = integrateErs(v, dsArr, dtTmp, effCar, radius, drsEligible, gradeAngleRad, ersPower, socStartJ);
      ersPower = res.ersPower;
      ersDiagnostics = res.diagnostics;
      v = converge(vCap, dsArr, radius, drsEligible, effCar, ersPower, gradeAngleRad, 2);
      if (sustaining) {
        const socEndJ = res.diagnostics.socTrace[n - 1];
        if (iter >= ERS_ITERS && Math.abs(socEndJ - socStartJ) < SOC_TOLERANCE_J) break;
        socStartJ = socEndJ;
      }
    }
  }

  // 4. Calculate total lap and sector times
  const dtArr = edgeDt(v, dsArr);
  let lapTime = 0.0;
  for (let i = 0; i < n; i++) lapTime += dtArr[i];

  const [f1, f2] = circuit.sectorFractions || [0.33, 0.66];
  const b1 = f1 * lapLengthM;
  const b2 = f2 * lapLengthM;

  let cumD = 0.0;
  let cumT = 0.0;
  let t1 = 0.0;
  let t2 = 0.0;
  let found1 = false;
  let found2 = false;

  for (let i = 0; i < n; i++) {
    cumD += dsArr[i];
    cumT += dtArr[i];
    if (!found1 && cumD >= b1) {
      t1 = cumT;
      found1 = true;
    }
    if (!found2 && cumD >= b2) {
      t2 = cumT;
      found2 = true;
    }
  }
  const sectorTimes: [number, number, number] = [
    t1,
    Math.max(0, t2 - t1),
    Math.max(0, lapTime - t2),
  ];

  // 5. Calculate G-force channels
  const gLat = new Array<number>(n);
  const aEdge = edgeAccel(v, dsArr);
  const gLong = new Array<number>(n);
  const gTotal = new Array<number>(n);
  const speedKmh = new Array<number>(n);
  const speedFreeKmh = new Array<number>(n);

  for (let i = 0; i < n; i++) {
    gLat[i] = lateralG(v[i], roadRadius[i]);
    gLong[i] = aEdge[i] / G;
    gTotal[i] = Math.hypot(gLat[i], gLong[i]);
    speedKmh[i] = v[i] * 3.6;
    speedFreeKmh[i] = vFree[i] * 3.6;
  }

  // 6. Straight speed traps
  const straightSpeeds: Record<string, number> = {};
  for (let i = 0; i < circuit.segments.length; i++) {
    const seg = circuit.segments[i];
    if (seg.kind === 'straight') {
      let maxSpd = 0;
      for (let k = 0; k < n; k++) {
        if (segIdx[k] === i && speedKmh[k] > maxSpd) {
          maxSpd = speedKmh[k];
        }
      }
      straightSpeeds[seg.name] = maxSpd;
    }
  }

  let speedTrapKmh = 0;
  for (let i = 0; i < n; i++) {
    if (speedKmh[i] > speedTrapKmh) speedTrapKmh = speedKmh[i];
  }

  // 7. Dynamic front/rear axle normal loads
  const frontNormalLoadN = new Array<number>(n);
  const rearNormalLoadN = new Array<number>(n);
  const L = effCar.wheelbaseM ?? 3.60;
  const h = effCar.cgHeightM ?? 0.31;
  const frontStaticFrac = effCar.frontWeightFraction ?? 0.455;

  for (let i = 0; i < n; i++) {
    const dfTotal = downforceForce(v[i], effCar);
    const dfFront = dfTotal * 0.45;
    const dfRear = dfTotal * 0.55;
    const deltaLoad = (effCar.totalMass * aEdge[i] * h) / L;
    frontNormalLoadN[i] = Math.max(100.0, effCar.totalMass * G * Math.cos(gradeAngleRad[i]) * frontStaticFrac - deltaLoad + dfFront);
    rearNormalLoadN[i] = Math.max(100.0, effCar.totalMass * G * Math.cos(gradeAngleRad[i]) * (1.0 - frontStaticFrac) + deltaLoad + dfRear);
  }

  // 8. Pedal derivation
  const { throttlePct, brakePct, gear } = derivePedals(
    v,
    dsArr,
    radius,
    drsEligible,
    effCar,
    ersPower,
    gradeAngleRad,
  );

  return {
    lapTime,
    distance: s,
    speedKmh,
    speedFreeKmh,
    throttlePct,
    brakePct,
    gear,
    gLat,
    gLong,
    gTotal,
    sectorTimes,
    sectorBoundsM: [b1, b2],
    speedTrapKmh,
    straightSpeeds,
    ers: {
      ...ersDiagnostics,
      ersPowerTrace: ersPower,
    },
    elevationM,
    gradePct,
    frontNormalLoadN,
    rearNormalLoadN,
    valid: true,
    warnings: [],
  };
}
