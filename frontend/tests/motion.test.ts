import { describe, expect, it } from "vitest";
import { MAX_GAP_MS, MotionBuffer, SMOOTH_MS } from "@/lib/motion";

describe("MotionBuffer.positionAt", () => {
  it("interpolates between the samples either side", () => {
    const m = new MotionBuffer();
    m.push("1", 1000, 0, 0);
    m.push("1", 1200, 100, 40);
    expect(m.positionAt("1", 1100)).toEqual([50, 20]);
    expect(m.positionAt("1", 1050)).toEqual([25, 10]);
  });

  it("holds the ends and never extrapolates", () => {
    const m = new MotionBuffer();
    m.push("1", 1000, 0, 0);
    m.push("1", 1200, 100, 40);
    expect(m.positionAt("1", 500)).toEqual([0, 0]);
    expect(m.positionAt("1", 5000)).toEqual([100, 40]);
    expect(m.positionAt("2", 1100)).toBeNull();
  });

  it("holds, not slides, across a gap (pit lane, teleport)", () => {
    const m = new MotionBuffer();
    m.push("1", 1000, 0, 0);
    m.push("1", 1000 + MAX_GAP_MS + 1, 900, 900);
    expect(m.positionAt("1", 2000)).toEqual([0, 0]);
    expect(m.positionAt("1", 1000 + MAX_GAP_MS + 1)).toEqual([900, 900]);
  });

  it("ignores repeats and late samples, restarts on a seek, drops junk", () => {
    const m = new MotionBuffer();
    m.push("1", 1000, 0, 0);
    m.push("1", 1000, 5, 5); // same time
    m.push("1", 1400, 40, 0);
    m.push("1", 1200, 99, 99); // late
    m.push("1", Number.NaN, 1, 1);
    m.push("1", 1500, Number.POSITIVE_INFINITY, 1);
    expect(m.positionAt("1", 1200)).toEqual([20, 0]);
    m.push("1", 100, 7, 7); // far backwards: a seek
    expect(m.positionAt("1", 1200)).toEqual([7, 7]);
  });

  it("trims history beyond the delay it is told about", () => {
    const m = new MotionBuffer();
    m.setDelay(0);
    for (let t = 0; t <= 60_000; t += 250) m.push("1", t, t, 0);
    // About 15 s kept: an old time holds the oldest kept sample, not the true position.
    const old = m.positionAt("1", 1000)!;
    expect(old[0]).toBeGreaterThan(40_000);
    expect(m.positionAt("1", 59_000)![0]).toBe(59_000);
    m.setDelay(30_000);
    for (let t = 60_250; t <= 120_000; t += 250) m.push("1", t, t, 0);
    expect(m.positionAt("1", 90_000)![0]).toBe(90_000);
  });
});

describe("MotionBuffer clock", () => {
  it("has no playhead until something arrives, and clear() forgets it", () => {
    const m = new MotionBuffer();
    expect(m.playhead(10_000, SMOOTH_MS)).toBeNull();
    m.noteArrival(9_000, 10_000);
    expect(m.playhead(10_000, SMOOTH_MS)).toBe(9_000 - SMOOTH_MS);
    m.clear();
    expect(m.playhead(10_000, SMOOTH_MS)).toBeNull();
  });

  it("uses the least-delayed recent arrival, so a late one does not move it", () => {
    const m = new MotionBuffer();
    m.noteArrival(1_000, 1_300); // 300 ms
    m.noteArrival(1_250, 1_800); // 550 ms: late
    m.noteArrival(1_500, 1_760); // 260 ms
    expect(m.playhead(5_000, 0)).toBe(5_000 - 260);
  });
});

/** Deterministic jitter in [0, 1). */
function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

