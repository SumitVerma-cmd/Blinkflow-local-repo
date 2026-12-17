import { CalibrationConfig, ConfidenceConfig } from '../config';
import {
  CalibrationStatus,
  EyeActivity,
  HeadPose,
  isFiniteNumber,
  PersonalBaseline,
  SensorSnapshot,
  SensorStatus,
  TypingActivity,
  utcNowIso,
} from '../models';

const MAD_SCALE_NORMAL = 1.4826;
const MODERATE_OUTLIER_Z = 2.5;
const EXTREME_OUTLIER_Z = 3.5;
const SUSTAINED_SHIFT_MIN_CONSECUTIVE = 5;
const MIN_ROLLING_WINDOW_SIZE = 30;
const MAX_CALIBRATION_BUFFER_SIZE = 240;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function computeMedianAndMad(values: number[], minScale: number): [number, number] {
  const med = median(values);
  const deviations = values.map((item) => Math.abs(item - med));
  const mad = median(deviations);
  return [med, Math.max(minScale, MAD_SCALE_NORMAL * mad)];
}

class RobustMetricTracker {
  private calibrationSamples: number[] = [];
  private acceptedWindow: number[] = [];
  private shiftCandidates: number[] = [];
  public validCount = 0;
  public estimate: number | null = null;
  private robustScale: number;

  constructor(
    private readonly minSamples: number,
    private readonly emaAlpha: number,
    private readonly minScale: number,
    private readonly minValue: number | null = null,
    private readonly maxValue: number | null = null
  ) {
    this.robustScale = minScale;
  }

  hydrate(value: number, validCount: number): void {
    const clamped = this.clamp(value);
    this.validCount = Math.max(validCount, this.minSamples);
    this.estimate = clamped;
    this.robustScale = this.minScale;
    this.acceptedWindow = [clamped];
    this.calibrationSamples = [];
    this.shiftCandidates = [];
  }

  reset(): void {
    this.calibrationSamples = [];
    this.acceptedWindow = [];
    this.shiftCandidates = [];
    this.validCount = 0;
    this.estimate = null;
    this.robustScale = this.minScale;
  }

  observe(rawValue: number, calibrationReady: boolean): void {
    const value = this.clamp(rawValue);
    this.validCount += 1;

    if (this.estimate === null) {
      this.calibrationSamples.push(value);
      if (this.calibrationSamples.length > MAX_CALIBRATION_BUFFER_SIZE) {
        this.calibrationSamples.shift();
      }
      if (calibrationReady && this.validCount >= this.minSamples) {
        this.finalizeCalibration();
      }
      return;
    }

    const scale = Math.max(this.robustScale, this.minScale);
    const deviation = value - this.estimate;
    const zScore = Math.abs(deviation) / scale;

    if (zScore > EXTREME_OUTLIER_Z) {
      if (this.isConsistentShiftCandidate(value, scale)) {
        this.shiftCandidates.push(value);
        if (this.shiftCandidates.length >= SUSTAINED_SHIFT_MIN_CONSECUTIVE) {
          this.promoteSustainedShift();
        }
      } else {
        this.shiftCandidates = [value];
      }
      return;
    }

    this.shiftCandidates = [];
    let boundedStepValue = value;
    if (zScore > MODERATE_OUTLIER_Z) {
      boundedStepValue = this.clamp(
        this.estimate + Math.sign(deviation) * MODERATE_OUTLIER_Z * scale
      );
    }

    this.estimate = this.clamp(
      (1 - this.emaAlpha) * this.estimate + this.emaAlpha * boundedStepValue
    );
    const maxLen = Math.max(MIN_ROLLING_WINDOW_SIZE, this.minSamples);
    this.acceptedWindow.push(boundedStepValue);
    if (this.acceptedWindow.length > maxLen) {
      this.acceptedWindow.shift();
    }
    if (this.acceptedWindow.length >= 3) {
      const [, newScale] = computeMedianAndMad(this.acceptedWindow, this.minScale);
      this.robustScale = newScale;
    }
  }

  finalizeIfReady(calibrationReady: boolean): void {
    if (
      this.estimate === null &&
      calibrationReady &&
      this.validCount >= this.minSamples &&
      this.calibrationSamples.length >= this.minSamples
    ) {
      this.finalizeCalibration();
    }
  }

  private finalizeCalibration(): void {
    const [med, scale] = computeMedianAndMad(this.calibrationSamples, this.minScale);
    this.estimate = this.clamp(med);
    this.robustScale = scale;
    const est = this.estimate;
    this.acceptedWindow = this.calibrationSamples.filter(
      (sample) => Math.abs(sample - est) <= EXTREME_OUTLIER_Z * scale
    );
    if (this.acceptedWindow.length === 0) {
      this.acceptedWindow = [this.estimate];
    }
  }

