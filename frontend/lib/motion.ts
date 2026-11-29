/**
 * Smooth motion for the live feed. No React.
 *
 * Car positions arrive a few times a second, unevenly, so drawing the newest one makes the
 * cars lurch. Instead the live stream is held back by a short buffer (SMOOTH_MS) and each car is
 * drawn where it was at a steady "playhead" that trails the feed by that buffer, interpolated
 * between the two samples either side of it.
 *
 * Samples are placed by their feed timestamp, not by when they happened to arrive, so network
 * jitter does not show up as uneven speed. Feed time is turned into wall-clock time with an
 * offset: the smallest (arrival - feed) seen recently, i.e. the least-delayed arrivals.
 */

/**
 * How far a live feed is held back so there is always a newer sample to move toward.
 *
 * The live feed arrives in batches about a second apart, each up to a second late. Measured over
 * 4 minutes of a real race (237 batches), the next batch landed 1.0 s to 2.0 s after the newest
 * sample of the last one (median 1.3 s, p99 1.8 s). The playhead must not pass the newest sample
 * before the next batch lands, so this has to cover a batch interval plus its worst lateness.
 * 1.5 s would have stalled the cars on 14% of batches; 2.5 s clears the worst seen with margin.
 */
export const SMOOTH_MS = 2500;
/** Samples kept beyond the delay in force. */
const RETAIN_EXTRA_MS = 15_000;
/** Arrivals the offset is the minimum over (~30 s of a 4 Hz feed). */
const OFFSET_WINDOW = 120;
/** Between two samples further apart than this the car is held, not slid (pit lane, teleports). */
export const MAX_GAP_MS = 2_000;

interface Track {
  t: number[];
  x: number[];
  y: number[];
}

export class MotionBuffer {
  private tracks = new Map<string, Track>();
  private diffs: number[] = [];
  private offset: number | null = null;
  private retainMs = SMOOTH_MS + RETAIN_EXTRA_MS;

  clear() {
    this.tracks.clear();
    this.diffs = [];
    this.offset = null;
  }

  /** Keep this much history: the delay in force plus some margin. */
  setDelay(delayMs: number) {
    this.retainMs = Math.max(0, delayMs) + RETAIN_EXTRA_MS;
  }

  /** A sample with feed time `t` (epoch ms) reached the browser at wall time `now`. */
  noteArrival(t: number, now: number) {
    if (!Number.isFinite(t) || !Number.isFinite(now)) return;
    this.diffs.push(now - t);
    if (this.diffs.length > OFFSET_WINDOW) this.diffs.shift();
    this.offset = Math.min(...this.diffs);
  }

  /** Record where car `num` was at feed time `t`. Out-of-order or repeated times are ignored. */
  push(num: string, t: number, x: number, y: number) {
    if (!Number.isFinite(t) || !Number.isFinite(x) || !Number.isFinite(y)) return;
    let tr = this.tracks.get(num);
    if (!tr) {
      tr = { t: [], x: [], y: [] };
      this.tracks.set(num, tr);
    }
    const last = tr.t[tr.t.length - 1];
    if (last !== undefined) {
      if (t === last) return;
      // Time went backwards by a lot: a seek, not a late sample. Start again.
      if (t < last - 1000) tr.t.length = tr.x.length = tr.y.length = 0;
      else if (t < last) return;
    }
    tr.t.push(t);
    tr.x.push(x);
    tr.y.push(y);
    const cutoff = t - this.retainMs;
    let drop = 0;
    while (drop < tr.t.length - 2 && tr.t[drop] < cutoff) drop++;
    if (drop) {
      tr.t.splice(0, drop);
      tr.x.splice(0, drop);
      tr.y.splice(0, drop);
    }
  }

  /**
   * The feed time to draw at wall time `now`, with the display held back `delayMs`.
   * Null until an arrival has set the offset.
   */
  playhead(now: number, delayMs: number): number | null {
    return this.offset == null ? null : now - this.offset - delayMs;
  }

  /**
   * Where car `num` was at feed time `t`, interpolated. Before its first sample or after its
   * last it holds that sample (never extrapolates, so a stalled feed stops the cars).
   */
  positionAt(num: string, t: number): [number, number] | null {
    const tr = this.tracks.get(num);
    if (!tr || !tr.t.length) return null;
    const n = tr.t.length;
    if (t <= tr.t[0]) return [tr.x[0], tr.y[0]];
    if (t >= tr.t[n - 1]) return [tr.x[n - 1], tr.y[n - 1]];
    let lo = 0;
    let hi = n - 1; // tr.t[lo] <= t < tr.t[hi]
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (tr.t[mid] <= t) lo = mid;
      else hi = mid;
    }
    const span = tr.t[hi] - tr.t[lo];
    if (span > MAX_GAP_MS) return [tr.x[lo], tr.y[lo]];
    const f = (t - tr.t[lo]) / span;
    return [tr.x[lo] + (tr.x[hi] - tr.x[lo]) * f, tr.y[lo] + (tr.y[hi] - tr.y[lo]) * f];
  }
}
