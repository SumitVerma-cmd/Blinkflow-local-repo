import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createAppServer, loadRuntimeConfig } from '../server';
import {
  ApplicationController,
  getSharedApplicationController,
  resetSharedApplicationController,
  TypingMonitorProtocol,
} from '../src/blinkflow/application/controller';
import {
  BackgroundNotifier,
  DEFAULT_DOCUMENT_TITLE,
  NotificationLike,
} from '../src/blinkflow/application/backgroundNotifier';
import { startBackgroundTicker } from '../src/blinkflow/application/backgroundTicker';
import {
  HydratedStorageState,
  TelemetryStoragePort,
} from '../src/blinkflow/application/storagePort';
import { TypingMonitor } from '../src/blinkflow/behaviour/typingMonitor';
import { BlinkFlowConfig, defaultConfig } from '../src/blinkflow/config';
import { PersonalBaselineManager } from '../src/blinkflow/intelligence/baseline';
import { BehaviouralAnalyzer } from '../src/blinkflow/intelligence/behaviouralAnalyzer';
import { BreakScheduler } from '../src/blinkflow/intelligence/breakScheduler';
import {
  BehaviouralAnalysis,
  BehaviouralState,
  BreakAction,
  BreakRecommendation,
  BreakUrgency,
  CalibrationStatus,
  DataOrigin,
  EyeActivity,
  HeadPose,
  PersonalBaseline,
  SensorSnapshot,
  SensorStatus,
  SessionStatus,
  SessionSummary,
  SettingValue,
  TelemetryRecord,
} from '../src/blinkflow/models';
import { VisionAdapter, VisionAdapterProtocol } from '../src/blinkflow/vision/adapter';
import { EyeAnalyzer } from '../src/blinkflow/vision/eyeAnalyzer';
import {
  computeEyeAspectRatio,
  extractBlinkBlendshapeScore,
  extractHeadPoseFromMatrix,
  LandmarkPoint,
  LEFT_EYE_INDICES,
  RIGHT_EYE_INDICES,
} from '../src/blinkflow/vision/faceTracker';
import { initializeRepository, SQLiteRepository } from '../src/server/repository';

class InMemoryTelemetryStorage implements TelemetryStoragePort {
  public baseline: PersonalBaseline | null = null;
  public demoBaseline: PersonalBaseline | null = null;
  public sessions: SessionSummary[] = [];
  public telemetry: TelemetryRecord[] = [];
  public breaks: Array<{
    sessionId: string;
    dataOrigin?: DataOrigin;
    recommendation: BreakRecommendation;
  }> = [];
  public settings: Record<string, SettingValue> = {};
  public shouldFailWrites = false;

  async loadInitialState(): Promise<HydratedStorageState | null> {
    return {
      baseline: this.baseline,
      demoBaseline: this.demoBaseline,
      sessions: [...this.sessions],
      recentTelemetry: [...this.telemetry],
      breakHistory: [...this.breaks],
      settings: { ...this.settings },
    };
  }

  async saveSession(summary: SessionSummary): Promise<void> {
    if (this.shouldFailWrites) {
      throw new Error('simulated storage write error');
    }
    const idx = this.sessions.findIndex((s) => s.sessionId === summary.sessionId);
    if (idx >= 0) {
      this.sessions[idx] = summary;
    } else {
      this.sessions.unshift(summary);
    }
  }

  async saveTelemetry(
    sessionId: string,
    snapshot: SensorSnapshot,
    analysis: BehaviouralAnalysis | null
  ): Promise<TelemetryRecord | null> {
    if (this.shouldFailWrites) {
      throw new Error('simulated telemetry write error');
    }
    const record: TelemetryRecord = {
      recordId: this.telemetry.length + 1,
      sessionId,
      dataOrigin: snapshot.dataOrigin ?? 'live',
      timestamp: snapshot.timestamp,
      snapshot,
      analysis,
    };
    this.telemetry.push(record);
    return record;
  }

  async saveBaseline(baseline: PersonalBaseline): Promise<void> {
    if (this.shouldFailWrites) {
      throw new Error('simulated baseline write error');
    }
    if (baseline.baselineId === 'demo' || baseline.dataOrigin === 'demo') {
      this.demoBaseline = baseline;
    } else {
      this.baseline = baseline;
    }
  }

  async saveBreakRecommendation(
    sessionId: string,
    recommendation: BreakRecommendation,
    dataOrigin?: DataOrigin
  ): Promise<void> {
    if (this.shouldFailWrites) {
      throw new Error('simulated break write error');
    }
    this.breaks.unshift({
      sessionId,
      dataOrigin: dataOrigin ?? 'live',
      recommendation,
    });
  }

  async saveSettings(settings: Record<string, SettingValue>): Promise<void> {
    if (this.shouldFailWrites) {
      throw new Error('simulated settings write error');
    }
    this.settings = { ...this.settings, ...settings };
  }

  async deleteAllData(): Promise<void> {
    this.baseline = null;
    this.demoBaseline = null;
    this.sessions = [];
    this.telemetry = [];
    this.breaks = [];
    this.settings = {};
  }
}

class MockVisionAdapter implements VisionAdapterProtocol {
  public startCount = 0;
  public stopCount = 0;
  public pollCount = 0;
  public startStatus: SensorStatus = SensorStatus.ACTIVE;
  public throwOnStart = false;
  public throwOnPoll = false;
  public nextFrameOverride: {
    eyeActivity: EyeActivity;
    headPose: HeadPose;
    status: SensorStatus;
  } | null = null;
  private status: SensorStatus = SensorStatus.DISABLED;

  start(): SensorStatus {
    this.startCount += 1;
    if (this.throwOnStart) {
      throw new Error('camera driver crash');
    }
    this.status = this.startStatus;
    return this.status;
  }

  poll(): { eyeActivity: EyeActivity; headPose: HeadPose; status: SensorStatus } {
    this.pollCount += 1;
    if (this.throwOnPoll) {
      throw new Error('frame decode crash');
    }
    if (this.nextFrameOverride) {
      return this.nextFrameOverride;
    }
    const ts = new Date().toISOString();
    return {
      status: this.status,
      eyeActivity: {
        timestamp: ts,
        status: this.status,
        earLeft: this.status === SensorStatus.ACTIVE ? 0.29 : null,
        earRight: this.status === SensorStatus.ACTIVE ? 0.29 : null,
        earMean: this.status === SensorStatus.ACTIVE ? 0.29 : null,
        blinkDetected: this.status === SensorStatus.ACTIVE ? false : null,
        blinkCount: this.status === SensorStatus.ACTIVE ? 4 : null,
        blinkRatePerMin: this.status === SensorStatus.ACTIVE ? 16 : null,
        meanBlinkDurationMs: this.status === SensorStatus.ACTIVE ? 180 : null,
        perclos: this.status === SensorStatus.ACTIVE ? 0.04 : null,
        confidence: this.status === SensorStatus.ACTIVE ? 0.92 : 0,
      },
      headPose: {
        timestamp: ts,
        status: this.status,
        pitchDeg: this.status === SensorStatus.ACTIVE ? 2.0 : null,
        yawDeg: this.status === SensorStatus.ACTIVE ? 1.5 : null,
        rollDeg: this.status === SensorStatus.ACTIVE ? 0.5 : null,
        postureDeviationDeg: this.status === SensorStatus.ACTIVE ? 2.55 : null,
        confidence: this.status === SensorStatus.ACTIVE ? 0.9 : 0,
      },
    };
  }

