# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

F1 Companion is a personal race-day second screen: a Python backend ingests F1 live timing (or a replay / FastF1 session / bundled synthetic demo race) and streams state over SSE to a Next.js dashboard. `README.md` and `docs/SETUP.md` cover setup and features; `docs/DECISIONS.md` records what F1's endpoints actually do (tested), and `docs/DESIGN_SYSTEM.md` is the UI spec (colour, density, a11y rules).

## Commands

```bash
# one-time
python3 -m venv .venv && .venv/bin/pip install -r backend/requirements.txt
cd frontend && npm install

# run (two terminals). The backend MUST be started from backend/ or `f1live` won't import.
cd backend && ../.venv/bin/python -m f1live serve          # :8000, demo race by default
cd frontend && npm run dev                                 # :3000

# tests
cd backend && ../.venv/bin/python -m pytest -q
cd backend && ../.venv/bin/python -m pytest tests/test_merge.py::test_nested_dict_merge_keeps_untouched_keys -q   # single test
cd frontend && npm test                                    # vitest run
cd frontend && npx vitest run tests/merge.test.ts          # single file
cd frontend && npx tsc --noEmit && npm run lint            # typecheck + eslint

# browser checks (need both servers up, plus `pip install playwright && python -m playwright install chromium`)
.venv/bin/python scripts/screenshot.py --out shots         # every page at 390/1440 px, flags overflow
.venv/bin/python scripts/e2e_journey.py --out shots/e2e    # scripted journey; RESTARTS the backend

# regenerate the committed demo fixture
.venv/bin/python backend/scripts/generate_demo.py
```

- The backend has **no auto-reload**: restart it after editing Python. A restart also resets the active source to `F1_SOURCE` (default `demo`), so re-pick Live in the UI.
- Settings live in a repo-root `.env` (copy `.env.example`); real env vars win over it. The frontend reads only `frontend/.env.local` (`NEXT_PUBLIC_API_URL`).
- `frontend/AGENTS.md` warns that this Next.js (16.x) has breaking changes: read the relevant guide in `frontend/node_modules/next/dist/docs/` before writing Next-specific code.

## Architecture

```
sources (live SignalR | replay file | FastF1→messages) → TapSink (recorder) → StateStore → Hub → SSE /api/stream → browser
```

- **One source at a time, nothing downstream knows which.** `f1live/manager.py` owns the active `Source` (`run`/`stop`/`status`, in `f1live/sources/`) and the optional recorder; switching stops the old source, resets the store, starts the new one. Switching affects every open browser.
- **State** (`state.py` + `derive.py`): topics are decoded (`decode.py`, `.z` = base64 raw-deflate), deep-merged (`merge.py`), and derived data (lap history, circuit outline traced from positions, rolling telemetry, per-lap traces) is computed server-side. SSE events: `snapshot` (always first on a connection and after any reset/seek), `patch` (`{seq, changes}`, coalesced ~200 ms), `status`.
- **The merge rules exist twice**: `backend/f1live/merge.py` and `frontend/lib/merge.ts` (index-keyed lists, `_deleted`). Change one and change the other; each has its own test mirroring the other.
- **Frontend** (`frontend/lib/stream.ts` → `store.tsx`): a reconnecting EventSource that discards state on every connection and waits for a snapshot. The **TV delay is client-side** (`stream.ts` holds snapshots/patches back N seconds while live; status is never delayed), and a live feed is never held back by less than `SMOOTH_MS` (2.5 s). That floor feeds the **smooth-motion layer**: `stream.motion` (`lib/motion.ts`) records each car's position by feed timestamp *on arrival*, ahead of the delayed state, and `useCarMotion` (track map) and `SlideG` (telemetry chart) read `stream.playheadMs(rafTimestamp)` every frame, outside React, to interpolate. Live only: replays use the old CSS transition. `SMOOTH_MS` is sized from a measured live feed: samples come in ~1 s bursts, each up to ~1 s late, so the playhead must trail by a burst plus its lateness (1.5 s stalled the cars). The backend therefore publishes every timed Position sample in a message as `Position.Samples` (patches only, `[x, y]` per car; see `StateStore.drain_delta`), not just the newest; the browser reads them on arrival and falls back to the newest-only value when absent. Prefs, themes, favourites and layouts are all localStorage, per device.
- **Dashboard layouts** are data: `lib/workspace.ts` (pure model, 12-column grid of tiles, `WidgetType` union) drives `components/workspace/` and `components/widgets/`. Widgets in "fit mode" size rows from the tile's height via `useFitHeight` (`lib/fit.tsx`): anything marked `data-fit-reserve` is subtracted from the available height, so a fixed-height reserved block that wraps will overlap its siblings unless it is `shrink-0`.
- **F1 TV token**: stored in `data/credentials.json` by `credentials.py`, copied into `F1TV_TOKEN`, and never returned to the browser. Dashboard "Sign in" (`f1auth.py`) calls FastF1's internal `fastf1.internals.f1account.login` and keeps only the returned subscription JWT. Live connects and serves timing with *any* token (or none); F1 silently omits `CarData.z`/`Position.z` unless it is a real subscription token, so "Connected" does not mean telemetry works. `status.source.telemetry_available` and `missing_topics` are the ground truth.

## Gotchas

- `data/recordings/`, `data/fastf1-cache/`, `data/credentials.json` and `.env` are gitignored on purpose: real F1 data and tokens must never be committed. The committed demo race is synthetic (fictional drivers).
- `docs/` doubles as the GitHub Pages site (`index.html`, `styles.css`, `lap*.js` are the landing page; the markdown is rendered by GitHub Pages). Don't treat those files as app code.
- `main` is protected ("changes must be made through a pull request"); a push straight to `main` was accepted with that warning printed, so check before assuming it will keep working; use a PR when in doubt.
