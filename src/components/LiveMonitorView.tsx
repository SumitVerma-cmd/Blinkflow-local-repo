import {
  Bell,
  Camera,
  Check,
  Clock,
  Coffee,
  Eye,
  Keyboard,
  RotateCcw,
  ShieldCheck,
  UserCheck,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { BlinkFlowControllerHook } from '../blinkflow/application/useBlinkFlowController';
import {
  BackgroundCapturePipeline,
  BehaviouralState,
  BlinkSensitivityPreset,
  BreakAction,
  BreakUrgency,
  CalibrationStatus,
  SensorStatus,
  SessionStatus,
} from '../blinkflow/models';
import { SimulationScenario } from '../blinkflow/vision/webcamEngine';

interface LiveMonitorViewProps {
  controller: BlinkFlowControllerHook;
}

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatSensorStatusLabel(status: SensorStatus): string {
  switch (status) {
    case SensorStatus.ACTIVE:
      return 'Active';
    case SensorStatus.PAUSED:
      return 'Paused';
    case SensorStatus.DISABLED:
      return 'Disabled';
    case SensorStatus.NO_CONSENT:
      return 'Consent not granted';
    case SensorStatus.FACE_NOT_DETECTED:
      return 'Face not detected';
    case SensorStatus.OCCLUDED:
      return 'Partially occluded';
    case SensorStatus.UNAVAILABLE:
      return 'Unavailable';
    case SensorStatus.PERMISSION_DENIED:
      return 'Permission denied';
    case SensorStatus.DEVICE_BUSY:
      return 'Device busy';
    case SensorStatus.ERROR:
      return 'Error';
    default:
      return 'Unknown';
  }
}

function formatBehaviouralStateLabel(state: BehaviouralState | undefined): string {
  if (!state) return 'Idle';
  switch (state) {
    case BehaviouralState.INSUFFICIENT_DATA:
      return 'Calibrating / Insufficient Data';
    case BehaviouralState.TYPICAL:
      return 'Near Personal Baseline';
    case BehaviouralState.ELEVATED_FOCUS_LOAD:
      return 'Elevated Focus Load';
    case BehaviouralState.LOW_BLINK_TREND:
      return 'Lower Blink Frequency Trend';
    case BehaviouralState.POSTURE_DRIFT:
      return 'Head Orientation Shift';
    case BehaviouralState.PROLONGED_SESSION:
      return 'Prolonged Screen Interval';
    default:
      return 'Idle';
  }
}

function formatCalibrationLabel(status: CalibrationStatus | undefined): string {
  switch (status) {
    case CalibrationStatus.CALIBRATED:
      return 'Calibrated';
    case CalibrationStatus.CALIBRATING:
      return 'Calibrating';
    case CalibrationStatus.STALE:
      return 'Stale (refreshing)';
    default:
      return 'Uninitialized';
  }
}

function formatBackgroundPipelineLabel(
  isRunning: boolean,
  workerActive: boolean,
  pipeline: BackgroundCapturePipeline
): string {
  if (!isRunning) return 'Standby';
  const ticker = workerActive ? '30 FPS Worker' : '30 FPS Timer';
  switch (pipeline) {
    case 'track_processor':
      return `${ticker} · Direct Track`;
    case 'video_element':
      return `${ticker} · Video Host`;
    case 'simulation':
      return `${ticker} · Demo`;
    default:
      return ticker;
  }
}

export function LiveMonitorView({ controller }: LiveMonitorViewProps) {
  const {
    state,
    visionMode,
    simulationScenario,
    blinkSensitivity,
    lastBlinkAtMs,
    backgroundStatus,
    videoRef,
    continuousScreenSec,
    warmupProgress,
    setTypingConsent,
    handleBreakAction,
    suggestManualBreak,
    resetBaseline,
    setVisionMode,
    setSimulationScenario,
    setBlinkSensitivity,
    calibrateNeutralPose,
    simulateTypingBurst,
    requestDesktopNotificationPermission,
    setDesktopNotificationsEnabled,
  } = controller;

  const isRunning =
    state.sessionStatus === SessionStatus.RUNNING ||
    state.sessionStatus === SessionStatus.DEGRADED;

  const [blinkFlashActive, setBlinkFlashActive] = useState(false);

  useEffect(() => {
    if (!lastBlinkAtMs || !isRunning) {
      setBlinkFlashActive(false);
      return;
    }
    setBlinkFlashActive(true);
    const timer = setTimeout(() => {
      setBlinkFlashActive(false);
    }, 360);
    return () => clearTimeout(timer);
  }, [lastBlinkAtMs, isRunning]);

  const eye = state.latestSnapshot?.eyeActivity ?? null;
  const pose = state.latestSnapshot?.headPose ?? null;
  const typing = state.latestSnapshot?.typingActivity ?? null;
  const baseline = state.baseline;
  const analysis = state.behaviouralAnalysis;
  const breakRec = state.breakRecommendation;
  const breakDecision = state.breakDecision;

  const showBreakBanner =
    breakRec !== null &&
    (breakRec.shouldNotify ||
      breakRec.urgency === BreakUrgency.IN_BREAK ||
      breakRec.urgency === BreakUrgency.SNOOZED);

  const scenarios: Array<{ id: SimulationScenario; label: string }> = [
    { id: 'normal_reading', label: 'Normal Reading' },
    { id: 'elevated_focus_low_blink', label: 'Sustained Focus (Low Blink)' },
    { id: 'posture_drift', label: 'Head Orientation Shift' },
    { id: 'occluded_face', label: 'Occluded / No Face' },
  ];

  const sensitivityOptions: Array<{
    id: BlinkSensitivityPreset;
    label: string;
  }> = [
    { id: 'sensitive', label: 'Sensitive' },
    { id: 'balanced', label: 'Balanced' },
    { id: 'strict', label: 'Strict' },
  ];

  return (
    <div className="space-y-8">
      {/* Quiet Status Summary Strip (unboxed typography, zero pills) */}
      <section aria-label="Session status summary" className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E5E7EB] pb-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-[#4B5563]">
          <span className="font-medium text-[#111827]">
            Session: <span className="capitalize">{state.sessionStatus}</span>
          </span>
          <span aria-hidden="true" className="text-[#D1D5DB]">·</span>
          <span
            className={
              state.isDemoMode
                ? 'font-semibold text-[#B45309]'
                : 'font-medium text-[#0F766E]'
            }
          >
            Source: {state.isDemoMode ? 'Demo Mode (Simulated)' : 'Live Webcam'}
          </span>
          <span aria-hidden="true" className="text-[#D1D5DB]">·</span>
          <span>Camera: {formatSensorStatusLabel(state.cameraStatus)}</span>
          <span aria-hidden="true" className="text-[#D1D5DB]">·</span>
          <span>Typing Monitor: {formatSensorStatusLabel(state.typingStatus)}</span>
          <span aria-hidden="true" className="text-[#D1D5DB]">·</span>
          <span>
            {state.isDemoMode ? 'Demo Baseline' : 'Baseline'}:{' '}
            {formatCalibrationLabel(baseline?.status)}
          </span>
          <span aria-hidden="true" className="text-[#D1D5DB]">·</span>
          <span className={isRunning ? 'font-medium text-[#0F766E]' : 'text-[#6B7280]'}>
            Background:{' '}
            {formatBackgroundPipelineLabel(
              isRunning,
              backgroundStatus.workerTickerActive,
              backgroundStatus.capturePipeline
            )}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-sm">
          <div className="flex items-center gap-2 text-[#4B5563]">
            <Clock className="h-4 w-4 text-[#6B7280]" aria-hidden="true" />
            <span>Active Screen Time:</span>
            <span className="font-mono font-semibold text-[#111827] tabular-nums">
              {formatDuration(continuousScreenSec)}
            </span>
          </div>
          {backgroundStatus.notificationPermission !== 'unsupported' &&
            !backgroundStatus.desktopNotificationsEnabled && (
              backgroundStatus.notificationPermission === 'denied' ? (
                <span className="text-xs text-[#B45309]">
                  Desktop alerts blocked in browser (tab title alert active)
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    if (backgroundStatus.notificationPermission === 'granted') {
                      void setDesktopNotificationsEnabled(true);
                    } else {
                      void requestDesktopNotificationPermission();
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#374151] border border-[#D1D5DB] bg-white rounded-lg hover:bg-[#F9FAFB] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Bell className="h-3.5 w-3.5 text-[#0F766E]" aria-hidden="true" />
                  Enable Desktop Alerts
                </button>
              )
            )}
          <button
            type="button"
            onClick={suggestManualBreak}
            className="inline-flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-[#0F766E] border border-[#0F766E]/30 rounded-lg hover:bg-[#0F766E]/5 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Coffee className="h-4 w-4" aria-hidden="true" />
            Suggest Break Now
          </button>
        </div>
      </section>

      {state.isDemoMode && (
        <div
          role="status"
          aria-label="Demo mode active notice"
          className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#F59E0B]/40 bg-[#FFFBEB] px-5 py-3.5 text-sm text-[#92400E]"
        >
          <span>
            <strong className="font-semibold">Demo Mode Active:</strong>{' '}
            Displaying synthetic desk measurements only. Demo signals are kept separate and never modify your live personal baseline.
          </span>
          <button
            type="button"
            onClick={() => void setVisionMode('webcam')}
            className="px-3 py-1.5 text-xs font-semibold text-[#92400E] bg-white border border-[#F59E0B]/50 rounded-lg hover:bg-[#FEF3C7] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Switch to Live Webcam
          </button>
        </div>
      )}

      {state.lastError && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#F59E0B]/40 bg-[#FFFBEB] px-5 py-3.5 text-sm text-[#92400E]"
        >
          <span>{state.lastError}</span>
          {!state.isDemoMode && (
            <button
              type="button"
              onClick={() => void setVisionMode('simulation')}
              className="px-3 py-1.5 text-xs font-semibold text-[#92400E] bg-white border border-[#F59E0B]/50 rounded-lg hover:bg-[#FEF3C7] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Switch to Demo Mode
            </button>
          )}
        </div>
      )}

      {/* Adaptive Break Prompt Banner */}
      {showBreakBanner && breakRec && (
        <section
          aria-label="Break recommendation"
          className="rounded-xl border border-[#0F766E]/30 bg-white p-6 shadow-xs"
        >
          <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
            <div className="space-y-1">
              <div className="text-xs font-semibold tracking-wide text-[#0F766E]">
                {breakRec.urgency === BreakUrgency.IN_BREAK
                  ? 'Break in Progress'
                  : breakRec.urgency === BreakUrgency.SNOOZED
                    ? 'Break Reminder Snoozed'
                    : breakRec.urgency === BreakUrgency.RECOMMENDED
                      ? 'Wellness Break Recommended'
                      : 'Gentle Micro-Break Advisory'}
                {state.isDemoMode ? ' · Demo Session' : ''}
              </div>
              <p className="text-base font-medium text-[#111827]">
                {breakRec.message ?? 'Consider taking a brief screen rest.'}
              </p>
              {breakDecision?.explanation && (
                <p className="text-sm text-[#6B7280]">{breakDecision.explanation}</p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3 shrink-0">
              {breakRec.urgency === BreakUrgency.IN_BREAK ? (
                <>
                  <span className="font-mono text-sm font-semibold text-[#0F766E] tabular-nums">
                    {Math.ceil(breakRec.cooldownRemainingSec)}s remaining
                  </span>
                  <button
                    type="button"
                    onClick={() => handleBreakAction(BreakAction.COMPLETED)}
                    className="px-4 py-2 text-sm font-medium text-white bg-[#0F766E] rounded-lg hover:bg-[#0D655E] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Finish Break
                  </button>
                </>
              ) : breakRec.urgency === BreakUrgency.SNOOZED ? (
                <span className="font-mono text-sm text-[#4B5563] tabular-nums">
                  Snoozed · {Math.ceil(breakRec.cooldownRemainingSec)}s remaining
                </span>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => handleBreakAction(BreakAction.ACCEPTED)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold text-white bg-[#0F766E] rounded-lg hover:bg-[#0D655E] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Check className="h-4 w-4" aria-hidden="true" />
                    Take {breakRec.recommendedBreakSec ?? 20}s Break
                  </button>
                  <button
                    type="button"
                    onClick={() => handleBreakAction(BreakAction.SNOOZED)}
                    className="px-4 py-2 text-sm font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Snooze 5m
                  </button>
                  <button
                    type="button"
                    onClick={() => handleBreakAction(BreakAction.DISMISSED)}
                    className="px-4 py-2 text-sm font-medium text-[#6B7280] hover:text-[#111827] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Dismiss
                  </button>
                </>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Primary Live Wellness Indicators Grid */}
      <section aria-label="Live physiological and behavioural indicators">
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-4">
          {/* Card 1: Blink Frequency */}
          <div
            className={`rounded-xl border p-5 transition-colors duration-200 motion-reduce:transition-none ${
              blinkFlashActive
                ? 'border-[#0F766E] bg-[#F0FDFA]/50'
                : 'border-[#E5E7EB] bg-white'
            }`}
          >
            <div className="flex items-center justify-between text-xs font-medium text-[#6B7280]">
              <span>
                Blink Frequency{state.isDemoMode ? ' · Demo' : ''}
              </span>
              <div className="flex items-center gap-2">
                {isRunning && (
                  <span
                    className={`text-[11px] font-semibold transition-opacity duration-200 motion-reduce:transition-none ${
                      blinkFlashActive
                        ? 'text-[#0F766E] opacity-100'
                        : 'text-[#9CA3AF] opacity-80'
                    }`}
                  >
                    {blinkFlashActive ? 'Blink detected' : 'Watching'}
                  </span>
                )}
                <Eye
                  className={`h-4 w-4 transition-colors duration-200 motion-reduce:transition-none ${
                    blinkFlashActive ? 'text-[#0F766E]' : 'text-[#9CA3AF]'
                  }`}
                  aria-hidden="true"
                />
              </div>
            </div>
            <div className="mt-3 flex items-baseline gap-2">
              <span className="font-mono text-3xl font-semibold text-[#111827] tabular-nums">
                {eye?.blinkRatePerMin !== null && eye?.blinkRatePerMin !== undefined
                  ? eye.blinkRatePerMin.toFixed(1)
                  : '—'}
              </span>
              <span className="text-sm text-[#6B7280]">blinks / min</span>
            </div>
            <div className="mt-3 space-y-1 text-xs text-[#6B7280]">
              <div className="flex justify-between">
                <span>{state.isDemoMode ? 'Demo baseline' : 'Personal baseline'}</span>
                <span className="font-mono text-[#374151] tabular-nums">
                  {baseline?.baselineBlinkRatePerMin !== null &&
                  baseline?.baselineBlinkRatePerMin !== undefined
                    ? `${baseline.baselineBlinkRatePerMin.toFixed(1)} / min`
                    : 'Calibrating'}
                </span>
              </div>
              <div className="flex justify-between">
                <span>Window blinks</span>
                <span className="font-mono text-[#374151] tabular-nums">
                  {eye?.blinkCount !== null && eye?.blinkCount !== undefined
                    ? eye.blinkCount
                    : '—'}
                </span>
              </div>
            </div>
          </div>

          {/* Card 2: Eye Aperture (EAR & PERCLOS) */}
          <div className="rounded-xl border border-[#E5E7EB] bg-white p-5">
            <div className="flex items-center justify-between text-xs font-medium text-[#6B7280]">
              <span>
                Eye Aperture & Closure{state.isDemoMode ? ' · Demo' : ''}
              </span>
              <span className="font-mono text-[11px] text-[#6B7280] tabular-nums">
                Conf {eye ? `${Math.round(eye.confidence * 100)}%` : '—'}
              </span>
            </div>
            <div className="mt-3 flex items-baseline justify-between gap-2">
              <div className="flex items-baseline gap-2">
                <span className="font-mono text-3xl font-semibold text-[#111827] tabular-nums">
                  {eye?.earMean !== null && eye?.earMean !== undefined
                    ? eye.earMean.toFixed(3)
                    : '—'}
                </span>
                <span className="text-sm text-[#6B7280]">EAR mean</span>
              </div>
              {eye?.restingEar !== null && eye?.restingEar !== undefined && (
                <span className="font-mono text-[11px] text-[#6B7280] tabular-nums">
                  Rest {eye.restingEar.toFixed(3)}
                </span>
              )}
            </div>
            <div className="mt-3 space-y-1 text-xs text-[#6B7280]">
              <div className="flex justify-between">
                <span>PERCLOS (60s)</span>
                <span className="font-mono text-[#374151] tabular-nums">
                  {eye?.perclos !== null && eye?.perclos !== undefined
                    ? `${(eye.perclos * 100).toFixed(1)}%`
                    : '—'}
                </span>
              </div>
              <div className="flex justify-between">
                <span>Mean blink duration</span>
                <span className="font-mono text-[#374151] tabular-nums">
                  {eye?.meanBlinkDurationMs !== null &&
                  eye?.meanBlinkDurationMs !== undefined
                    ? `${eye.meanBlinkDurationMs.toFixed(0)} ms`
                    : '—'}
                </span>
              </div>
            </div>
          </div>

          {/* Card 3: Approximate Head Orientation */}
          <div className="rounded-xl border border-[#E5E7EB] bg-white p-5">
            <div className="flex items-center justify-between text-xs font-medium text-[#6B7280]">
              <span>
                Head Orientation (Approx.){state.isDemoMode ? ' · Demo' : ''}
              </span>
              <UserCheck className="h-4 w-4 text-[#9CA3AF]" aria-hidden="true" />
            </div>
            <div className="mt-3 flex items-baseline gap-2">
              <span className="font-mono text-3xl font-semibold text-[#111827] tabular-nums">
                {analysis?.postureDriftDeg !== null &&
                analysis?.postureDriftDeg !== undefined
                  ? `${analysis.postureDriftDeg.toFixed(1)}°`
                  : pose?.postureDeviationDeg !== null &&
                      pose?.postureDeviationDeg !== undefined
                    ? `${pose.postureDeviationDeg.toFixed(1)}°`
                    : '—'}
              </span>
              <span className="text-sm text-[#6B7280]">shift from neutral</span>
            </div>
            <div className="mt-3 space-y-1 text-xs text-[#6B7280]">
              <div className="flex justify-between">
                <span>Pitch / Yaw / Roll</span>
                <span className="font-mono text-[#374151] tabular-nums">
                  {pose?.pitchDeg !== null &&
                  pose?.pitchDeg !== undefined &&
                  pose?.yawDeg !== null &&
                  pose?.yawDeg !== undefined &&
                  pose?.rollDeg !== null &&
                  pose?.rollDeg !== undefined
                    ? `${pose.pitchDeg.toFixed(0)}° / ${pose.yawDeg.toFixed(0)}° / ${pose.rollDeg.toFixed(0)}°`
                    : '—'}
                </span>
              </div>
              <div className="flex justify-between">
                <span>Posture calibration</span>
                <button
                  type="button"
                  onClick={calibrateNeutralPose}
                  disabled={!isRunning || pose?.status !== SensorStatus.ACTIVE}
                  className="text-[#0F766E] hover:underline disabled:text-[#9CA3AF] disabled:no-underline cursor-pointer disabled:cursor-not-allowed"
                >
                  Set current as neutral
                </button>
              </div>
            </div>
          </div>

          {/* Card 4: Consent-Gated Typing Cadence */}
          <div className="rounded-xl border border-[#E5E7EB] bg-white p-5">
            <div className="flex items-center justify-between text-xs font-medium text-[#6B7280]">
              <span>Typing Cadence (Opt-in)</span>
              <Keyboard className="h-4 w-4 text-[#9CA3AF]" aria-hidden="true" />
            </div>

            {state.typingConsentGranted ? (
              <>
                <div className="mt-3 flex items-baseline gap-2">
                  <span className="font-mono text-3xl font-semibold text-[#111827] tabular-nums">
                    {typing?.meanIkiMs !== null && typing?.meanIkiMs !== undefined
                      ? typing.meanIkiMs.toFixed(0)
                      : '—'}
                  </span>
                  <span className="text-sm text-[#6B7280]">ms mean IKI</span>
                </div>
                <div className="mt-3 space-y-1 text-xs text-[#6B7280]">
                  <div className="flex justify-between">
                    <span>Rate / Key events</span>
                    <span className="font-mono text-[#374151] tabular-nums">
                      {typing?.typingRateKeysPerMin !== null &&
                      typing?.typingRateKeysPerMin !== undefined
                        ? `${typing.typingRateKeysPerMin.toFixed(0)}/m (${typing.keyEventsCount ?? 0})`
                        : '—'}
                    </span>
                  </div>
                  <div className="flex justify-between items-center pt-0.5">
                    <button
                      type="button"
                      onClick={simulateTypingBurst}
                      disabled={!isRunning}
                      className="text-[#0F766E] hover:underline disabled:text-[#9CA3AF] disabled:no-underline cursor-pointer disabled:cursor-not-allowed"
                    >
                      Simulate timing burst
                    </button>
                    <button
                      type="button"
                      onClick={() => setTypingConsent(false)}
                      className="text-[#6B7280] hover:text-[#111827] cursor-pointer"
                    >
                      Revoke consent
                    </button>
                  </div>
                  <p className="pt-1 text-[11px] leading-snug text-[#6B7280]">
                    Browser sandbox: typing cadence tracks focused-tab keystrokes; camera and break alerts stay active across all tabs.
                  </p>
                </div>
              </>
            ) : (
              <div className="mt-3 space-y-3">
                <p className="text-xs leading-relaxed text-[#6B7280]">
                  Disabled by default. Measures focused-tab inter-key intervals only—never inspects characters or other browser tabs.
                </p>
                <button
                  type="button"
                  onClick={() => setTypingConsent(true)}
                  className="w-full px-3 py-2 text-xs font-semibold text-[#0F766E] border border-[#0F766E]/35 rounded-lg hover:bg-[#0F766E]/5 transition-colors cursor-pointer"
                >
                  Grant Typing Timing Consent
                </button>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Split Workspace: Ephemeral Sensor Input + Behavioural Assessment & Baseline */}
      <section className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Local Sensor Mode & Ephemeral Preview (5 cols) */}
        <div className="lg:col-span-5 rounded-xl border border-[#E5E7EB] bg-white p-6 space-y-5">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-[#111827]">
                Local Sensor Input
              </h2>
              <p className="text-xs text-[#6B7280] mt-0.5">
                Frames are processed ephemerally in memory and never stored or transmitted.
              </p>
            </div>
            <Camera className="h-5 w-5 text-[#6B7280] shrink-0" aria-hidden="true" />
          </div>

          {/* Interactive Mode Segmented Control */}
          <div
            role="group"
            aria-label="Vision input mode"
            className="grid grid-cols-2 gap-1 rounded-lg bg-[#F3F4F6] p-1"
          >
            <button
              type="button"
              onClick={() => setVisionMode('webcam')}
              className={`px-3 py-2 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                visionMode === 'webcam'
                  ? 'bg-white text-[#111827] shadow-xs'
                  : 'text-[#4B5563] hover:text-[#111827]'
              }`}
            >
              Live Webcam
            </button>
            <button
              type="button"
              onClick={() => setVisionMode('simulation')}
              className={`px-3 py-2 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                visionMode === 'simulation'
                  ? 'bg-white text-[#B45309] shadow-xs'
                  : 'text-[#4B5563] hover:text-[#111827]'
              }`}
            >
              Demo Mode (Simulated)
            </button>
          </div>

          {visionMode === 'webcam' ? (
            <div className="relative aspect-video w-full overflow-hidden rounded-lg border border-[#E5E7EB] bg-[#111827]">
              <video
                ref={videoRef}
                muted
                playsInline
                className="h-full w-full object-cover scale-x-[-1]"
              />
              {(!isRunning || state.cameraStatus !== SensorStatus.ACTIVE) && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#111827]/90 px-6 text-center text-white">
                  <ShieldCheck className="h-6 w-6 text-[#5EEAD4]" aria-hidden="true" />
                  <p className="text-sm font-medium">
                    {isRunning
                      ? formatSensorStatusLabel(state.cameraStatus)
                      : 'Camera is inactive in Idle state'}
                  </p>
                  <p className="text-xs text-[#D1D5DB] max-w-xs">
                    Click Start Monitoring to request local camera access, or use Demo Mode when no camera is attached.
                  </p>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4 rounded-lg border border-[#F59E0B]/40 bg-[#FFFBEB]/60 p-4">
              <div className="flex items-center justify-between text-xs text-[#92400E]">
                <span className="font-semibold">Demo Scenario Preset (Synthetic Feed)</span>
                <span className="font-mono tabular-nums">10 Hz demo signal</span>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {scenarios.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSimulationScenario(item.id)}
                    className={`px-3 py-2 text-left text-xs font-medium rounded-lg border transition-colors cursor-pointer ${
                      simulationScenario === item.id
                        ? 'border-[#0F766E] bg-[#0F766E]/8 text-[#0F766E]'
                        : 'border-[#E5E7EB] bg-white text-[#374151] hover:border-[#D1D5DB]'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <p className="text-xs text-[#6B7280]">
                Feeds synthetic EAR, blink events, and head orientation angles directly into the real EyeAnalyzer, PersonalBaselineManager, BehaviouralAnalyzer, and BreakScheduler engines.
              </p>
            </div>
          )}

          {/* Blink Detection Sensitivity Preset */}
          <div className="space-y-2 border-t border-[#F3F4F6] pt-4">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-[#111827]">
                Blink Sensitivity
              </span>
              <span className="text-[#6B7280]">
                Auto-calibrated to resting eyes
              </span>
            </div>
            <div
              role="group"
              aria-label="Blink detection sensitivity"
              className="grid grid-cols-3 gap-1 rounded-lg bg-[#F3F4F6] p-1"
            >
              {sensitivityOptions.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setBlinkSensitivity(opt.id)}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                    blinkSensitivity === opt.id
                      ? 'bg-white text-[#0F766E] shadow-xs'
                      : 'text-[#4B5563] hover:text-[#111827]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-[#6B7280]">
              Uses 30 FPS landmark EAR + eye-blink blendshapes. Switch to Sensitive if quick blinks are missed.
            </p>
          </div>
        </div>

        {/* Right: Behavioural Assessment & Personal Baseline Calibration (7 cols) */}
        <div className="lg:col-span-7 rounded-xl border border-[#E5E7EB] bg-white p-6 flex flex-col justify-between space-y-6">
          <div className="space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#F3F4F6] pb-4">
              <div>
                <div className="text-xs font-medium text-[#6B7280]">
                  Behavioural Assessment ·{' '}
                  {state.isDemoMode
                    ? 'Demo Signal (Isolated, Non-Diagnostic)'
                    : 'Live Signal (Non-Diagnostic)'}
                </div>
                <h2 className="mt-1 text-xl font-semibold text-[#111827]">
                  {formatBehaviouralStateLabel(analysis?.state)}
                </h2>
              </div>
              <div className="text-right">
                <div className="text-xs text-[#6B7280]">Focus Load Index</div>
                <div className="font-mono text-2xl font-semibold text-[#111827] tabular-nums">
                  {analysis?.focusLoadScore !== null &&
                  analysis?.focusLoadScore !== undefined
                    ? `${(analysis.focusLoadScore * 100).toFixed(0)}%`
                    : '—'}
                </div>
              </div>
            </div>

            <p className="text-sm leading-relaxed text-[#374151]">
              {state.explanation?.explanation ??
                'Start monitoring to calibrate your personal baseline and observe live screen-wellness patterns.'}
            </p>

            {/* Signal Deviations Breakdown */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 pt-1">
              <div className="rounded-lg bg-[#F9FAFB] p-3.5">
                <div className="text-xs text-[#6B7280]">Blink Rate Ratio</div>
                <div className="mt-1 font-mono text-lg font-semibold text-[#111827] tabular-nums">
                  {analysis?.blinkRateRatio !== null &&
                  analysis?.blinkRateRatio !== undefined
                    ? `${analysis.blinkRateRatio.toFixed(2)}x`
                    : '—'}
                </div>
                <div className="text-[11px] text-[#6B7280]">vs {state.isDemoMode ? 'demo' : 'personal'} baseline</div>
              </div>
              <div className="rounded-lg bg-[#F9FAFB] p-3.5">
                <div className="text-xs text-[#6B7280]">Typing Cadence Ratio</div>
                <div className="mt-1 font-mono text-lg font-semibold text-[#111827] tabular-nums">
                  {analysis?.typingCadenceRatio !== null &&
                  analysis?.typingCadenceRatio !== undefined
                    ? `${analysis.typingCadenceRatio.toFixed(2)}x`
                    : '—'}
                </div>
                <div className="text-[11px] text-[#6B7280]">interval vs baseline</div>
              </div>
              <div className="rounded-lg bg-[#F9FAFB] p-3.5">
                <div className="text-xs text-[#6B7280]">Analysis Confidence</div>
                <div className="mt-1 font-mono text-lg font-semibold text-[#111827] tabular-nums">
                  {analysis ? `${Math.round(analysis.confidence * 100)}%` : '—'}
                </div>
                <div className="text-[11px] text-[#6B7280]">
                  {analysis?.contributingSignals.length
                    ? analysis.contributingSignals.map((s) => s.replaceAll('_', ' ')).join(' · ')
                    : 'Awaiting usable signals'}
                </div>
              </div>
            </div>
          </div>

          {/* Personal Baseline Calibration Footer */}
          <div className="border-t border-[#F3F4F6] pt-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-3 text-[#4B5563]">
                <span className="font-semibold text-[#111827]">
                  {state.isDemoMode ? 'Demo Baseline' : 'Personal Live Baseline'}:{' '}
                  {formatCalibrationLabel(baseline?.status)}
                </span>
                <span aria-hidden="true" className="text-[#D1D5DB]">·</span>
                <span className="font-mono tabular-nums">
                  {baseline?.sampleCount ?? 0} samples collected
                </span>
              </div>
              <button
                type="button"
                onClick={resetBaseline}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4B5563] hover:text-[#111827] cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                Reset Baseline
              </button>
            </div>

            <div className="h-2 w-full overflow-hidden rounded-full bg-[#E5E7EB]">
              <div
                className="h-full bg-[#0F766E] transition-all duration-300"
                style={{ width: `${Math.round(warmupProgress.overallProgress * 100)}%` }}
              />
            </div>

            <p className="text-xs text-[#6B7280]">
              BlinkFlow compares your signals strictly against your own adaptive baseline and never makes medical diagnoses or infers availability from typing silence.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
