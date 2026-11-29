"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { useTimingStream } from "@/lib/store";
import { toPct, type CarMarker, type MapView } from "@/lib/trackmap";

/**
 * Moves the car dots and labels every frame, outside React, along the interpolated path the
 * stream's motion buffer holds (see lib/motion.ts). Elements opt in with `data-car="<num>"`
 * inside any of `roots`; each frame sets their `transform`, so the dot layer and the label
 * layer always move together. While `enabled`, React must not set `transform` on them.
 *
 * A car with no samples yet is drawn where the (delayed) state has it.
 */
export function useCarMotion(
  enabled: boolean,
  view: MapView | null,
  cars: CarMarker[],
  roots: RefObject<HTMLElement | null>[],
) {
  const stream = useTimingStream();
  const latest = useRef({ view, cars, roots });

  /** `frameTs`: the animation frame's timestamp, so the position is for the frame, not the callback. */
  const apply = useCallback((frameTs?: number) => {
    const { view, cars, roots } = latest.current;
    if (!stream || !view) return;
    const playhead = stream.playheadMs(frameTs);
    const where = new Map<string, [number, number]>();
    for (const c of cars) {
      const at = playhead == null ? null : stream.motion.positionAt(c.num, playhead);
      where.set(c.num, at ? toPct(view, at[0], at[1]) : [c.left, c.top]);
    }
    for (const root of roots) {
      const el = root.current;
      if (!el) continue;
      for (const node of el.querySelectorAll<HTMLElement>("[data-car]")) {
        const w = where.get(node.dataset.car ?? "");
        if (w) node.style.transform = `translate(${w[0].toFixed(2)}cqw, ${w[1].toFixed(2)}cqh)`;
      }
    }
  }, [stream]);

  // After every render: new or re-created elements get a position before they are painted.
  useLayoutEffect(() => {
    latest.current = { view, cars, roots };
    if (enabled) apply();
  });

  useEffect(() => {
    if (!enabled) return;
    let raf = 0;
    const frame = (ts: number) => {
      apply(ts);
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [enabled, apply]);
}
