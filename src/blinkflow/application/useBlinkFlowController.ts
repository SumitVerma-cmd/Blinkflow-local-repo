import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AppStateSnapshot,
  BlinkSensitivityPreset,
  BreakAction,
  BreakRecommendation,
  DataOrigin,
  NotificationPreferences,
  SessionSummary,
  TelemetryRecord,
} from '../models';
import { VisionAdapter } from '../vision/adapter';
import { SimulationScenario, VisionInputMode } from '../vision/webcamEngine';
import {
  ControllerHistoryView,
  getSharedApplicationController,
} from './controller';

export interface BlinkFlowControllerHook {
  state: AppStateSnapshot;
  visionMode: VisionInputMode;
  simulationScenario: SimulationScenario;
  blinkSensitivity: BlinkSensitivityPreset;
  lastBlinkAtMs: number | null;
  preferences: NotificationPreferences;
  telemetryHistory: TelemetryRecord[];
  sessionsHistory: SessionSummary[];
  breakHistory: Array<{
    sessionId: string;
    dataOrigin?: DataOrigin;
    recommendation: BreakRecommendation;
  }>;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  continuousScreenSec: number;
  warmupProgress: { sampleProgress: number; timeProgress: number; overallProgress: number };
  startMonitoring: (modeOverride?: VisionInputMode) => Promise<void>;
  pauseMonitoring: () => void;
  resumeMonitoring: () => void;
  stopMonitoring: () => Promise<void>;
  setTypingConsent: (granted: boolean) => void;
  handleBreakAction: (action: BreakAction) => void;
  suggestManualBreak: () => void;
  resetBaseline: () => Promise<void>;
  setVisionMode: (mode: VisionInputMode) => Promise<void>;
  setSimulationScenario: (scenario: SimulationScenario) => void;
  setBlinkSensitivity: (preset: BlinkSensitivityPreset) => void;
  calibrateNeutralPose: () => void;
  updatePreferences: (next: NotificationPreferences) => Promise<void>;
  clearAllData: () => Promise<void>;
  simulateTypingBurst: () => void;
}

/**
 * Thin React hook bridging UI components to the singleton ApplicationController.
 *
 * All configuration loading, sensor orchestration, intelligence updates,
 * consent gating, demo/live baseline isolation, and persistence execute inside
 * ApplicationController outside React render cycles.
 */
export function useBlinkFlowController(): BlinkFlowControllerHook {
  const controller = getSharedApplicationController();
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const [state, setState] = useState<AppStateSnapshot>(() =>
    controller.getStateSnapshot()
  );
  const [history, setHistory] = useState<ControllerHistoryView>(() =>
    controller.getHistoryView()
  );

  const syncVideoElement = useCallback(() => {
    const videoEl = videoRef.current;
    const adapter = controller.getVisionAdapter();
    const stream = adapter instanceof VisionAdapter ? adapter.getStream() : null;
    if (!videoEl) return;
    if (stream && videoEl.srcObject !== stream) {
      videoEl.srcObject = stream;
      videoEl.play().catch(() => {});
    } else if (!stream && videoEl.srcObject !== null) {
      videoEl.srcObject = null;
    }
  }, [controller]);

  useEffect(() => {
    const adapter = controller.getVisionAdapter();
    if (adapter instanceof VisionAdapter) {
      adapter.attachVideoElementProvider(() => videoRef.current);
    }

    const unsubscribe = controller.subscribe((nextState, nextHistory) => {
      setState(nextState);
      setHistory(nextHistory);
      syncVideoElement();
    });

    setState(controller.getStateSnapshot());
    setHistory(controller.getHistoryView());
    syncVideoElement();
    void controller.hydrate();

    const handleCleanShutdown = () => {
      void controller.shutdown();
    };
    window.addEventListener('beforeunload', handleCleanShutdown);
    window.addEventListener('pagehide', handleCleanShutdown);

    return () => {
      unsubscribe();
      window.removeEventListener('beforeunload', handleCleanShutdown);
      window.removeEventListener('pagehide', handleCleanShutdown);
      if (adapter instanceof VisionAdapter) {
        adapter.attachVideoElementProvider(() => null);
      }
    };
  }, [controller, syncVideoElement]);

  const startMonitoring = useCallback(
    async (modeOverride?: VisionInputMode) => {
      if (modeOverride) {
        await controller.setVisionMode(modeOverride);
      }
      await controller.startMonitoring();
      syncVideoElement();
    },
    [controller, syncVideoElement]
  );

  const pauseMonitoring = useCallback(() => {
    void controller.pauseMonitoring().then(() => syncVideoElement());
  }, [controller, syncVideoElement]);

  const resumeMonitoring = useCallback(async () => {
    await controller.resumeMonitoring();
    syncVideoElement();
  }, [controller, syncVideoElement]);

  const stopMonitoring = useCallback(async () => {
    await controller.stopMonitoring();
    syncVideoElement();
  }, [controller, syncVideoElement]);

  const setTypingConsent = useCallback(
    (granted: boolean) => {
      void controller.setTypingConsent(granted);
    },
    [controller]
  );

  const handleBreakAction = useCallback(
    (action: BreakAction) => {
      void controller.handleBreakAction(action);
    },
    [controller]
  );

  const suggestManualBreak = useCallback(() => {
    void controller.suggestManualBreak();
  }, [controller]);

  const resetBaseline = useCallback(async () => {
    await controller.resetBaseline();
  }, [controller]);

  const setVisionMode = useCallback(
    async (mode: VisionInputMode) => {
      await controller.setVisionMode(mode);
      syncVideoElement();
    },
    [controller, syncVideoElement]
  );

  const setSimulationScenario = useCallback(
    (scenario: SimulationScenario) => {
      controller.setSimulationScenario(scenario);
    },
    [controller]
  );

  const setBlinkSensitivity = useCallback(
    (preset: BlinkSensitivityPreset) => {
      void controller.setBlinkSensitivity(preset);
    },
    [controller]
  );

  const calibrateNeutralPose = useCallback(() => {
    controller.calibrateNeutralHeadPose();
  }, [controller]);

  const updatePreferences = useCallback(
    async (next: NotificationPreferences) => {
      await controller.updatePreferences(next);
    },
    [controller]
  );

  const clearAllData = useCallback(async () => {
    await controller.clearAllData();
  }, [controller]);

  const simulateTypingBurst = useCallback(() => {
    const typing = controller.getTypingMonitor();
    if (!typing.hasConsent() || !typing.recordSimulatedKeystroke) return;
    const now = Date.now();
    for (let i = 0; i < 6; i += 1) {
      typing.recordSimulatedKeystroke(now - (5 - i) * 190);
    }
  }, [controller]);

  return {
    state,
    visionMode: history.visionMode,
    simulationScenario: history.simulationScenario,
    blinkSensitivity: history.blinkSensitivity,
    lastBlinkAtMs: history.lastBlinkAtMs,
    preferences: history.preferences,
    telemetryHistory: history.telemetryHistory,
    sessionsHistory: history.sessionsHistory,
    breakHistory: history.breakHistory,
    videoRef,
    continuousScreenSec: history.continuousScreenSec,
    warmupProgress: history.warmupProgress,
    startMonitoring,
    pauseMonitoring,
    resumeMonitoring,
    stopMonitoring,
    setTypingConsent,
    handleBreakAction,
    suggestManualBreak,
    resetBaseline,
    setVisionMode,
    setSimulationScenario,
    setBlinkSensitivity,
    calibrateNeutralPose,
    updatePreferences,
    clearAllData,
    simulateTypingBurst,
  };
}
