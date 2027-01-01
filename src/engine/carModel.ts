/**
 * carModel.ts
 * Formula 1 vehicle dynamics, aerodynamic maps, and hybrid powertrain definitions.
 * Shared car values and per-circuit setup come from calibration.ts.
 */

import { CarParams, CircuitData } from './types';
import { SCALE_2026, SHARED_2025, TRACK_SETUP } from './calibration';

export const G = 9.81;
export const AIR_DENSITY_STANDARD = 1.225;

/**
 * Computes ISA-barometric air density (kg/m^3) based on altitude and air temperature.
 */
export function airDensity(airTempC: number = 30.0, altitudeM: number = 100.0): number {
  const alt = Math.max(0.0, Math.min(3000.0, altitudeM));
  const tKelvin = 273.15 + Math.max(5.0, Math.min(65.0, airTempC));
  const pPa = 101325.0 * Math.pow(1.0 - 2.25577e-5 * alt, 5.25588);
  const rSpecific = 287.05; // J / (kg * K) for dry air
  const rho = pPa / (rSpecific * tKelvin);
  return rho;
}

/**
 * Drag change per unit of wing change, both relative to the shared car. Above 1
 * because extra wing is less efficient than the floor. Chosen so that more wing
 * costs time at low-downforce tracks; rerun calibrate_car.mjs after changing it.
 */
export const DRAG_PER_WING = 1.4;
/** Drag relative to the shared car at a given wing level. */
export const wingDrag = (wing: number) => 1 + DRAG_PER_WING * (wing - 1);
const ROLLING_RESISTANCE = 0.015;
/** Gear limit only; drag sets the real top speed. */
const GEAR_LIMIT_KMH = 375.0;

type Trim = 'qualifying' | 'race';

function trackSetup(circuit: CircuitData) {
  const { wing, grip } = TRACK_SETUP[circuit.id] ?? { wing: 1, grip: 1 };
  return { wing, grip, drag: wingDrag(wing), rho: airDensity(circuit.airTempC, circuit.altitudeM) };
}

/**
 * 2025 FIA Regulation Car Model (1.6L V6 Turbo ICE + 120kW MGU-K + Fixed Wing & DRS).
 */
export function car2025(circuit: CircuitData, trim: Trim = 'qualifying'): CarParams {
  const setup = trackSetup(circuit);
  const fuel = trim === 'race' ? 105.0 : 5.0; // kg
  const massEmpty = 798.0;

  return {
    name: "2025 Formula 1 Regulation Car",
    era: "2025",
    trim,
    massEmpty,
    fuelMass: fuel,
    totalMass: massEmpty + fuel,
    rho: setup.rho,
    wing: setup.wing,
    topSpeedKmh: GEAR_LIMIT_KMH,
    CdA: SHARED_2025.CdA * setup.drag,
    ClA: SHARED_2025.ClA * setup.wing,
    drsCdReduction: 0.25,
    drsAvailable: true,
    icePowerW: SHARED_2025.icePowerW, // at the wheels
    mgukPowerW: 120_000.0, // 120 kW (160 hp) cap
    batteryCapacityJ: 4_000_000.0, // 4 MJ store
    mgukDeployBudgetJ: 4_000_000.0, // 4 MJ / lap regulatory cap
    regenEfficiency: 0.85,
    tyreMu: SHARED_2025.tyreMu * setup.grip,
    loadExponent: SHARED_2025.loadExponent,
    frictionEllipseP: 1.6,
    maxDecelG: 5.5, // total, drag included
    wheelbaseM: 3.60,
    cgHeightM: 0.31,
    frontWeightFraction: 0.455,
    brakeBias: 0.56,
  };
}

/**
 * 2026 FIA Next-Gen Car Model (~400kW ICE + 350kW MGU-K + Active Aero Z/X modes).
 * Aero and grip are the 2025 car scaled by the 2026 calibration.
 */
export function car2026(circuit: CircuitData, trim: Trim = 'qualifying'): CarParams {
  const setup = trackSetup(circuit);
  const fuel = trim === 'race' ? 95.0 : 4.0;
  const massEmpty = 768.0; // 30 kg lighter
  const cornerCdA = SHARED_2025.CdA * setup.drag * SCALE_2026.drag;

  return {
    name: "2026 Active Aero F1 Car",
    era: "2026",
    trim,
    massEmpty,
    fuelMass: fuel,
    totalMass: massEmpty + fuel,
    rho: setup.rho,
    wing: setup.wing,
    topSpeedKmh: GEAR_LIMIT_KMH,
    CdA: cornerCdA, // Z-mode (corners)
    ClA: SHARED_2025.ClA * setup.wing * SCALE_2026.downforce,
    straightCdA: cornerCdA * 0.65, // X-mode (straights)
    drsCdReduction: 0.0, // Active aero replaces DRS
    drsAvailable: false,
    icePowerW: 400_000.0, // ~535 hp
    mgukPowerW: 350_000.0, // 350 kW (~470 hp), tapering with speed
    batteryCapacityJ: 4_000_000.0, // 4 MJ usable swing
    recoveryLimitJ: 8_500_000.0, // 8.5 MJ / lap
    mgukDeployBudgetJ: null, // No MGU-H -> store depletes
    regenEfficiency: 0.85,
    tyreMu: SHARED_2025.tyreMu * setup.grip * SCALE_2026.grip,
    loadExponent: SHARED_2025.loadExponent,
    frictionEllipseP: 1.6,
    maxDecelG: 5.5, // total, drag included
    wheelbaseM: 3.40, // 2026 shorter wheelbase
    cgHeightM: 0.30,
    frontWeightFraction: 0.450,
    brakeBias: 0.55,
  };
}

