import { SensorStatus } from '../models';

/**
 * Standard MediaPipe Face Mesh 6-point Eye Aspect Ratio (EAR) landmark indices:
 * [outer/inner corner, upper-outer, upper-inner, opposite corner, lower-inner, lower-outer]
 */
export const RIGHT_EYE_INDICES = [33, 160, 158, 133, 153, 144] as const;
export const LEFT_EYE_INDICES = [362, 385, 387, 263, 373, 380] as const;

export type EyeLandmarkIndices = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
];

export interface LandmarkPoint {
  x: number;
  y: number;
  z?: number;
}

export interface TransformationMatrixLike {
  rows?: number;
  columns?: number;
  data: readonly number[];
}

export interface HeadOrientationAngles {
  pitchDeg: number;
  yawDeg: number;
  rollDeg: number;
}

export interface BlendshapeCategoryLike {
  categoryName: string;
  score: number;
}

export interface ClassificationsLike {
  categories: readonly BlendshapeCategoryLike[];
}

export interface FaceTrackingObservation {
  status: SensorStatus;
  earLeft: number | null;
  earRight: number | null;
  blendshapeBlinkScore: number | null;
  rawPitchDeg: number | null;
  rawYawDeg: number | null;
  rawRollDeg: number | null;
  confidence: number;
}

function dist2d(
  a: LandmarkPoint,
  b: LandmarkPoint,
  aspectRatio: number
): number {
  const dx = (a.x - b.x) * aspectRatio;
  const dy = a.y - b.y;
  return Math.hypot(dx, dy);
}

/**
 * Computes aspect-ratio-corrected 6-point Eye Aspect Ratio (Soukupova & Cech):
 *   EAR = (||p2 - p6|| + ||p3 - p5||) / (2 * ||p1 - p4||)
 *
 * Scaling normalized X coordinates by frame aspectRatio ensures consistent
 * vertical/horizontal proportions across 4:3, 16:9, and portrait cameras.
 */
export function computeEyeAspectRatio(
  landmarks: readonly LandmarkPoint[] | null | undefined,
  indices: EyeLandmarkIndices,
  aspectRatio = 1
): number | null {
  if (!landmarks || landmarks.length === 0) return null;
  const effectiveAspect =
    Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : 1;

  const [i1, i2, i3, i4, i5, i6] = indices;
  const p1 = landmarks[i1];
  const p2 = landmarks[i2];
  const p3 = landmarks[i3];
  const p4 = landmarks[i4];
  const p5 = landmarks[i5];
  const p6 = landmarks[i6];

  if (!p1 || !p2 || !p3 || !p4 || !p5 || !p6) return null;
  for (const pt of [p1, p2, p3, p4, p5, p6]) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      return null;
    }
  }

  const horizontal = dist2d(p1, p4, effectiveAspect);
  if (!Number.isFinite(horizontal) || horizontal < 1e-6) {
    return null;
  }

  const verticalA = dist2d(p2, p6, effectiveAspect);
  const verticalB = dist2d(p3, p5, effectiveAspect);
  const ear = (verticalA + verticalB) / (2.0 * horizontal);
  if (!Number.isFinite(ear) || ear < 0) return null;
  return Number(Math.min(1, ear).toFixed(4));
}

/**
 * Extracts Euler pitch (X), yaw (Y), and roll (Z) angles in degrees from a
 * MediaPipe column-major 4x4 facial transformation matrix.
 */
export function extractHeadPoseFromMatrix(
  matrix: TransformationMatrixLike | null | undefined
): HeadOrientationAngles | null {
  if (!matrix || !matrix.data || matrix.data.length < 11) {
    return null;
  }

  const d = matrix.data;
  // Column-major upper-left 3x3 rotation matrix:
  // [ d[0]  d[4]  d[8] ]
  // [ d[1]  d[5]  d[9] ]
  // [ d[2]  d[6]  d[10] ]
  const r00 = d[0];
  const r10 = d[1];
  const r20 = d[2];
  const r11 = d[5];
  const r21 = d[6];
  const r12 = d[9];
  const r22 = d[10];

  for (const v of [r00, r10, r20, r11, r21, r12, r22]) {
    if (!Number.isFinite(v)) return null;
  }

  const sy = Math.hypot(r21, r22);
  const singular = sy < 1e-6;

  let pitchRad: number;
  let yawRad: number;
  let rollRad: number;

  if (!singular) {
    pitchRad = Math.atan2(r21, r22);
    yawRad = Math.atan2(-r20, sy);
    rollRad = Math.atan2(r10, r00);
  } else {
    pitchRad = Math.atan2(-r12, r11);
    yawRad = Math.atan2(-r20, sy);
    rollRad = 0;
  }

  const radToDeg = 180 / Math.PI;
  const normalizeAngle = (deg: number): number => {
    let wrapped = deg;
    while (wrapped > 180) wrapped -= 360;
    while (wrapped < -180) wrapped += 360;
    return Number(wrapped.toFixed(2));
  };

  return {
    pitchDeg: normalizeAngle(pitchRad * radToDeg),
    yawDeg: normalizeAngle(yawRad * radToDeg),
    rollDeg: normalizeAngle(rollRad * radToDeg),
  };
}

