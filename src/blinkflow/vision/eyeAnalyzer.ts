import {
  AnalysisWindowConfig,
  BLINK_SENSITIVITY_PRESETS,
  BlinkSensitivityProfile,
  VisionProcessingConfig,
} from '../config';
import {
  BlinkSensitivityPreset,
  clampUnit,
  EyeActivity,
  SensorStatus,
} from '../models';

const MIN_RATE_SPAN_SEC = 1.0;

export interface AnalyzeEyeFrameOptions {
  blendshapeBlinkScore?: number | null;
}

/**
 * Temporal eye-opening and blink detector combining neural blendshape closure
 * probabilities with auto-calibrating relative EAR thresholds, hysteresis
 * reopening, duration bounds, and refractory cooldown.
 */
export class EyeAnalyzer {
  private sensitivity: BlinkSensitivityPreset;
  private smoothedEar: number | null = null;
  private restingEar: number | null = null;
  private restingOpenCount = 0;

  private inClosure = false;
  private closureStartMs: number | null = null;
  private closedFrameCount = 0;
  private closureMinEar = 1;
  private closurePeakBlendshape = 0;

  private lastValidMs: number | null = null;
  private lastBlinkEndMs: number | null = null;

  private observationTimestampsMs: number[] = [];
  private blinkEvents: Array<{ tsMs: number; durationMs: number }> = [];
  private perclosSamples: Array<{ tsMs: number; closed: boolean }> = [];
  private frameHealthHistory: Array<{ tsMs: number; ok: boolean }> = [];

  constructor(
    private readonly visionConfig: VisionProcessingConfig,
    private readonly windowConfig: AnalysisWindowConfig,
    private readonly smoothingAlpha = 0.78,
    private readonly earHysteresis = 0.025,
    private readonly refractoryPeriodMs = 140,
    private readonly minClosedFrames = 1
  ) {
    this.sensitivity = visionConfig.blinkSensitivity ?? 'balanced';
  }

  getSensitivity(): BlinkSensitivityPreset {
    return this.sensitivity;
  }

  setSensitivity(preset: BlinkSensitivityPreset): void {
    this.sensitivity = preset;
  }

  getRestingEar(): number | null {
    return this.restingEar !== null ? Number(this.restingEar.toFixed(4)) : null;
  }