/** The same car with more or less wing, e.g. 0.1 for 10% more downforce. */
export function withWingChange(car: CarParams, change: number): CarParams {
  const drag = wingDrag(car.wing * (1 + change)) / wingDrag(car.wing);
  return {
    ...car,
    wing: car.wing * (1 + change),
    ClA: car.ClA * (1 + change),
    CdA: car.CdA * drag,
    straightCdA: car.straightCdA === undefined ? undefined : car.straightCdA * drag,
  };
}

/**
 * MGU-K power allowed at a given speed. The 2026 rules taper deployment:
 * 1800 - 5v kW below 340 km/h, 6900 - 20v kW above (350 kW cap, zero at 345).
 */
export function mgukPowerLimitW(vMps: number, car: CarParams): number {
  if (car.era !== '2026') return car.mgukPowerW;
  const kmh = vMps * 3.6;
  const limitKw = kmh < 340 ? 1800 - 5 * kmh : 6900 - 20 * kmh;
  return Math.max(0, Math.min(car.mgukPowerW, limitKw * 1000));
}

/**
 * Computes aerodynamic downforce (Newtons) at a given speed.
 */
export function downforceForce(vMps: number, car: CarParams): number {
  return 0.5 * car.rho * car.ClA * vMps * vMps;
}

/**
 * Computes aerodynamic drag (Newtons) at a given speed. `isLowDrag` means DRS
 * open (2025) or X-mode active aero (2026).
 */
export function dragForce(vMps: number, car: CarParams, isLowDrag: boolean = false): number {
  let cda = car.CdA;
  if (isLowDrag) cda = car.straightCdA ?? car.CdA * (1.0 - car.drsCdReduction);
  return 0.5 * car.rho * cda * vMps * vMps;
}

/** Deceleration from drag, rolling resistance and uphill grade (m/s^2). */
export function resistanceAccel(vMps: number, car: CarParams, isLowDrag: boolean, gradeAngleRad: number): number {
  return dragForce(vMps, car, isLowDrag) / car.totalMass + ROLLING_RESISTANCE * G + G * Math.sin(gradeAngleRad);
}

/**
 * Normal tire load sensitivity: grip coefficient slightly reduces under extreme aero load.
 */
export function loadSensitiveMu(car: CarParams, verticalLoadN: number): number {
  const ratio = Math.max(0.2, verticalLoadN / (car.totalMass * G));
  return car.tyreMu * Math.pow(ratio, car.loadExponent);
}

/** Whole-car lateral grip (m/s^2) at a given speed, downforce included. */
function lateralCapacity(vMps: number, car: CarParams): number {
  const load = car.totalMass * G + downforceForce(vMps, car);
  return (loadSensitiveMu(car, load) * load) / car.totalMass;
}

/** Share of longitudinal grip left after cornering (friction ellipse). */
function longitudinalShare(vMps: number, car: CarParams, latGDemand: number): number {
  const used = Math.min(0.999, (Math.abs(latGDemand) * G) / lateralCapacity(vMps, car));
  return Math.pow(1.0 - Math.pow(used, car.frictionEllipseP), 1.0 / car.frictionEllipseP);
}

/**
 * Maximum sustainable cornering speed (m/s) for a given radius.
 */
export function maxCornerSpeed(radiusM: number, car: CarParams): number {
  let high = car.topSpeedKmh / 3.6;
  const holds = (v: number) => lateralCapacity(v, car) * radiusM >= v * v;
  if (radiusM <= 0 || !isFinite(radiusM) || holds(high)) return high;
  let low = 1.0;
  for (let i = 0; i < 24; i++) {
    const mid = (low + high) / 2;
    if (holds(mid)) low = mid;
    else high = mid;
  }
  return low;
}

/**
 * Radius of the flat corner that asks the tyres for the same grip as a banked
 * one. Banking pushes the car into the road and lets gravity pull it inwards.
 */
