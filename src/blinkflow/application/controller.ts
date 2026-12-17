import { TypingMonitor } from '../behaviour/typingMonitor';
import {
  BlinkFlowConfig,
  defaultConfig,
  defaultNotificationPreferences,
} from '../config';
import { PersonalBaselineManager } from '../intelligence/baseline';
import { BehaviouralAnalyzer } from '../intelligence/behaviouralAnalyzer';
import { BreakScheduler } from '../intelligence/breakScheduler';
import {
  AppStateSnapshot,
  BackgroundCapturePipeline,
  BackgroundMonitoringStatus,
  BehaviouralState,
  BlinkSensitivityPreset,
  BreakAction,
  BreakRecommendation,
  DataOrigin,
  DesktopNotificationPermission,
  EyeActivity,
  HeadPose,
  NotificationPreferences,
  PersonalBaseline,
  SensorSnapshot,
  SensorStatus,
  SessionStatus,
  SessionSummary,
  TelemetryRecord,
  TypingActivity,
  utcNowIso,
} from '../models';
import { VisionAdapter, VisionAdapterProtocol } from '../vision/adapter';
import { SimulationScenario, VisionInputMode } from '../vision/webcamEngine';
import { BackgroundNotifier } from './backgroundNotifier';
import { startBackgroundTicker, TickerHandle } from './backgroundTicker';
import {
  HttpTelemetryStorage,
  HydratedStorageState,
  TelemetryStoragePort,
} from './storagePort';

export interface TypingMonitorProtocol {
  setConsent(granted: boolean): SensorStatus;
  start(): SensorStatus;
  pause(): SensorStatus;
  resume(): SensorStatus;
  stop(): void;
  getStatus(): SensorStatus;
  hasConsent(): boolean;
  getActivity(nowMs?: number): TypingActivity;
  recordSimulatedKeystroke?(tsMs?: number): boolean;
}

export interface ControllerDependencies {
  visionAdapter?: VisionAdapterProtocol;
  typingMonitor?: TypingMonitorProtocol;
  baselineManager?: PersonalBaselineManager;
  demoBaselineManager?: PersonalBaselineManager;
  behaviouralAnalyzer?: BehaviouralAnalyzer;
  breakScheduler?: BreakScheduler;
  storage?: TelemetryStoragePort;
  notifier?: BackgroundNotifier;
  initialPreferences?: NotificationPreferences;
  enableTimers?: boolean;
}

export interface ControllerHistoryView {
  telemetryHistory: TelemetryRecord[];
  sessionsHistory: SessionSummary[];
  breakHistory: Array<{
    sessionId: string;
    dataOrigin?: DataOrigin;
    recommendation: BreakRecommendation;
  }>;
  preferences: NotificationPreferences;
  continuousScreenSec: number;
  visionMode: VisionInputMode;
  simulationScenario: SimulationScenario;
  blinkSensitivity: BlinkSensitivityPreset;
  lastBlinkAtMs: number | null;
  warmupProgress: {
    sampleProgress: number;
    timeProgress: number;
    overallProgress: number;
  };
  backgroundStatus: BackgroundMonitoringStatus;
}

export type ControllerListener = (
  snapshot: AppStateSnapshot,
  history: ControllerHistoryView
) => void;

/**
 * Central ApplicationController for BlinkFlow.
 *
 * Strictly separates background sensor polling, intelligence evaluation, and
 * storage persistence from UI render cycles. Enforces explicit opt-in consent,
 * deterministic serialized commands, missing-vs-zero measurement fidelity,
 * fault isolation across sensors, and immediate resource cleanup on stop/shutdown.
 */
export class ApplicationController {
  private readonly config: BlinkFlowConfig;
  private readonly visionAdapter: VisionAdapterProtocol;
  private readonly typingMonitor: TypingMonitorProtocol;
  private readonly baselineManager: PersonalBaselineManager;
  private readonly demoBaselineManager: PersonalBaselineManager;
  private readonly behaviouralAnalyzer: BehaviouralAnalyzer;
  private readonly breakScheduler: BreakScheduler;
  private readonly storage: TelemetryStoragePort;
  private readonly notifier: BackgroundNotifier;
  private readonly enableTimers: boolean;

  private readonly listeners = new Set<ControllerListener>();
  private commandChain: Promise<unknown> = Promise.resolve();

  private tickerHandle: TickerHandle | null = null;
  private isTabHidden = false;
  private desktopNotificationsEnabled = false;

  private sessionId: string | null = null;
  private sessionOrigin: DataOrigin = 'live';
  private sessionStartedAt: string | null = null;
  private activeMs = 0;
  private lastTickMs: number | null = null;
  private lastFlushMs = 0;

  private latestEye: EyeActivity | null = null;
  private latestPose: HeadPose | null = null;
  private latestCameraStatus: SensorStatus = SensorStatus.DISABLED;
  private lastBlinkAtMs: number | null = null;

  private sessionStats = this.createEmptySessionStats();
  private telemetryHistory: TelemetryRecord[] = [];
  private sessionsHistory: SessionSummary[] = [];
  private breakHistory: Array<{
    sessionId: string;
    dataOrigin?: DataOrigin;
    recommendation: BreakRecommendation;
  }> = [];

  private hydrated = false;
  private isShutdown = false;
  private state: AppStateSnapshot;