  analyzeScalarEar(
    earLeft: number | null,
    earRight: number | null,
    tsMs: number,
    status: SensorStatus,
    trackingConfidence: number | null = 0.9,
    options?: AnalyzeEyeFrameOptions
  ): EyeActivity {
    const tsIso = new Date(tsMs).toISOString();
    this.pruneWindows(tsMs);

    const rawBlend = options?.blendshapeBlinkScore;
    const blendshapeScore =
      rawBlend !== null && rawBlend !== undefined && Number.isFinite(rawBlend)
        ? clampUnit(rawBlend)
        : null;

    if (
      status === SensorStatus.UNAVAILABLE ||
      status === SensorStatus.DISABLED ||
      status === SensorStatus.PAUSED ||
      status === SensorStatus.PERMISSION_DENIED ||
      status === SensorStatus.DEVICE_BUSY ||
      status === SensorStatus.ERROR ||
      status === SensorStatus.NO_CONSENT
    ) {
      this.clearClosureState();
      this.frameHealthHistory.push({ tsMs, ok: false });
      return {
        timestamp: tsIso,
        status,
        earLeft: null,
        earRight: null,
        earMean: null,
        blinkDetected: null,
        blinkCount: null,
        blinkRatePerMin: null,
        meanBlinkDurationMs: null,
        perclos: null,
        confidence: 0,
        blendshapeBlinkScore: null,
        restingEar: this.getRestingEar(),
      };
    }

    const validLeft =
      earLeft !== null && Number.isFinite(earLeft) ? clampUnit(earLeft) : null;
    const validRight =
      earRight !== null && Number.isFinite(earRight) ? clampUnit(earRight) : null;

    let earMean: number | null = null;
    if (validLeft !== null && validRight !== null) {
      earMean = (validLeft + validRight) * 0.5;
    } else if (validLeft !== null) {
      earMean = validLeft;
    } else if (validRight !== null) {
      earMean = validRight;
    }

    if (
      status === SensorStatus.FACE_NOT_DETECTED ||
      (earMean === null && blendshapeScore === null)
    ) {
      this.frameHealthHistory.push({ tsMs, ok: false });
      if (this.inClosure && this.lastValidMs !== null) {
        const gapMs = tsMs - this.lastValidMs;
        if (gapMs > this.visionConfig.maxBlinkDurationMs) {
          this.clearClosureState();
          this.smoothedEar = null;
        }
      }
      const rolling = this.computeRollingMetrics(tsMs);
      const missingStatus =
        status === SensorStatus.FACE_NOT_DETECTED || status === SensorStatus.OCCLUDED
          ? status
          : SensorStatus.OCCLUDED;
      return {
        timestamp: tsIso,
        status: missingStatus,
        earLeft: null,
        earRight: null,
        earMean: null,
        blinkDetected: null,
        blinkCount: rolling.blinkCount,
        blinkRatePerMin: rolling.blinkRatePerMin,
        meanBlinkDurationMs: rolling.meanBlinkDurationMs,
        perclos: rolling.perclos,
        confidence: 0,
        blendshapeBlinkScore: null,
        restingEar: this.getRestingEar(),
      };
    }

    if (this.lastValidMs !== null) {
      const gapMs = tsMs - this.lastValidMs;
      if (gapMs < 0 || gapMs > this.visionConfig.maxBlinkDurationMs) {
        this.clearClosureState();
        this.smoothedEar = null;
      }
    }

    if (earMean !== null) {
      this.smoothedEar =
        this.smoothedEar === null
          ? earMean
          : this.smoothingAlpha * earMean +
            (1 - this.smoothingAlpha) * this.smoothedEar;
    }

    this.lastValidMs = tsMs;
    this.observationTimestampsMs.push(tsMs);
    this.frameHealthHistory.push({ tsMs, ok: true });

    const profile = BLINK_SENSITIVITY_PRESETS[this.sensitivity];
    this.updateRestingOpenEar(earMean, blendshapeScore);

    const perclosEarThresh =
      this.restingEar !== null
        ? Math.max(0.14, Math.min(0.24, this.restingEar * profile.perclosEarRatio))
        : this.visionConfig.perclosEarThreshold;

    const isPerclosClosed =
      (earMean !== null && earMean <= perclosEarThresh) ||
      (blendshapeScore !== null &&
        blendshapeScore >= profile.blendshapeCloseScore + 0.08);
    this.perclosSamples.push({ tsMs, closed: isPerclosClosed });

    const blinkDetected = this.updateBlinkStateMachine(
      tsMs,
      earMean,
      blendshapeScore,
      profile
    );
    const rolling = this.computeRollingMetrics(tsMs);

    const bothEyesValid = validLeft !== null && validRight !== null;
    const effectiveStatus =
      status === SensorStatus.OCCLUDED || (!bothEyesValid && blendshapeScore === null)
        ? SensorStatus.OCCLUDED
        : SensorStatus.ACTIVE;

    const confidence = this.computeConfidence(
      validLeft,
      validRight,
      blendshapeScore,
      trackingConfidence,
      effectiveStatus
    );

    return {
      timestamp: tsIso,
      status: effectiveStatus,
      earLeft: validLeft !== null ? Number(validLeft.toFixed(4)) : null,
      earRight: validRight !== null ? Number(validRight.toFixed(4)) : null,
      earMean: earMean !== null ? Number(earMean.toFixed(4)) : null,
      blinkDetected,
      blinkCount: rolling.blinkCount,
      blinkRatePerMin: rolling.blinkRatePerMin,
      meanBlinkDurationMs: rolling.meanBlinkDurationMs,
      perclos: rolling.perclos,
      confidence,
      blendshapeBlinkScore:
        blendshapeScore !== null ? Number(blendshapeScore.toFixed(4)) : null,
      restingEar: this.getRestingEar(),
    };
  }

  reset(): void {
    this.smoothedEar = null;
    this.restingEar = null;
    this.restingOpenCount = 0;
    this.clearClosureState();
    this.lastValidMs = null;
    this.lastBlinkEndMs = null;
    this.observationTimestampsMs = [];
    this.blinkEvents = [];
    this.perclosSamples = [];
    this.frameHealthHistory = [];
  }

  private clearClosureState(): void {
    this.inClosure = false;
    this.closureStartMs = null;
    this.closedFrameCount = 0;
    this.closureMinEar = 1;
    this.closurePeakBlendshape = 0;
  }