/**
 * Extracts bilateral neural eye-blink closure probability in [0.0, 1.0] from
 * MediaPipe `faceBlendshapes` (`eyeBlinkLeft`, `eyeBlinkRight`).
 */
export function extractBlinkBlendshapeScore(
  classifications: ClassificationsLike | null | undefined
): number | null {
  const categories = classifications?.categories;
  if (!categories || categories.length === 0) return null;

  let left: number | null = null;
  let right: number | null = null;
  for (const cat of categories) {
    if (cat.categoryName === 'eyeBlinkLeft' && Number.isFinite(cat.score)) {
      left = Math.max(0, Math.min(1, cat.score));
    } else if (
      cat.categoryName === 'eyeBlinkRight' &&
      Number.isFinite(cat.score)
    ) {
      right = Math.max(0, Math.min(1, cat.score));
    }
    if (left !== null && right !== null) break;
  }

  if (left !== null && right !== null) {
    return Number(((left + right) * 0.5).toFixed(4));
  }
  if (left !== null) return Number(left.toFixed(4));
  if (right !== null) return Number(right.toFixed(4));
  return null;
}

interface MediaPipeFaceLandmarkerInstance {
  detectForVideo: (
    video: TexImageSource,
    timestampMs: number
  ) => {
    faceLandmarks?: LandmarkPoint[][];
    faceBlendshapes?: ClassificationsLike[];
    facialTransformationMatrixes?: TransformationMatrixLike[];
  };
  close: () => void;
}

/**
 * Browser-side MediaPipe FaceLandmarker wrapper serving WASM and float16 model
 * assets strictly from local `/mediapipe/*` paths with zero external calls.
 */
export class FaceTracker {
  private landmarker: MediaPipeFaceLandmarkerInstance | null = null;
  private initPromise: Promise<boolean> | null = null;
  private status: SensorStatus = SensorStatus.DISABLED;
  private lastError: string | null = null;
  private lastFrameKey: number | string | null = null;
  private lastTimestampMs = 0;
  private lastObservation: FaceTrackingObservation | null = null;

  constructor(
    private readonly wasmBasePath = '/mediapipe/wasm',
    private readonly modelAssetPath = '/mediapipe/face_landmarker.task'
  ) {}

