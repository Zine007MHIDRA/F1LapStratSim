/**
 * calibrate_car.mjs
 * Fits src/engine/calibration.ts.
 *
 *   node scripts/calibrate_car.mjs          print results only
 *   node scripts/calibrate_car.mjs --write  also rewrite calibration.ts
 *
 *   1. One shared 2025 car, fitted to lap time and speed trace on all circuits.
 *      Cross-validated: every circuit is also predicted by a fit that left it out.
 *   2. Two settings per circuit (wing, grip), held close to 1. These are fitted
 *      to that circuit's own 2025 lap, so 2025 accuracy afterwards is a fit.
 *   3. Three 2026 scale factors, cross-validated on 2026 poles. The per-circuit
 *      settings come from 2025 only, so this is the real test of them.
 */
import fs from 'fs';
import path from 'path';
import { Worker, isMainThread, parentPort, workerData } from 'worker_threads';
import { ROOT, compileEngine, loadEngine, mae, mean, traceError } from './lib/engine.mjs';

const STEP = 5;
const FOLDS = 4;
// Lap data cannot separate load sensitivity from downforce, or power from drag.
// So the exponent and wheel power are fixed at typical values and ClA is capped.
const LOAD_EXPONENT = -0.05;
const ICE_POWER_W = 540000; // about 660 kW at the wheels with the MGU-K
// tyreMu, ClA, CdA
const START = [1.7, 5.0, 1.5];
const LOW = [1.2, 2.5, 0.8];
const HIGH = [2.3, 5.5, 2.2];

function nelderMead(f, start, spread, evaluations) {
  let simplex = [start, ...start.map((_, i) => start.map((v, j) => (i === j ? v + spread[i] : v)))].map((x) => ({ x, f: f(x) }));
  const blend = (a, b, t) => a.map((v, i) => v + t * (b[i] - v));
  for (let used = simplex.length; used < evaluations; used++) {
    simplex.sort((a, b) => a.f - b.f);
    const worst = simplex.at(-1);
    const centre = worst.x.map((_, i) => mean(simplex.slice(0, -1).map((p) => p.x[i])));
    const tryAt = (t) => { const x = blend(centre, worst.x, t); return { x, f: f(x) }; };
    let next = tryAt(-1);
    if (next.f < simplex[0].f) { const far = tryAt(-2); used++; if (far.f < next.f) next = far; }
    else if (next.f >= simplex.at(-2).f) { next = tryAt(0.5); used++; }
    if (next.f < worst.f) simplex[simplex.length - 1] = next;
    else { simplex = simplex.map((p, i) => { if (!i) return p; const x = blend(simplex[0].x, p.x, 0.5); return { x, f: f(x) }; }); used += start.length; }
  }
  return simplex.sort((a, b) => a.f - b.f)[0].x;
}

const compiled = isMainThread ? compileEngine() : workerData.compiled;
const { engine, poles, circuits, qualifyingLap } = loadEngine({ compiled });
const clampAll = (x) => x.map((v, i) => Math.min(HIGH[i], Math.max(LOW[i], v)));

function sim2025(circuit, shared, { wing, grip }, step = STEP) {
  const [tyreMu, ClA, CdA] = clampAll(shared);
  const car = { ...engine.car2025(circuit), tyreMu: tyreMu * grip, loadExponent: LOAD_EXPONENT, wing, ClA: ClA * wing, CdA: CdA * engine.wingDrag(wing), icePowerW: ICE_POWER_W };
  const sim = qualifyingLap(circuit, car, step);
  return { dt: sim.lapTime - circuit.telemetryLap.time, trace: traceError(circuit, sim) };
}
const cost = ({ dt, trace }) => dt * dt + (trace / 6) ** 2;
const outside = (x) => x.reduce((s, v, i) => s + (Math.max(0, v - HIGH[i], LOW[i] - v) / (HIGH[i] - LOW[i])) ** 2, 0) * 1e3;
const spreadOf = [0.15, 0.4, 0.15];

const jobs = {
  shared({ train, setups, start, evaluations }) {
    const set = train.map((i) => circuits[i]);
    return nelderMead((x) => mean(set.map((c) => cost(sim2025(c, x, setups?.[c.id] ?? { wing: 1, grip: 1 })))) + outside(x), start, spreadOf, evaluations);
  },
  setup({ index, shared }) {
    const c = circuits[index];
    const x = nelderMead(([wing, grip]) => cost(sim2025(c, shared, { wing, grip })) + ((wing - 1) / 0.25) ** 2 + ((grip - 1) / 0.08) ** 2, [1, 1], [0.1, 0.04], 60);
    return { wing: x[0], grip: x[1] };
  },
  scale2026({ train, shared, setups }) {
    const laps = train.map((i) => circuits[i]);
    return nelderMead((x) => mean(laps.map((c) => error2026(c, shared, setups[c.id], x) ** 2))
      + ((x[0] - 0.97) / 0.05) ** 2 + ((x[1] - 0.75) / 0.1) ** 2 + ((x[2] - 0.8) / 0.15) ** 2, [0.97, 0.75, 0.8], [0.03, 0.08, 0.08], 90);
  },
};

