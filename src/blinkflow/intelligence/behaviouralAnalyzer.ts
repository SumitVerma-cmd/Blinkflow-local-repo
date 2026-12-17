import {
  AnalysisWindowConfig,
  CalibrationConfig,
  ConfidenceConfig,
} from '../config';
import {
  BehaviouralAnalysis,
  BehaviouralExplanation,
  BehaviouralState,
  CalibrationStatus,
  clampUnit,
  EyeActivity,
  HeadPose,
  isFiniteNumber,
  PersonalBaseline,
  SensorSnapshot,
  SensorStatus,
  TypingActivity,
} from '../models';

const SMOOTHING_TAU_MIN_SEC = 6.0;
const DEFAULT_STEP_ALPHA = 0.25;
const MIN_SUSTAINED_DEVIATION_SEC = 4.0;
const MIN_SUSTAINED_OBSERVATIONS = 3;
const ELEVATED_SIGNAL_THRESHOLD = 0.45;

const WEIGHT_EYE = 0.45;
const WEIGHT_POSE = 0.25;
const WEIGHT_TYPING = 0.30;

class TemporalSignalFilter {
  public smoothedScore = 0.0;
  private elevatedDurationSec = 0.0;
  private elevatedStreak = 0;
  private initialized = false;

  constructor(
    private readonly tauSec: number,
    private readonly elevatedThreshold = ELEVATED_SIGNAL_THRESHOLD
  ) {}

  reset(): void {
    this.smoothedScore = 0.0;
    this.elevatedDurationSec = 0.0;
    this.elevatedStreak = 0;
    this.initialized = false;
  }

  update(rawScore: number, dtSec: number | null): number {
    const clamped = clampUnit(rawScore);
    const alpha =
      dtSec === null || dtSec <= 0
        ? DEFAULT_STEP_ALPHA
        : 1 - Math.exp(-dtSec / Math.max(1.0, this.tauSec));

    if (!this.initialized) {
      this.smoothedScore = alpha * clamped;
      this.initialized = true;
    } else {
      this.smoothedScore = (1 - alpha) * this.smoothedScore + alpha * clamped;
    }

    if (clamped >= this.elevatedThreshold) {
      this.elevatedStreak += 1;
      if (dtSec !== null && dtSec > 0 && this.elevatedStreak >= 2) {
        this.elevatedDurationSec += dtSec;
      }
    } else {
      this.elevatedStreak = 0;
      this.elevatedDurationSec = Math.max(
        0,
        this.elevatedDurationSec - (dtSec !== null ? dtSec : 1.0)
      );
    }

    return this.smoothedScore;
  }

  isSustained(minDurationSec: number, minObservations: number): boolean {
    return (
      this.smoothedScore >= this.elevatedThreshold &&
      this.elevatedStreak >= minObservations &&
      this.elevatedDurationSec >= minDurationSec
    );
  }
}

export class BehaviouralAnalyzer {
  private readonly eyeFilter: TemporalSignalFilter;
  private readonly poseFilter: TemporalSignalFilter;
  private readonly typingFilter: TemporalSignalFilter;
  private readonly minSustainedSec: number;

  private overallElevatedStreak = 0;
  private overallElevatedDurationSec = 0.0;
  private lastTimestampMs: number | null = null;
  private lastExplanation: BehaviouralExplanation | null = null;

  constructor(
    private readonly windowConfig: AnalysisWindowConfig,
    private readonly confidenceConfig: ConfidenceConfig,
    private readonly calibrationConfig: CalibrationConfig
  ) {
    const tauSec = Math.max(SMOOTHING_TAU_MIN_SEC, windowConfig.intelligenceTickSec * 3.0);
    this.minSustainedSec = Math.max(
      MIN_SUSTAINED_DEVIATION_SEC,
      windowConfig.intelligenceTickSec * 2.0
    );
    this.eyeFilter = new TemporalSignalFilter(tauSec);
    this.poseFilter = new TemporalSignalFilter(tauSec);
    this.typingFilter = new TemporalSignalFilter(tauSec);
  }

