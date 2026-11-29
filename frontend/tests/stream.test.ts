import { beforeEach, describe, expect, it, vi } from "vitest";
import { SMOOTH_MS } from "@/lib/motion";
import { TimingStream, type EventSourceLike } from "@/lib/stream";

class FakeES implements EventSourceLike {
  static all: FakeES[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  closed = false;
  private handlers: Record<string, ((ev: MessageEvent) => void)[]> = {};
  constructor(public url: string) {
    FakeES.all.push(this);
  }
  addEventListener(type: string, fn: (ev: MessageEvent) => void) {
    (this.handlers[type] ??= []).push(fn);
  }
  close() {
    this.closed = true;
  }
  emit(type: string, body: unknown) {
    const data = typeof body === "string" ? body : JSON.stringify(body);
    for (const fn of this.handlers[type] ?? []) fn({ data } as MessageEvent);
  }
  fail() {
    this.onerror?.(new Event("error"));
  }
}

function setup() {
  FakeES.all = [];
  const timers: { fn: () => void; ms: number }[] = [];
  let now = 1_000_000;
  const stream = new TimingStream({
    url: "http://x/api/stream",
    factory: (u) => new FakeES(u),
    random: () => 1, // deterministic: delay = base
    now: () => now,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => {},
  });
  return {
    stream,
    timers,
    es: () => FakeES.all[FakeES.all.length - 1],
    advance: (ms: number) => (now += ms),
    fireTimer: () => timers.shift()!.fn(),
  };
}

const snap = (seq: number, state: object) => ({ seq, generation: 1, state });

describe("TimingStream", () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    t = setup();
  });

  it("applies nothing until the snapshot, then merges newer patches", () => {
    t.stream.start();
    expect(t.stream.snapshot.connection).toBe("connecting");
    t.es().emit("patch", { seq: 1, changes: { LapCount: { CurrentLap: 1 } } });
    expect(t.stream.snapshot.state).toBeNull();
    t.es().emit("snapshot", snap(5, { LapCount: { CurrentLap: 3, TotalLaps: 50 } }));
    expect(t.stream.snapshot.connection).toBe("open");
    t.es().emit("patch", { seq: 5, changes: { LapCount: { CurrentLap: 99 } } }); // stale: ignored
    t.es().emit("patch", { seq: 6, changes: { LapCount: { CurrentLap: 4 } } });
    expect(t.stream.snapshot.state?.LapCount).toEqual({ CurrentLap: 4, TotalLaps: 50 });
  });

  it("keeps identity of untouched topics and replaces changed ones", () => {
    t.stream.start();
    t.es().emit("snapshot", snap(0, { A: { x: 1 }, B: { y: 1 } }));
    const before = t.stream.snapshot.state!;
    t.es().emit("patch", { seq: 1, changes: { A: { x: 2 } } });
    const after = t.stream.snapshot.state!;
    expect(after.B).toBe(before.B);
    expect(after.A).not.toBe(before.A);
    expect(before.A).toEqual({ x: 1 });
  });

  it("reconnects with exponential backoff and starts again from a fresh snapshot", () => {
    t.stream.start();
    t.es().emit("snapshot", snap(10, { LapCount: { CurrentLap: 7 }, Old: { keep: false } }));
    const gen = t.stream.snapshot.generation;

    t.es().fail();
    expect(t.es().closed).toBe(true);
    expect(t.stream.snapshot.connection).toBe("reconnecting");
    expect(t.timers.map((x) => x.ms)).toEqual([1000]);
    t.fireTimer();
    t.es().fail();
    expect(t.timers.map((x) => x.ms)).toEqual([2000]);
    t.fireTimer();
    t.es().fail();
    expect(t.timers.map((x) => x.ms)).toEqual([4000]);
    t.fireTimer();

    // New connection: patches before its snapshot are ignored even if their
    // seq looks newer than the old connection's snapshot.
    t.es().emit("patch", { seq: 11, changes: { LapCount: { CurrentLap: 8 } } });
    expect(t.stream.snapshot.state?.LapCount).toEqual({ CurrentLap: 7 });

    // The new snapshot replaces state wholesale (Old disappears) and resets backoff.
    t.es().emit("snapshot", snap(2, { LapCount: { CurrentLap: 9 } }));
    expect(t.stream.snapshot.state).toEqual({ LapCount: { CurrentLap: 9 } });
    expect(t.stream.snapshot.generation).toBe(gen + 1);
    expect(t.stream.snapshot.attempts).toBe(0);
    // Server seq restarted at 2 after a backend restart: patch 3 must apply.
    t.es().emit("patch", { seq: 3, changes: { LapCount: { CurrentLap: 10 } } });
    expect(t.stream.snapshot.state?.LapCount).toEqual({ CurrentLap: 10 });

    t.es().fail();
    expect(t.timers.map((x) => x.ms)).toEqual([1000]);
  });

  it("caps backoff at maxDelay", () => {
    t.stream.start();
    for (let i = 0; i < 10; i++) {
      t.es().fail();
      t.fireTimer();
    }
    t.es().fail();
    expect(t.timers[0].ms).toBe(30000);
  });

  it("ignores events from a superseded connection and malformed payloads", () => {
    t.stream.start();
    const first = t.es();
    first.fail();
    t.fireTimer();
    first.emit("snapshot", snap(1, { Stale: {} }));
    expect(t.stream.snapshot.state).toBeNull();
    t.es().emit("snapshot", "not json");
    t.es().emit("snapshot", { nope: 1 });
    expect(t.stream.snapshot.state).toBeNull();
    t.es().emit("snapshot", snap(1, { Ok: {} }));
    t.es().emit("patch", "{broken");
    expect(t.stream.snapshot.state).toEqual({ Ok: {} });
  });

  it("stop() closes and prevents reconnects", () => {
    t.stream.start();
    const es = t.es();
    t.stream.stop();
    expect(es.closed).toBe(true);
    es.fail();
    expect(t.timers).toHaveLength(0);
    expect(t.stream.snapshot.connection).toBe("closed");
  });
});