  constructor(
    config: BlinkFlowConfig = defaultConfig(),
    deps: ControllerDependencies = {}
  ) {
    this.config = config;
    this.visionAdapter = deps.visionAdapter ?? new VisionAdapter(config);
    this.typingMonitor =
      deps.typingMonitor ?? new TypingMonitor(config.windows, config.privacy);
    this.baselineManager =
      deps.baselineManager ??
      new PersonalBaselineManager(
        config.calibration,
        config.confidence,
        null,
        'default'
      );
    this.demoBaselineManager =
      deps.demoBaselineManager ??
      new PersonalBaselineManager(
        config.calibration,
        config.confidence,
        null,
        'demo'
      );
    this.behaviouralAnalyzer =
      deps.behaviouralAnalyzer ??
      new BehaviouralAnalyzer(
        config.windows,
        config.confidence,
        config.calibration
      );
    this.breakScheduler =
      deps.breakScheduler ??
      new BreakScheduler(
        config.notifications,
        config.confidence,
        deps.initialPreferences ?? defaultNotificationPreferences()
      );
    this.storage = deps.storage ?? new HttpTelemetryStorage();
    this.notifier = deps.notifier ?? new BackgroundNotifier();
    this.enableTimers = deps.enableTimers ?? true;

    const initialOrigin = this.resolveCurrentOrigin();
    this.sessionOrigin = initialOrigin;
    const initialDecision = this.breakScheduler.getLastDecision();
    this.state = {
      timestamp: utcNowIso(),
      dataOrigin: initialOrigin,
      isDemoMode: initialOrigin === 'demo',
      sessionStatus: SessionStatus.IDLE,
      cameraStatus: SensorStatus.DISABLED,
      typingStatus: this.safeGetTypingStatus(),
      typingConsentGranted: this.safeHasTypingConsent(),
      latestSnapshot: null,
      baseline: this.formatBaselineForOrigin(
        this.getActiveBaselineManager(initialOrigin).getBaseline(),
        initialOrigin
      ),
      behaviouralAnalysis: null,
      explanation: null,
      breakRecommendation: initialDecision.recommendation,
      breakDecision: initialDecision,
      sessionSummary: null,
      lastError: null,
    };
  }

  private createEmptySessionStats() {
    return {
      blinkRates: [] as number[],
      ears: [] as number[],
      postureDrifts: [] as number[],
      ikis: [] as number[],
      breaksSuggested: 0,
      breaksAccepted: 0,
      breaksSnoozed: 0,
      breaksDismissed: 0,
      lastNotifiedReasonKey: '',
    };
  }

  getVisionAdapter(): VisionAdapterProtocol {
    return this.visionAdapter;
  }

  getTypingMonitor(): TypingMonitorProtocol {
    return this.typingMonitor;
  }

  /**
   * Non-blocking immutable state snapshot reader safe for frequent UI reruns.
   */
  getStateSnapshot(): AppStateSnapshot {
    return this.state;
  }

  getBaselineByOrigin(origin: DataOrigin): PersonalBaseline {
    return this.formatBaselineForOrigin(
      this.getActiveBaselineManager(origin).getBaseline(),
      origin
    );
  }

  getBackgroundStatus(): BackgroundMonitoringStatus {
    const adapterWithPipeline = this.visionAdapter as Partial<VisionAdapter>;
    const capturePipeline: BackgroundCapturePipeline =
      typeof adapterWithPipeline.getCapturePipeline === 'function'
        ? adapterWithPipeline.getCapturePipeline()
        : 'none';

    return {
      workerTickerActive: this.tickerHandle ? this.tickerHandle.isUsingWorker() : false,
      capturePipeline,
      isTabHidden: this.isTabHidden,
      desktopNotificationsEnabled: this.desktopNotificationsEnabled,
      notificationPermission: this.notifier.getPermissionStatus(),
    };
  }

  getHistoryView(): ControllerHistoryView {
    const adapterWithMode = this.visionAdapter as Partial<VisionAdapter>;
    const visionMode: VisionInputMode =
      typeof adapterWithMode.getMode === 'function'
        ? adapterWithMode.getMode()
        : 'webcam';
    const simulationScenario: SimulationScenario =
      typeof adapterWithMode.getScenario === 'function'
        ? adapterWithMode.getScenario()
        : 'normal_reading';
    const blinkSensitivity: BlinkSensitivityPreset =
      typeof adapterWithMode.getBlinkSensitivity === 'function'
        ? adapterWithMode.getBlinkSensitivity()
        : this.config.vision.blinkSensitivity;
    const currentOrigin = this.resolveCurrentOrigin();

    return {
      telemetryHistory: this.telemetryHistory,
      sessionsHistory: this.sessionsHistory,
      breakHistory: this.breakHistory,
      preferences: this.breakScheduler.getPreferences(),
      continuousScreenSec: this.activeMs / 1000,
      visionMode,
      simulationScenario,
      blinkSensitivity,
      lastBlinkAtMs: this.lastBlinkAtMs,
      warmupProgress: this.getActiveBaselineManager(currentOrigin).getWarmupProgress(),
      backgroundStatus: this.getBackgroundStatus(),
    };
  }