  analyze(
    snapshot: SensorSnapshot,
    baseline: PersonalBaseline,
    continuousScreenSec: number
  ): BehaviouralAnalysis {
    return this.analyzeDetailed(snapshot, baseline, continuousScreenSec).analysis;
  }

  analyzeDetailed(
    snapshot: SensorSnapshot,
    baseline: PersonalBaseline,
    continuousScreenSec: number
  ): BehaviouralExplanation {
    const tsMs = Date.parse(snapshot.timestamp) || Date.now();
    const tsIso = snapshot.timestamp;
    const dtSec =
      this.lastTimestampMs !== null ? Math.max(0, (tsMs - this.lastTimestampMs) / 1000) : null;
    this.lastTimestampMs = tsMs;

    const screenSec = Math.max(0, continuousScreenSec);

    if (
      baseline.status === CalibrationStatus.UNINITIALIZED ||
      baseline.status === CalibrationStatus.CALIBRATING
    ) {
      const conf =
        baseline.status === CalibrationStatus.UNINITIALIZED
          ? 0.0
          : Math.min(0.35, baseline.confidence);
      const analysis: BehaviouralAnalysis = {
        timestamp: tsIso,
        state: BehaviouralState.INSUFFICIENT_DATA,
        focusLoadScore: null,
        blinkRateRatio: null,
        postureDriftDeg: null,
        typingCadenceRatio: null,
        continuousScreenSec: screenSec,
        contributingSignals: [],
        confidence: conf,
      };
      const detail: BehaviouralExplanation = {
        analysisTimestamp: tsIso,
        sufficientData: false,
        behaviouralChangeScore: null,
        contributingSignals: [],
        confidence: conf,
        state: BehaviouralState.INSUFFICIENT_DATA,
        explanation: `Calibrating personal baseline (${baseline.sampleCount}/${this.calibrationConfig.minSamples} samples).`,
        signalDeviations: {},
        analysis,
      };
      this.lastExplanation = detail;
      return detail;
    }

    const [blinkRateRatio, eyeRawDev, eyeConf] = this.evaluateEye(
      snapshot.eyeActivity,
      baseline
    );
    const [postureDriftDeg, poseRawDev, poseConf] = this.evaluatePose(
      snapshot.headPose,
      baseline
    );
    const [typingCadenceRatio, typingRawDev, typingConf] = this.evaluateTyping(
      snapshot.typingActivity,
      baseline
    );

    const usableModalities: Array<[string, number, number, number]> = [];
    if (eyeRawDev !== null) {
      const eyeSmoothed = this.eyeFilter.update(eyeRawDev, dtSec);
      usableModalities.push(['eye_activity', WEIGHT_EYE, eyeConf, eyeSmoothed]);
    }
    if (poseRawDev !== null) {
      const poseSmoothed = this.poseFilter.update(poseRawDev, dtSec);
      usableModalities.push(['head_pose', WEIGHT_POSE, poseConf, poseSmoothed]);
    }
    if (typingRawDev !== null) {
      const typingSmoothed = this.typingFilter.update(typingRawDev, dtSec);
      usableModalities.push(['typing_activity', WEIGHT_TYPING, typingConf, typingSmoothed]);
    }

    if (usableModalities.length === 0) {
      const analysis: BehaviouralAnalysis = {
        timestamp: tsIso,
        state: BehaviouralState.INSUFFICIENT_DATA,
        focusLoadScore: null,
        blinkRateRatio: null,
        postureDriftDeg: null,
        typingCadenceRatio: null,
        continuousScreenSec: screenSec,
        contributingSignals: [],
        confidence: 0.0,
      };
      const detail: BehaviouralExplanation = {
        analysisTimestamp: tsIso,
        sufficientData: false,
        behaviouralChangeScore: null,
        contributingSignals: [],
        confidence: 0.0,
        state: BehaviouralState.INSUFFICIENT_DATA,
        explanation:
          'Insufficient reliable measurements: no active sensor modality met confidence and availability thresholds.',
        signalDeviations: {},
        analysis,
      };
      this.lastExplanation = detail;
      return detail;
    }

    const weightedSum = usableModalities.reduce(
      (acc, [, weight, conf, score]) => acc + weight * conf * score,
      0
    );
    const totalWeight = usableModalities.reduce(
      (acc, [, weight, conf]) => acc + weight * conf,
      0
    );
    const combinedSignalScore = totalWeight > 0 ? weightedSum / totalWeight : 0;

    const sessionRatio = Math.min(1.0, screenSec / this.windowConfig.prolongedSessionSec);
    let changeScore: number;
    if (screenSec >= this.windowConfig.prolongedSessionSec) {
      changeScore = Math.max(0.8 * combinedSignalScore + 0.2 * sessionRatio, 0.55);
    } else if (screenSec >= 0.5 * this.windowConfig.prolongedSessionSec) {
      changeScore = 0.85 * combinedSignalScore + 0.15 * sessionRatio;
    } else {
      changeScore = combinedSignalScore;
    }
    changeScore = clampUnit(changeScore);

    if (changeScore >= 0.55) {
      this.overallElevatedStreak += 1;
      if (dtSec !== null && dtSec > 0 && this.overallElevatedStreak >= 2) {
        this.overallElevatedDurationSec += dtSec;
      }
    } else {
      this.overallElevatedStreak = 0;
      this.overallElevatedDurationSec = Math.max(
        0,
        this.overallElevatedDurationSec - (dtSec !== null ? dtSec : 1.0)
      );
    }

    const contributing = usableModalities.map(([name]) => name);
    if (screenSec >= 0.5 * this.windowConfig.prolongedSessionSec) {
      contributing.push('continuous_screen_time');
    }

    const signalDeviations: Record<string, number> = {};
    for (const [name, , , score] of usableModalities) {
      signalDeviations[name] = Number(score.toFixed(4));
    }
    if (contributing.includes('continuous_screen_time')) {
      signalDeviations['continuous_screen_time'] = Number(sessionRatio.toFixed(4));
    }

    const confidence = this.computeConfidence(usableModalities, baseline);
    const usableNames = new Set(usableModalities.map(([name]) => name));
    const state = this.classifyState(
      changeScore,
      screenSec,
      blinkRateRatio,
      postureDriftDeg,
      usableNames
    );

    const explanation = this.buildExplanation({
      state,
      changeScore,
      blinkRateRatio,
      postureDriftDeg,
      typingCadenceRatio,
      screenSec,
      baseline,
      contributing,
    });

    const analysis: BehaviouralAnalysis = {
      timestamp: tsIso,
      state,
      focusLoadScore: Number(changeScore.toFixed(4)),
      blinkRateRatio: blinkRateRatio !== null ? Number(blinkRateRatio.toFixed(3)) : null,
      postureDriftDeg: postureDriftDeg !== null ? Number(postureDriftDeg.toFixed(2)) : null,
      typingCadenceRatio:
        typingCadenceRatio !== null ? Number(typingCadenceRatio.toFixed(3)) : null,
      continuousScreenSec: screenSec,
      contributingSignals: contributing,
      confidence: Number(confidence.toFixed(4)),
    };

    const detail: BehaviouralExplanation = {
      analysisTimestamp: tsIso,
      sufficientData: true,
      behaviouralChangeScore: analysis.focusLoadScore,
      contributingSignals: contributing,
      confidence: analysis.confidence,
      state,
      explanation,
      signalDeviations,
      analysis,
    };

    this.lastExplanation = detail;
    return detail;
  }

