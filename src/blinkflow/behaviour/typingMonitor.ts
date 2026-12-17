import { AnalysisWindowConfig, PrivacyConfig } from '../config';
import { SensorStatus, TypingActivity } from '../models';

const DEFAULT_BURST_GAP_SEC = 2.0;
const DEFAULT_SINGLE_KEY_ACTIVE_SEC = 0.2;

interface KeyTimingEvent {
  tsMs: number;
  ikiMs: number | null;
  activeDeltaSec: number;
}

/**
 * Privacy-preserving, consent-gated keyboard cadence monitor.
 *
 * Only attaches a browser keydown listener after explicit user opt-in consent
 * AND active monitoring. Discards KeyboardEvent.key / .code / .keyCode immediately,
 * retaining strictly anonymous timestamps and inter-keystroke intervals.
 */
export class TypingMonitor {
  private consentGranted = false;
  private status: SensorStatus = SensorStatus.NO_CONSENT;
  private paused = false;
  private monitoringStartedMs: number | null = null;
  private lastEventMs: number | null = null;
  private events: KeyTimingEvent[] = [];
  private listenerAttached = false;

  constructor(
    private readonly windowConfig: AnalysisWindowConfig,
    private readonly privacyConfig: PrivacyConfig
  ) {
    // Privacy invariant: always start unconsented
    this.consentGranted = this.privacyConfig.keyboardMonitoringDefaultEnabled;
  }

  private readonly handleKeyDown = (): void => {
    // Deliberately accepts zero arguments: key identity is never read, inspected, or stored.
    this.recordEventTimestamp(Date.now());
  };

  setConsent(granted: boolean): SensorStatus {
    if (!granted) {
      this.consentGranted = false;
      this.paused = false;
      this.detachListener();
      this.clearMetrics();
      this.status = SensorStatus.NO_CONSENT;
      return this.status;
    }

    this.consentGranted = true;
    if (this.listenerAttached && this.status === SensorStatus.ACTIVE) {
      return SensorStatus.ACTIVE;
    }
    if (this.paused && this.listenerAttached) {
      this.status = SensorStatus.PAUSED;
      return SensorStatus.PAUSED;
    }
    this.status = SensorStatus.DISABLED;
    return this.status;
  }

  start(): SensorStatus {
    if (!this.hasConsent()) {
      this.status = SensorStatus.NO_CONSENT;
      return this.status;
    }
    if (this.listenerAttached && this.status === SensorStatus.ACTIVE) {
      return SensorStatus.ACTIVE;
    }
    if (this.listenerAttached && this.paused) {
      this.paused = false;
      this.status = SensorStatus.ACTIVE;
      return SensorStatus.ACTIVE;
    }

    this.clearMetrics();
    this.attachListener();
    this.paused = false;
    this.monitoringStartedMs = Date.now();
    this.status = SensorStatus.ACTIVE;
    return this.status;
  }

  pause(): SensorStatus {
    if (!this.hasConsent()) {
      this.status = SensorStatus.NO_CONSENT;
      return this.status;
    }
    this.paused = true;
    this.status = SensorStatus.PAUSED;
    return this.status;
  }

  resume(): SensorStatus {
    if (!this.hasConsent()) {
      this.status = SensorStatus.NO_CONSENT;
      return this.status;
    }
    if (this.listenerAttached && (this.status === SensorStatus.PAUSED || this.status === SensorStatus.ACTIVE)) {
      this.paused = false;
      this.status = SensorStatus.ACTIVE;
      if (this.monitoringStartedMs === null) {
        this.monitoringStartedMs = Date.now();
      }
      return this.status;
    }
    return this.start();
  }

  stop(): void {
    this.paused = false;
    this.detachListener();
    this.clearMetrics();
    this.status = this.hasConsent() ? SensorStatus.DISABLED : SensorStatus.NO_CONSENT;
  }

  getStatus(): SensorStatus {
    return this.status;
  }

  hasConsent(): boolean {
    if (this.privacyConfig.requireExplicitTypingConsent) {
      return this.consentGranted;
    }
    return this.consentGranted;
  }

  /**
   * Injects a synthetic timestamp-only keystroke for interactive simulation/testing
   * when consent is granted and monitoring is active.
   */
  recordSimulatedKeystroke(tsMs: number = Date.now()): boolean {
    return this.recordEventTimestamp(tsMs);
  }

  private recordEventTimestamp(tsMs: number): boolean {
    if (!this.hasConsent() || this.paused || this.status !== SensorStatus.ACTIVE) {
      return false;
    }
    if (this.monitoringStartedMs === null) {
      this.monitoringStartedMs = tsMs;
    }

    this.pruneExpired(tsMs);

    const singleKeyQuantum = Math.min(
      DEFAULT_SINGLE_KEY_ACTIVE_SEC,
      this.windowConfig.typingWindowSec
    );
    let ikiMs: number | null = null;
    let activeDeltaSec = singleKeyQuantum;

    if (this.lastEventMs !== null) {
      const dtSec = Math.max(0, (tsMs - this.lastEventMs) / 1000);
      if (dtSec <= DEFAULT_BURST_GAP_SEC) {
        ikiMs = dtSec * 1000;
        activeDeltaSec = dtSec;
      }
    }

    this.events.push({ tsMs, ikiMs, activeDeltaSec });
    if (this.lastEventMs === null || tsMs >= this.lastEventMs) {
      this.lastEventMs = tsMs;
    }
    return true;
  }

