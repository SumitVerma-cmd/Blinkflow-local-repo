# BlinkFlow

Privacy-first adaptive eye-blink, approximate head-orientation, and opt-in typing-rhythm wellness assistant.

## Architecture & Entry Points

BlinkFlow follows a strict layered architecture keeping entry points thin and hardware/analytics concerns cleanly separated:

- **`server.ts` (Backend Entry Point)**:
  1. Loads runtime configuration (`loadRuntimeConfig()` + `src/blinkflow/config.ts`).
  2. Initializes the local numerical telemetry repository (`initializeRepository()` in `src/server/repository.ts`).
  3. Starts Express `/api/*` endpoints and Vite/static SPA serving (`createAppServer()`), with `SIGINT`/`SIGTERM` graceful socket and listener shutdown.
- **`src/main.tsx` & `src/App.tsx` (Frontend Entry Points)**:
  - Mounts the React dashboard wired to the singleton `ApplicationController` via `src/blinkflow/application/useBlinkFlowController.ts` so UI reruns and React StrictMode double-mounts never open duplicate webcam streams or keyboard listeners.
  - Registers `beforeunload` / `pagehide` hooks for clean sensor and timer teardown.
- **`src/blinkflow/application/controller.ts` (`ApplicationController`)**:
  - Serializes `Start`, `Pause`, `Resume`, `Stop`, `Consent`, and `Shutdown` commands; isolates sensor/storage faults; separates `null` (unavailable) from `0` readings; and isolates **Demo Mode** (`'demo'`) data and baselines from **Live Mode** (`'live'`).
- **Domain Subsystems (`src/blinkflow/`)**:
  - `vision/` — Ephemeral in-memory webcam capture, `EyeAnalyzer` (EAR smoothing, blink rate, PERCLOS), simulation feed, and `VisionAdapter`.
  - `behaviour/` — Opt-in, key-content-blind `TypingMonitor` (inter-keystroke timing only).
  - `intelligence/` — `PersonalBaselineManager`, `BehaviouralAnalyzer`, and `BreakScheduler`.
  - `components/` — Live Monitor, Trends & History (Live/Demo filtered), and Privacy & Settings views.

---

## Launch Procedure

### Prerequisites
- Node.js 20+ and `npm`

### 1. Install Dependencies
```bash
npm install
```

### 2. Run in Development Mode
```bash
npm run dev
```
Open **`http://localhost:3000`** in a modern browser.
- The server logs `BlinkFlow server listening on http://0.0.0.0:3000`.
- Press `Ctrl+C` (`SIGINT`) or send `SIGTERM` for graceful shutdown.

### 3. Build & Run in Production Mode
```bash
npm run build
npm start
```

---

## Live Mode vs. Demo Mode (Unavailable Camera Fallback)

- **Live Webcam (`live`)**: Requests in-browser `getUserMedia` access on explicit **Start Monitoring**. All frames stay transiently in memory; if permission is denied or no camera is available, the session enters `degraded` state cleanly without crashing.
- **Demo Mode (`demo`)**: Works without camera hardware using deterministic simulated desk signals (`Normal Reading`, `Sustained Focus`, `Head Orientation Shift`, `Occluded / No Face`).
- **Strict Isolation**: Every session, telemetry record, break event, and baseline is tagged (`dataOrigin: 'live' | 'demo'`), displayed with unmistakable Demo Mode notices, stored under separate baseline keys (`default` vs. `demo`), and filterable in **Trends & History** so demo readings are never confused with live measurements.

---

## Verification & Quality Checks

```bash
# Run automated lifecycle, privacy, contract, isolation, and server tests
npm test

# TypeScript static type check
npm run lint

# Production bundle build
npm run build
```

---

## Privacy & Scientific Boundaries

- Webcam frames remain strictly in browser memory and are never saved to disk or transmitted externally.
- Keyboard timing monitoring is disabled by default (`NO_CONSENT`), requires explicit user opt-in, and never inspects or stores typed characters or key codes.
- BlinkFlow provides non-diagnostic wellness indicators relative to your personal baseline; blink counts and head orientation do not diagnose medical conditions or neck fatigue, and typing inactivity never assumes availability.
