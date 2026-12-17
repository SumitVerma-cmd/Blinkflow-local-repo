import { BlinkFlowConfig } from '../config';
import {
  BackgroundCapturePipeline,
  BlinkSensitivityPreset,
  EyeActivity,
  HeadPose,
  SensorStatus,
  utcNowIso,
} from '../models';
import {
  SimulationScenario,
  VisionEngine,
  VisionInputMode,
} from './webcamEngine';

/**
 * Agreed VisionAdapter interface matching docs/INTERFACES.md.
 *
 * Consumed exclusively by ApplicationController so orchestration remains
 * completely independent of webcam/browser/simulation internals.
 */
export interface VisionAdapterProtocol {
  start(): Promise<SensorStatus> | SensorStatus;
  poll(): {
    eyeActivity: EyeActivity;
    headPose: HeadPose;
    status: SensorStatus;
  };
  getStatus(): SensorStatus;
  stop(): void;
}

/**
 * Primary Vision subsystem facade consumed by ApplicationController.
 *
 * Wraps VisionEngine behind a deterministic, non-throwing
 * start() / poll() / getStatus() / stop() interface returning shared
 * EyeActivity and HeadPose contracts.
 */
export class VisionAdapter implements VisionAdapterProtocol {
  private readonly engine: VisionEngine;
  private videoElementProvider: () => HTMLVideoElement | null = () => null;

  constructor(
    config: BlinkFlowConfig,
    engine?: VisionEngine
  ) {
    this.engine = engine ?? new VisionEngine(config);
  }

  attachVideoElementProvider(provider: () => HTMLVideoElement | null): void {
    this.videoElementProvider = provider;
  }

  getStream(): MediaStream | null {
    return this.engine.getStream();
  }

  getCapturePipeline(): BackgroundCapturePipeline {
    return this.engine.getCapturePipeline();
  }

  getMode(): VisionInputMode {
    return this.engine.getMode();
  }

  setMode(mode: VisionInputMode): void {
    this.engine.setMode(mode);
  }

  getScenario(): SimulationScenario {
    return this.engine.getScenario();
  }

  setScenario(scenario: SimulationScenario): void {
    this.engine.setScenario(scenario);
  }

  getBlinkSensitivity(): BlinkSensitivityPreset {
    return this.engine.getBlinkSensitivity();
  }

  setBlinkSensitivity(preset: BlinkSensitivityPreset): void {
    this.engine.setBlinkSensitivity(preset);
  }

  calibrateNeutralHeadPose(lastPose: HeadPose | null): void {
    this.engine.calibrateNeutralHeadPose(lastPose);
  }

  resetNeutralHeadPose(): void {
    this.engine.resetNeutralHeadPose();
  }

  async start(preferredMode?: VisionInputMode): Promise<SensorStatus> {
    try {
      return await this.engine.start(preferredMode);
    } catch {
      return SensorStatus.ERROR;
    }
  }

  poll(): {
    eyeActivity: EyeActivity;
    headPose: HeadPose;
    status: SensorStatus;
  } {
    const ts = utcNowIso();
    try {
      const videoEl = this.videoElementProvider();
      return this.engine.poll(videoEl);
    } catch {
      return {
        eyeActivity: {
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
        },
        headPose: {
          timestamp: ts,
          status: SensorStatus.ERROR,
          pitchDeg: null,
          yawDeg: null,
          rollDeg: null,
          postureDeviationDeg: null,
          confidence: 0,
        },
        status: SensorStatus.ERROR,
      };
    }
  }

  getStatus(): SensorStatus {
    return this.engine.getStatus();
  }

  getLastError(): string | null {
    return this.engine.getLastError();
  }

  stop(): void {
    try {
      this.engine.stop();
    } catch {
      // Idempotent cleanup must never raise
    }
  }
}
