"use client";

import { useMemo, useState } from "react";
import { OpenSources } from "../sources/OpenSources";
import { useFit } from "@/lib/fit";
import { useNow, useStream, useTimingStream } from "@/lib/store";
import { sampleAt } from "@/lib/telemetry";
import type { TimingState } from "@/lib/types";
import { EmptyState } from "../Panel";
import { DriverLine } from "./DriverLine";
import { CompactGauges, Gauges, type AeroInfo } from "./Gauges";
import { RollingChart } from "./RollingChart";
import { useTelemetryBuffer } from "./useTelemetryBuffer";
import { aeroRules, sessionKind, teamColour, towerRows } from "@/lib/timing";

const WINDOWS = [30_000, 60_000] as const;

function WindowToggle({ value, onChange }: { value: number; onChange: (ms: number) => void }) {
  return (
    <div role="group" aria-label="Chart time window" className="inline-flex gap-1 rounded-panel border border-line-strong p-0.5">
      {WINDOWS.map((ms) => {
        const on = ms === value;
        return (
          <button
            key={ms}
            type="button"
            aria-pressed={on}
            aria-label={`${ms / 1000} seconds`}
            onClick={() => onChange(ms)}
            className={`num min-h-11 min-w-12 rounded-chip px-2 text-small lg:min-h-9 ${
              on ? "bg-raised font-bold text-text shadow-[inset_0_-2px_0_var(--color-accent)]" : "text-muted hover:bg-raised/60"
            }`}
          >
            {ms / 1000} s
          </button>
        );
      })}
    </div>
  );
}

function TelemetryBody({ state, num, windowMs, onWindow, paused, compact, fill }: {
  state: TimingState;
  num: string;
  windowMs: number;
  onWindow: (ms: number) => void;
  paused: boolean;
  compact: boolean;
  /** Fit mode: the chart takes whatever height the tile has left. */
  fill: boolean;
}) {
  const { samples, backfilled, error } = useTelemetryBuffer(state, num);
  const driver = state.DriverList?.[num];
  const code = driver?.Tla ?? num;
  // Live, the buffer runs past the playhead (the chart clips it), so the readouts take the sample
  // at the playhead to agree with the chart's edge and the cars, and tick between patches.
  const stream = useTimingStream();
  const live = useStream().status?.source.kind === "live";
  useNow(live ? 250 : 60_000);
  const latest = sampleAt(samples, stream?.playheadMs() ?? null);
  // 2026 on: overtake mode is open to a car within a second of the one ahead (the tower's battle rule).
  const aero = useMemo<AeroInfo>(() => {
    const row = towerRows(state).find((r) => r.num === num);
    return { rules: aeroRules(state), overtake: sessionKind(state) === "race" && row ? row.battle : null };
  }, [state, num]);

  if (!latest) {
    if (!backfilled) return <p className="text-small text-muted">Loading recent telemetry for {code}…</p>;
    return (
      <EmptyState>
        {error
          ? `Couldn't load the last minute of telemetry for ${code}. ${/[.?!]$/.test(error) ? error : `${error}.`} New samples appear here as soon as the feed sends them.`
          : `No car data for ${code} yet. Speed, throttle and brake appear here as soon as the feed sends samples for this car.`}
      </EmptyState>
    );
  }

  if (compact) {
    // Live-dashboard strip: fixed 30 s window, no toggle, chart about 120px tall.
    const ms = WINDOWS[0];
    return (
      <div className={`flex flex-col gap-3 ${fill ? "min-h-0 flex-1" : ""}`}>
        <CompactGauges sample={latest} aero={aero} />
        <div className={`flex flex-col gap-1 border-t border-line pt-2 ${fill ? "min-h-0 flex-1" : ""}`}>
          <h3 className="text-micro text-muted">
            Last <span className="num">{ms / 1000}</span> seconds
            {paused && <span className="ml-2 font-normal text-faint">(replay paused)</span>}
          </h3>
          <RollingChart samples={samples} windowMs={ms} colour={teamColour(driver)} code={code} compact fill={fill} />
        </div>
      </div>
    );
  }

  return (
    <div className={`flex flex-col gap-5 ${fill ? "min-h-0 flex-1" : ""}`}>
      <Gauges sample={latest} aero={aero} />
      <div className={`flex flex-col gap-2 border-t border-line pt-3 ${fill ? "min-h-0 flex-1" : ""}`}>
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-small font-semibold text-muted">
            Last <span className="num">{windowMs / 1000}</span> seconds
            {paused && <span className="ml-2 font-normal text-faint">(replay paused)</span>}
          </h3>
          <WindowToggle value={windowMs} onChange={onWindow} />
        </div>
        <RollingChart samples={samples} windowMs={windowMs} colour={teamColour(driver)} code={code} fill={fill} />
      </div>
    </div>
  );
}

/**
 * Selected driver's live telemetry: gauges plus a short rolling chart. `compact` is the
 * live-dashboard strip (one row of readouts, 30 s chart, no window toggle).
 */
export function TelemetryPanel({
  state,
  selected,
  compact = false,
}: {
  state: TimingState;
  selected: string | null;
  compact?: boolean;
}) {
  const { status, generation } = useStream();
  const [windowMs, setWindowMs] = useState<number>(WINDOWS[0]);
  const fit = useFit();

  if (!selected) {
    return <EmptyState>Select a driver in the timing tower to see their speed, gear, throttle and brake here.</EmptyState>;
  }

  const source = status?.source;
  const noToken = source?.kind === "live" && !state.Feed?.telemetry;

  return (
    <div className={`flex flex-col ${fit ? "h-full" : ""} ${compact ? "gap-3" : "gap-4"}`}>
      <DriverLine state={state} num={selected} compact={compact} />
      {noToken ? (
        <EmptyState>
          <p>Car telemetry needs an F1 TV token in live mode. Timing still works.</p>
          <OpenSources token>Add your F1 TV token</OpenSources>
        </EmptyState>
      ) : (
        <TelemetryBody
          key={`${selected}:${generation}`}
          state={state}
          num={selected}
          windowMs={windowMs}
          onWindow={setWindowMs}
          paused={source?.state === "paused"}
          compact={compact}
          fill={fit}
        />
      )}
    </div>
  );
}
