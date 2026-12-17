import { BlinkFlowConfig } from '../config';
import {
  BlinkSensitivityPreset,
  EyeActivity,
  HeadPose,
  SensorStatus,
} from '../models';
import { EyeAnalyzer } from './eyeAnalyzer';
import { FaceTracker } from './faceTracker';

export type SimulationScenario =
  | 'normal_reading'
  | 'elevated_focus_low_blink'
  | 'posture_drift'
  | 'occluded_face';

export type VisionInputMode = 'webcam' | 'simulation';

/**
 * Coordinates in-browser ephemeral webcam capture + real MediaPipe FaceLandmarker
 * tracking (via FaceTracker) or deterministic Demo Mode desk-signal simulation,
 * feeding EyeAnalyzer for blink/EAR computation without ever saving frames to
 * disk or sending them over the network.
 */
export class VisionEngine {
  private readonly eyeAnalyzer: EyeAnalyzer;
  private readonly faceTracker: FaceTracker;
  private status: SensorStatus = SensorStatus.DISABLED;
  private mode: VisionInputMode = 'webcam';
  private scenario: SimulationScenario = 'normal_reading';
  private lastError: string | null = null;

  private stream: MediaStream | null = null;

  private neutralPitchDeg: number | null = null;
  private neutralYawDeg: number | null = null;
  private neutralRollDeg: number | null = null;

  private nextBlinkStartMs = 0;
  private currentBlinkEndMs = 0;
  private simTick = 0;

  constructor(config: BlinkFlowConfig, faceTracker?: FaceTracker) {
    this.eyeAnalyzer = new EyeAnalyzer(config.vision, config.windows);
    this.faceTracker = faceTracker ?? new FaceTracker();
  }

  getMode(): VisionInputMode {
    return this.mode;
  }

  setMode(mode: VisionInputMode): void {
    this.mode = mode;
  }

  getScenario(): SimulationScenario {
    return this.scenario;
  }

  setScenario(scenario: SimulationScenario): void {
    this.scenario = scenario;
  }

  getStatus(): SensorStatus {
    return this.status;
  }

  getLastError(): string | null {
    return this.lastError ?? this.faceTracker.getLastError();
  }

  getBlinkSensitivity(): BlinkSensitivityPreset {
    return this.eyeAnalyzer.getSensitivity();
  }

  setBlinkSensitivity(preset: BlinkSensitivityPreset): void {
    this.eyeAnalyzer.setSensitivity(preset);
  }

  getStream(): MediaStream | null {
    return this.stream;
  }