  subscribe(listener: ControllerListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async hydrate(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;
    try {
      const data: HydratedStorageState | null = await this.storage.loadInitialState();
      if (!data) return;
      if (data.baseline) {
        this.baselineManager.hydrateFromBaseline(data.baseline);
      }
      if (data.demoBaseline) {
        this.demoBaselineManager.hydrateFromBaseline(data.demoBaseline);
      }
      if (Array.isArray(data.sessions)) {
        this.sessionsHistory = data.sessions;
      }
      if (Array.isArray(data.recentTelemetry)) {
        this.telemetryHistory = data.recentTelemetry;
      }
      if (Array.isArray(data.breakHistory)) {
        this.breakHistory = data.breakHistory;
      }
      if (data.settings && typeof data.settings === 'object') {
        const current = this.breakScheduler.getPreferences();
        const s = data.settings;
        const nextPrefs: NotificationPreferences = {
          ...current,
          notificationsEnabled:
            typeof s.notificationsEnabled === 'boolean'
              ? s.notificationsEnabled
              : current.notificationsEnabled,
          deferDuringActiveTyping:
            typeof s.deferDuringActiveTyping === 'boolean'
              ? s.deferDuringActiveTyping
              : current.deferDuringActiveTyping,
          enable202020Reminders:
            typeof s.enable202020Reminders === 'boolean'
              ? s.enable202020Reminders
              : current.enable202020Reminders,
          allowFallbackTimerReminders:
            typeof s.allowFallbackTimerReminders === 'boolean'
              ? s.allowFallbackTimerReminders
              : current.allowFallbackTimerReminders,
          elevatedFocusThreshold:
            typeof s.elevatedFocusThreshold === 'number'
              ? s.elevatedFocusThreshold
              : current.elevatedFocusThreshold,
          advisoryFocusThreshold:
            typeof s.advisoryFocusThreshold === 'number'
              ? s.advisoryFocusThreshold
              : current.advisoryFocusThreshold,
        };
        this.breakScheduler.updatePreferences(nextPrefs);

        const rawSens = s.blinkSensitivity;
        if (
          rawSens === 'sensitive' ||
          rawSens === 'balanced' ||
          rawSens === 'strict'
        ) {
          const adapterWithSens = this.visionAdapter as Partial<VisionAdapter>;
          if (typeof adapterWithSens.setBlinkSensitivity === 'function') {
            adapterWithSens.setBlinkSensitivity(rawSens);
          }
        }

        if (typeof s.desktopNotificationsEnabled === 'boolean') {
          this.desktopNotificationsEnabled = s.desktopNotificationsEnabled;
        }
      }
      const origin = this.resolveCurrentOrigin();
      this.publishState({
        dataOrigin: origin,
        isDemoMode: origin === 'demo',
        baseline: this.getBaselineByOrigin(origin),
      });
    } catch {
      // Non-fatal startup hydration fallback
    }
  }

  startMonitoring(): Promise<SessionStatus> {
    return this.enqueueCommand(() => this.executeStartMonitoring());
  }

  pauseMonitoring(): Promise<SessionStatus> {
    return this.enqueueCommand(() => this.executePauseMonitoring());
  }

  resumeMonitoring(): Promise<SessionStatus> {
    return this.enqueueCommand(() => this.executeResumeMonitoring());
  }

  stopMonitoring(): Promise<SessionSummary | null> {
    return this.enqueueCommand(() => this.executeStopMonitoring());
  }

  setTypingConsent(granted: boolean): Promise<SensorStatus> {
    if (typeof granted !== 'boolean') {
      return Promise.reject(new TypeError('granted must be a boolean.'));
    }
    return this.enqueueCommand(() => this.executeSetTypingConsent(granted));
  }

  handleBreakAction(action: BreakAction): Promise<BreakRecommendation | null> {
    return this.enqueueCommand(() => this.executeHandleBreakAction(action));
  }

  suggestManualBreak(recommendedBreakSec?: number): Promise<BreakRecommendation> {
    return this.enqueueCommand(() =>
      this.executeSuggestManualBreak(recommendedBreakSec)
    );
  }

  resetBaseline(): Promise<PersonalBaseline> {
    return this.enqueueCommand(() => this.executeResetBaseline());
  }

  updatePreferences(preferences: NotificationPreferences): Promise<void> {
    return this.enqueueCommand(() => this.executeUpdatePreferences(preferences));
  }

  clearAllData(): Promise<void> {
    return this.enqueueCommand(() => this.executeClearAllData());
  }

  shutdown(): Promise<void> {
    return this.enqueueCommand(() => this.executeShutdown());
  }

  setVisionMode(mode: VisionInputMode): Promise<void> {
    return this.enqueueCommand(() => this.executeSetVisionMode(mode));
  }

  setSimulationScenario(scenario: SimulationScenario): void {
    const adapterWithScenario = this.visionAdapter as Partial<VisionAdapter>;
    if (typeof adapterWithScenario.setScenario === 'function') {
      adapterWithScenario.setScenario(scenario);
      this.notifyListeners();
    }
  }

  setBlinkSensitivity(preset: BlinkSensitivityPreset): Promise<void> {
    const adapterWithSens = this.visionAdapter as Partial<VisionAdapter>;
    if (typeof adapterWithSens.setBlinkSensitivity === 'function') {
      adapterWithSens.setBlinkSensitivity(preset);
    }
    this.notifyListeners();
    return this.storage
      .saveSettings({ blinkSensitivity: preset })
      .catch(() => {});
  }

  calibrateNeutralHeadPose(): void {
    const adapterWithCal = this.visionAdapter as Partial<VisionAdapter>;
    if (typeof adapterWithCal.calibrateNeutralHeadPose === 'function') {
      adapterWithCal.calibrateNeutralHeadPose(
        this.state.latestSnapshot?.headPose ?? null
      );
      this.notifyListeners();
    }
  }

  setTabHidden(hidden: boolean): void {
    if (this.isTabHidden === hidden) return;
    this.isTabHidden = hidden;
    this.notifyListeners();
  }

  setDesktopNotificationsEnabled(enabled: boolean): Promise<void> {
    this.desktopNotificationsEnabled = enabled;
    this.notifyListeners();
    return this.storage
      .saveSettings({ desktopNotificationsEnabled: enabled })
      .catch(() => {});
  }

  async requestDesktopNotificationPermission(): Promise<DesktopNotificationPermission> {
    const permission = await this.notifier.requestPermission();
    if (permission === 'granted') {
      this.desktopNotificationsEnabled = true;
      await this.storage
        .saveSettings({ desktopNotificationsEnabled: true })
        .catch(() => {});
    }
    this.notifyListeners();
    return permission;
  }

  /**
   * Executes a single deterministic vision-poll + intelligence-tick cycle.
   * Used both by background interval timers and by automated integration tests.
   */
  stepOnce(nowMs: number = Date.now()): AppStateSnapshot {
    if (
      this.state.sessionStatus !== SessionStatus.RUNNING &&
      this.state.sessionStatus !== SessionStatus.DEGRADED
    ) {
      return this.state;
    }
    this.pollVisionOnce(false);
    this.evaluateIntelligenceTick(nowMs);
    return this.state;
  }

  private enqueueCommand<T>(task: () => Promise<T> | T): Promise<T> {
    const next = this.commandChain.then(() => task());
    this.commandChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async executeStartMonitoring(): Promise<SessionStatus> {
    // Prevent duplicate monitoring sessions or duplicate hardware instances
    if (
      this.state.sessionStatus === SessionStatus.RUNNING ||
      this.state.sessionStatus === SessionStatus.DEGRADED ||
      this.state.sessionStatus === SessionStatus.STARTING
    ) {
      return this.state.sessionStatus;
    }

    this.isShutdown = false;
    const origin = this.resolveCurrentOrigin();
    this.sessionOrigin = origin;

    this.publishState({
      timestamp: utcNowIso(),
      dataOrigin: origin,
      isDemoMode: origin === 'demo',
      sessionStatus: SessionStatus.STARTING,
      baseline: this.getBaselineByOrigin(origin),
      lastError: null,
    });

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    this.sessionId = `${origin === 'demo' ? 'demo' : 'sess'}_${nowMs}`;
    this.sessionStartedAt = nowIso;
    this.activeMs = 0;
    this.lastTickMs = nowMs;
    this.lastFlushMs = 0;
    this.sessionStats = this.createEmptySessionStats();

    this.behaviouralAnalyzer.reset();
    this.breakScheduler.reset();

    const camStatus = await this.safeStartVision();
    const typingStatus = this.safeStartTypingIfConsented();

    if (this.isVisionHealthy(camStatus)) {
      this.pollVisionOnce();
    } else {
      this.latestEye = null;
      this.latestPose = null;
      this.latestCameraStatus = camStatus;
    }

    const effectiveCamStatus =
      this.latestCameraStatus !== SensorStatus.DISABLED
        ? this.latestCameraStatus
        : camStatus;

    const nextStatus = this.isVisionHealthy(effectiveCamStatus)
      ? SessionStatus.RUNNING
      : SessionStatus.DEGRADED;

    const initialSummary: SessionSummary = {
      sessionId: this.sessionId,
      dataOrigin: origin,
      startedAt: nowIso,
      endedAt: null,
      status: nextStatus,
      cameraEnabled: effectiveCamStatus === SensorStatus.ACTIVE,
      typingConsentEnabled: this.safeHasTypingConsent(),
      totalDurationSec: 0,
      activeMonitoringSec: 0,
      meanBlinkRatePerMin: null,
      meanEar: null,
      meanPostureDeviationDeg: null,
      meanIkiMs: null,
      breaksSuggested: 0,
      breaksAccepted: 0,
      breaksSnoozed: 0,
      breaksDismissed: 0,
      confidence: 0,
    };

    try {
      await this.storage.saveSession(initialSummary);
    } catch {
      // Storage failure must not block monitoring startup
    }

    this.publishState({
      timestamp: nowIso,
      dataOrigin: origin,
      isDemoMode: origin === 'demo',
      sessionStatus: nextStatus,
      cameraStatus: effectiveCamStatus,
      typingStatus,
      typingConsentGranted: this.safeHasTypingConsent(),
      baseline: this.getBaselineByOrigin(origin),
      sessionSummary: initialSummary,
      breakRecommendation: this.breakScheduler.getLastDecision().recommendation,
      breakDecision: this.breakScheduler.getLastDecision(),
      lastError: this.describeCameraWarning(effectiveCamStatus),
    });

    this.startLoops();
    return nextStatus;
  }

  private executePauseMonitoring(): SessionStatus {
    if (
      this.state.sessionStatus !== SessionStatus.RUNNING &&
      this.state.sessionStatus !== SessionStatus.DEGRADED
    ) {
      return this.state.sessionStatus;
    }

    this.stopLoops();
    this.safeStopVision();
    const typingStatus = this.safePauseTyping();
    this.lastTickMs = null;

    this.publishState({
      timestamp: utcNowIso(),
      sessionStatus: SessionStatus.PAUSED,
      cameraStatus: SensorStatus.PAUSED,
      typingStatus,
    });
    return SessionStatus.PAUSED;
  }

  private async executeResumeMonitoring(): Promise<SessionStatus> {
    if (this.state.sessionStatus !== SessionStatus.PAUSED) {
      return this.state.sessionStatus;
    }

    const camStatus = await this.safeStartVision();
    const typingStatus = this.safeResumeTypingIfConsented();
    this.lastTickMs = Date.now();
    if (this.isVisionHealthy(camStatus)) {
      this.pollVisionOnce();
    } else {
      this.latestEye = null;
      this.latestPose = null;
      this.latestCameraStatus = camStatus;
    }

    const effectiveCamStatus =
      this.latestCameraStatus !== SensorStatus.DISABLED
        ? this.latestCameraStatus
        : camStatus;

    const nextStatus = this.isVisionHealthy(effectiveCamStatus)
      ? SessionStatus.RUNNING
      : SessionStatus.DEGRADED;

    this.publishState({
      timestamp: utcNowIso(),
      sessionStatus: nextStatus,
      cameraStatus: effectiveCamStatus,
      typingStatus,
      lastError: this.describeCameraWarning(effectiveCamStatus),
    });

    this.startLoops();
    return nextStatus;
  }

  private async executeStopMonitoring(): Promise<SessionSummary | null> {
    if (
      this.state.sessionStatus === SessionStatus.IDLE &&
      this.sessionId === null
    ) {
      return null;
    }

    this.publishState({
      timestamp: utcNowIso(),
      sessionStatus: SessionStatus.STOPPING,
    });

    let finalSummary: SessionSummary | null = null;
    try {
      this.stopLoops();
      this.safeStopVision();
      this.safeStopTyping();
      this.lastTickMs = null;

      const endedAt = utcNowIso();
      finalSummary = this.buildSessionSummary(SessionStatus.COMPLETED, endedAt);

      if (finalSummary) {
        this.sessionsHistory = [
          finalSummary,
          ...this.sessionsHistory.filter(
            (s) => s.sessionId !== finalSummary!.sessionId
          ),
        ];
        try {
          await this.storage.saveSession(finalSummary);
          if (this.state.latestSnapshot) {
            await this.storage.saveTelemetry(
              finalSummary.sessionId,
              this.state.latestSnapshot,
              this.state.behaviouralAnalysis
            );
          }
          await this.storage.saveBaseline(
            this.getBaselineByOrigin(this.sessionOrigin)
          );
        } catch {
          // Non-fatal persistence error on stop
        }
      }
    } finally {
      this.sessionId = null;
      this.sessionStartedAt = null;
      this.activeMs = 0;
      this.latestEye = null;
      this.latestPose = null;
      this.latestCameraStatus = SensorStatus.DISABLED;
      this.lastBlinkAtMs = null;
      this.notifier.clearNotificationState();
      const currentOrigin = this.resolveCurrentOrigin();
      this.sessionOrigin = currentOrigin;

      this.publishState({
        timestamp: utcNowIso(),
        dataOrigin: currentOrigin,
        isDemoMode: currentOrigin === 'demo',
        sessionStatus: SessionStatus.IDLE,
        cameraStatus: SensorStatus.DISABLED,
        typingStatus: this.safeGetTypingStatus(),
        typingConsentGranted: this.safeHasTypingConsent(),
        baseline: this.getBaselineByOrigin(currentOrigin),
        sessionSummary: finalSummary,
        lastError: null,
      });
    }

    return finalSummary;
  }

  private executeSetTypingConsent(granted: boolean): SensorStatus {
    let status: SensorStatus;
    try {
      status = this.typingMonitor.setConsent(granted);
      if (
        granted &&
        (this.state.sessionStatus === SessionStatus.RUNNING ||
          this.state.sessionStatus === SessionStatus.DEGRADED)
      ) {
        status = this.typingMonitor.start();
      }
    } catch {
      status = SensorStatus.ERROR;
    }

    // If consent was revoked, strip any active typing measurements from latestSnapshot
    let nextLatestSnapshot = this.state.latestSnapshot;
    if (!granted && nextLatestSnapshot) {
      nextLatestSnapshot = {
        ...nextLatestSnapshot,
        typingStatus: SensorStatus.NO_CONSENT,
        typingActivity: {
          timestamp: utcNowIso(),
          consentGranted: false,
          status: SensorStatus.NO_CONSENT,
          windowDurationSec: null,
          keyEventsCount: null,
          activeTypingSec: null,
          meanIkiMs: null,
          ikiStdMs: null,
          typingRateKeysPerMin: null,
          pauseDurationSec: null,
          confidence: 0,
        },
      };
    }

    this.publishState({
      timestamp: utcNowIso(),
      typingConsentGranted: granted && status !== SensorStatus.NO_CONSENT,
      typingStatus: status,
      latestSnapshot: nextLatestSnapshot,
    });
    return status;
  }

  private executeHandleBreakAction(
    action: BreakAction
  ): BreakRecommendation | null {
    if (this.sessionId === null && this.state.sessionStatus === SessionStatus.IDLE) {
      return null;
    }

    const rec = this.breakScheduler.recordAction(action);
    const decision = this.breakScheduler.getLastDecision();
    if (action === BreakAction.ACCEPTED) this.sessionStats.breaksAccepted += 1;
    if (action === BreakAction.SNOOZED) this.sessionStats.breaksSnoozed += 1;
    if (action === BreakAction.DISMISSED) this.sessionStats.breaksDismissed += 1;

    const sid = this.sessionId ?? 'session';
    const origin = this.sessionId ? this.sessionOrigin : this.resolveCurrentOrigin();
    this.breakHistory = [
      { sessionId: sid, dataOrigin: origin, recommendation: rec },
      ...this.breakHistory.slice(0, 99),
    ];
    void this.storage.saveBreakRecommendation(sid, rec, origin).catch(() => {});

    this.publishState({
      timestamp: utcNowIso(),
      breakRecommendation: rec,
      breakDecision: decision,
      sessionSummary: this.buildSessionSummary(this.state.sessionStatus, null),
    });
    return rec;
  }

  private executeSuggestManualBreak(
    recommendedBreakSec?: number
  ): BreakRecommendation {
    const rec = this.breakScheduler.suggestManualBreak(recommendedBreakSec);
    const decision = this.breakScheduler.getLastDecision();
    this.sessionStats.breaksSuggested += 1;
    const sid = this.sessionId ?? 'manual';
    const origin = this.sessionId ? this.sessionOrigin : this.resolveCurrentOrigin();
    this.breakHistory = [
      { sessionId: sid, dataOrigin: origin, recommendation: rec },
      ...this.breakHistory.slice(0, 99),
    ];
    void this.storage.saveBreakRecommendation(sid, rec, origin).catch(() => {});

    this.publishState({
      timestamp: utcNowIso(),
      breakRecommendation: rec,
      breakDecision: decision,
    });
    return rec;
  }

  private async executeResetBaseline(): Promise<PersonalBaseline> {
    const origin = this.resolveCurrentOrigin();
    const manager = this.getActiveBaselineManager(origin);
    const fresh = this.formatBaselineForOrigin(manager.reset(), origin);
    this.behaviouralAnalyzer.reset();
    this.publishState({
      timestamp: utcNowIso(),
      baseline: fresh,
      behaviouralAnalysis: this.state.behaviouralAnalysis
        ? {
            ...this.state.behaviouralAnalysis,
            state: BehaviouralState.INSUFFICIENT_DATA,
            focusLoadScore: null,
          }
        : null,
    });
    try {
      await this.storage.saveBaseline(fresh);
    } catch {
      // Non-fatal
    }
    return fresh;
  }

  private async executeUpdatePreferences(
    preferences: NotificationPreferences
  ): Promise<void> {
    this.breakScheduler.updatePreferences(preferences);
    this.publishState({ timestamp: utcNowIso() });
    try {
      await this.storage.saveSettings({
        notificationsEnabled: preferences.notificationsEnabled,
        deferDuringActiveTyping: preferences.deferDuringActiveTyping,
        enable202020Reminders: preferences.enable202020Reminders,
        allowFallbackTimerReminders: preferences.allowFallbackTimerReminders,
        elevatedFocusThreshold: preferences.elevatedFocusThreshold,
        advisoryFocusThreshold: preferences.advisoryFocusThreshold,
      });
    } catch {
      // Non-fatal
    }
  }

  private async executeClearAllData(): Promise<void> {
    const freshLive = this.baselineManager.reset();
    const freshDemo = this.demoBaselineManager.reset();
    this.behaviouralAnalyzer.reset();
    this.breakScheduler.reset();
    this.telemetryHistory = [];
    this.sessionsHistory = [];
    this.breakHistory = [];
    const origin = this.resolveCurrentOrigin();
    const activeFresh = this.formatBaselineForOrigin(
      origin === 'demo' ? freshDemo : freshLive,
      origin
    );
    const decision = this.breakScheduler.getLastDecision();
    this.publishState({
      timestamp: utcNowIso(),
      dataOrigin: origin,
      isDemoMode: origin === 'demo',
      baseline: activeFresh,
      behaviouralAnalysis: null,
      explanation: null,
      breakRecommendation: decision.recommendation,
      breakDecision: decision,
    });
    try {
      await this.storage.deleteAllData();
    } catch {
      // Non-fatal
    }
  }

  private async executeSetVisionMode(mode: VisionInputMode): Promise<void> {
    const nextOrigin: DataOrigin = mode === 'simulation' ? 'demo' : 'live';
    const adapterWithMode = this.visionAdapter as Partial<VisionAdapter>;
    if (typeof adapterWithMode.setMode === 'function') {
      adapterWithMode.setMode(mode);
    }

    const active =
      this.state.sessionStatus === SessionStatus.RUNNING ||
      this.state.sessionStatus === SessionStatus.DEGRADED;

    if (active) {
      // If origin changed mid-session (e.g. Live Webcam -> Demo Mode fallback), finalize the old session
      // cleanly and begin a fresh tagged session so live and demo records never mix in one SessionSummary.
      if (this.sessionOrigin !== nextOrigin && this.sessionId && this.sessionStartedAt) {
        const closedSummary = this.buildSessionSummary(
          SessionStatus.COMPLETED,
          utcNowIso()
        );
        if (closedSummary) {
          this.sessionsHistory = [
            closedSummary,
            ...this.sessionsHistory.filter(
              (s) => s.sessionId !== closedSummary.sessionId
            ),
          ];
          try {
            await this.storage.saveSession(closedSummary);
          } catch {
            // Non-fatal
          }
        }
        const nowMs = Date.now();
        this.sessionId = `${nextOrigin === 'demo' ? 'demo' : 'sess'}_${nowMs}`;
        this.sessionStartedAt = new Date(nowMs).toISOString();
        this.activeMs = 0;
        this.lastTickMs = nowMs;
        this.lastFlushMs = 0;
        this.sessionStats = this.createEmptySessionStats();
        this.behaviouralAnalyzer.reset();
        this.breakScheduler.reset();
      }

      this.sessionOrigin = nextOrigin;
      const camStatus = await this.safeStartVision();
      if (this.isVisionHealthy(camStatus)) {
        this.pollVisionOnce();
      } else {
        this.latestEye = null;
        this.latestPose = null;
        this.latestCameraStatus = camStatus;
      }

      const effectiveCamStatus =
        this.latestCameraStatus !== SensorStatus.DISABLED
          ? this.latestCameraStatus
          : camStatus;

      const nextStatus = this.isVisionHealthy(effectiveCamStatus)
        ? SessionStatus.RUNNING
        : SessionStatus.DEGRADED;

      this.publishState({
        timestamp: utcNowIso(),
        dataOrigin: nextOrigin,
        isDemoMode: nextOrigin === 'demo',
        cameraStatus: effectiveCamStatus,
        sessionStatus: nextStatus,
        baseline: this.getBaselineByOrigin(nextOrigin),
        behaviouralAnalysis: null,
        explanation: null,
        sessionSummary: this.buildSessionSummary(nextStatus, null),
        lastError: this.describeCameraWarning(effectiveCamStatus),
      });
    } else {
      this.sessionOrigin = nextOrigin;
      this.publishState({
        timestamp: utcNowIso(),
        dataOrigin: nextOrigin,
        isDemoMode: nextOrigin === 'demo',
        baseline: this.getBaselineByOrigin(nextOrigin),
      });
    }
  }

  private async executeShutdown(): Promise<void> {
    if (this.isShutdown) return;
    this.isShutdown = true;
    try {
      await this.executeStopMonitoring();
    } finally {
      this.stopLoops();
      this.safeStopVision();
      this.safeStopTyping();
      this.notifier.clearNotificationState();
    }
  }

  private startLoops(): void {
    this.stopLoops();
    if (!this.enableTimers) return;

    const visionIntervalMs = Math.max(
      16,
      Math.round(1000 / this.config.vision.processingFps)
    );
    const intelligenceIntervalMs = Math.max(
      100,
      Math.round(this.config.windows.intelligenceTickSec * 1000)
    );

    this.tickerHandle = startBackgroundTicker({
      visionIntervalMs,
      intelligenceIntervalMs,
      onVisionTick: () => {
        this.pollVisionOnce();
      },
      onIntelligenceTick: () => {
        this.evaluateIntelligenceTick(Date.now());
      },
    });
  }

  private stopLoops(): void {
    if (this.tickerHandle !== null) {
      this.tickerHandle.stop();
      this.tickerHandle = null;
    }
  }

  private pollVisionOnce(emitImmediateBlinkUpdate = true): void {
    const prevBlinkCount = this.latestEye?.blinkCount ?? null;
    try {
      const result = this.visionAdapter.poll();
      this.latestEye = result.eyeActivity;
      this.latestPose = result.headPose;
      this.latestCameraStatus = result.status;

      const isNewBlink =
        result.eyeActivity.blinkDetected === true ||
        (result.eyeActivity.blinkCount !== null &&
          prevBlinkCount !== null &&
          result.eyeActivity.blinkCount > prevBlinkCount);

      if (isNewBlink) {
        this.lastBlinkAtMs = Date.now();
        if (emitImmediateBlinkUpdate) {
          const prevSnap = this.state.latestSnapshot;
          const nextSnap: SensorSnapshot = prevSnap
            ? {
                ...prevSnap,
                timestamp: result.eyeActivity.timestamp,
                eyeActivity: result.eyeActivity,
                headPose: result.headPose,
                cameraStatus: result.status,
              }
            : {
                timestamp: result.eyeActivity.timestamp,
                dataOrigin: this.sessionOrigin,
                eyeActivity: result.eyeActivity,
                headPose: result.headPose,
                typingActivity: this.safeGetTypingActivity(Date.now()),
                cameraStatus: result.status,
                typingStatus: this.safeGetTypingStatus(),
                confidence: result.eyeActivity.confidence,
              };
          this.publishState({
            timestamp: result.eyeActivity.timestamp,
            cameraStatus: result.status,
            latestSnapshot: nextSnap,
          });
        }
      }
    } catch {
      const ts = utcNowIso();
      this.latestEye = {
        timestamp: ts,
        status: SensorStatus.ERROR,
        earLeft: null,
        earRight: null,
        earMean: null,
        blinkDetected: null,
        blinkCount: null,
        blinkRatePerMin: null,
        meanBlinkDurationMs: null,
        perclos: null,
        confidence: 0,
      };
      this.latestPose = {
        timestamp: ts,
        status: SensorStatus.ERROR,
        pitchDeg: null,
        yawDeg: null,
        rollDeg: null,
        postureDeviationDeg: null,
        confidence: 0,
      };
      this.latestCameraStatus = SensorStatus.ERROR;
    }
  }

  private evaluateIntelligenceTick(nowMs: number): void {
    const nowIso = new Date(nowMs).toISOString();

    if (this.lastTickMs !== null) {
      this.activeMs += Math.max(0, nowMs - this.lastTickMs);
    }
    this.lastTickMs = nowMs;

    const activeSec = this.activeMs / 1000;
    const typingActivity = this.safeGetTypingActivity(nowMs);

    const confs: number[] = [];
    if (this.latestEye && this.latestEye.confidence > 0) {
      confs.push(this.latestEye.confidence);
    }
    if (this.latestPose && this.latestPose.confidence > 0) {
      confs.push(this.latestPose.confidence);
    }
    if (typingActivity.consentGranted && typingActivity.confidence > 0) {
      confs.push(typingActivity.confidence);
    }
    const overallConf =
      confs.length > 0
        ? Number((confs.reduce((a, b) => a + b, 0) / confs.length).toFixed(3))
        : 0;

    const origin = this.sessionOrigin;
    const snapshot: SensorSnapshot = {
      timestamp: nowIso,
      dataOrigin: origin,
      eyeActivity: this.latestEye,
      headPose: this.latestPose,
      typingActivity,
      cameraStatus: this.latestCameraStatus,
      typingStatus: typingActivity.status,
      confidence: overallConf,
    };

    const rawBaseline = this.getActiveBaselineManager(origin).update(snapshot);
    const updatedBaseline = this.formatBaselineForOrigin(rawBaseline, origin);
    const explanation = this.behaviouralAnalyzer.analyzeDetailed(
      snapshot,
      updatedBaseline,
      activeSec
    );
    const breakDecision = this.breakScheduler.evaluateDetailed(
      explanation.analysis,
      nowMs,
      typingActivity,
      activeSec
    );

    if (
      this.latestEye?.blinkRatePerMin !== null &&
      this.latestEye?.blinkRatePerMin !== undefined
    ) {
      this.sessionStats.blinkRates.push(this.latestEye.blinkRatePerMin);
    }
    if (
      this.latestEye?.earMean !== null &&
      this.latestEye?.earMean !== undefined
    ) {
      this.sessionStats.ears.push(this.latestEye.earMean);
    }
    if (
      this.latestPose?.postureDeviationDeg !== null &&
      this.latestPose?.postureDeviationDeg !== undefined
    ) {
      this.sessionStats.postureDrifts.push(this.latestPose.postureDeviationDeg);
    }
    if (typingActivity.consentGranted && typingActivity.meanIkiMs !== null) {
      this.sessionStats.ikis.push(typingActivity.meanIkiMs);
    }

    if (breakDecision.recommendation.shouldNotify) {
      const key = `${breakDecision.recommendation.reasonCode}:${Math.floor(nowMs / 30000)}`;
      if (this.sessionStats.lastNotifiedReasonKey !== key) {
        this.sessionStats.lastNotifiedReasonKey = key;
        this.sessionStats.breaksSuggested += 1;
        const sid = this.sessionId;
        if (sid) {
          this.breakHistory = [
            {
              sessionId: sid,
              dataOrigin: origin,
              recommendation: breakDecision.recommendation,
            },
            ...this.breakHistory.slice(0, 99),
          ];
          void this.storage
            .saveBreakRecommendation(sid, breakDecision.recommendation, origin)
            .catch(() => {});
        }
      }
    }

    this.notifier.maybeNotifyBreak({
      recommendation: breakDecision.recommendation,
      isTabHidden: this.isTabHidden,
      enabled: this.desktopNotificationsEnabled,
    });

    const nextSessionStatus = this.isVisionHealthy(this.latestCameraStatus)
      ? SessionStatus.RUNNING
      : SessionStatus.DEGRADED;

    const summary = this.buildSessionSummary(nextSessionStatus, null);

    this.publishState({
      timestamp: nowIso,
      dataOrigin: origin,
      isDemoMode: origin === 'demo',
      sessionStatus: nextSessionStatus,
      cameraStatus: this.latestCameraStatus,
      typingStatus: typingActivity.status,
      typingConsentGranted: typingActivity.consentGranted,
      latestSnapshot: snapshot,
      baseline: updatedBaseline,
      behaviouralAnalysis: explanation.analysis,
      explanation,
      breakRecommendation: breakDecision.recommendation,
      breakDecision,
      sessionSummary: summary,
      lastError: this.describeCameraWarning(this.latestCameraStatus),
    });

    const flushIntervalMs = this.config.windows.telemetryFlushIntervalSec * 1000;
    if (nowMs - this.lastFlushMs >= flushIntervalMs) {
      this.lastFlushMs = nowMs;
      void this.flushTelemetryAsync(
        snapshot,
        explanation.analysis,
        updatedBaseline,
        summary
      );
    }
  }

  private async flushTelemetryAsync(
    snapshot: SensorSnapshot,
    analysis: AppStateSnapshot['behaviouralAnalysis'],
    baseline: PersonalBaseline,
    summary: SessionSummary | null
  ): Promise<void> {
    const sid = this.sessionId;
    if (!sid) return;
    try {
      const record = await this.storage.saveTelemetry(sid, snapshot, analysis);
      if (record) {
        this.telemetryHistory = [...this.telemetryHistory.slice(-299), record];
        this.notifyListeners();
      }
      await this.storage.saveBaseline(baseline);
      if (summary) {
        await this.storage.saveSession(summary);
      }
    } catch {
      // Resilient background persistence
    }
  }

  private buildSessionSummary(
    finalStatus: SessionStatus,
    endedAt: string | null
  ): SessionSummary | null {
    if (!this.sessionId || !this.sessionStartedAt) return null;
    const nowMs = endedAt ? Date.parse(endedAt) : Date.now();
    const totalDurationSec = Math.max(
      0,
      (nowMs - Date.parse(this.sessionStartedAt)) / 1000
    );
    const activeMonitoringSec = Math.min(totalDurationSec, this.activeMs / 1000);

    const avg = (arr: number[]): number | null =>
      arr.length > 0
        ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2))
        : null;

    return {
      sessionId: this.sessionId,
      dataOrigin: this.sessionOrigin,
      startedAt: this.sessionStartedAt,
      endedAt,
      status: finalStatus,
      cameraEnabled: this.latestCameraStatus === SensorStatus.ACTIVE,
      typingConsentEnabled: this.safeHasTypingConsent(),
      totalDurationSec: Number(totalDurationSec.toFixed(1)),
      activeMonitoringSec: Number(activeMonitoringSec.toFixed(1)),
      meanBlinkRatePerMin: avg(this.sessionStats.blinkRates),
      meanEar: avg(this.sessionStats.ears),
      meanPostureDeviationDeg: avg(this.sessionStats.postureDrifts),
      meanIkiMs: avg(this.sessionStats.ikis),
      breaksSuggested: this.sessionStats.breaksSuggested,
      breaksAccepted: this.sessionStats.breaksAccepted,
      breaksSnoozed: this.sessionStats.breaksSnoozed,
      breaksDismissed: this.sessionStats.breaksDismissed,
      confidence: this.state.behaviouralAnalysis?.confidence ?? 0,
    };
  }