  getLastExplanation(): BehaviouralExplanation | null {
    return this.lastExplanation;
  }

  reset(): void {
    this.eyeFilter.reset();
    this.poseFilter.reset();
    this.typingFilter.reset();
    this.overallElevatedStreak = 0;
    this.overallElevatedDurationSec = 0;
    this.lastTimestampMs = null;
    this.lastExplanation = null;
  }

  private evaluateEye(
    eye: EyeActivity | null,
    baseline: PersonalBaseline
  ): [number | null, number | null, number] {
    if (
      !eye ||
      eye.status !== SensorStatus.ACTIVE ||
      eye.confidence < this.confidenceConfig.minVisionConfidence
    ) {
      return [null, null, 0];
    }

    let blinkRatio: number | null = null;
    let blinkScore: number | null = null;
    if (
      isFiniteNumber(eye.blinkRatePerMin) &&
      isFiniteNumber(baseline.baselineBlinkRatePerMin) &&
      baseline.baselineBlinkRatePerMin > 0
    ) {
      blinkRatio = Math.max(0, eye.blinkRatePerMin / baseline.baselineBlinkRatePerMin);
      const deficit = Math.max(0, 1.0 - blinkRatio);
      const denom = Math.max(0.15, (1.0 - this.windowConfig.lowBlinkRatioThreshold) * 1.5);
      blinkScore = Math.min(1.0, deficit / denom);
    }

    let perclosScore: number | null = null;
    if (isFiniteNumber(eye.perclos)) {
      perclosScore = Math.min(1.0, Math.max(0.0, (eye.perclos - 0.1) / 0.3));
    }

    if (blinkScore === null && perclosScore === null) {
      return [null, null, 0];
    }

    const combined =
      blinkScore !== null && perclosScore !== null
        ? Math.max(blinkScore, 0.7 * perclosScore)
        : blinkScore !== null
          ? blinkScore
          : (perclosScore as number);

    return [blinkRatio, combined, eye.confidence];
  }