  private updateRestingOpenEar(
    earMean: number | null,
    blendshapeScore: number | null
  ): void {
    if (this.inClosure || earMean === null) return;
    if (blendshapeScore !== null && blendshapeScore >= 0.22) return;

    const minOpenFloor =
      blendshapeScore !== null && blendshapeScore < 0.2 ? 0.15 : 0.19;
    if (earMean < minOpenFloor) return;

    if (this.restingEar === null) {
      this.restingEar = earMean;
      this.restingOpenCount = 1;
      return;
    }

    // Prevent downward blink dips from dragging down resting eye aperture
    if (earMean < this.restingEar * 0.85) return;

    this.restingOpenCount += 1;
    let alpha = this.restingOpenCount <= 15 ? 0.22 : 0.03;
    if (earMean > this.restingEar) {
      alpha = Math.max(alpha, 0.08);
    }
    this.restingEar = alpha * earMean + (1 - alpha) * this.restingEar;
  }

  private getAdaptiveThresholds(profile: BlinkSensitivityProfile): {
    closeThresh: number;
    openThresh: number;
  } {
    const closeThresh =
      this.restingEar !== null
        ? Math.max(
            profile.minEarClose,
            Math.min(profile.maxEarClose, this.restingEar * profile.earDropRatio)
          )
        : this.visionConfig.earBlinkThreshold;
    const openThresh = Math.min(0.95, closeThresh + this.earHysteresis);
    return { closeThresh, openThresh };
  }

  private updateBlinkStateMachine(
    tsMs: number,
    rawEarMean: number | null,
    blendshapeScore: number | null,
    profile: BlinkSensitivityProfile
  ): boolean {
    const { closeThresh, openThresh } = this.getAdaptiveThresholds(profile);
    const effectiveEar = this.smoothedEar ?? rawEarMean;

    const earClosed =
      (effectiveEar !== null && effectiveEar <= closeThresh) ||
      (rawEarMean !== null && rawEarMean <= closeThresh - 0.012);
    const blendClosed =
      blendshapeScore !== null && blendshapeScore >= profile.blendshapeCloseScore;
    const isClosed = earClosed || blendClosed;

    const earReopened =
      effectiveEar === null ||
      effectiveEar >= openThresh ||
      (rawEarMean !== null && rawEarMean >= openThresh + 0.01);
    const blendReopened =
      blendshapeScore === null || blendshapeScore <= profile.blendshapeOpenScore;
    const isReopened = earReopened && blendReopened;

    if (!this.inClosure) {
      if (isClosed) {
        this.inClosure = true;
        this.closureStartMs = tsMs;
        this.closedFrameCount = 1;
        this.closureMinEar = rawEarMean ?? effectiveEar ?? 1;
        this.closurePeakBlendshape = blendshapeScore ?? 0;
      }
      return false;
    }

    if (rawEarMean !== null) {
      this.closureMinEar = Math.min(this.closureMinEar, rawEarMean);
    }
    if (blendshapeScore !== null) {
      this.closurePeakBlendshape = Math.max(
        this.closurePeakBlendshape,
        blendshapeScore
      );
    }

    if (!isReopened) {
      if (isClosed) {
        this.closedFrameCount += 1;
      }
      return false;
    }

    const closureStart = this.closureStartMs;
    const closedFrames = this.closedFrameCount;
    const minEarObserved = this.closureMinEar;
    const peakBlendObserved = this.closurePeakBlendshape;
    this.clearClosureState();

    if (closureStart === null || closedFrames < this.minClosedFrames) {
      return false;
    }

    const durationMs = tsMs - closureStart;
    if (durationMs > this.visionConfig.maxBlinkDurationMs) {
      return false;
    }

    // At 30 FPS (33 ms cadence), a fast spontaneous blink hitting 1 frame trough
    // spans 30–34 ms between timestamps but represents a genuine ~70–100 ms blink
    // when strongly corroborated by blendshape peak or deep relative EAR drop.
    const strongSingleFrameConfirmation =
      closedFrames === 1 &&
      durationMs >= 28 &&
      (peakBlendObserved >= profile.blendshapeCloseScore ||
        (this.restingEar !== null &&
          minEarObserved <= this.restingEar * Math.max(0.5, profile.earDropRatio - 0.05)) ||
        minEarObserved <= closeThresh - 0.025);

    if (
      durationMs < this.visionConfig.minBlinkDurationMs &&
      !strongSingleFrameConfirmation
    ) {
      return false;
    }

    if (this.lastBlinkEndMs !== null) {
      const sinceLast = tsMs - this.lastBlinkEndMs;
      if (sinceLast < this.refractoryPeriodMs) {
        return false;
      }
    }

    this.lastBlinkEndMs = tsMs;
    this.blinkEvents.push({ tsMs, durationMs });
    return true;
  }