  private async safeStartVision(): Promise<SensorStatus> {
    try {
      return await this.visionAdapter.start();
    } catch {
      return SensorStatus.ERROR;
    }
  }

  private safeStopVision(): void {
    try {
      this.visionAdapter.stop();
    } catch {
      // ignore
    }
  }

  private safeStartTypingIfConsented(): SensorStatus {
    try {
      if (!this.typingMonitor.hasConsent()) {
        return SensorStatus.NO_CONSENT;
      }
      return this.typingMonitor.start();
    } catch {
      return SensorStatus.ERROR;
    }
  }

  private safePauseTyping(): SensorStatus {
    try {
      return this.typingMonitor.pause();
    } catch {
      return SensorStatus.ERROR;
    }
  }

  private safeResumeTypingIfConsented(): SensorStatus {
    try {
      if (!this.typingMonitor.hasConsent()) {
        return SensorStatus.NO_CONSENT;
      }
      return this.typingMonitor.resume();
    } catch {
      return SensorStatus.ERROR;
    }
  }

  private safeStopTyping(): void {
    try {
      this.typingMonitor.stop();
    } catch {
      // ignore
    }
  }

  private safeGetTypingStatus(): SensorStatus {
    try {
      return this.typingMonitor.getStatus();
    } catch {
      return SensorStatus.ERROR;
    }
  }