  getActivity(nowMs: number = Date.now()): TypingActivity {
    const nowIso = new Date(nowMs).toISOString();
    if (!this.hasConsent()) {
      this.status = SensorStatus.NO_CONSENT;
      return {
        timestamp: nowIso,
        consentGranted: false,
        status: SensorStatus.NO_CONSENT,
        windowDurationSec: null,
        keyEventsCount: null,
        activeTypingSec: null,
        meanIkiMs: null,
        ikiStdMs: null,
        typingRateKeysPerMin: null,
        pauseDurationSec: null,
        confidence: 0,
      };
    }

    if (this.status !== SensorStatus.ACTIVE) {
      return {
        timestamp: nowIso,
        consentGranted: this.consentGranted,
        status: this.status,
        windowDurationSec: null,
        keyEventsCount: null,
        activeTypingSec: null,
        meanIkiMs: null,
        ikiStdMs: null,
        typingRateKeysPerMin: null,
        pauseDurationSec: null,
        confidence: 0,
      };
    }

    this.pruneExpired(nowMs);
    const windowSec = this.windowConfig.typingWindowSec;
    const keyEventsCount = this.events.length;
    const activeTypingSec = Math.min(
      windowSec,
      this.events.reduce((acc, ev) => acc + ev.activeDeltaSec, 0)
    );
    const typingRateKeysPerMin = (keyEventsCount / windowSec) * 60;

    const ikis = this.events
      .map((ev) => ev.ikiMs)
      .filter((v): v is number => v !== null && Number.isFinite(v));

    let meanIkiMs: number | null = null;
    let ikiStdMs: number | null = null;
    if (ikis.length > 0) {
      meanIkiMs = ikis.reduce((a, b) => a + b, 0) / ikis.length;
      const variance =
        ikis.reduce((acc, v) => acc + (v - (meanIkiMs as number)) ** 2, 0) / ikis.length;
      ikiStdMs = Math.sqrt(Math.max(0, variance));
    }

    let pauseDurationSec: number | null = null;
    if (this.lastEventMs !== null) {
      pauseDurationSec = Math.max(0, (nowMs - this.lastEventMs) / 1000);
    } else if (this.monitoringStartedMs !== null) {
      pauseDurationSec = Math.max(0, (nowMs - this.monitoringStartedMs) / 1000);
    }

    let confidence = 0.3;
    if (ikis.length >= 1) {
      confidence = Math.min(1.0, 0.6 + 0.4 * Math.min(1.0, ikis.length / 20));
    } else if (keyEventsCount === 1) {
      confidence = 0.45;
    } else if (this.monitoringStartedMs !== null) {
      const elapsed = Math.max(0, (nowMs - this.monitoringStartedMs) / 1000);
      const coverage = Math.min(1.0, elapsed / windowSec);
      confidence = Math.min(0.5, 0.3 + 0.2 * coverage);
    }

    return {
      timestamp: nowIso,
      consentGranted: true,
      status: SensorStatus.ACTIVE,
      windowDurationSec: windowSec,
      keyEventsCount,
      activeTypingSec: Number(activeTypingSec.toFixed(2)),
      meanIkiMs: meanIkiMs !== null ? Number(meanIkiMs.toFixed(1)) : null,
      ikiStdMs: ikiStdMs !== null ? Number(ikiStdMs.toFixed(1)) : null,
      typingRateKeysPerMin: Number(typingRateKeysPerMin.toFixed(1)),
      pauseDurationSec: pauseDurationSec !== null ? Number(pauseDurationSec.toFixed(2)) : null,
      confidence: Number(confidence.toFixed(3)),
    };
  }

  private pruneExpired(nowMs: number): void {
    const cutoff = nowMs - this.windowConfig.typingWindowSec * 1000;
    while (this.events.length > 0 && this.events[0].tsMs < cutoff) {
      this.events.shift();
    }
  }

  private clearMetrics(): void {
    this.monitoringStartedMs = null;
    this.lastEventMs = null;
    this.events = [];
  }

  private attachListener(): void {
    if (typeof window === 'undefined' || this.listenerAttached) return;
    window.addEventListener('keydown', this.handleKeyDown, { passive: true });
    this.listenerAttached = true;
  }

  private detachListener(): void {
    if (typeof window === 'undefined' || !this.listenerAttached) return;
    window.removeEventListener('keydown', this.handleKeyDown);
    this.listenerAttached = false;
  }
}