  private evaluatePose(
    pose: HeadPose | null,
    baseline: PersonalBaseline
  ): [number | null, number | null, number] {
    if (
      !pose ||
      pose.status !== SensorStatus.ACTIVE ||
      pose.confidence < this.confidenceConfig.minPoseConfidence
    ) {
      return [null, null, 0];
    }

    const sqDiffs: number[] = [];
    const pairs: Array<[number | null, number | null]> = [
      [pose.pitchDeg, baseline.baselineHeadPitchDeg],
      [pose.yawDeg, baseline.baselineHeadYawDeg],
      [pose.rollDeg, baseline.baselineHeadRollDeg],
    ];
    for (const [cur, base] of pairs) {
      if (isFiniteNumber(cur) && isFiniteNumber(base)) {
        sqDiffs.push((cur - base) ** 2);
      }
    }

    let driftDeg: number | null = null;
    if (sqDiffs.length > 0) {
      driftDeg = Math.min(180, Math.sqrt(sqDiffs.reduce((a, b) => a + b, 0)));
    } else if (isFiniteNumber(pose.postureDeviationDeg)) {
      driftDeg = Math.min(180, Math.max(0, pose.postureDeviationDeg));
    }

    if (driftDeg === null) {
      return [null, null, 0];
    }

    const thresh = this.windowConfig.postureDriftThresholdDeg;
    const deadband = 0.25 * thresh;
    const poseScore = Math.min(1.0, Math.max(0.0, (driftDeg - deadband) / (1.25 * thresh)));
    return [driftDeg, poseScore, pose.confidence];
  }

  private evaluateTyping(
    typing: TypingActivity | null,
    baseline: PersonalBaseline
  ): [number | null, number | null, number] {
    if (
      !typing ||
      !typing.consentGranted ||
      typing.status !== SensorStatus.ACTIVE ||
      typing.confidence < this.confidenceConfig.minTypingConfidence
    ) {
      return [null, null, 0];
    }

    if (
      !isFiniteNumber(typing.meanIkiMs) ||
      !isFiniteNumber(baseline.baselineIkiMs) ||
      baseline.baselineIkiMs <= 0
    ) {
      return [null, null, 0];
    }

    const cadenceRatio = Math.max(0, typing.meanIkiMs / baseline.baselineIkiMs);
    const relDiff = Math.abs(cadenceRatio - 1.0);
    const typingScore = Math.min(1.0, Math.max(0.0, (relDiff - 0.15) / 0.55));
    return [cadenceRatio, typingScore, typing.confidence];
  }

