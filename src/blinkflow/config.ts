import { BlinkSensitivityPreset, NotificationPreferences } from './models';

export interface BlinkSensitivityProfile {
  blendshapeCloseScore: number;
  blendshapeOpenScore: number;
  earDropRatio: number;
  minEarClose: number;
  maxEarClose: number;
  perclosEarRatio: number;
}

export const BLINK_SENSITIVITY_PRESETS: Record<
  BlinkSensitivityPreset,
  BlinkSensitivityProfile
> = {
  sensitive: {
    blendshapeCloseScore: 0.34,
    blendshapeOpenScore: 0.18,
    earDropRatio: 0.82,
    minEarClose: 0.17,
    maxEarClose: 0.27,
    perclosEarRatio: 0.78,
  },
  balanced: {
    blendshapeCloseScore: 0.44,
    blendshapeOpenScore: 0.24,
    earDropRatio: 0.75,
    minEarClose: 0.16,
    maxEarClose: 0.25,
    perclosEarRatio: 0.72,
  },
  strict: {
    blendshapeCloseScore: 0.56,
    blendshapeOpenScore: 0.3,
    earDropRatio: 0.68,
    minEarClose: 0.15,
    maxEarClose: 0.23,
    perclosEarRatio: 0.66,
  },
};

export interface VisionProcessingConfig {
  processingFps: number;
  earBlinkThreshold: number;
  minBlinkDurationMs: number;
  maxBlinkDurationMs: number;
  perclosEarThreshold: number;
  blinkSensitivity: BlinkSensitivityPreset;
}

export interface CalibrationConfig {
  minSamples: number;
  warmupDurationSec: number;
  emaAlpha: number;
  maxBaselineAgeHours: number;
  coldStartBlinkRatePerMin: number;
  coldStartEar: number;
  coldStartIkiMs: number;
}

export interface ConfidenceConfig {
  minVisionConfidence: number;
  minPoseConfidence: number;
  minTypingConfidence: number;
  minAnalysisConfidence: number;
}

export interface AnalysisWindowConfig {
  blinkRateWindowSec: number;
  perclosWindowSec: number;
  typingWindowSec: number;
  intelligenceTickSec: number;
  telemetryFlushIntervalSec: number;
  lowBlinkRatioThreshold: number;
  postureDriftThresholdDeg: number;
  prolongedSessionSec: number;
}

export interface NotificationConfig {
  cooldownSec: number;
  snoozeDurationSec: number;
  advisoryBreakSec: number;
  recommendedBreakSec: number;
  breakIntervalSec: number;
  maxBreakPromptsPerHour: number;
}

export interface PrivacyConfig {
  readonly keyboardMonitoringDefaultEnabled: false;
  readonly requireExplicitTypingConsent: true;
  readonly inMemoryFramesOnly: true;
  readonly allowFrameDiskStorage: false;
  readonly allowExternalNetworkTransmission: false;
  readonly storeTypedCharacters: false;
  autoStartMonitoring: boolean;
}

export interface BlinkFlowConfig {
  vision: VisionProcessingConfig;
  calibration: CalibrationConfig;
  confidence: ConfidenceConfig;
  windows: AnalysisWindowConfig;
  notifications: NotificationConfig;
  privacy: PrivacyConfig;
}

export function defaultConfig(): BlinkFlowConfig {
  return {
    vision: {
      processingFps: 30,
      earBlinkThreshold: 0.21,
      minBlinkDurationMs: 45,
      maxBlinkDurationMs: 550,
      perclosEarThreshold: 0.20,
      blinkSensitivity: 'balanced',
    },
    calibration: {
      minSamples: 12,
      warmupDurationSec: 20,
      emaAlpha: 0.1,
      maxBaselineAgeHours: 168,
      coldStartBlinkRatePerMin: 15.0,
      coldStartEar: 0.28,
      coldStartIkiMs: 220.0,
    },
    confidence: {
      minVisionConfidence: 0.5,
      minPoseConfidence: 0.5,
      minTypingConfidence: 0.5,
      minAnalysisConfidence: 0.4,
    },
    windows: {
      blinkRateWindowSec: 60,
      perclosWindowSec: 60,
      typingWindowSec: 60,
      intelligenceTickSec: 1.5,
      telemetryFlushIntervalSec: 10,
      lowBlinkRatioThreshold: 0.7,
      postureDriftThresholdDeg: 15,
      prolongedSessionSec: 1200,
    },
    notifications: {
      cooldownSec: 300,
      snoozeDurationSec: 300,
      advisoryBreakSec: 20,
      recommendedBreakSec: 120,
      breakIntervalSec: 1200,
      maxBreakPromptsPerHour: 6,
    },
    privacy: {
      keyboardMonitoringDefaultEnabled: false,
      requireExplicitTypingConsent: true,
      inMemoryFramesOnly: true,
      allowFrameDiskStorage: false,
      allowExternalNetworkTransmission: false,
      storeTypedCharacters: false,
      autoStartMonitoring: false,
    },
  };
}

export function defaultNotificationPreferences(): NotificationPreferences {
  return {
    notificationsEnabled: true,
    deferDuringActiveTyping: true,
    enable202020Reminders: true,
    twentyTwentyTwentyIntervalSec: 1200,
    twentyTwentyTwentyBreakSec: 20,
    maxDeferralSec: 120,
    activeTypingPauseThresholdSec: 2.5,
    sustainedDeviationSec: 8,
    elevatedFocusThreshold: 0.55,
    advisoryFocusThreshold: 0.45,
    promptExpirySec: 180,
    allowFallbackTimerReminders: true,
  };
}