  getStatus(): SensorStatus {
    return this.status;
  }

  stop(): void {
    this.stopCount += 1;
    this.status = SensorStatus.DISABLED;
  }
}

function makeTestConfig(): BlinkFlowConfig {
  const cfg = defaultConfig();
  cfg.calibration.minSamples = 3;
  cfg.calibration.warmupDurationSec = 1;
  cfg.windows.telemetryFlushIntervalSec = 1;
  return cfg;
}

describe('ApplicationController lifecycle, consent, contracts, isolation, and entry points', () => {
  it('starts in IDLE without activating hardware and preserves singleton identity', async () => {
    await resetSharedApplicationController();

    const vision = new MockVisionAdapter();
    const cfg = makeTestConfig();
    const typing = new TypingMonitor(cfg.windows, cfg.privacy);
    const storage = new InMemoryTelemetryStorage();

    const controller = new ApplicationController(cfg, {
      visionAdapter: vision,
      typingMonitor: typing,
      storage,
      enableTimers: false,
    });

    const initial = controller.getStateSnapshot();
    assert.equal(initial.sessionStatus, SessionStatus.IDLE);
    assert.equal(initial.cameraStatus, SensorStatus.DISABLED);
    assert.equal(initial.typingStatus, SensorStatus.NO_CONSENT);
    assert.equal(initial.typingConsentGranted, false);
    assert.equal(initial.latestSnapshot, null);
    assert.equal(vision.startCount, 0);
    assert.equal(vision.pollCount, 0);

    assert.equal(controller.getStateSnapshot(), initial);
    const s1 = getSharedApplicationController(cfg);
    const s2 = getSharedApplicationController(cfg);
    assert.equal(s1, s2);
    assert.equal(s1.getStateSnapshot().sessionStatus, SessionStatus.IDLE);
    await resetSharedApplicationController();
  });

  it('prevents duplicate sessions/hardware starts and handles pause/resume/stop cleanly', async () => {
    const vision = new MockVisionAdapter();
    const cfg = makeTestConfig();
    const typing = new TypingMonitor(cfg.windows, cfg.privacy);
    const storage = new InMemoryTelemetryStorage();

    const controller = new ApplicationController(cfg, {
      visionAdapter: vision,
      typingMonitor: typing,
      storage,
      enableTimers: false,
    });

    assert.equal(await controller.pauseMonitoring(), SessionStatus.IDLE);
    assert.equal(await controller.resumeMonitoring(), SessionStatus.IDLE);

    const [r1, r2] = await Promise.all([
      controller.startMonitoring(),
      controller.startMonitoring(),
    ]);
    assert.equal(r1, SessionStatus.RUNNING);
    assert.equal(r2, SessionStatus.RUNNING);
    assert.equal(vision.startCount, 1);

    const firstSessionId = controller.getStateSnapshot().sessionSummary?.sessionId;
    assert.ok(firstSessionId);

    await controller.startMonitoring();
    assert.equal(vision.startCount, 1);
    assert.equal(
      controller.getStateSnapshot().sessionSummary?.sessionId,
      firstSessionId
    );

    assert.equal(await controller.pauseMonitoring(), SessionStatus.PAUSED);
    assert.equal(vision.stopCount, 1);
    assert.equal(controller.getStateSnapshot().cameraStatus, SensorStatus.PAUSED);

    assert.equal(await controller.resumeMonitoring(), SessionStatus.RUNNING);
    assert.equal(vision.startCount, 2);

    const summary = await controller.stopMonitoring();
    assert.ok(summary);
    assert.equal(summary.sessionId, firstSessionId);
    assert.equal(summary.status, SessionStatus.COMPLETED);
    assert.ok(summary.endedAt !== null);
    assert.equal(vision.stopCount, 2);
    assert.equal(controller.getStateSnapshot().sessionStatus, SessionStatus.IDLE);
    assert.equal(controller.getHistoryView().sessionsHistory.length, 1);
  });

  it('enforces explicit typing consent and guarantees character-blind storage', async () => {
    const vision = new MockVisionAdapter();
    const cfg = makeTestConfig();
    const typing = new TypingMonitor(cfg.windows, cfg.privacy);
    const storage = new InMemoryTelemetryStorage();

    const controller = new ApplicationController(cfg, {
      visionAdapter: vision,
      typingMonitor: typing,
      storage,
      enableTimers: false,
    });

    await controller.startMonitoring();
    assert.equal(controller.getStateSnapshot().typingConsentGranted, false);
    assert.equal(typing.hasConsent(), false);

    assert.equal(typing.recordSimulatedKeystroke(Date.now()), false);
    const baseMs = Date.now();
    controller.stepOnce(baseMs);
    const noConsentSnap = controller.getStateSnapshot().latestSnapshot!;
    assert.equal(noConsentSnap.typingStatus, SensorStatus.NO_CONSENT);
    assert.equal(noConsentSnap.typingActivity?.consentGranted, false);
    assert.equal(noConsentSnap.typingActivity?.meanIkiMs, null);
    assert.equal(noConsentSnap.typingActivity?.keyEventsCount, null);
    assert.equal(noConsentSnap.typingActivity?.typingRateKeysPerMin, null);
    assert.equal(noConsentSnap.typingActivity?.confidence, 0);

    const consentStatus = await controller.setTypingConsent(true);
    assert.equal(consentStatus, SensorStatus.ACTIVE);
    assert.equal(controller.getStateSnapshot().typingConsentGranted, true);

    const t0 = baseMs + 2000;
    for (let i = 0; i < 6; i += 1) {
      assert.equal(typing.recordSimulatedKeystroke(t0 + i * 200), true);
    }
    controller.stepOnce(t0 + 1100);

    const activeSnap = controller.getStateSnapshot().latestSnapshot!;
    assert.equal(activeSnap.typingActivity?.consentGranted, true);
    assert.equal(activeSnap.typingActivity?.keyEventsCount, 6);
    assert.equal(activeSnap.typingActivity?.meanIkiMs, 200);

    await controller.setTypingConsent(false);
    const revokedState = controller.getStateSnapshot();
    assert.equal(revokedState.typingConsentGranted, false);
    assert.equal(revokedState.typingStatus, SensorStatus.NO_CONSENT);
    assert.equal(revokedState.latestSnapshot?.typingActivity?.meanIkiMs, null);
    assert.equal(revokedState.latestSnapshot?.typingActivity?.keyEventsCount, null);

    await controller.stopMonitoring();

    const serialized = JSON.stringify({
      state: controller.getStateSnapshot(),
      telemetry: storage.telemetry,
      sessions: storage.sessions,
    });
    for (const forbidden of [
      '"keyCode"',
      '"typedText"',
      '"characters"',
      '"frameBuffer"',
      '"rawFrame"',
      '"pixels"',
    ]) {
      assert.equal(serialized.includes(forbidden), false);
    }
  });

  it('distinguishes missing (null) measurements from genuine zero measurements', async () => {
    const vision = new MockVisionAdapter();
    const cfg = makeTestConfig();
    const typing = new TypingMonitor(cfg.windows, cfg.privacy);
    const storage = new InMemoryTelemetryStorage();

    const controller = new ApplicationController(cfg, {
      visionAdapter: vision,
      typingMonitor: typing,
      storage,
      enableTimers: false,
    });

    await controller.startMonitoring();

    const ts = Date.now();
    vision.nextFrameOverride = {
      status: SensorStatus.FACE_NOT_DETECTED,
      eyeActivity: {
        timestamp: new Date(ts).toISOString(),
        status: SensorStatus.FACE_NOT_DETECTED,
        earLeft: null,
        earRight: null,
        earMean: null,
        blinkDetected: null,
        blinkCount: null,
        blinkRatePerMin: null,
        meanBlinkDurationMs: null,
        perclos: null,
        confidence: 0,
      },
      headPose: {
        timestamp: new Date(ts).toISOString(),
        status: SensorStatus.FACE_NOT_DETECTED,
        pitchDeg: null,
        yawDeg: null,
        rollDeg: null,
        postureDeviationDeg: null,
        confidence: 0,
      },
    };

    const snap1State = controller.stepOnce(ts + 100);
    assert.equal(snap1State.sessionStatus, SessionStatus.RUNNING);
    assert.equal(snap1State.latestSnapshot?.eyeActivity?.blinkRatePerMin, null);
    assert.equal(snap1State.latestSnapshot?.eyeActivity?.earMean, null);
    assert.equal(snap1State.latestSnapshot?.headPose?.postureDeviationDeg, null);
    assert.equal(
      snap1State.behaviouralAnalysis?.state,
      BehaviouralState.INSUFFICIENT_DATA
    );
    assert.equal(snap1State.behaviouralAnalysis?.focusLoadScore, null);
    assert.equal(snap1State.sessionSummary?.meanBlinkRatePerMin, null);
    assert.equal(snap1State.sessionSummary?.meanEar, null);

    vision.nextFrameOverride = {
      status: SensorStatus.ACTIVE,
      eyeActivity: {
        timestamp: new Date(ts + 1600).toISOString(),
        status: SensorStatus.ACTIVE,
        earLeft: 0.28,
        earRight: 0.28,
        earMean: 0.28,
        blinkDetected: false,
        blinkCount: 0,
        blinkRatePerMin: 0,
        meanBlinkDurationMs: null,
        perclos: 0,
        confidence: 0.94,
      },
      headPose: {
        timestamp: new Date(ts + 1600).toISOString(),
        status: SensorStatus.ACTIVE,
        pitchDeg: 0,
        yawDeg: 0,
        rollDeg: 0,
        postureDeviationDeg: 0,
        confidence: 0.94,
      },
    };

    const snap2State = controller.stepOnce(ts + 1600);
    assert.equal(snap2State.latestSnapshot?.eyeActivity?.blinkRatePerMin, 0);
    assert.equal(snap2State.sessionSummary?.meanBlinkRatePerMin, 0);
    assert.equal(snap2State.sessionSummary?.meanPostureDeviationDeg, 0);

    await controller.stopMonitoring();
  });

  it('isolates camera, typing, and storage faults without crashing and supports abrupt shutdown', async () => {
    const vision = new MockVisionAdapter();
    vision.startStatus = SensorStatus.PERMISSION_DENIED;
    const cfg = makeTestConfig();
    const storage = new InMemoryTelemetryStorage();
    storage.shouldFailWrites = true;

    let typingStartCalled = 0;
    const faultyTyping: TypingMonitorProtocol = {
      setConsent: () => SensorStatus.ACTIVE,
      start: () => {
        typingStartCalled += 1;
        throw new Error('keyboard hook unavailable');
      },
      pause: () => SensorStatus.PAUSED,
      resume: () => SensorStatus.ACTIVE,
      stop: () => {
        throw new Error('stop error ignored');
      },
      getStatus: () => SensorStatus.ACTIVE,
      hasConsent: () => true,
      getActivity: () => {
        throw new Error('getActivity error isolated');
      },
    };

    const controller = new ApplicationController(cfg, {
      visionAdapter: vision,
      typingMonitor: faultyTyping,
      storage,
      enableTimers: false,
    });

    const startStatus = await controller.startMonitoring();
    assert.equal(startStatus, SessionStatus.DEGRADED);
    assert.equal(typingStartCalled, 1);
    assert.equal(controller.getStateSnapshot().cameraStatus, SensorStatus.PERMISSION_DENIED);
    assert.equal(controller.getStateSnapshot().typingStatus, SensorStatus.ERROR);
    assert.ok(controller.getStateSnapshot().lastError);

    vision.throwOnPoll = true;
    const afterPollErr = controller.stepOnce(Date.now() + 1500);
    assert.equal(afterPollErr.cameraStatus, SensorStatus.ERROR);
    assert.equal(afterPollErr.sessionStatus, SessionStatus.DEGRADED);
    assert.equal(afterPollErr.latestSnapshot?.typingActivity?.status, SensorStatus.ERROR);
    assert.equal(afterPollErr.latestSnapshot?.typingActivity?.meanIkiMs, null);

    await controller.shutdown();
    await controller.shutdown();
    assert.equal(controller.getStateSnapshot().sessionStatus, SessionStatus.IDLE);
    assert.ok(vision.stopCount >= 1);
  });

  it('connects Person 1 VisionAdapter, Person 2 intelligence, and Person 3 storage end-to-end while isolating Demo Mode', async () => {
    const cfg = makeTestConfig();
    const visionAdapter = new VisionAdapter(cfg);
    visionAdapter.setMode('simulation');
    visionAdapter.setScenario('normal_reading');

    const typing = new TypingMonitor(cfg.windows, cfg.privacy);
    const liveBaselineManager = new PersonalBaselineManager(
      cfg.calibration,
      cfg.confidence,
      null,
      'default'
    );
    const demoBaselineManager = new PersonalBaselineManager(
      cfg.calibration,
      cfg.confidence,
      null,
      'demo'
    );
    const analyzer = new BehaviouralAnalyzer(
      cfg.windows,
      cfg.confidence,
      cfg.calibration
    );
    const scheduler = new BreakScheduler(cfg.notifications, cfg.confidence);
    const storage = new InMemoryTelemetryStorage();

    const controller = new ApplicationController(cfg, {
      visionAdapter,
      typingMonitor: typing,
      baselineManager: liveBaselineManager,
      demoBaselineManager,
      behaviouralAnalyzer: analyzer,
      breakScheduler: scheduler,
      storage,
      enableTimers: false,
    });

    await controller.hydrate();
    await controller.startMonitoring();

    const startMs = Date.now();
    controller.stepOnce(startMs);
    controller.stepOnce(startMs + 600);
    controller.stepOnce(startMs + 1300);
    controller.stepOnce(startMs + 2000);

    const calibratedState = controller.getStateSnapshot();
    assert.equal(calibratedState.dataOrigin, 'demo');
    assert.equal(calibratedState.isDemoMode, true);
    assert.equal(calibratedState.baseline?.status, CalibrationStatus.CALIBRATED);
    assert.equal(calibratedState.baseline?.baselineId, 'demo');
    assert.equal(calibratedState.baseline?.dataOrigin, 'demo');

    // Live baseline MUST remain completely untouched by Demo Mode runs
    const untouchedLiveBaseline = controller.getBaselineByOrigin('live');
    assert.equal(untouchedLiveBaseline.status, CalibrationStatus.UNINITIALIZED);
    assert.equal(untouchedLiveBaseline.sampleCount, 0);
    // Allow async background telemetry/baseline flush microtask to settle
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(storage.baseline, null);
    assert.ok(storage.demoBaseline !== null);

    assert.ok(calibratedState.behaviouralAnalysis !== null);
    assert.ok(calibratedState.explanation !== null);
    assert.ok(storage.telemetry.length >= 1);
    assert.equal(storage.telemetry[0].dataOrigin, 'demo');

    controller.setSimulationScenario('posture_drift');
    controller.stepOnce(startMs + 3500);
    controller.calibrateNeutralHeadPose();

    const manualRec = await controller.suggestManualBreak(25);
    assert.equal(manualRec.shouldNotify, true);
    assert.equal(manualRec.recommendedBreakSec, 25);

    const acceptedRec = await controller.handleBreakAction(BreakAction.ACCEPTED);
    assert.ok(acceptedRec);
    assert.equal(storage.breaks.length >= 2, true);
    assert.equal(storage.breaks[0].dataOrigin, 'demo');

    const summary = await controller.stopMonitoring();
    assert.ok(summary);
    assert.equal(summary.dataOrigin, 'demo');
    assert.equal(summary.breaksSuggested >= 1, true);
    assert.equal(summary.breaksAccepted, 1);

    await controller.clearAllData();
    assert.equal(
      controller.getStateSnapshot().baseline?.status,
      CalibrationStatus.UNINITIALIZED
    );
    assert.equal(controller.getHistoryView().sessionsHistory.length, 0);
    assert.equal(storage.sessions.length, 0);
  });

  it('splits degraded live session into tagged Demo Mode session without mixing records', async () => {
    const cfg = makeTestConfig();
    const visionAdapter = new VisionAdapter(cfg);
    // In Node headless environment navigator.mediaDevices is unavailable -> UNAVAILABLE
    visionAdapter.setMode('webcam');
    const storage = new InMemoryTelemetryStorage();

    const controller = new ApplicationController(cfg, {
      visionAdapter,
      storage,
      enableTimers: false,
    });

    const startStatus = await controller.startMonitoring();
    assert.equal(startStatus, SessionStatus.DEGRADED);
    assert.equal(controller.getStateSnapshot().dataOrigin, 'live');
    assert.equal(controller.getStateSnapshot().isDemoMode, false);
    assert.equal(controller.getStateSnapshot().cameraStatus, SensorStatus.UNAVAILABLE);

    // Fallback mid-session to Demo Mode
    await controller.setVisionMode('simulation');
    const demoState = controller.getStateSnapshot();
    assert.equal(demoState.dataOrigin, 'demo');
    assert.equal(demoState.isDemoMode, true);
    assert.equal(demoState.sessionStatus, SessionStatus.RUNNING);
    assert.equal(demoState.cameraStatus, SensorStatus.ACTIVE);

    controller.stepOnce(Date.now() + 500);
    await controller.stopMonitoring();

    const history = controller.getHistoryView().sessionsHistory;
    assert.equal(history.length, 2);
    const origins = history.map((h) => h.dataOrigin).sort();
    assert.deepEqual(origins, ['demo', 'live']);
  });

  it('initializes server config, repository, /api/* live/demo partitioning, and shuts down cleanly', async () => {
    const config = loadRuntimeConfig({
      port: 0,
      host: '127.0.0.1',
      isProduction: false,
    });
    const repo = initializeRepository(
      { notificationsEnabled: true },
      { dbPath: ':memory:' }
    );
    const handle = await createAppServer({ config, repo, enableVite: false });
    const srv = await handle.start();
    const addr = srv.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const fetchJson = async (
      urlPath: string,
      init?: { method?: string; body?: unknown }
    ) => {
      return new Promise<{ status: number; json: Record<string, unknown> }>(
        (resolve, reject) => {
          const req = http.request(
            `${baseUrl}${urlPath}`,
            {
              method: init?.method ?? 'GET',
              headers: init?.body
                ? { 'Content-Type': 'application/json' }
                : undefined,
            },
            (res) => {
              let raw = '';
              res.on('data', (chunk) => {
                raw += chunk;
              });
              res.on('end', () => {
                resolve({
                  status: res.statusCode ?? 0,
                  json: JSON.parse(raw) as Record<string, unknown>,
                });
              });
            }
          );
          req.on('error', reject);
          if (init?.body) {
            req.write(JSON.stringify(init.body));
          }
          req.end();
        }
      );
    };

    try {
      const health = await fetchJson('/api/health');
      assert.equal(health.status, 200);
      assert.equal(health.json.status, 'ok');

      await fetchJson('/api/sessions', {
        method: 'POST',
        body: {
          sessionId: 'demo_1',
          dataOrigin: 'demo',
          startedAt: new Date().toISOString(),
          endedAt: null,
          status: SessionStatus.RUNNING,
          cameraEnabled: true,
          typingConsentEnabled: false,
          totalDurationSec: 5,
          activeMonitoringSec: 5,
          meanBlinkRatePerMin: 15,
          meanEar: 0.28,
          meanPostureDeviationDeg: 2,
          meanIkiMs: null,
          breaksSuggested: 0,
          breaksAccepted: 0,
          breaksSnoozed: 0,
          breaksDismissed: 0,
          confidence: 0.9,
        },
      });

      const liveSessions = await fetchJson('/api/sessions?origin=live');
      const demoSessions = await fetchJson('/api/sessions?origin=demo');
      assert.equal((liveSessions.json.sessions as unknown[]).length, 0);
      assert.equal((demoSessions.json.sessions as unknown[]).length, 1);
    } finally {
      await handle.shutdown();
      // Idempotent second shutdown must also resolve cleanly
      await handle.shutdown();
    }
  });

  it('computes aspect-ratio-corrected 6-point EAR, triggers real blinks, and extracts column-major 3D head pose', () => {
    const buildLandmarksForEyeOpening = (
      verticalOffset: number,
      aspectRatio = 1
    ): LandmarkPoint[] => {
      const pts: LandmarkPoint[] = Array.from({ length: 468 }, () => ({
        x: 0.5,
        y: 0.5,
      }));
      // Horizontal width in pixel-normalized space = 0.1 / aspectRatio -> scaled X diff = 0.1
      const dx = 0.05 / aspectRatio;
      const setEye = (
        indices: readonly [number, number, number, number, number, number],
        cx: number,
        cy: number
      ) => {
        pts[indices[0]] = { x: cx - dx, y: cy };
        pts[indices[1]] = { x: cx - dx * 0.35, y: cy - verticalOffset };
        pts[indices[2]] = { x: cx + dx * 0.35, y: cy - verticalOffset };
        pts[indices[3]] = { x: cx + dx, y: cy };
        pts[indices[4]] = { x: cx + dx * 0.35, y: cy + verticalOffset };
        pts[indices[5]] = { x: cx - dx * 0.35, y: cy + verticalOffset };
      };
      setEye(RIGHT_EYE_INDICES, 0.35, 0.45);
      setEye(LEFT_EYE_INDICES, 0.65, 0.45);
      return pts;
    };

    // Open eye (2 * verticalOffset = 0.032, width = 0.10 -> EAR = 0.32) on 16:9 frame
    const openLandmarks = buildLandmarksForEyeOpening(0.016, 16 / 9);
    const openRight = computeEyeAspectRatio(
      openLandmarks,
      RIGHT_EYE_INDICES,
      16 / 9
    );
    const openLeft = computeEyeAspectRatio(
      openLandmarks,
      LEFT_EYE_INDICES,
      16 / 9
    );
    assert.ok(openRight !== null && Math.abs(openRight - 0.32) < 0.001);
    assert.ok(openLeft !== null && Math.abs(openLeft - 0.32) < 0.001);

    // Closed eye (EAR = 0.12)
    const closedLandmarks = buildLandmarksForEyeOpening(0.006, 16 / 9);
    const closedRight = computeEyeAspectRatio(
      closedLandmarks,
      RIGHT_EYE_INDICES,
      16 / 9
    );
    const closedLeft = computeEyeAspectRatio(
      closedLandmarks,
      LEFT_EYE_INDICES,
      16 / 9
    );
    assert.ok(closedRight !== null && Math.abs(closedRight - 0.12) < 0.001);

    // Non-finite landmark rejection
    const corrupted = [...openLandmarks];
    corrupted[RIGHT_EYE_INDICES[1]] = { x: Number.NaN, y: 0.4 };
    assert.equal(
      computeEyeAspectRatio(corrupted, RIGHT_EYE_INDICES, 16 / 9),
      null
    );

    // Feed real landmark EAR values into EyeAnalyzer and verify blink transition
    const cfg = makeTestConfig();
    const eyeAnalyzer = new EyeAnalyzer(cfg.vision, cfg.windows);
    const t0 = 1_700_000_000_000;
    eyeAnalyzer.analyzeScalarEar(openLeft, openRight, t0, SensorStatus.ACTIVE, 0.92);
    eyeAnalyzer.analyzeScalarEar(openLeft, openRight, t0 + 100, SensorStatus.ACTIVE, 0.92);
    eyeAnalyzer.analyzeScalarEar(closedLeft, closedRight, t0 + 200, SensorStatus.ACTIVE, 0.92);
    eyeAnalyzer.analyzeScalarEar(closedLeft, closedRight, t0 + 300, SensorStatus.ACTIVE, 0.92);
    eyeAnalyzer.analyzeScalarEar(closedLeft, closedRight, t0 + 360, SensorStatus.ACTIVE, 0.92);
    const reopen1 = eyeAnalyzer.analyzeScalarEar(
      openLeft,
      openRight,
      t0 + 440,
      SensorStatus.ACTIVE,
      0.92
    );
    const reopen2 = eyeAnalyzer.analyzeScalarEar(
      openLeft,
      openRight,
      t0 + 520,
      SensorStatus.ACTIVE,
      0.92
    );
    assert.equal(reopen1.blinkDetected || reopen2.blinkDetected, true);
    assert.equal(reopen2.blinkCount, 1);

    // Identity 4x4 column-major matrix -> zero head pose
    const identityPose = extractHeadPoseFromMatrix({
      rows: 4,
      columns: 4,
      data: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    });
    assert.deepEqual(identityPose, { pitchDeg: 0, yawDeg: 0, rollDeg: 0 });

    // Construct column-major R = Rz(10deg) * Ry(-20deg) * Rx(15deg)
    const p = (15 * Math.PI) / 180;
    const y = (-20 * Math.PI) / 180;
    const r = (10 * Math.PI) / 180;
    const cp = Math.cos(p), sp = Math.sin(p);
    const cy = Math.cos(y), sy = Math.sin(y);
    const cr = Math.cos(r), sr = Math.sin(r);

    const r00 = cy * cr;
    const r01 = sp * sy * cr - cp * sr;
    const r02 = cp * sy * cr + sp * sr;
    const r10 = cy * sr;
    const r11 = sp * sy * sr + cp * cr;
    const r12 = cp * sy * sr - sp * cr;
    const r20 = -sy;
    const r21 = sp * cy;
    const r22 = cp * cy;

    const rotPose = extractHeadPoseFromMatrix({
      rows: 4,
      columns: 4,
      // Column-major packing: col0=[r00,r10,r20,0], col1=[r01,r11,r21,0], col2=[r02,r12,r22,0]
      data: [r00, r10, r20, 0, r01, r11, r21, 0, r02, r12, r22, 0, 0, 0, -50, 1],
    });
    assert.ok(rotPose !== null);
    assert.ok(Math.abs(rotPose.pitchDeg - 15) < 0.05);
    assert.ok(Math.abs(rotPose.yawDeg - -20) < 0.05);
    assert.ok(Math.abs(rotPose.rollDeg - 10) < 0.05);

    assert.equal(extractHeadPoseFromMatrix(null), null);
    assert.equal(extractHeadPoseFromMatrix({ data: [1, 0, 0] }), null);
  });

  it('persists sessions, telemetry (stripping unconsented typing), isolated baselines, breaks, and settings across SQLite reopen', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkflow-sqlite-'));
    const dbPath = path.join(tmpDir, 'blinkflow.db');

    try {
      const repo1 = initializeRepository(
        { notificationsEnabled: true, enable202020Reminders: true },
        { dbPath }
      );

      repo1.saveSetting('notificationsEnabled', false);
      repo1.saveSession({
        sessionId: 'sess_persist_1',
        dataOrigin: 'live',
        startedAt: '2026-12-16T08:00:00.000Z',
        endedAt: '2026-12-16T08:15:00.000Z',
        status: SessionStatus.COMPLETED,
        cameraEnabled: true,
        typingConsentEnabled: false,
        totalDurationSec: 900,
        activeMonitoringSec: 880,
        meanBlinkRatePerMin: 14.2,
        meanEar: 0.29,
        meanPostureDeviationDeg: 3.1,
        meanIkiMs: null,
        breaksSuggested: 1,
        breaksAccepted: 1,
        breaksSnoozed: 0,
        breaksDismissed: 0,
        confidence: 0.91,
      });

      // Attempt saving telemetry with consentGranted=false -> SQLite must strip numbers
      repo1.saveTelemetrySummary(
        'sess_persist_1',
        {
          timestamp: '2026-12-16T08:05:00.000Z',
          dataOrigin: 'live',
          eyeActivity: null,
          headPose: null,
          typingActivity: {
            timestamp: '2026-12-16T08:05:00.000Z',
            consentGranted: false,
            status: SensorStatus.ACTIVE,
            windowDurationSec: 60,
            keyEventsCount: 42,
            activeTypingSec: 20,
            meanIkiMs: 185,
            ikiStdMs: 25,
            typingRateKeysPerMin: 110,
            pauseDurationSec: 1.5,
            confidence: 0.9,
          },
          cameraStatus: SensorStatus.ACTIVE,
          typingStatus: SensorStatus.NO_CONSENT,
          confidence: 0.9,
        },
        null
      );

      repo1.saveBaseline({
        baselineId: 'default',
        dataOrigin: 'live',
        status: CalibrationStatus.CALIBRATED,
        sampleCount: 15,
        warmupDurationSec: 25,
        baselineBlinkRatePerMin: 15.8,
        baselineEar: 0.295,
        baselineIkiMs: null,
        baselinePosturePitchDeg: 1.5,
        baselinePostureYawDeg: -0.4,
        updatedAt: '2026-12-16T08:15:00.000Z',
      });
      repo1.saveBaseline({
        baselineId: 'demo',
        dataOrigin: 'demo',
        status: CalibrationStatus.CALIBRATED,
        sampleCount: 12,
        warmupDurationSec: 20,
        baselineBlinkRatePerMin: 16.0,
        baselineEar: 0.288,
        baselineIkiMs: null,
        baselinePosturePitchDeg: 0,
        baselinePostureYawDeg: 0,
        updatedAt: '2026-12-16T08:15:00.000Z',
      });

      // Manual break logged with no parent session row must succeed
      assert.ok(repo1 instanceof SQLiteRepository);
      repo1.saveBreakRecommendation(
        'manual',
        {
          timestamp: '2026-12-16T08:16:00.000Z',
          shouldNotify: true,
          urgency: BreakUrgency.ADVISORY,
          reasonCode: 'manual_trigger',
          message: 'Take a 20s look away.',
          recommendedBreakSec: 20,
          cooldownRemainingSec: 0,
          deferredDueToTyping: false,
          confidence: 1,
        },
        'live'
      );

      repo1.close();

      // Reopen a brand new SQLiteRepository on the same disk file (simulating server restart)
      const repo2 = initializeRepository(
        { notificationsEnabled: true, enable202020Reminders: true },
        { dbPath }
      );
      try {
        // User preference must NOT be overwritten by default initializer
        assert.equal(repo2.getAllSettings().notificationsEnabled, false);
        assert.equal(repo2.getAllSettings().enable202020Reminders, true);

        const loadedSession = repo2.getSession('sess_persist_1');
        assert.ok(loadedSession);
        assert.equal(loadedSession.meanBlinkRatePerMin, 14.2);

        const telemetry = repo2.getSessionTelemetry('sess_persist_1');
        assert.equal(telemetry.length, 1);
        assert.equal(telemetry[0].snapshot.typingActivity?.meanIkiMs, null);
        assert.equal(telemetry[0].snapshot.typingActivity?.keyEventsCount, null);

        assert.equal(repo2.getBaseline('default')?.baselineBlinkRatePerMin, 15.8);
        assert.equal(repo2.getBaseline('demo')?.baselineBlinkRatePerMin, 16.0);
        assert.equal(repo2.getBreakHistory().length, 1);

        assert.equal(repo2.deleteSession('sess_persist_1'), true);
        assert.equal(repo2.getSessionTelemetry('sess_persist_1').length, 0);

        repo2.deleteAllData();
        assert.equal(repo2.getBaseline('default'), null);
        assert.equal(repo2.getBreakHistory().length, 0);
      } finally {
        repo2.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('captures rapid 30 FPS blinks, auto-calibrates narrow resting eyes, and uses blendshape probabilities', () => {
    // 1) Blendshape extraction check
    const blendScore = extractBlinkBlendshapeScore({
      categories: [
        { categoryName: 'jawOpen', score: 0.1 },
        { categoryName: 'eyeBlinkLeft', score: 0.62 },
        { categoryName: 'eyeBlinkRight', score: 0.58 },
      ],
    });
    assert.equal(blendScore, 0.6);
    assert.equal(extractBlinkBlendshapeScore(null), null);

    const cfg = makeTestConfig();
    assert.equal(cfg.vision.processingFps, 30);

    // 2) Rapid 30 FPS single-trough blink (open -> deep trough 33ms -> reopened)
    const fastAnalyzer = new EyeAnalyzer(cfg.vision, cfg.windows);
    let ts = 1_700_001_000_000;
    for (let i = 0; i < 6; i += 1) {
      const res = fastAnalyzer.analyzeScalarEar(0.31, 0.31, ts, SensorStatus.ACTIVE, 0.92, {
        blendshapeBlinkScore: 0.05,
      });
      assert.equal(res.blinkDetected, false);
      ts += 33;
    }
    const fastDrop = fastAnalyzer.analyzeScalarEar(0.14, 0.14, ts, SensorStatus.ACTIVE, 0.92, {
      blendshapeBlinkScore: 0.72,
    });
    assert.equal(fastDrop.blinkDetected, false);
    ts += 33;
    const fastReopen = fastAnalyzer.analyzeScalarEar(0.30, 0.30, ts, SensorStatus.ACTIVE, 0.92, {
      blendshapeBlinkScore: 0.08,
    });
    assert.equal(fastReopen.blinkDetected, true);
    assert.equal(fastReopen.blinkCount, 1);

    // 3) Auto-calibration for naturally narrow resting eyes (resting EAR ~0.225)
    const narrowAnalyzer = new EyeAnalyzer(cfg.vision, cfg.windows);
    ts = 1_700_002_000_000;
    for (let i = 0; i < 12; i += 1) {
      const steady = narrowAnalyzer.analyzeScalarEar(0.225, 0.225, ts, SensorStatus.ACTIVE, 0.9, {
        blendshapeBlinkScore: 0.06,
      });
      // Must NOT false-trigger while staring naturally at 0.225
      assert.equal(steady.blinkDetected, false);
      ts += 33;
    }
    assert.ok(
      narrowAnalyzer.getRestingEar() !== null &&
        Math.abs(narrowAnalyzer.getRestingEar()! - 0.225) < 0.015
    );
    // Genuine blink down from 0.225 to 0.135
    narrowAnalyzer.analyzeScalarEar(0.135, 0.135, ts, SensorStatus.ACTIVE, 0.9, {
      blendshapeBlinkScore: 0.58,
    });
    ts += 33;
    narrowAnalyzer.analyzeScalarEar(0.13, 0.13, ts, SensorStatus.ACTIVE, 0.9, {
      blendshapeBlinkScore: 0.68,
    });
    ts += 33;
    const narrowReopen = narrowAnalyzer.analyzeScalarEar(0.224, 0.224, ts, SensorStatus.ACTIVE, 0.9, {
      blendshapeBlinkScore: 0.08,
    });
    assert.equal(narrowReopen.blinkDetected, true);
    assert.equal(narrowReopen.blinkCount, 1);

    // 4) Blendshape-assisted detection under tilted head pitch where geometric EAR barely dips
    const tiltAnalyzer = new EyeAnalyzer(cfg.vision, cfg.windows);
    ts = 1_700_003_000_000;
    for (let i = 0; i < 8; i += 1) {
      tiltAnalyzer.analyzeScalarEar(0.26, 0.26, ts, SensorStatus.ACTIVE, 0.9, {
        blendshapeBlinkScore: 0.07,
      });
      ts += 33;
    }
    tiltAnalyzer.analyzeScalarEar(0.24, 0.24, ts, SensorStatus.ACTIVE, 0.9, {
      blendshapeBlinkScore: 0.62,
    });
    ts += 50;
    const tiltReopen = tiltAnalyzer.analyzeScalarEar(0.26, 0.26, ts, SensorStatus.ACTIVE, 0.9, {
      blendshapeBlinkScore: 0.1,
    });
    assert.equal(tiltReopen.blinkDetected, true);
    assert.equal(tiltReopen.blinkCount, 1);

    // 5) Sensitivity preset difference (Sensitive catches 0.36 blendshape, Strict does not)
    const sensAnalyzer = new EyeAnalyzer(cfg.vision, cfg.windows);
    sensAnalyzer.setSensitivity('sensitive');
    const strictAnalyzer = new EyeAnalyzer(cfg.vision, cfg.windows);
    strictAnalyzer.setSensitivity('strict');
    ts = 1_700_004_000_000;
    for (let i = 0; i < 5; i += 1) {
      sensAnalyzer.analyzeScalarEar(0.3, 0.3, ts, SensorStatus.ACTIVE, 0.9, {
        blendshapeBlinkScore: 0.05,
      });
      strictAnalyzer.analyzeScalarEar(0.3, 0.3, ts, SensorStatus.ACTIVE, 0.9, {
        blendshapeBlinkScore: 0.05,
      });
      ts += 33;
    }
    sensAnalyzer.analyzeScalarEar(0.255, 0.255, ts, SensorStatus.ACTIVE, 0.9, {
      blendshapeBlinkScore: 0.37,
    });
    strictAnalyzer.analyzeScalarEar(0.255, 0.255, ts, SensorStatus.ACTIVE, 0.9, {
      blendshapeBlinkScore: 0.37,
    });
    ts += 55;
    const sensDone = sensAnalyzer.analyzeScalarEar(0.3, 0.3, ts, SensorStatus.ACTIVE, 0.9, {
      blendshapeBlinkScore: 0.08,
    });
    const strictDone = strictAnalyzer.analyzeScalarEar(0.3, 0.3, ts, SensorStatus.ACTIVE, 0.9, {
      blendshapeBlinkScore: 0.08,
    });
    assert.equal(sensDone.blinkDetected, true);
    assert.equal(strictDone.blinkDetected, false);
  });

  it('persists and hydrates blinkSensitivity preference via ApplicationController', async () => {
    const cfg = makeTestConfig();
    const storage = new InMemoryTelemetryStorage();
    const visionAdapter1 = new VisionAdapter(cfg);
    const c1 = new ApplicationController(cfg, {
      visionAdapter: visionAdapter1,
      storage,
      enableTimers: false,
    });

    assert.equal(c1.getHistoryView().blinkSensitivity, 'balanced');
    await c1.setBlinkSensitivity('sensitive');
    assert.equal(c1.getHistoryView().blinkSensitivity, 'sensitive');
    assert.equal(storage.settings.blinkSensitivity, 'sensitive');

    const visionAdapter2 = new VisionAdapter(cfg);
    const c2 = new ApplicationController(cfg, {
      visionAdapter: visionAdapter2,
      storage,
      enableTimers: false,
    });
    await c2.hydrate();
    assert.equal(c2.getHistoryView().blinkSensitivity, 'sensitive');
  });

  it('triggers deduplicated desktop break notifications, focuses window on click, and restores tab title', () => {
    let title = DEFAULT_DOCUMENT_TITLE;
    let focusCount = 0;
    let permission: 'default' | 'granted' | 'denied' = 'granted';
    const spawned: Array<{ title: string; body: string; closed: boolean; instance: NotificationLike }> = [];

    const notifier = new BackgroundNotifier({
      getDocumentTitle: () => title,
      setDocumentTitle: (next) => {
        title = next;
      },
      getPermission: () => permission,
      focusWindow: () => {
        focusCount += 1;
      },
      createNotification: (nTitle, nBody) => {
        const record = {
          title: nTitle,
          body: nBody,
          closed: false,
          instance: {
            onclick: null as (() => void) | null,
            close: () => {
              record.closed = true;
            },
          },
        };
        spawned.push(record);
        return record.instance;
      },
    });

    const breakPrompt: BreakRecommendation = {
      timestamp: '2026-12-16T12:00:00.000Z',
      urgency: BreakUrgency.RECOMMENDED,
      shouldNotify: true,
      recommendedBreakSec: 20,
      reasonCode: 'elevated_focus_sustained',
      message: 'Take a 20s look away.',
      cooldownRemainingSec: 0,
      actionState: BreakAction.PENDING,
      confidence: 0.9,
    };

    // Visible tab -> no desktop popup
    assert.equal(
      notifier.maybeNotifyBreak({
        recommendation: breakPrompt,
        isTabHidden: false,
        enabled: true,
      }),
      false
    );
    assert.equal(spawned.length, 0);

    // Hidden tab + enabled + granted -> triggers once, deduplicates repeated ticks
    assert.equal(
      notifier.maybeNotifyBreak({
        recommendation: breakPrompt,
        isTabHidden: true,
        enabled: true,
      }),
      true
    );
    assert.equal(
      notifier.maybeNotifyBreak({
        recommendation: { ...breakPrompt, timestamp: '2026-12-16T12:00:01.500Z' },
        isTabHidden: true,
        enabled: true,
      }),
      false
    );
    assert.equal(spawned.length, 1);

    // Clicking notification focuses window and closes notification
    spawned[0].instance.onclick?.();
    assert.equal(focusCount, 1);
    assert.equal(spawned[0].closed, true);

    // Re-arms after shouldNotify clears
    assert.equal(
      notifier.maybeNotifyBreak({
        recommendation: { ...breakPrompt, shouldNotify: false },
        isTabHidden: true,
        enabled: true,
      }),
      false
    );
    assert.equal(
      notifier.maybeNotifyBreak({
        recommendation: breakPrompt,
        isTabHidden: true,
        enabled: true,
      }),
      true
    );
    assert.equal(spawned.length, 2);

    // Document title state synchronization
    notifier.syncDocumentTitle({
      sessionStatus: SessionStatus.RUNNING,
      isDemoMode: false,
      breakRecommendation: { ...breakPrompt, shouldNotify: false, urgency: BreakUrgency.NONE },
    });
    assert.equal(title, 'BlinkFlow · Monitoring');

    notifier.syncDocumentTitle({
      sessionStatus: SessionStatus.RUNNING,
      isDemoMode: true,
      breakRecommendation: { ...breakPrompt, shouldNotify: false, urgency: BreakUrgency.NONE },
    });
    assert.equal(title, 'BlinkFlow · Demo Active');

    notifier.syncDocumentTitle({
      sessionStatus: SessionStatus.PAUSED,
      isDemoMode: false,
      breakRecommendation: breakPrompt,
    });
    assert.equal(title, 'BlinkFlow · Paused');

    notifier.syncDocumentTitle({
      sessionStatus: SessionStatus.RUNNING,
      isDemoMode: false,
      breakRecommendation: breakPrompt,
    });
    assert.equal(title, '(Break Ready) BlinkFlow');

    notifier.syncDocumentTitle({
      sessionStatus: SessionStatus.RUNNING,
      isDemoMode: false,
      breakRecommendation: {
        ...breakPrompt,
        shouldNotify: false,
        urgency: BreakUrgency.IN_BREAK,
        cooldownRemainingSec: 18,
      },
    });
    assert.equal(title, '(Break 18s) BlinkFlow');

    notifier.clearNotificationState();
    assert.equal(title, DEFAULT_DOCUMENT_TITLE);
    assert.equal(spawned[1].closed, true);
  });

  it('stops background ticker intervals deterministically without leaks', async () => {
    let visionTicks = 0;
    let intelTicks = 0;
    const handle = startBackgroundTicker({
      visionIntervalMs: 20,
      intelligenceIntervalMs: 100,
      onVisionTick: () => {
        visionTicks += 1;
      },
      onIntelligenceTick: () => {
        intelTicks += 1;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 130));
    handle.stop();
    const frozenVision = visionTicks;
    const frozenIntel = intelTicks;
    assert.ok(frozenVision >= 2);
    assert.ok(frozenIntel >= 1);

    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(visionTicks, frozenVision);
    assert.equal(intelTicks, frozenIntel);
  });

  it('persists desktop notification toggle, updates backgroundStatus, and resets title on stop/shutdown', async () => {
    let title = DEFAULT_DOCUMENT_TITLE;
    const cfg = makeTestConfig();
    const storage = new InMemoryTelemetryStorage();
    const vision = new MockVisionAdapter();
    const notifier = new BackgroundNotifier({
      getDocumentTitle: () => title,
      setDocumentTitle: (next) => {
        title = next;
      },
      getPermission: () => 'granted',
      requestPermission: async () => 'granted',
    });

    const controller = new ApplicationController(cfg, {
      visionAdapter: vision,
      storage,
      notifier,
      enableTimers: false,
    });

    controller.setTabHidden(true);
    assert.equal(controller.getBackgroundStatus().isTabHidden, true);

    await controller.setDesktopNotificationsEnabled(true);
    assert.equal(controller.getBackgroundStatus().desktopNotificationsEnabled, true);
    assert.equal(storage.settings.desktopNotificationsEnabled, true);

    await controller.startMonitoring();
    assert.equal(title, 'BlinkFlow · Monitoring');

    await controller.stopMonitoring();
    assert.equal(title, DEFAULT_DOCUMENT_TITLE);

    // Hydrates desktopNotificationsEnabled cleanly in a new controller instance
    const controller2 = new ApplicationController(cfg, {
      visionAdapter: new MockVisionAdapter(),
      storage,
      notifier,
      enableTimers: false,
    });
    await controller2.hydrate();
    assert.equal(controller2.getBackgroundStatus().desktopNotificationsEnabled, true);
    await controller2.shutdown();
    assert.equal(title, DEFAULT_DOCUMENT_TITLE);
  });
});
