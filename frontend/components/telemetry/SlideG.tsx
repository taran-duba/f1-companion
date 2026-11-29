"use client";

import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useStream, useTimingStream } from "@/lib/store";
import { AHEAD_MS } from "@/lib/telemetry";
import { useMediaQuery } from "@/lib/useMediaQuery";

/** Furthest (ms) the chart scrolls past its newest sample, so it stops when the feed does. */
const MAX_LEAD_MS = 2_000;

/**
 * Keeps a rolling chart gliding instead of stepping. The chart is drawn anchored to its
 * newest sample, so each new sample shifts every older point left in one jump.
 *
 * Live: the stream's playhead trails the feed by the smoothing buffer. Each frame this group
 * shifts by the gap between the playhead and the newest sample, so the playhead sits at the
 * chart's right edge: the line scrolls at a constant rate and a new sample just appears (the
 * shift changes by exactly the amount the anchor moved). Normally the buffer holds history a
 * little past the playhead (see AHEAD_MS), so the shift is to the right and that overhang is
 * clipped; if the data falls behind the playhead the shift is to the left, capped at
 * MAX_LEAD_MS so a stalled feed stops the chart.
 *
 * Otherwise (replays, reduced motion): start each new sample's frame offset back to the right
 * by the same amount and ease it to zero over roughly the time since the previous sample
 * (clamped). Everything is in SVG user units, so it works at any rendered size.
 */
export function SlideG({ newest, windowMs, width, children }: { newest: number | null; windowMs: number; width: number; children: ReactNode }) {
  const g = useRef<SVGGElement>(null);
  const prev = useRef<{ t: number; wall: number } | null>(null);
  const stream = useTimingStream();
  const live = useStream().status?.source.kind === "live";
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const scroll = live && !reduced;
  const latest = useRef({ newest, windowMs, width });

  useLayoutEffect(() => {
    latest.current = { newest, windowMs, width };
  });

  useEffect(() => {
    const el = g.current;
    if (!scroll || !stream || !el) return;
    let raf = 0;
    const frame = (ts: number) => {
      const { newest, windowMs, width } = latest.current;
      const playhead = stream.playheadMs(ts);
      // Positive: the newest sample is behind the playhead (shift left). Negative: the buffer
      // holds data ahead of it (shift right, so the playhead is at the edge and the rest is clipped).
      const lead = playhead == null || newest == null ? 0 : Math.min(MAX_LEAD_MS, Math.max(-AHEAD_MS, playhead - newest));
      el.setAttribute("transform", `translate(${(-(lead / windowMs) * width).toFixed(2)} 0)`);
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      el.removeAttribute("transform");
    };
  }, [scroll, stream]);

  useLayoutEffect(() => {
    if (newest == null || scroll) return;
    const wall = performance.now();
    const before = prev.current;
    prev.current = { t: newest, wall };
    const el = g.current;
    if (!el || !before || newest <= before.t) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const shift = ((newest - before.t) / windowMs) * width;
    if (shift <= 0 || shift > width / 4) return; // big jumps (seek, new snapshot) are not scrolls
    const duration = Math.max(120, Math.min(450, wall - before.wall));
    el.animate([{ transform: `translateX(${shift}px)` }, { transform: "translateX(0)" }], { duration, easing: "linear" });
  }, [newest, windowMs, width, scroll]);

  return <g ref={g}>{children}</g>;
}