  private isConsistentShiftCandidate(value: number, scale: number): boolean {
    if (this.shiftCandidates.length === 0 || this.estimate === null) return false;
    const clusterMed = median(this.shiftCandidates);
    const sameDirection = (value - this.estimate) * (clusterMed - this.estimate) > 0;
    return sameDirection && Math.abs(value - clusterMed) <= Math.max(2 * scale, this.minScale);
  }

  private promoteSustainedShift(): void {
    if (this.estimate === null) return;
    const [shiftMed] = computeMedianAndMad(this.shiftCandidates, this.minScale);
    this.estimate = this.clamp(
      (1 - this.emaAlpha) * this.estimate + this.emaAlpha * shiftMed
    );
    const maxLen = Math.max(MIN_ROLLING_WINDOW_SIZE, this.minSamples);
    for (const item of this.shiftCandidates) {
      this.acceptedWindow.push(item);
      if (this.acceptedWindow.length > maxLen) {
        this.acceptedWindow.shift();
      }
    }
    if (this.acceptedWindow.length >= 3) {
      const [, newScale] = computeMedianAndMad(this.acceptedWindow, this.minScale);
      this.robustScale = newScale;
    }
    this.shiftCandidates = [];
  }

  private clamp(value: number): number {
    let result = value;
    if (this.minValue !== null && result < this.minValue) result = this.minValue;
    if (this.maxValue !== null && result > this.maxValue) result = this.maxValue;
    return result;
  }
}

export class PersonalBaselineManager {
  private baselineId: string;
  private readonly blinkRate: RobustMetricTracker;
  private readonly ear: RobustMetricTracker;
  private readonly pitch: RobustMetricTracker;
  private readonly yaw: RobustMetricTracker;
  private readonly roll: RobustMetricTracker;
  private readonly iki: RobustMetricTracker;
  private readonly trackers: RobustMetricTracker[];

  private sampleCount = 0;
  private status: CalibrationStatus = CalibrationStatus.UNINITIALIZED;
  private updatedAtMs: number = Date.now();
  private calibrationStartedAtMs: number | null = null;

  constructor(
    private readonly calibrationConfig: CalibrationConfig,
    private readonly confidenceConfig: ConfidenceConfig,
    initialBaseline: PersonalBaseline | null = null,
    baselineId = 'default'
  ) {
    this.baselineId = initialBaseline && baselineId === 'default' ? initialBaseline.baselineId : baselineId;
    const alpha = calibrationConfig.emaAlpha;
    const minSamples = calibrationConfig.minSamples;

    this.blinkRate = new RobustMetricTracker(minSamples, alpha, 2.0, 0.0, null);
    this.ear = new RobustMetricTracker(minSamples, alpha, 0.02, 0.0, 1.0);
    this.pitch = new RobustMetricTracker(minSamples, alpha, 3.0, -180.0, 180.0);
    this.yaw = new RobustMetricTracker(minSamples, alpha, 3.0, -180.0, 180.0);
    this.roll = new RobustMetricTracker(minSamples, alpha, 3.0, -180.0, 180.0);
    this.iki = new RobustMetricTracker(minSamples, alpha, 25.0, 0.0, null);

    this.trackers = [
      this.blinkRate,
      this.ear,
      this.pitch,
      this.yaw,
      this.roll,
      this.iki,
    ];

    if (initialBaseline) {
      this.hydrateFromBaseline(initialBaseline);
    }
  }

  hydrateFromBaseline(baseline: PersonalBaseline): void {
    this.baselineId = baseline.baselineId;
    this.sampleCount = baseline.sampleCount;
    this.updatedAtMs = Date.parse(baseline.updatedAt) || Date.now();
    this.status = baseline.status;

    if (
      baseline.status === CalibrationStatus.CALIBRATED ||
      baseline.status === CalibrationStatus.STALE
    ) {
      this.calibrationStartedAtMs =
        this.updatedAtMs - this.calibrationConfig.warmupDurationSec * 1000;
    } else if (baseline.sampleCount > 0) {
      this.calibrationStartedAtMs = this.updatedAtMs;
    }

    const seededCount = Math.max(
      baseline.sampleCount,
      baseline.status === CalibrationStatus.CALIBRATED ||
        baseline.status === CalibrationStatus.STALE
        ? this.calibrationConfig.minSamples
        : 1
    );

    if (baseline.baselineBlinkRatePerMin !== null) {
      this.blinkRate.hydrate(baseline.baselineBlinkRatePerMin, seededCount);
    }
    if (baseline.baselineEar !== null) {
      this.ear.hydrate(baseline.baselineEar, seededCount);
    }
    if (baseline.baselineHeadPitchDeg !== null) {
      this.pitch.hydrate(baseline.baselineHeadPitchDeg, seededCount);
    }
    if (baseline.baselineHeadYawDeg !== null) {
      this.yaw.hydrate(baseline.baselineHeadYawDeg, seededCount);
    }
    if (baseline.baselineHeadRollDeg !== null) {
      this.roll.hydrate(baseline.baselineHeadRollDeg, seededCount);
    }
    if (baseline.baselineIkiMs !== null) {
      this.iki.hydrate(baseline.baselineIkiMs, seededCount);
    }
  }

