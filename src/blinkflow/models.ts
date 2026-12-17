/**
 * Shared domain models and data contracts for BlinkFlow.
 *
 * Mirrors src/blinkflow/models.py and docs/INTERFACES.md:
 * - ISO-8601 UTC timestamps
 * - Explicit null for unavailable measurements (never 0)
 * - Explicit measurement confidence in [0.0, 1.0]
 * - Non-diagnostic wellness semantics
 */

export type DataOrigin = 'live' | 'demo';

export type BlinkSensitivityPreset = 'sensitive' | 'balanced' | 'strict';

export type BackgroundCapturePipeline =
  | 'track_processor'
  | 'video_element'
  | 'simulation'
  | 'none';

export type DesktopNotificationPermission =
  | 'default'
  | 'granted'
  | 'denied'
  | 'unsupported';

export interface BackgroundMonitoringStatus {
  workerTickerActive: boolean;
  capturePipeline: BackgroundCapturePipeline;
  isTabHidden: boolean;
  desktopNotificationsEnabled: boolean;
  notificationPermission: DesktopNotificationPermission;
}

export enum SensorStatus {
  ACTIVE = 'active',
  PAUSED = 'paused',
  DISABLED = 'disabled',
  NO_CONSENT = 'no_consent',
  FACE_NOT_DETECTED = 'face_not_detected',
  OCCLUDED = 'occluded',
  UNAVAILABLE = 'unavailable',
  PERMISSION_DENIED = 'permission_denied',
  DEVICE_BUSY = 'device_busy',
  ERROR = 'error',
}

export enum CalibrationStatus {
  UNINITIALIZED = 'uninitialized',
  CALIBRATING = 'calibrating',
  CALIBRATED = 'calibrated',
  STALE = 'stale',
}

export enum BehaviouralState {
  INSUFFICIENT_DATA = 'insufficient_data',
  TYPICAL = 'typical',
  ELEVATED_FOCUS_LOAD = 'elevated_focus_load',
  LOW_BLINK_TREND = 'low_blink_trend',
  POSTURE_DRIFT = 'posture_drift',
  PROLONGED_SESSION = 'prolonged_session',
}

export enum BreakUrgency {
  NONE = 'none',
  ADVISORY = 'advisory',
  RECOMMENDED = 'recommended',
  SNOOZED = 'snoozed',
  IN_BREAK = 'in_break',
}

export enum BreakAction {
  PENDING = 'pending',
  ACCEPTED = 'accepted',
  SNOOZED = 'snoozed',
  DISMISSED = 'dismissed',
  COMPLETED = 'completed',
  EXPIRED = 'expired',
}

export enum SessionStatus {
  IDLE = 'idle',
  STARTING = 'starting',
  RUNNING = 'running',
  DEGRADED = 'degraded',
  PAUSED = 'paused',
  STOPPING = 'stopping',
  COMPLETED = 'completed',
  ERROR = 'error',
}

export enum SchedulerDecisionState {
  OBSERVE = 'observe',
  SUGGEST_BREAK = 'suggest_break',
  DEFER_NOTIFICATION = 'defer_notification',
  INSUFFICIENT_DATA = 'insufficient_data',
  COOLDOWN = 'cooldown',
}

export interface EyeActivity {
  timestamp: string;
  status: SensorStatus;
  earLeft: number | null;
  earRight: number | null;
  earMean: number | null;
  blinkDetected: boolean | null;
  blinkCount: number | null;
  blinkRatePerMin: number | null;
  meanBlinkDurationMs: number | null;
  perclos: number | null;
  confidence: number;
  blendshapeBlinkScore?: number | null;
  restingEar?: number | null;
}

export interface HeadPose {
  timestamp: string;
  status: SensorStatus;
  pitchDeg: number | null;
  yawDeg: number | null;
  rollDeg: number | null;
  postureDeviationDeg: number | null;
  confidence: number;
}

export interface TypingActivity {
  timestamp: string;
  consentGranted: boolean;
  status: SensorStatus;
  windowDurationSec: number | null;
  keyEventsCount: number | null;
  activeTypingSec: number | null;
  meanIkiMs: number | null;
  ikiStdMs: number | null;
  typingRateKeysPerMin: number | null;
  pauseDurationSec: number | null;
  confidence: number;
}

