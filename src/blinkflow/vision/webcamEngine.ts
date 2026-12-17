import { BlinkFlowConfig } from '../config';
import {
  BackgroundCapturePipeline,
  BlinkSensitivityPreset,
  EyeActivity,
  HeadPose,
  SensorStatus,
} from '../models';
import { EyeAnalyzer } from './eyeAnalyzer';
import { FaceTracker, FaceTrackingObservation } from './faceTracker';

export type SimulationScenario =
  | 'normal_reading'
  | 'elevated_focus_low_blink'
  | 'posture_drift'
  | 'occluded_face';

export type VisionInputMode = 'webcam' | 'simulation';

interface MediaStreamTrackProcessorInstance {
  readonly readable: ReadableStream<VideoFrame>;
}

type MediaStreamTrackProcessorCtor = new (init: {
  track: MediaStreamTrack;
}) => MediaStreamTrackProcessorInstance;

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
  private capturePipeline: BackgroundCapturePipeline = 'none';
  private lastError: string | null = null;

  private stream: MediaStream | null = null;
  private frameReader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  private latestVideoFrame: VideoFrame | null = null;
  private latestFrameReceivedAtMs = 0;
  private trackProcessorActive = false;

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

  getCapturePipeline(): BackgroundCapturePipeline {
    return this.capturePipeline;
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
      this.capturePipeline = 'simulation';
      this.status = SensorStatus.ACTIVE;
      return this.status;
    }

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      this.capturePipeline = 'none';
      this.status = SensorStatus.UNAVAILABLE;
      return this.status;
    }

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 30, min: 20 },
          facingMode: 'user',
        },
        audio: false,
      });
    } catch (err) {
      this.capturePipeline = 'none';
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
      this.capturePipeline = 'none';
      this.status = SensorStatus.ERROR;
      return this.status;
    }

    this.startTrackProcessor();
    this.status = SensorStatus.ACTIVE;
    return this.status;
  }

  stop(): void {
    this.releaseStream();
    this.faceTracker.dispose();
    this.eyeAnalyzer.reset();
    this.capturePipeline = 'none';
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

    let obs: FaceTrackingObservation;
    const perfNow = typeof performance !== 'undefined' ? performance.now() : nowMs;

    if (this.trackProcessorActive) {
      const frame = this.takeLatestVideoFrame();
      if (frame) {
        const frameWidth = frame.displayWidth || frame.codedWidth || 0;
        const frameHeight = frame.displayHeight || frame.codedHeight || 0;
        try {
          obs = this.faceTracker.trackFrameSource(
            frame,
            frameWidth,
            frameHeight,
            typeof frame.timestamp === 'number' ? `vf_${frame.timestamp}` : undefined,
            perfNow
          );
        } finally {
          try {
            frame.close();
          } catch {
            // Ignore duplicate close errors
          }
        }

        // If WebGL/driver rejects VideoFrame on this device, fall back to persistent video element cleanly
        if (obs.status === SensorStatus.ERROR) {
          this.stopTrackProcessor();
          this.capturePipeline = 'video_element';
          obs = this.faceTracker.trackVideoFrame(videoEl, perfNow);
        }
      } else {
        const videoTrack = this.stream.getVideoTracks?.()[0];
        const trackAlive = videoTrack && videoTrack.readyState === 'live';
        const recentFrame =
          this.latestFrameReceivedAtMs > 0 && nowMs - this.latestFrameReceivedAtMs <= 500;
        const lastObs = this.faceTracker.getLastObservation();

        if (trackAlive && recentFrame && lastObs) {
          obs = lastObs;
        } else if (trackAlive && this.latestFrameReceivedAtMs === 0) {
          // Waiting briefly for first decoded VideoFrame after stream acquisition
          obs = videoEl
            ? this.faceTracker.trackVideoFrame(videoEl, perfNow)
            : {
                status: SensorStatus.ACTIVE,
                earLeft: null,
                earRight: null,
                blendshapeBlinkScore: null,
                rawPitchDeg: null,
                rawYawDeg: null,
                rawRollDeg: null,
                confidence: 0,
              };
        } else {
          obs = this.faceTracker.trackVideoFrame(videoEl, perfNow);
        }
      }
    } else {
      obs = this.faceTracker.trackVideoFrame(videoEl, perfNow);
    }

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

  private startTrackProcessor(): void {
    this.stopTrackProcessor();
    const videoTrack = this.stream?.getVideoTracks?.()[0];
    const ProcessorCtor = (
      globalThis as { MediaStreamTrackProcessor?: MediaStreamTrackProcessorCtor }
    ).MediaStreamTrackProcessor;

    if (!videoTrack || typeof ProcessorCtor !== 'function') {
      this.capturePipeline = 'video_element';
      return;
    }

    try {
      const processor = new ProcessorCtor({ track: videoTrack });
      const reader = processor.readable.getReader();
      this.frameReader = reader;
      this.trackProcessorActive = true;
      this.latestFrameReceivedAtMs = 0;
      this.capturePipeline = 'track_processor';
      void this.pumpVideoFrames(reader);
    } catch {
      this.trackProcessorActive = false;
      this.frameReader = null;
      this.capturePipeline = 'video_element';
    }
  }

  private async pumpVideoFrames(
    reader: ReadableStreamDefaultReader<VideoFrame>
  ): Promise<void> {
    try {
      while (this.trackProcessorActive && this.frameReader === reader) {
        const { value, done } = await reader.read();
        if (done || !value) {
          break;
        }
        if (!this.trackProcessorActive || this.frameReader !== reader) {
          try {
            value.close();
          } catch {
            // Ignore frame close errors
          }
          break;
        }
        this.closeLatestFrame();
        this.latestVideoFrame = value;
        this.latestFrameReceivedAtMs = Date.now();
      }
    } catch {
      // Stream stopped or browser throttled/cancelled reader; clean up below
    } finally {
      if (this.frameReader === reader) {
        this.trackProcessorActive = false;
        this.frameReader = null;
        this.closeLatestFrame();
        if (this.stream && this.status === SensorStatus.ACTIVE && this.mode === 'webcam') {
          this.capturePipeline = 'video_element';
        }
      }
    }
  }

  private takeLatestVideoFrame(): VideoFrame | null {
    const frame = this.latestVideoFrame;
    this.latestVideoFrame = null;
    return frame;
  }

  private closeLatestFrame(): void {
    if (this.latestVideoFrame) {
      try {
        this.latestVideoFrame.close();
      } catch {
        // Ignore already-closed frame errors
      }
      this.latestVideoFrame = null;
    }
  }

  private stopTrackProcessor(): void {
    this.trackProcessorActive = false;
    this.latestFrameReceivedAtMs = 0;
    this.closeLatestFrame();
    const reader = this.frameReader;
    this.frameReader = null;
    if (reader) {
      void reader.cancel().catch(() => {});
      try {
        reader.releaseLock();
      } catch {
        // Ignore release errors
      }
    }
  }

  private releaseStream(): void {
    this.stopTrackProcessor();
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
  }
}