  private safeHasTypingConsent(): boolean {
    try {
      return this.typingMonitor.hasConsent();
    } catch {
      return false;
    }
  }

  private safeGetTypingActivity(nowMs: number): TypingActivity {
    try {
      return this.typingMonitor.getActivity(nowMs);
    } catch {
      return {
        timestamp: new Date(nowMs).toISOString(),
        consentGranted: false,
        status: SensorStatus.ERROR,
        windowDurationSec: null,
        keyEventsCount: null,
        activeTypingSec: null,
        meanIkiMs: null,
        ikiStdMs: null,
        typingRateKeysPerMin: null,
        pauseDurationSec: null,
        confidence: 0,
      };
    }
  }

  private resolveCurrentOrigin(): DataOrigin {
    const adapterWithMode = this.visionAdapter as Partial<VisionAdapter>;
    if (typeof adapterWithMode.getMode === 'function') {
      return adapterWithMode.getMode() === 'simulation' ? 'demo' : 'live';
    }
    return 'live';
  }

  private getActiveBaselineManager(origin: DataOrigin): PersonalBaselineManager {
    return origin === 'demo' ? this.demoBaselineManager : this.baselineManager;
  }

  private formatBaselineForOrigin(
    baseline: PersonalBaseline,
    origin: DataOrigin
  ): PersonalBaseline {
    return {
      ...baseline,
      baselineId: origin === 'demo' ? 'demo' : 'default',
      dataOrigin: origin,
    };
  }

