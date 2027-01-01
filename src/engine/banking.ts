/**
 * banking.ts
 * Corners banked steeply enough to change the cornering limit.
 *
 * GPS elevation follows a single line, so banking cannot be read from it. These
 * are effective angles in degrees, set so each corner's minimum speed matches
 * the measured lap. They sit below the published maximums (Zandvoort turn 3: 19,
 * turn 14: 18, Jeddah turn 13: 12), which only the steepest part reaches;
 * Zandvoort's 13-14 segment also includes the unbanked turn 13.
 */

import { CircuitData } from './types';

const BANKED_TURNS_DEG: Record<string, Record<number, number>> = {
  zandvoort: { 3: 15, 14: 6 },
  jeddah: { 13: 9.5 },
};

/** Banking angle (radians) of each segment of a circuit. */
export function segmentBanking(circuit: CircuitData): number[] {
  const banked = BANKED_TURNS_DEG[circuit.id] ?? {};
  return circuit.segments.map((seg) => {
    const turns = seg.kind === 'corner' ? /^Turn (\d+)(?:-(\d+))?/.exec(seg.name) : null;
    if (!turns) return 0;
    const first = Number(turns[1]);
    const last = Number(turns[2] ?? first);
    let deg = 0;
    for (let t = first; t <= last; t++) deg = Math.max(deg, banked[t] ?? 0);
    return (deg * Math.PI) / 180;
  });
}
