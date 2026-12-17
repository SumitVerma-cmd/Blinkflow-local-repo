import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AppStateSnapshot,
  BackgroundMonitoringStatus,
  BlinkSensitivityPreset,
  BreakAction,
  BreakRecommendation,
  DataOrigin,
  DesktopNotificationPermission,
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
  backgroundVideoRef: React.RefObject<HTMLVideoElement | null>;
  videoRef: React.RefCallback<HTMLVideoElement>;
  backgroundStatus: BackgroundMonitoringStatus;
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
  setDesktopNotificationsEnabled: (enabled: boolean) => Promise<void>;
  requestDesktopNotificationPermission: () => Promise<DesktopNotificationPermission>;
}

function attachStreamToVideo(
  videoEl: HTMLVideoElement | null,
  stream: MediaStream | null
): void {
  if (!videoEl) return;
  if (stream && videoEl.srcObject !== stream) {
    videoEl.srcObject = stream;
    videoEl.play().catch(() => {});
  } else if (!stream && videoEl.srcObject !== null) {
    videoEl.srcObject = null;
  }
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
  const backgroundVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);

  const [state, setState] = useState<AppStateSnapshot>(() =>
    controller.getStateSnapshot()
  );
  const [history, setHistory] = useState<ControllerHistoryView>(() =>
    controller.getHistoryView()
  );

  const syncVideoElements = useCallback(() => {
    const adapter = controller.getVisionAdapter();
    const stream = adapter instanceof VisionAdapter ? adapter.getStream() : null;
    attachStreamToVideo(backgroundVideoRef.current, stream);
    attachStreamToVideo(previewVideoRef.current, stream);
  }, [controller]);

  const videoRef = useCallback<React.RefCallback<HTMLVideoElement>>(
    (el) => {
      previewVideoRef.current = el;
      if (el) {
        const adapter = controller.getVisionAdapter();
        const stream = adapter instanceof VisionAdapter ? adapter.getStream() : null;
        attachStreamToVideo(el, stream);
      }
    },
    [controller]
  );

  useEffect(() => {
    const adapter = controller.getVisionAdapter();
    if (adapter instanceof VisionAdapter) {
      adapter.attachVideoElementProvider(() => backgroundVideoRef.current);
    }

    const handleVisibilityChange = () => {
      controller.setTabHidden(typeof document !== 'undefined' ? document.hidden : false);
    };
    handleVisibilityChange();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    const unsubscribe = controller.subscribe((nextState, nextHistory) => {
      setState(nextState);
      setHistory(nextHistory);
      syncVideoElements();
    });

    setState(controller.getStateSnapshot());
    setHistory(controller.getHistoryView());
    syncVideoElements();
    void controller.hydrate();

    const handleCleanShutdown = () => {
      void controller.shutdown();
    };
    window.addEventListener('beforeunload', handleCleanShutdown);
    window.addEventListener('pagehide', handleCleanShutdown);

    return () => {
      unsubscribe();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      window.removeEventListener('beforeunload', handleCleanShutdown);
      window.removeEventListener('pagehide', handleCleanShutdown);
      if (adapter instanceof VisionAdapter) {
        adapter.attachVideoElementProvider(() => null);
      }
    };
  }, [controller, syncVideoElements]);

  const startMonitoring = useCallback(
    async (modeOverride?: VisionInputMode) => {
      if (modeOverride) {
        await controller.setVisionMode(modeOverride);
      }
      await controller.startMonitoring();
      syncVideoElements();
    },
    [controller, syncVideoElements]
  );

  const pauseMonitoring = useCallback(() => {
    void controller.pauseMonitoring().then(() => syncVideoElements());
  }, [controller, syncVideoElements]);

  const resumeMonitoring = useCallback(async () => {
    await controller.resumeMonitoring();
    syncVideoElements();
  }, [controller, syncVideoElements]);

  const stopMonitoring = useCallback(async () => {
    await controller.stopMonitoring();
    syncVideoElements();
  }, [controller, syncVideoElements]);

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
      syncVideoElements();
    },
    [controller, syncVideoElements]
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

  const setDesktopNotificationsEnabled = useCallback(
    async (enabled: boolean) => {
      if (enabled && controller.getBackgroundStatus().notificationPermission === 'default') {
        await controller.requestDesktopNotificationPermission();
        return;
      }
      await controller.setDesktopNotificationsEnabled(enabled);
    },
    [controller]
  );

  const requestDesktopNotificationPermission = useCallback(
    async () => controller.requestDesktopNotificationPermission(),
    [controller]
  );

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
    backgroundVideoRef,
    videoRef,
    backgroundStatus: history.backgroundStatus,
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
    setDesktopNotificationsEnabled,
    requestDesktopNotificationPermission,
  };
}
