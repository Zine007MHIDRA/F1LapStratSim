/** Compiles src/engine to a temp folder and loads it, with circuits and poles. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Compiles the engine and returns the output folder; the caller removes it. */
export function compileEngine() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-engine-'));
  execFileSync(process.execPath, [
    path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--ignoreConfig', '--outDir', out,
    '--rootDir', 'src/engine', '--module', 'commonjs', '--moduleResolution', 'bundler', '--target', 'es2022',
    '--skipLibCheck', 'src/engine/strategyOptimizer.ts',
  ], { cwd: ROOT, stdio: 'inherit' });
  return out;
}

/** Pass `compiled` to reuse a folder from compileEngine(). */
export function loadEngine({ circuitsDir = path.join(ROOT, 'src', 'data', 'circuits'), compiled } = {}) {
  const out = compiled ?? compileEngine();
  const require = createRequire(import.meta.url);
  const load = (name) => require(path.join(out, `${name}.js`));
  const engine = { ...load('lapSim'), ...load('carModel'), ...load('tyreModel'), ...load('strategyOptimizer'), ...load('calibration') };
  if (!compiled) fs.rmSync(out, { recursive: true });
  const poles = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'data', 'poleReferences.json'), 'utf8')).circuits;
  const circuits = Object.keys(poles).map((id) => JSON.parse(fs.readFileSync(path.join(circuitsDir, `${id}.json`), 'utf8')));
  // A pole lap is a first flying lap on softs, as the simulator shows it.
  const qualifyingLap = (circuit, car, step = 3) => engine.simulateLap(circuit, car, {
    step, gripMultiplier: engine.gripMultiplier(engine.COMPOUNDS.soft, 1, circuit.tyreStress || 1),
  });
  return { engine, poles, circuits, qualifyingLap };
}

/** Mean |sim - measured| speed along the lap, km/h. */
export function traceError(circuit, sim) {
  const { speed } = circuit.telemetry;
  const perPoint = speed.length / sim.distance.length;
  let sum = 0;
  sim.speedKmh.forEach((v, i) => { sum += Math.abs(v - speed[Math.min(speed.length - 1, Math.round(i * perPoint))]); });
  return sum / sim.speedKmh.length;
}

export const mean = (a) => a.reduce((p, q) => p + q, 0) / a.length;
export const mae = (a) => mean(a.map(Math.abs));