describe("TimingStream TV delay", () => {
  let t: ReturnType<typeof setup>;
  const live = { source: { kind: "live", state: "connected" } };
  const demo = { source: { kind: "demo", state: "playing" } };
  beforeEach(() => {
    t = setup();
  });

  it("holds a live feed back by the delay, in order", () => {
    t.stream.setDelay(10_000);
    t.stream.start();
    t.es().emit("status", live);
    t.es().emit("snapshot", snap(1, { LapCount: { CurrentLap: 3 } }));
    expect(t.stream.snapshot.connection).toBe("open");
    expect(t.stream.snapshot.state).toBeNull();
    expect(t.stream.snapshot.pendingUntil).toBe(1_000_000 + 10_000);
    t.advance(4_000);
    t.es().emit("patch", { seq: 2, changes: { LapCount: { CurrentLap: 4 } } });
    t.advance(6_000);
    t.timers.splice(0, t.timers.length - 1); // only the newest drain timer is live
    t.fireTimer(); // snapshot due
    expect(t.stream.snapshot.state?.LapCount).toEqual({ CurrentLap: 3 });
    expect(t.stream.snapshot.pendingUntil).toBeNull();
    t.advance(4_000);
    t.fireTimer(); // patch due
    expect(t.stream.snapshot.state?.LapCount).toEqual({ CurrentLap: 4 });
  });

  it("does not delay a replay, and catches up when the delay shrinks", () => {
    t.stream.setDelay(10_000);
    t.stream.start();
    t.es().emit("status", demo);
    t.es().emit("snapshot", snap(1, { A: 1 }));
    expect(t.stream.snapshot.state).toEqual({ A: 1 });
    expect(t.stream.snapshot.delayMs).toBe(0);

    t.es().emit("status", live);
    expect(t.stream.snapshot.delayMs).toBe(10_000);
    t.es().emit("patch", { seq: 2, changes: { A: 2 } });
    expect(t.stream.snapshot.state).toEqual({ A: 1 });
    t.advance(3_000);
    t.stream.setDelay(2_000); // the patch is now 3 s old: due
    expect(t.stream.snapshot.state).toEqual({ A: 2 });
  });

  it("keeps showing held data across a reconnect until the new snapshot is due", () => {
    t.stream.setDelay(5_000);
    t.stream.start();
    t.es().emit("status", live);
    t.es().emit("snapshot", snap(1, { A: 1 }));
    t.advance(5_000);
    t.fireTimer();
    expect(t.stream.snapshot.state).toEqual({ A: 1 });
    t.es().fail();
    t.fireTimer(); // reconnect
    t.es().emit("status", live);
    t.es().emit("snapshot", snap(1, { A: 9 }));
    expect(t.stream.snapshot.state).toEqual({ A: 1 });
    t.advance(5_000);
    t.fireTimer();
    expect(t.stream.snapshot.state).toEqual({ A: 9 });
  });
});