  private pruneWindows(tsMs: number): void {
    const blinkCutoff = tsMs - this.windowConfig.blinkRateWindowSec * 1000;
    const perclosCutoff = tsMs - this.windowConfig.perclosWindowSec * 1000;

    while (this.blinkEvents.length > 0 && this.blinkEvents[0].tsMs < blinkCutoff) {
      this.blinkEvents.shift();
    }
    while (
      this.observationTimestampsMs.length > 0 &&
      this.observationTimestampsMs[0] < blinkCutoff
    ) {
      this.observationTimestampsMs.shift();
    }
    while (
      this.perclosSamples.length > 0 &&
      this.perclosSamples[0].tsMs < perclosCutoff
    ) {
      this.perclosSamples.shift();
    }
    while (
      this.frameHealthHistory.length > 0 &&
      this.frameHealthHistory[0].tsMs < blinkCutoff
    ) {
      this.frameHealthHistory.shift();
    }
  }

  private computeRollingMetrics(tsMs: number): {
    blinkCount: number | null;
    blinkRatePerMin: number | null;
    meanBlinkDurationMs: number | null;
    perclos: number | null;
  } {
    if (this.observationTimestampsMs.length === 0) {
      return {
        blinkCount: null,
        blinkRatePerMin: null,
        meanBlinkDurationMs: null,
        perclos: null,
      };
    }

    const blinkCount = this.blinkEvents.length;
    const elapsedSpanSec = Math.max(
      0,
      (tsMs - this.observationTimestampsMs[0]) / 1000
    );

    let blinkRatePerMin: number | null = null;
    if (
      this.observationTimestampsMs.length >= 2 &&
      elapsedSpanSec >= MIN_RATE_SPAN_SEC
    ) {
      const effectiveSpan = Math.min(
        this.windowConfig.blinkRateWindowSec,
        elapsedSpanSec
      );
      blinkRatePerMin = Number((blinkCount * (60 / effectiveSpan)).toFixed(2));
    }

    let meanBlinkDurationMs: number | null = null;
    if (this.blinkEvents.length > 0) {
      const sum = this.blinkEvents.reduce((acc, ev) => acc + ev.durationMs, 0);
      meanBlinkDurationMs = Number((sum / this.blinkEvents.length).toFixed(1));
    }

    let perclos: number | null = null;
    if (this.perclosSamples.length > 0) {
      const closedCount = this.perclosSamples.filter((s) => s.closed).length;
      perclos = Number((closedCount / this.perclosSamples.length).toFixed(4));
    }

    return {
      blinkCount,
      blinkRatePerMin,
      meanBlinkDurationMs,
      perclos,
    };
  }

  private computeConfidence(
    earLeft: number | null,
    earRight: number | null,
    blendshapeScore: number | null,
    trackingConfidence: number | null,
    effectiveStatus: SensorStatus
  ): number {
    let eyeCoverageFactor = 0;
    let symmetryFactor = 1;
    if (earLeft !== null && earRight !== null) {
      eyeCoverageFactor = 1.0;
      const asymmetry = Math.abs(earLeft - earRight);
      symmetryFactor = 1.0 - Math.min(0.25, Math.max(0, asymmetry - 0.08) * 1.5);
    } else if (earLeft !== null || earRight !== null) {
      eyeCoverageFactor = blendshapeScore !== null ? 0.72 : 0.55;
      symmetryFactor = 0.85;
    } else if (blendshapeScore !== null) {
      eyeCoverageFactor = 0.65;
      symmetryFactor = 0.85;
    } else {
      return 0;
    }

    let continuityFactor = 1.0;
    if (this.frameHealthHistory.length > 0) {
      const validFrames = this.frameHealthHistory.filter((f) => f.ok).length;
      continuityFactor = 0.5 + 0.5 * (validFrames / this.frameHealthHistory.length);
    }

    let baseConf = eyeCoverageFactor * symmetryFactor * continuityFactor;
    if (trackingConfidence !== null) {
      baseConf = Math.min(baseConf, 0.35 + 0.65 * trackingConfidence);
    }
    if (effectiveStatus === SensorStatus.OCCLUDED) {
      baseConf = Math.min(baseConf, 0.65);
    }
    return Number(clampUnit(baseConf).toFixed(4));
  }
}