function error2026(circuit, shared, setup, [grip, downforce, drag], step = STEP) {
  const [tyreMu, ClA, CdA] = clampAll(shared);
  const base = engine.car2026(circuit);
  const cornerCdA = CdA * engine.wingDrag(setup.wing) * drag;
  const car = { ...base, tyreMu: tyreMu * setup.grip * grip, loadExponent: LOAD_EXPONENT, ClA: ClA * setup.wing * downforce, CdA: cornerCdA, straightCdA: cornerCdA * (base.straightCdA / base.CdA) };
  return qualifyingLap(circuit, car, step).lapTime - poles[circuit.id].y2026.time;
}

if (!isMainThread) {
  parentPort.postMessage(jobs[workerData.job](workerData.input));
} else {
  const LIMIT = 6;
  let active = 0;
  const waiting = [];
  const run = (job, input) => new Promise((resolve, reject) => {
    const go = () => {
      active++;
      const w = new Worker(new URL(import.meta.url), { workerData: { job, input, compiled } });
      w.once('message', resolve);
      w.once('error', reject);
      w.once('exit', () => { active--; waiting.shift()?.(); });
    };
    if (active < LIMIT) go(); else waiting.push(go);
  });
  const all = circuits.map((_, i) => i);
  const fold = (list, k) => list.filter((_, n) => n % FOLDS === k);
  const without = (list, drop) => list.filter((i) => !drop.includes(i));
  const plain = { wing: 1, grip: 1 };

  const [shared0, ...heldOut] = await Promise.all([
    run('shared', { train: all, start: START, evaluations: 90 }),
    ...Array.from({ length: FOLDS }, (_, k) => run('shared', { train: without(all, fold(all, k)), start: START, evaluations: 90 })),
  ]);
  const held = all.map((i) => sim2025(circuits[i], heldOut[i % FOLDS], plain, 3));
  console.log('1. shared 2025 car', shared0.map((v) => +v.toPrecision(4)).join(' '));
  console.log(`   circuits left out of the fit: lap ${mae(held.map((h) => h.dt)).toFixed(2)} s, speed ${mean(held.map((h) => h.trace)).toFixed(1)} km/h`);

  const fitted = await Promise.all(all.map((i) => run('setup', { index: i, shared: shared0 })));
  const setups = Object.fromEntries(all.map((i) => [circuits[i].id, fitted[i]]));
  const final = all.map((i) => sim2025(circuits[i], shared0, fitted[i], 3));
  console.log(`2. with per-circuit wing and grip (fitted): lap ${mae(final.map((h) => h.dt)).toFixed(2)} s, speed ${mean(final.map((h) => h.trace)).toFixed(1)} km/h`);

  const dry26 = all.filter((i) => poles[circuits[i].id].y2026 && !poles[circuits[i].id].y2026.wet);
  const none = Object.fromEntries(circuits.map((c) => [c.id, plain]));
  const fit26 = (train, s) => run('scale2026', { train, shared: shared0, setups: s });
  const [scale, ...rest] = await Promise.all([fit26(dry26, setups),
    ...[setups, none].flatMap((s) => Array.from({ length: FOLDS }, (_, k) => fit26(without(dry26, fold(dry26, k)), s)))]);
  const err26 = (s, offset) => dry26.map((i, n) => error2026(circuits[i], shared0, s[circuits[i].id], rest[offset + (n % FOLDS)], 3));
  const with26 = err26(setups, 0);
  console.log('3. 2026 scales (grip, downforce, drag)', scale.map((v) => v.toFixed(3)).join(' '));
  console.log(`   2026 circuits left out: ${mae(with26).toFixed(2)} s using 2025 circuit settings, ${mae(err26(none, FOLDS)).toFixed(2)} s without them`);
  console.log('\ncircuit          wing   grip  2025 left-out  2025 fitted  2026 left-out  speed km/h');
  all.forEach((i) => {
    const n = dry26.indexOf(i);
    const show = (v) => ((v >= 0 ? '+' : '') + v.toFixed(2)).padStart(12);
    console.log(circuits[i].id.padEnd(15), fitted[i].wing.toFixed(3), ' ' + fitted[i].grip.toFixed(3), show(held[i].dt), show(final[i].dt),
      n < 0 ? '           -' : show(with26[n]), final[i].trace.toFixed(1).padStart(10));
  });

  fs.rmSync(compiled, { recursive: true });
  if (process.argv.includes('--write')) {
    const file = path.join(ROOT, 'src', 'engine', 'calibration.ts');
    const text = fs.readFileSync(file, 'utf8');
    const [mu, cla, cda] = clampAll(shared0);
    const head = text.slice(0, text.indexOf('export const SHARED_2025'));
    fs.writeFileSync(file, `${head}export const SHARED_2025 = { tyreMu: ${mu.toFixed(3)}, loadExponent: ${LOAD_EXPONENT}, ClA: ${cla.toFixed(3)}, CdA: ${cda.toFixed(3)}, icePowerW: ${ICE_POWER_W} };
export const SCALE_2026 = { grip: ${scale[0].toFixed(3)}, downforce: ${scale[1].toFixed(3)}, drag: ${scale[2].toFixed(3)} };

export const TRACK_SETUP: Record<string, { wing: number; grip: number }> = {
${all.map((i) => `  ${circuits[i].id}: { wing: ${fitted[i].wing.toFixed(3)}, grip: ${fitted[i].grip.toFixed(3)} },`).join('\n')}
};
`);
    console.log('\nwrote src/engine/calibration.ts');
  }
}