  async start(preferredMode?: VisionInputMode): Promise<SensorStatus> {
    if (preferredMode) {
      this.mode = preferredMode;
    }
    this.eyeAnalyzer.reset();
    this.lastError = null;
    this.nextBlinkStartMs = Date.now() + 2500;
    this.currentBlinkEndMs = 0;
    this.simTick = 0;

    if (this.mode === 'simulation') {
      this.releaseStream();
      this.faceTracker.dispose();
      this.status = SensorStatus.ACTIVE;
      return this.status;
    }

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      this.status = SensorStatus.UNAVAILABLE;
      return this.status;
    }

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 480 },
          facingMode: 'user',
        },
        audio: false,
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        this.status = SensorStatus.PERMISSION_DENIED;
      } else if (name === 'NotReadableError' || name === 'TrackStartError') {
        this.status = SensorStatus.DEVICE_BUSY;
      } else {
        this.status = SensorStatus.UNAVAILABLE;
      }
      return this.status;
    }

    const landmarkerReady = await this.faceTracker.initialize();
    if (!landmarkerReady) {
      this.lastError =
        this.faceTracker.getLastError() ??
        'Face landmark detector could not initialize on this browser.';
      this.releaseStream();
      this.status = SensorStatus.ERROR;
      return this.status;
    }

    this.status = SensorStatus.ACTIVE;
    return this.status;
  }

  stop(): void {
    this.releaseStream();
    this.faceTracker.dispose();
    this.eyeAnalyzer.reset();
    this.lastError = null;
    this.status = SensorStatus.DISABLED;
  }

  calibrateNeutralHeadPose(lastPose: HeadPose | null): void {
    if (
      lastPose &&
      lastPose.status === SensorStatus.ACTIVE &&
      lastPose.pitchDeg !== null &&
      lastPose.yawDeg !== null &&
      lastPose.rollDeg !== null
    ) {
      this.neutralPitchDeg =
        this.neutralPitchDeg !== null
          ? this.neutralPitchDeg + lastPose.pitchDeg
          : lastPose.pitchDeg;
      this.neutralYawDeg =
        this.neutralYawDeg !== null
          ? this.neutralYawDeg + lastPose.yawDeg
          : lastPose.yawDeg;
      this.neutralRollDeg =
        this.neutralRollDeg !== null
          ? this.neutralRollDeg + lastPose.rollDeg
          : lastPose.rollDeg;
    }
  }

  resetNeutralHeadPose(): void {
    this.neutralPitchDeg = null;
    this.neutralYawDeg = null;
    this.neutralRollDeg = null;
  }

  poll(videoEl: HTMLVideoElement | null): {
    eyeActivity: EyeActivity;
    headPose: HeadPose;
    status: SensorStatus;
  } {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (this.status === SensorStatus.DISABLED || this.status === SensorStatus.PAUSED) {
      return {
        eyeActivity: this.eyeAnalyzer.analyzeScalarEar(null, null, nowMs, this.status, 0),
        headPose: {
          timestamp: nowIso,
          status: this.status,
          pitchDeg: null,
          yawDeg: null,
          rollDeg: null,
          postureDeviationDeg: null,
          confidence: 0,
        },
        status: this.status,
      };
    }

    if (this.mode === 'webcam') {
      return this.pollWebcamWithLandmarks(videoEl, nowMs, nowIso);
    }

    return this.pollSimulated(nowMs, nowIso);
  }

  private pollWebcamWithLandmarks(
    videoEl: HTMLVideoElement | null,
    nowMs: number,
    nowIso: string
  ): {
    eyeActivity: EyeActivity;
    headPose: HeadPose;
    status: SensorStatus;
  } {
    if (!this.stream || this.status !== SensorStatus.ACTIVE) {
      const failStatus =
        this.status === SensorStatus.ACTIVE ? SensorStatus.UNAVAILABLE : this.status;
      return {
        eyeActivity: this.eyeAnalyzer.analyzeScalarEar(null, null, nowMs, failStatus, 0),
        headPose: {
          timestamp: nowIso,
          status: failStatus,
          pitchDeg: null,
          yawDeg: null,
          rollDeg: null,
          postureDeviationDeg: null,
          confidence: 0,
        },
        status: failStatus,
      };
    }

    const obs = this.faceTracker.trackVideoFrame(
      videoEl,
      typeof performance !== 'undefined' ? performance.now() : nowMs
    );

    if (
      obs.status === SensorStatus.FACE_NOT_DETECTED ||
      obs.status === SensorStatus.ERROR ||
      obs.status === SensorStatus.UNAVAILABLE
    ) {
      return {
        eyeActivity: this.eyeAnalyzer.analyzeScalarEar(null, null, nowMs, obs.status, 0),
        headPose: {
          timestamp: nowIso,
          status: obs.status,
          pitchDeg: null,
          yawDeg: null,
          rollDeg: null,
          postureDeviationDeg: null,
          confidence: 0,
        },
        status: obs.status,
      };
    }

    const eyeActivity = this.eyeAnalyzer.analyzeScalarEar(
      obs.earLeft,
      obs.earRight,
      nowMs,
      obs.status,
      obs.confidence,
      { blendshapeBlinkScore: obs.blendshapeBlinkScore }
    );

    const headPose: HeadPose =
      obs.rawPitchDeg !== null && obs.rawYawDeg !== null && obs.rawRollDeg !== null
        ? this.buildHeadPose(
            nowIso,
            obs.rawPitchDeg,
            obs.rawYawDeg,
            obs.rawRollDeg,
            obs.confidence
          )
        : {
            timestamp: nowIso,
            status: SensorStatus.UNAVAILABLE,
            pitchDeg: null,
            yawDeg: null,
            rollDeg: null,
            postureDeviationDeg: null,
            confidence: 0,
          };

    return {
      eyeActivity,
      headPose,
      status: eyeActivity.status,
    };
  }

  private pollSimulated(nowMs: number, nowIso: string): {
    eyeActivity: EyeActivity;
    headPose: HeadPose;
    status: SensorStatus;
  } {
    this.simTick += 1;

    if (this.scenario === 'occluded_face') {
      return {
        eyeActivity: this.eyeAnalyzer.analyzeScalarEar(
          null,
          null,
          nowMs,
          SensorStatus.FACE_NOT_DETECTED,
          0
        ),
        headPose: {
          timestamp: nowIso,
          status: SensorStatus.FACE_NOT_DETECTED,
          pitchDeg: null,
          yawDeg: null,
          rollDeg: null,
          postureDeviationDeg: null,
          confidence: 0,
        },
        status: SensorStatus.FACE_NOT_DETECTED,
      };
    }

    // Normal ~16 blinks/min (every ~3.75s) vs low-blink ~5 blinks/min (every ~12s)
    const blinkIntervalMs =
      this.scenario === 'elevated_focus_low_blink' ? 11500 : 3700;

    if (nowMs >= this.nextBlinkStartMs) {
      this.currentBlinkEndMs = nowMs + 240;
      this.nextBlinkStartMs = nowMs + blinkIntervalMs;
    }

    const inBlink = nowMs <= this.currentBlinkEndMs;
    const jitter = Math.sin(this.simTick * 0.7) * 0.006;
    const openEar = this.scenario === 'elevated_focus_low_blink' ? 0.245 : 0.288;
    const earL = inBlink ? 0.135 : openEar + jitter;
    const earR = inBlink ? 0.139 : openEar + jitter + 0.002;

    let pitch = Math.sin(this.simTick * 0.15) * 2.2;
    let yaw = Math.cos(this.simTick * 0.12) * 2.6;
    let roll = Math.sin(this.simTick * 0.1) * 1.4;

    if (this.scenario === 'posture_drift') {
      pitch += 16.5;
      yaw += 9.5;
      roll += 7.0;
    } else if (this.scenario === 'elevated_focus_low_blink') {
      pitch += 7.5;
    }

    const eyeActivity = this.eyeAnalyzer.analyzeScalarEar(
      earL,
      earR,
      nowMs,
      SensorStatus.ACTIVE,
      0.92
    );
    const headPose = this.buildHeadPose(nowIso, pitch, yaw, roll, 0.9);

    return {
      eyeActivity,
      headPose,
      status: SensorStatus.ACTIVE,
    };
  }

  private buildHeadPose(
    nowIso: string,
    rawPitch: number,
    rawYaw: number,
    rawRoll: number,
    confidence: number
  ): HeadPose {
    const pitchDeg = Number(
      (this.neutralPitchDeg !== null ? rawPitch - this.neutralPitchDeg : rawPitch).toFixed(2)
    );
    const yawDeg = Number(
      (this.neutralYawDeg !== null ? rawYaw - this.neutralYawDeg : rawYaw).toFixed(2)
    );
    const rollDeg = Number(
      (this.neutralRollDeg !== null ? rawRoll - this.neutralRollDeg : rawRoll).toFixed(2)
    );
    const postureDeviationDeg = Number(
      Math.min(180, Math.hypot(pitchDeg, yawDeg, rollDeg)).toFixed(2)
    );

    return {
      timestamp: nowIso,
      status: SensorStatus.ACTIVE,
      pitchDeg,
      yawDeg,
      rollDeg,
      postureDeviationDeg,
      confidence,
    };
  }

  private releaseStream(): void {
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
  }
}