  private isVisionHealthy(status: SensorStatus): boolean {
    return (
      status === SensorStatus.ACTIVE ||
      status === SensorStatus.FACE_NOT_DETECTED ||
      status === SensorStatus.OCCLUDED
    );
  }

  private describeCameraWarning(status: SensorStatus): string | null {
    const adapterWithErr = this.visionAdapter as Partial<VisionAdapter>;
    const detail =
      typeof adapterWithErr.getLastError === 'function'
        ? adapterWithErr.getLastError()
        : null;
    switch (status) {
      case SensorStatus.PERMISSION_DENIED:
        return 'Camera permission was denied; running in degraded mode.';
      case SensorStatus.UNAVAILABLE:
        return 'No camera device detected; switch to simulation mode or connect a webcam.';
      case SensorStatus.DEVICE_BUSY:
        return 'Camera device is currently busy in another application.';
      case SensorStatus.ERROR:
        return detail ?? 'Vision subsystem reported an error; running in degraded mode.';
      default:
        return null;
    }
  }

  private publishState(patch: Partial<AppStateSnapshot>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    this.notifier.syncDocumentTitle({
      sessionStatus: this.state.sessionStatus,
      isDemoMode: this.state.isDemoMode,
      breakRecommendation: this.state.breakRecommendation,
    });
    this.notifyListeners();
  }

  private notifyListeners(): void {
    const history = this.getHistoryView();
    for (const listener of this.listeners) {
      try {
        listener(this.state, history);
      } catch {
        // Isolate subscriber exceptions from controller loop
      }
    }
  }
}

let sharedController: ApplicationController | null = null;

/**
 * Returns the process/browser singleton ApplicationController so UI reruns and
 * StrictMode mounts never create duplicate camera or keyboard-monitor sessions.
 */
export function getSharedApplicationController(
  config?: BlinkFlowConfig
): ApplicationController {
  if (!sharedController) {
    sharedController = new ApplicationController(config ?? defaultConfig());
  }
  return sharedController;
}

export async function resetSharedApplicationController(): Promise<void> {
  if (sharedController) {
    await sharedController.shutdown();
    sharedController = null;
  }
}