export function flatEquivalentRadius(radiusM: number, bankRad: number, car: CarParams): number {
  if (bankRad <= 0 || !isFinite(radiusM)) return radiusM;
  const sin = Math.sin(bankRad);
  const cos = Math.cos(bankRad);
  const holds = (v: number) => {
    const inward = (v * v) / radiusM;
    const load = car.totalMass * (G * cos + inward * sin) + downforceForce(v, car);
    return (loadSensitiveMu(car, load) * load) / car.totalMass >= inward * cos - G * sin;
  };
  let low = 1.0;
  let high = car.topSpeedKmh / 3.6;
  if (holds(high)) low = high;
  else {
    for (let i = 0; i < 24; i++) {
      const mid = (low + high) / 2;
      if (holds(mid)) low = mid;
      else high = mid;
    }
  }
  return Math.max(radiusM, (low * low) / lateralCapacity(low, car));
}

/** Acceleration (m/s^2) at full pedal if the tyres could take it all. */
export function engineAccel(vMps: number, car: CarParams, ersPowerLimitW: number | null = null): number {
  const v = Math.max(1.0, vMps);
  const mguk = Math.min(mgukPowerLimitW(v, car), Math.max(0.0, ersPowerLimitW ?? Infinity));
  return (car.icePowerW + mguk) / (car.totalMass * v);
}

/**
 * Forward acceleration (m/s^2) the powertrain and rear tyres can deliver,
 * before drag and grade are taken off.
 */
export function driveAccel(
  vMps: number,
  car: CarParams,
  latGDemand: number = 0.0,
  ersPowerLimitW: number | null = null,
): number {
  const v = Math.max(1.0, vMps);
  const m = car.totalMass;
  const L = car.wheelbaseM ?? 3.60;
  const h = car.cgHeightM ?? 0.31;
  const frontStaticFrac = car.frontWeightFraction ?? 0.455;

  const aEngine = engineAccel(v, car, ersPowerLimitW);

  // Rear axle load: static + squat + 58% of downforce
  const squat = (m * Math.min(aEngine, 1.2 * G) * h) / L;
  const fzRear = m * G * (1.0 - frontStaticFrac) + squat + downforceForce(v, car) * 0.58;
  // Only the driven axle pushes, but it pushes the whole car's mass.
  const aTraction = (loadSensitiveMu(car, fzRear * 2.0) * fzRear) / m;

  return Math.min(aEngine, aTraction * longitudinalShare(v, car, latGDemand));
}

/**
 * Net acceleration (m/s^2) at full throttle. Negative when drag exceeds the
 * available power, e.g. once DRS closes or the battery is empty.
 */
export function maxTractionAccel(
  vMps: number,
  car: CarParams,
  latGDemand: number = 0.0,
  isLowDrag: boolean = false,
  ersPowerLimitW: number | null = null,
  gradeAngleRad: number = 0.0,
): number {
  return driveAccel(vMps, car, latGDemand, ersPowerLimitW) - resistanceAccel(Math.max(1.0, vMps), car, isLowDrag, gradeAngleRad);
}

/**
 * Maximum braking deceleration (m/s^2), incorporating front/rear dynamic load transfer,
 * brake balance, road grade assist/drag, and the car's total deceleration ceiling.
 */
export function maxBrakeDecel(
  vMps: number,
  car: CarParams,
  latGDemand: number = 0.0,
  gradeAngleRad: number = 0.0,
): number {
  const v = Math.max(1.0, vMps);
  const m = car.totalMass;
  const L = car.wheelbaseM ?? 3.60;
  const h = car.cgHeightM ?? 0.31;
  const frontStaticFrac = car.frontWeightFraction ?? 0.455;
  const brakeBias = car.brakeBias ?? 0.56;

  const dfTotal = downforceForce(v, car);
  const dfFront = dfTotal * 0.45;
  const dfRear = dfTotal * 0.55;

  // Dynamic front weight transfer under high-g braking
  const aBrakeEst = 4.0 * G;
  const deltaLoadFront = (m * aBrakeEst * h) / L;
  const fzFront = Math.max(100.0, m * G * Math.cos(gradeAngleRad) * frontStaticFrac + deltaLoadFront + dfFront);
  const fzRear = Math.max(100.0, m * G * Math.cos(gradeAngleRad) * (1.0 - frontStaticFrac) - deltaLoadFront + dfRear);

  const muFront = loadSensitiveMu(car, fzFront * 2.0);
  const muRear = loadSensitiveMu(car, fzRear * 2.0);

  const gripRemainingFraction = longitudinalShare(v, car, latGDemand);

  // Braking force is limited by axle that locks first given brakeBias
  const fMaxFront = (muFront * fzFront * gripRemainingFraction) / brakeBias;
  const fMaxRear = (muRear * fzRear * gripRemainingFraction) / (1.0 - brakeBias);
  const aTireBrake = Math.min(fMaxFront, fMaxRear) / m;

  const aBrake = Math.min(aTireBrake + resistanceAccel(v, car, false, gradeAngleRad), car.maxDecelG * G);

  return Math.max(1.0, aBrake);
}
