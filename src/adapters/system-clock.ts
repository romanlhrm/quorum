import type { Clock } from "../domain/ports/clock.ts";

/** Wall-clock time. Used in live/record runs; replaced by a fake in tests/replay. */
export const systemClock: Clock = {
  now: () => Date.now(),
};

/** Deterministic counter clock — keeps replay traces stable (no wall time). */
export function counterClock(): Clock {
  let t = 0;
  return { now: () => (t += 1) };
}