export interface SensorSnapshot {
  timestamp: string;
  dataOrigin?: DataOrigin;
  eyeActivity: EyeActivity | null;
  headPose: HeadPose | null;
  typingActivity: TypingActivity | null;
  cameraStatus: SensorStatus;
  typingStatus: SensorStatus;
  confidence: number;
}

export interface PersonalBaseline {
  baselineId: string;
  dataOrigin?: DataOrigin;
  updatedAt: string;
  status: CalibrationStatus;
  sampleCount: number;
  baselineBlinkRatePerMin: number | null;
  baselineEar: number | null;
  baselineHeadPitchDeg: number | null;
  baselineHeadYawDeg: number | null;
  baselineHeadRollDeg: number | null;
  baselineIkiMs: number | null;
  confidence: number;
}

export interface BehaviouralAnalysis {
  timestamp: string;
  state: BehaviouralState;
  focusLoadScore: number | null;
  blinkRateRatio: number | null;
  postureDriftDeg: number | null;
  typingCadenceRatio: number | null;
  continuousScreenSec: number;
  contributingSignals: string[];
  confidence: number;
}

export interface BehaviouralExplanation {
  analysisTimestamp: string;
  sufficientData: boolean;
  behaviouralChangeScore: number | null;
  contributingSignals: string[];
  confidence: number;
  state: BehaviouralState;
  explanation: string;
  signalDeviations: Record<string, number>;
  analysis: BehaviouralAnalysis;
}

export interface BreakRecommendation {
  timestamp: string;
  urgency: BreakUrgency;
  shouldNotify: boolean;
  recommendedBreakSec: number | null;
  reasonCode: string | null;
  message: string | null;
  cooldownRemainingSec: number;
  actionState: BreakAction;
  confidence: number;
}

export interface BreakDecisionDetail {
  decisionState: SchedulerDecisionState;
  explanation: string;
  recommendation: BreakRecommendation;
  isManual: boolean;
}

export interface NotificationPreferences {
  notificationsEnabled: boolean;
  deferDuringActiveTyping: boolean;
  enable202020Reminders: boolean;
  twentyTwentyTwentyIntervalSec: number;
  twentyTwentyTwentyBreakSec: number;
  maxDeferralSec: number;
  activeTypingPauseThresholdSec: number;
  sustainedDeviationSec: number;
  elevatedFocusThreshold: number;
  advisoryFocusThreshold: number;
  promptExpirySec: number;
  allowFallbackTimerReminders: boolean;
}

export interface SessionSummary {
  sessionId: string;
  dataOrigin?: DataOrigin;
  startedAt: string;
  endedAt: string | null;
  status: SessionStatus;
  cameraEnabled: boolean;
  typingConsentEnabled: boolean;
  totalDurationSec: number;
  activeMonitoringSec: number;
  meanBlinkRatePerMin: number | null;
  meanEar: number | null;
  meanPostureDeviationDeg: number | null;
  meanIkiMs: number | null;
  breaksSuggested: number;
  breaksAccepted: number;
  breaksSnoozed: number;
  breaksDismissed: number;
  confidence: number;
}

export interface TelemetryRecord {
  recordId: number;
  sessionId: string;
  dataOrigin?: DataOrigin;
  timestamp: string;
  snapshot: SensorSnapshot;
  analysis: BehaviouralAnalysis | null;
}

export interface AppStateSnapshot {
  timestamp: string;
  dataOrigin: DataOrigin;
  isDemoMode: boolean;
  sessionStatus: SessionStatus;
  cameraStatus: SensorStatus;
  typingStatus: SensorStatus;
  typingConsentGranted: boolean;
  latestSnapshot: SensorSnapshot | null;
  baseline: PersonalBaseline | null;
  behaviouralAnalysis: BehaviouralAnalysis | null;
  explanation: BehaviouralExplanation | null;
  breakRecommendation: BreakRecommendation | null;
  breakDecision: BreakDecisionDetail | null;
  sessionSummary: SessionSummary | null;
  lastError: string | null;
}

export type SettingValue = string | number | boolean;

export function utcNowIso(): string {
  return new Date().toISOString();
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function clampUnit(value: number): number {
  return Math.max(0.0, Math.min(1.0, value));
}