  update(snapshot: SensorSnapshot): PersonalBaseline {
    const tsMs = Date.parse(snapshot.timestamp) || Date.now();
    const effectiveNowMs =
      this.calibrationStartedAtMs !== null && tsMs < this.updatedAtMs
        ? this.updatedAtMs
        : tsMs;

    const eyeValid = this.isEyeUsable(snapshot.eyeActivity);
    const poseValid = this.isPoseUsable(snapshot.headPose);
    const typingValid = this.isTypingUsable(snapshot.typingActivity);

    let hasUsableValue = false;
    if (eyeValid && snapshot.eyeActivity) {
      if (isFiniteNumber(snapshot.eyeActivity.blinkRatePerMin)) hasUsableValue = true;
      if (isFiniteNumber(snapshot.eyeActivity.earMean)) hasUsableValue = true;
    }
    if (poseValid && snapshot.headPose) {
      if (
        isFiniteNumber(snapshot.headPose.pitchDeg) ||
        isFiniteNumber(snapshot.headPose.yawDeg) ||
        isFiniteNumber(snapshot.headPose.rollDeg)
      ) {
        hasUsableValue = true;
      }
    }
    if (typingValid && snapshot.typingActivity) {
      if (isFiniteNumber(snapshot.typingActivity.meanIkiMs)) hasUsableValue = true;
    }

    if (!hasUsableValue) {
      return this.buildBaseline(effectiveNowMs);
    }

    if (this.calibrationStartedAtMs === null) {
      this.calibrationStartedAtMs = effectiveNowMs;
    }

    this.sampleCount += 1;
    this.updatedAtMs = effectiveNowMs;

    const elapsedSec = Math.max(0, (effectiveNowMs - this.calibrationStartedAtMs) / 1000);
    const calibrationReady =
      this.sampleCount >= this.calibrationConfig.minSamples &&
      elapsedSec >= this.calibrationConfig.warmupDurationSec;

    if (eyeValid && snapshot.eyeActivity) {
      if (isFiniteNumber(snapshot.eyeActivity.blinkRatePerMin)) {
        this.blinkRate.observe(snapshot.eyeActivity.blinkRatePerMin, calibrationReady);
      }
      if (isFiniteNumber(snapshot.eyeActivity.earMean)) {
        this.ear.observe(snapshot.eyeActivity.earMean, calibrationReady);
      }
    }

    if (poseValid && snapshot.headPose) {
      if (isFiniteNumber(snapshot.headPose.pitchDeg)) {
        this.pitch.observe(snapshot.headPose.pitchDeg, calibrationReady);
      }
      if (isFiniteNumber(snapshot.headPose.yawDeg)) {
        this.yaw.observe(snapshot.headPose.yawDeg, calibrationReady);
      }
      if (isFiniteNumber(snapshot.headPose.rollDeg)) {
        this.roll.observe(snapshot.headPose.rollDeg, calibrationReady);
      }
    }

    if (typingValid && snapshot.typingActivity) {
      if (isFiniteNumber(snapshot.typingActivity.meanIkiMs)) {
        this.iki.observe(snapshot.typingActivity.meanIkiMs, calibrationReady);
      }
    }

    if (calibrationReady) {
      for (const tracker of this.trackers) {
        tracker.finalizeIfReady(true);
      }
      if (this.hasAnyEstimate() || this.status === CalibrationStatus.STALE) {
        this.status = CalibrationStatus.CALIBRATED;
      } else {
        this.status = CalibrationStatus.CALIBRATING;
      }
    } else if (this.status !== CalibrationStatus.CALIBRATED) {
      this.status = CalibrationStatus.CALIBRATING;
    }

    return this.buildBaseline(effectiveNowMs);
  }

  getBaseline(nowMs: number = Date.now()): PersonalBaseline {
    return this.buildBaseline(nowMs);
  }

  reset(baselineId?: string): PersonalBaseline {
    if (baselineId && baselineId.trim()) {
      this.baselineId = baselineId.trim();
    }
    for (const tracker of this.trackers) {
      tracker.reset();
    }
    this.sampleCount = 0;
    this.status = CalibrationStatus.UNINITIALIZED;
    this.updatedAtMs = Date.now();
    this.calibrationStartedAtMs = null;
    return this.buildBaseline(this.updatedAtMs);
  }