describe("TimingStream smoothing buffer", () => {
  let t: ReturnType<typeof setup>;
  const live = { source: { kind: "live", state: "connected" } };
  const demo = { source: { kind: "demo", state: "playing" } };
  const T0 = Date.UTC(2026, 10, 29, 13, 0, 0);
  const iso = (ms: number) => new Date(T0 + ms).toISOString();
  const car = (x: number, y = 200) => ({ X: x, Y: y, Z: 0, Status: "OnTrack" });
  beforeEach(() => {
    t = setup();
  });

  it("holds live back by SMOOTH_MS with no TV delay, but shows the first snapshot at once", () => {
    t.stream.start();
    t.es().emit("status", live);
    t.es().emit("snapshot", snap(1, { A: 1 }));
    expect(t.stream.snapshot.state).toEqual({ A: 1 });
    expect(t.stream.snapshot.pendingUntil).toBeNull();
    expect(t.stream.snapshot.delayMs).toBe(SMOOTH_MS);

    t.es().emit("patch", { seq: 2, changes: { A: 2 } });
    expect(t.stream.snapshot.state).toEqual({ A: 1 });
    t.advance(SMOOTH_MS - 1);
    t.stream.setDelay(0); // re-drains: not due yet
    expect(t.stream.snapshot.state).toEqual({ A: 1 });
    t.advance(1);
    t.stream.setDelay(0);
    expect(t.stream.snapshot.state).toEqual({ A: 2 });
  });

  it("a TV delay longer than the buffer still wins", () => {
    t.stream.setDelay(10_000);
    t.stream.start();
    t.es().emit("status", live);
    t.es().emit("snapshot", snap(1, { A: 1 }));
    expect(t.stream.snapshot.delayMs).toBe(10_000);
  });

  it("does not hold a replay back, and has no playhead for it", () => {
    t.stream.start();
    t.es().emit("status", demo);
    t.es().emit("snapshot", snap(1, { A: 1 }));
    t.es().emit("patch", { seq: 2, changes: { A: 2, Position: { Timestamp: iso(0), Entries: { "44": car(1) } } } });
    expect(t.stream.snapshot.state).toMatchObject({ A: 2 });
    expect(t.stream.snapshot.delayMs).toBe(0);
    expect(t.stream.playheadMs()).toBeNull();
  });

  it("records positions as they arrive, ahead of the delayed state", () => {
    t.stream.start();
    t.es().emit("status", live);
    t.es().emit("snapshot", snap(1, { Position: { Timestamp: iso(0), Entries: { "44": car(100) } } }));
    expect(t.stream.playheadMs()).toBeNull(); // a snapshot alone does not start the clock

    t.advance(250);
    t.es().emit("patch", { seq: 2, changes: { Position: { Timestamp: iso(240), Entries: { "44": car(200) } } } });
    // The screen still shows the first position...
    expect(t.stream.snapshot.state?.Position?.Entries["44"].X).toBe(100);
    // ...but the buffer already holds both, so the car can move toward the new one.
    expect(t.stream.motion.positionAt("44", T0 + 120)).toEqual([150, 200]);
    // The playhead trails the newest sample by the buffer.
    expect(t.stream.playheadMs()).toBe(T0 + 240 - SMOOTH_MS);
    t.advance(100);
    expect(t.stream.playheadMs()).toBe(T0 + 240 - SMOOTH_MS + 100);
  });

  it("records every sample of a batch, not just the newest", () => {
    t.stream.start();
    t.es().emit("status", live);
    t.es().emit("snapshot", snap(1, {}));
    t.advance(300);
    t.es().emit("patch", {
      seq: 2,
      changes: {
        Position: {
          Timestamp: iso(750),
          Entries: { "44": car(40) },
          Samples: [
            { Timestamp: iso(0), Entries: { "44": [10, 200] } },
            { Timestamp: iso(250), Entries: { "44": [20, 200] } },
            { Timestamp: iso(500), Entries: { "44": [30, 200] } },
            { Timestamp: iso(750), Entries: { "44": [40, 200] } },
          ],
        },
      },
    });
    expect(t.stream.motion.positionAt("44", T0 + 125)).toEqual([15, 200]);
    expect(t.stream.motion.positionAt("44", T0 + 625)).toEqual([35, 200]);
    // The clock still comes from the batch's newest timestamp.
    expect(t.stream.playheadMs()).toBe(T0 + 750 - SMOOTH_MS);
  });

  it("draws for the animation frame's time, not for a callback that ran late", () => {
    t.stream.start();
    t.es().emit("status", live);
    t.es().emit("snapshot", snap(1, {}));
    t.advance(250);
    t.es().emit("patch", { seq: 2, changes: { Position: { Timestamp: iso(240), Entries: { "44": car(200) } } } });
    const now = t.stream.playheadMs()!;
    vi.spyOn(performance, "now").mockReturnValue(5_000);
    try {
      expect(t.stream.playheadMs(5_000)).toBe(now); // on time
      expect(t.stream.playheadMs(4_990)).toBe(now - 10); // ran 10 ms after its frame
      expect(t.stream.playheadMs(1_000)).toBe(now - 100); // capped (a tab that was in the background)
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("takes the clock from CarData too, skips the garage, and restarts on a new snapshot", () => {
    t.stream.start();
    t.es().emit("status", live);
    t.es().emit("snapshot", snap(1, {}));
    t.advance(300);
    t.es().emit("patch", {
      seq: 2,
      changes: { CarData: { Utc: iso(100), Cars: {} }, Position: { Timestamp: iso(100), Entries: { "1": car(0, 0), "2": car(5) } } },
    });
    expect(t.stream.playheadMs()).not.toBeNull();
    expect(t.stream.motion.positionAt("1", T0 + 100)).toBeNull();
    expect(t.stream.motion.positionAt("2", T0 + 100)).toEqual([5, 200]);

    t.es().emit("snapshot", snap(3, {}));
    expect(t.stream.playheadMs()).toBeNull();
    expect(t.stream.motion.positionAt("2", T0 + 100)).toBeNull();
  });
});