  getStatus(): SensorStatus {
    return this.status;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  getLastObservation(): FaceTrackingObservation | null {
    return this.lastObservation;
  }

  async initialize(): Promise<boolean> {
    if (this.landmarker) {
      this.status = SensorStatus.ACTIVE;
      return true;
    }
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = (async () => {
      try {
        const vision = await import('@mediapipe/tasks-vision');
        const fileset = await vision.FilesetResolver.forVisionTasks(
          this.wasmBasePath
        );

        try {
          this.landmarker = await vision.FaceLandmarker.createFromOptions(
            fileset,
            {
              baseOptions: {
                modelAssetPath: this.modelAssetPath,
                delegate: 'GPU',
              },
              runningMode: 'VIDEO',
              numFaces: 1,
              minFaceDetectionConfidence: 0.5,
              minFacePresenceConfidence: 0.5,
              minTrackingConfidence: 0.5,
              outputFaceBlendshapes: true,
              outputFacialTransformationMatrixes: true,
            }
          );
        } catch {
          // Graceful CPU delegate fallback when WebGL GPU context is unavailable
          this.landmarker = await vision.FaceLandmarker.createFromOptions(
            fileset,
            {
              baseOptions: {
                modelAssetPath: this.modelAssetPath,
                delegate: 'CPU',
              },
              runningMode: 'VIDEO',
              numFaces: 1,
              minFaceDetectionConfidence: 0.5,
              minFacePresenceConfidence: 0.5,
              minTrackingConfidence: 0.5,
              outputFaceBlendshapes: true,
              outputFacialTransformationMatrixes: true,
            }
          );
        }

        this.status = SensorStatus.ACTIVE;
        this.lastError = null;
        this.lastFrameKey = null;
        this.lastObservation = null;
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = `Local MediaPipe face landmarker failed to initialize: ${msg}`;
        this.status = SensorStatus.ERROR;
        this.landmarker = null;
        return false;
      } finally {
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  trackVideoFrame(
    videoEl: HTMLVideoElement | null,
    nowMs: number = performance.now()
  ): FaceTrackingObservation {
    if (
      !videoEl ||
      videoEl.readyState < 2 ||
      videoEl.videoWidth === 0 ||
      videoEl.videoHeight === 0
    ) {
      return this.trackFrameSource(null, 0, 0, undefined, nowMs);
    }

    return this.trackFrameSource(
      videoEl,
      videoEl.videoWidth,
      videoEl.videoHeight,
      videoEl.currentTime,
      nowMs
    );
  }

  trackFrameSource(
    source: TexImageSource | null,
    width: number,
    height: number,
    frameKey?: number | string,
    nowMs: number = performance.now()
  ): FaceTrackingObservation {
    if (!this.landmarker || this.status !== SensorStatus.ACTIVE) {
      const failStatus =
        this.status === SensorStatus.DISABLED
          ? SensorStatus.UNAVAILABLE
          : this.status;
      return {
        status: failStatus,
        earLeft: null,
        earRight: null,
        blendshapeBlinkScore: null,
        rawPitchDeg: null,
        rawYawDeg: null,
        rawRollDeg: null,
        confidence: 0,
      };
    }

    if (!source || width <= 0 || height <= 0) {
      return {
        status: SensorStatus.FACE_NOT_DETECTED,
        earLeft: null,
        earRight: null,
        blendshapeBlinkScore: null,
        rawPitchDeg: null,
        rawYawDeg: null,
        rawRollDeg: null,
        confidence: 0,
      };
    }

    // Avoid redundant detection calls on an identical decoded video timestamp
    if (
      frameKey !== undefined &&
      frameKey === this.lastFrameKey &&
      this.lastObservation !== null
    ) {
      return this.lastObservation;
    }

    const monotonicTs = Math.max(this.lastTimestampMs + 1, Math.floor(nowMs));
    this.lastFrameKey = frameKey ?? null;
    this.lastTimestampMs = monotonicTs;

    try {
      const result = this.landmarker.detectForVideo(source, monotonicTs);
      const landmarks = result.faceLandmarks?.[0];

      if (!landmarks || landmarks.length === 0) {
        const missingObs: FaceTrackingObservation = {
          status: SensorStatus.FACE_NOT_DETECTED,
          earLeft: null,
          earRight: null,
          blendshapeBlinkScore: null,
          rawPitchDeg: null,
          rawYawDeg: null,
          rawRollDeg: null,
          confidence: 0,
        };
        this.lastObservation = missingObs;
        return missingObs;
      }

      const aspectRatio = width / height;
      const earLeft = computeEyeAspectRatio(
        landmarks,
        LEFT_EYE_INDICES,
        aspectRatio
      );
      const earRight = computeEyeAspectRatio(
        landmarks,
        RIGHT_EYE_INDICES,
        aspectRatio
      );
      const blendshapeBlinkScore = extractBlinkBlendshapeScore(
        result.faceBlendshapes?.[0]
      );
      const pose = extractHeadPoseFromMatrix(
        result.facialTransformationMatrixes?.[0]
      );

      let frameStatus = SensorStatus.ACTIVE;
      let confidence = 0.92;
      if (earLeft === null && earRight === null) {
        frameStatus = SensorStatus.OCCLUDED;
        confidence = 0;
      } else if (earLeft === null || earRight === null) {
        frameStatus = SensorStatus.OCCLUDED;
        confidence = 0.65;
      }

      const obs: FaceTrackingObservation = {
        status: frameStatus,
        earLeft,
        earRight,
        blendshapeBlinkScore,
        rawPitchDeg: pose ? pose.pitchDeg : null,
        rawYawDeg: pose ? pose.yawDeg : null,
        rawRollDeg: pose ? pose.rollDeg : null,
        confidence,
      };
      this.lastObservation = obs;
      return obs;
    } catch {
      const errObs: FaceTrackingObservation = {
        status: SensorStatus.ERROR,
        earLeft: null,
        earRight: null,
        blendshapeBlinkScore: null,
        rawPitchDeg: null,
        rawYawDeg: null,
        rawRollDeg: null,
        confidence: 0,
      };
      this.lastObservation = errObs;
      return errObs;
    }
  }

  dispose(): void {
    if (this.landmarker) {
      try {
        this.landmarker.close();
      } catch {
        // Ignore cleanup errors
      }
      this.landmarker = null;
    }
    this.status = SensorStatus.DISABLED;
    this.lastError = null;
    this.lastFrameKey = null;
    this.lastTimestampMs = 0;
    this.lastObservation = null;
  }
}