  private isEyeUsable(eye: EyeActivity | null): boolean {
    if (!eye || eye.status !== SensorStatus.ACTIVE) return false;
    return eye.confidence >= this.confidenceConfig.minVisionConfidence;
  }

  private isPoseUsable(pose: HeadPose | null): boolean {
    if (!pose || pose.status !== SensorStatus.ACTIVE) return false;
    return pose.confidence >= this.confidenceConfig.minPoseConfidence;
  }

  private isTypingUsable(typing: TypingActivity | null): boolean {
    if (!typing || !typing.consentGranted || typing.status !== SensorStatus.ACTIVE) {
      return false;
    }
    return typing.confidence >= this.confidenceConfig.minTypingConfidence;
  }

  private hasAnyEstimate(): boolean {
    return this.trackers.some((t) => t.estimate !== null);
  }

  private effectiveStatus(nowMs: number): CalibrationStatus {
    if (this.status === CalibrationStatus.UNINITIALIZED) {
      return CalibrationStatus.UNINITIALIZED;
    }
    const maxAgeSec = this.calibrationConfig.maxBaselineAgeHours * 3600;
    const ageSec = (nowMs - this.updatedAtMs) / 1000;
    if (ageSec > maxAgeSec) {
      return CalibrationStatus.STALE;
    }
    return this.status;
  }

  private computeConfidence(status: CalibrationStatus): number {
    if (status === CalibrationStatus.UNINITIALIZED || this.sampleCount === 0) {
      return 0.0;
    }
    const minSamples = this.calibrationConfig.minSamples;
    if (status === CalibrationStatus.CALIBRATING) {
      const sampleRatio = Math.min(1.0, this.sampleCount / minSamples);
      const elapsedSec =
        this.calibrationStartedAtMs !== null
          ? Math.max(0, (this.updatedAtMs - this.calibrationStartedAtMs) / 1000)
          : 0;
      const timeRatio = Math.min(1.0, elapsedSec / this.calibrationConfig.warmupDurationSec);
      const progress = Math.min(sampleRatio, timeRatio);
      return Math.min(0.45, Math.max(0.05, 0.45 * progress));
    }

    const eyeReady = this.blinkRate.estimate !== null || this.ear.estimate !== null;
    const poseReady =
      this.pitch.estimate !== null ||
      this.yaw.estimate !== null ||
      this.roll.estimate !== null;
    const typingReady = this.iki.estimate !== null;
    const modalityCount = Number(eyeReady) + Number(poseReady) + Number(typingReady);
    const coverageBonus = 0.2 * (modalityCount / 3.0);
    const maturityBonus = 0.2 * Math.min(1.0, Math.max(0, this.sampleCount - minSamples) / minSamples);
    const calibratedConf = Math.min(1.0, 0.6 + coverageBonus + maturityBonus);
    if (status === CalibrationStatus.STALE) {
      return Math.max(0.1, calibratedConf * 0.5);
    }
    return calibratedConf;
  }

  private buildBaseline(queryNowMs: number): PersonalBaseline {
    const status = this.effectiveStatus(queryNowMs);
    const tsIso =
      status === CalibrationStatus.UNINITIALIZED
        ? new Date(queryNowMs).toISOString()
        : new Date(this.updatedAtMs).toISOString();

    return {
      baselineId: this.baselineId,
      updatedAt: tsIso,
      status,
      sampleCount: this.sampleCount,
      baselineBlinkRatePerMin: this.blinkRate.estimate,
      baselineEar: this.ear.estimate,
      baselineHeadPitchDeg: this.pitch.estimate,
      baselineHeadYawDeg: this.yaw.estimate,
      baselineHeadRollDeg: this.roll.estimate,
      baselineIkiMs: this.iki.estimate,
      confidence: Number(this.computeConfidence(status).toFixed(4)),
    };
  }

  public getWarmupProgress(nowMs: number = Date.now()): {
    sampleProgress: number;
    timeProgress: number;
    overallProgress: number;
  } {
    if (this.status === CalibrationStatus.CALIBRATED) {
      return { sampleProgress: 1, timeProgress: 1, overallProgress: 1 };
    }
    if (this.status === CalibrationStatus.UNINITIALIZED) {
      return { sampleProgress: 0, timeProgress: 0, overallProgress: 0 };
    }
    const sampleProgress = Math.min(1, this.sampleCount / this.calibrationConfig.minSamples);
    const elapsedSec =
      this.calibrationStartedAtMs !== null
        ? Math.max(0, (nowMs - this.calibrationStartedAtMs) / 1000)
        : 0;
    const timeProgress = Math.min(1, elapsedSec / this.calibrationConfig.warmupDurationSec);
    return {
      sampleProgress,
      timeProgress,
      overallProgress: Math.min(sampleProgress, timeProgress),
    };
  }
}

export { utcNowIso };