  private computeConfidence(
    usableModalities: Array<[string, number, number, number]>,
    baseline: PersonalBaseline
  ): number {
    const meanSignalConf =
      usableModalities.reduce((acc, [, , conf]) => acc + conf, 0) / usableModalities.length;
    const coverageFactor = 0.85 + 0.075 * (usableModalities.length - 1);
    let baselineFactor = 0.5 + 0.5 * baseline.confidence;
    if (baseline.status === CalibrationStatus.STALE) {
      baselineFactor *= 0.8;
    }
    return clampUnit(meanSignalConf * coverageFactor * baselineFactor);
  }

  private classifyState(
    changeScore: number,
    screenSec: number,
    blinkRateRatio: number | null,
    postureDriftDeg: number | null,
    usableNames: Set<string>
  ): BehaviouralState {
    const eyeSustained =
      usableNames.has('eye_activity') &&
      this.eyeFilter.isSustained(this.minSustainedSec, MIN_SUSTAINED_OBSERVATIONS) &&
      (blinkRateRatio === null || blinkRateRatio <= this.windowConfig.lowBlinkRatioThreshold);

    const poseSustained =
      usableNames.has('head_pose') &&
      this.poseFilter.isSustained(this.minSustainedSec, MIN_SUSTAINED_OBSERVATIONS) &&
      (postureDriftDeg === null ||
        postureDriftDeg >= this.windowConfig.postureDriftThresholdDeg);

    const typingSustained =
      usableNames.has('typing_activity') &&
      this.typingFilter.isSustained(this.minSustainedSec, MIN_SUSTAINED_OBSERVATIONS);

    const sustainedCount = Number(eyeSustained) + Number(poseSustained) + Number(typingSustained);
    const prolonged = screenSec >= this.windowConfig.prolongedSessionSec;

    if (sustainedCount >= 2 && changeScore >= ELEVATED_SIGNAL_THRESHOLD) {
      return BehaviouralState.ELEVATED_FOCUS_LOAD;
    }
    if (eyeSustained) {
      return BehaviouralState.LOW_BLINK_TREND;
    }
    if (poseSustained) {
      return BehaviouralState.POSTURE_DRIFT;
    }
    if (prolonged) {
      return BehaviouralState.PROLONGED_SESSION;
    }
    if (
      this.overallElevatedStreak >= MIN_SUSTAINED_OBSERVATIONS &&
      this.overallElevatedDurationSec >= this.minSustainedSec &&
      changeScore >= 0.55
    ) {
      return BehaviouralState.ELEVATED_FOCUS_LOAD;
    }
    return BehaviouralState.TYPICAL;
  }

  private buildExplanation(params: {
    state: BehaviouralState;
    changeScore: number;
    blinkRateRatio: number | null;
    postureDriftDeg: number | null;
    typingCadenceRatio: number | null;
    screenSec: number;
    baseline: PersonalBaseline;
    contributing: string[];
  }): string {
    const parts: string[] = [];
    if (params.blinkRateRatio !== null) {
      parts.push(`blink rate at ${params.blinkRateRatio.toFixed(2)}x personal baseline`);
    }
    if (params.postureDriftDeg !== null) {
      parts.push(`head orientation shift ${params.postureDriftDeg.toFixed(1)}° from baseline`);
    }
    if (params.typingCadenceRatio !== null) {
      parts.push(`typing interval at ${params.typingCadenceRatio.toFixed(2)}x baseline`);
    }
    if (params.screenSec >= 0.5 * this.windowConfig.prolongedSessionSec) {
      parts.push(`continuous screen time ${(params.screenSec / 60).toFixed(1)} min`);
    }

    const details = parts.length > 0 ? parts.join('; ') : params.contributing.join(', ');
    const staleNote =
      params.baseline.status === CalibrationStatus.STALE
        ? ' (personal baseline is stale and due for refresh)'
        : '';

    if (params.state === BehaviouralState.TYPICAL) {
      return `Observed screen-use patterns remain near your personal baseline (change score ${params.changeScore.toFixed(2)}; ${details})${staleNote}.`;
    }
    return `Sustained behavioural shift observed (${params.state.replaceAll('_', ' ')}, change score ${params.changeScore.toFixed(2)}; ${details})${staleNote}.`;
  }
}
