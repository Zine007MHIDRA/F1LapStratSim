/**
 * score_engine.mjs
 * Scores the shipped engine against real qualifying laps.
 *
 *   node scripts/score_engine.mjs [circuits_dir]
 *
 * 2025 numbers include per-circuit settings fitted to those same laps, so they
 * show how well the fit worked. For prediction accuracy on unseen laps, run
 * scripts/calibrate_car.mjs.
 */
import { loadEngine, mae, mean, traceError } from './lib/engine.mjs';

const { engine, poles, circuits, qualifyingLap } = loadEngine(process.argv[2] ? { circuitsDir: process.argv[2] } : {});
const rows = circuits.map((circuit) => {
  const ref = poles[circuit.id];
  const sim = qualifyingLap(circuit, engine.car2025(circuit));
  const next = ref.y2026 && !ref.y2026.wet ? qualifyingLap(circuit, engine.car2026(circuit)) : null;
  return {
    id: circuit.id,
    dry: sim.lapTime - ref.dry.time,
    y2026: next && next.lapTime - ref.y2026.time,
    trace: traceError(circuit, sim),
    top: `${Math.round(sim.speedTrapKmh)}/${Math.round(circuit.topSpeedKmh)}`,
  };
});

const signed = (v) => (v === null ? '-' : (v >= 0 ? '+' : '') + v.toFixed(2)).padStart(9);
console.log('circuit          2025 err 2026 err  speed km/h  top sim/real');
for (const r of rows) console.log(r.id.padEnd(15), signed(r.dry), signed(r.y2026), r.trace.toFixed(1).padStart(9), r.top.padStart(14));
for (const key of ['dry', 'y2026', 'trace']) {
  const values = rows.map((r) => r[key]).filter((v) => v !== null);
  console.log(`${key.padEnd(6)} n=${values.length} mean |error| ${mae(values).toFixed(2)}  bias ${mean(values).toFixed(2)}`);
}