describe("smoothness on a feed shaped like the real one", () => {
  // Measured on a real live session: about a second of samples arrives at a time (four, a
  // quarter of a second apart), and each batch lands 100 ms to 1.2 s after its newest sample.
  // A car doing 60 m/s (0.6 feed units per ms) in a straight line.
  const V = 0.6;
  const rand = rng(7);
  let lastAt = 0;
  const arrivals: { t: number; x: number; at: number; newest: boolean }[] = [];
  for (let k = 0; k < 50; k++) {
    const newestT = 1_000_000 + k * 1000;
    lastAt = Math.max(lastAt + 1, newestT + 100 + rand() * 1100); // batches stay in order
    for (let j = 3; j >= 0; j--) {
      const t = newestT - j * 250;
      arrivals.push({ t, x: (t - 1_000_000) * V, at: lastAt, newest: j === 0 });
    }
  }

  const FRAME = 1000 / 60;
  /** Play the feed into a buffer; `draw` gives what is on screen at each frame (null = nothing yet). */
  function run(draw: (m: MotionBuffer, now: number, shown: number | null) => number | null) {
    const m = new MotionBuffer();
    m.setDelay(SMOOTH_MS);
    const out: number[] = [];
    let i = 0;
    const end = arrivals[arrivals.length - 1].at + SMOOTH_MS;
    for (let now = arrivals[0].at; now <= end; now += FRAME) {
      while (i < arrivals.length && arrivals[i].at <= now) {
        const a = arrivals[i++];
        if (a.newest) m.noteArrival(a.t, a.at); // the clock comes from the batch's newest sample
        m.push("1", a.t, a.x, 0);
      }
      // Delayed state with no motion layer: the newest sample of the newest batch that is due.
      const due = arrivals.filter((a) => a.newest && a.at + SMOOTH_MS <= now).at(-1);
      const x = draw(m, now, due?.x ?? null);
      if (x != null) out.push(x);
    }
    return out;
  }

  /** Per-frame steps in feed units, past warm-up (the playhead catches up) and before the tail (it holds the end). */
  const steps = (xs: number[]) => xs.slice(250, -150).map((x, k, a) => (k ? x - a[k - 1] : 0)).slice(1);
  const playAt = (delay: number) => (m: MotionBuffer, now: number) => {
    const p = m.playhead(now, delay);
    return p == null ? null : m.positionAt("1", p)![0];
  };

  it("moves at a steady speed frame to frame", () => {
    const s = steps(run(playAt(SMOOTH_MS)));
    const expected = V * FRAME;
    expect(s.length).toBeGreaterThan(1000);
    // The clock offset may nudge a frame or two as it settles; no frame may stall or lurch.
    const off = s.filter((v) => Math.abs(v - expected) > expected * 0.1);
    expect(off.length).toBeLessThanOrEqual(3);
    expect(Math.min(...s)).toBeGreaterThan(expected * 0.5);
  });

  it("is far smoother than drawing the newest sample", () => {
    const naive = steps(run((_m, _now, shown) => shown));
    const smooth = steps(run(playAt(SMOOTH_MS)));
    const jerk = (xs: number[]) => {
      const mean = xs.reduce((s, v) => s + v, 0) / xs.length;
      return Math.sqrt(xs.reduce((s, v) => s + (v - mean) ** 2, 0) / xs.length);
    };
    expect(jerk(smooth)).toBeLessThan(jerk(naive) / 20);
  });

  it("a 1.5 s buffer would stall the car on this feed (why SMOOTH_MS is bigger)", () => {
    const s = steps(run(playAt(1500)));
    const stalled = s.filter((v) => v < V * FRAME * 0.5).length;
    expect(stalled).toBeGreaterThan(30);
  });

  it("stops when the feed stops", () => {
    const m = new MotionBuffer();
    const first = arrivals.slice(0, 20);
    for (const a of first) {
      if (a.newest) m.noteArrival(a.t, a.at);
      m.push("1", a.t, a.x, 0);
    }
    const last = first[first.length - 1];
    const later = m.playhead(last.at + 60_000, SMOOTH_MS)!;
    expect(m.positionAt("1", later)![0]).toBe(last.x);
  });
});
