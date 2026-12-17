import {
  ConfidenceConfig,
  defaultNotificationPreferences,
  NotificationConfig,
} from '../config';
import {
  BehaviouralAnalysis,
  BehaviouralState,
  BreakAction,
  BreakDecisionDetail,
  BreakRecommendation,
  BreakUrgency,
  SchedulerDecisionState,
  SensorStatus,
  TypingActivity,
  utcNowIso,
} from '../models';
import { NotificationPreferences } from '../models';

export class BreakScheduler {
  private preferences: NotificationPreferences;
  private lastEvalMs: number | null = null;
  private deviationDurationSec = 0;
  private deferralStartedMs: number | null = null;
  private snoozedUntilMs: number | null = null;
  private cooldownUntilMs: number | null = null;
  private inBreakUntilMs: number | null = null;
  private promptTimestampsMs: number[] = [];

  private pendingSinceMs: number | null = null;
  private lastRecommendedBreakSec: number;
  private lastBreakScreenSec = 0;
  private last202020ScreenSec = 0;
  private lastObservedScreenSec = 0;

  private lastDecision: BreakDecisionDetail;

  constructor(
    private readonly notificationConfig: NotificationConfig,
    private readonly confidenceConfig: ConfidenceConfig,
    preferences?: NotificationPreferences
  ) {
    this.preferences = preferences ?? defaultNotificationPreferences();
    this.lastRecommendedBreakSec = notificationConfig.advisoryBreakSec;
    this.lastDecision = {
      decisionState: SchedulerDecisionState.OBSERVE,
      explanation: 'Scheduler initialized; observing session activity.',
      recommendation: {
        timestamp: utcNowIso(),
        urgency: BreakUrgency.NONE,
        shouldNotify: false,
        recommendedBreakSec: null,
        reasonCode: null,
        message: null,
        cooldownRemainingSec: 0,
        actionState: BreakAction.PENDING,
        confidence: 0,
      },
      isManual: false,
    };
  }

  updatePreferences(preferences: NotificationPreferences): void {
    this.preferences = { ...preferences };
  }

  getPreferences(): NotificationPreferences {
    return { ...this.preferences };
  }

  evaluateDetailed(
    analysis: BehaviouralAnalysis,
    nowMs: number = Date.parse(analysis.timestamp) || Date.now(),
    typingActivity: TypingActivity | null = null,
    sessionActiveSec: number | null = null
  ): BreakDecisionDetail {
    const dtSec = this.lastEvalMs !== null ? Math.max(0, (nowMs - this.lastEvalMs) / 1000) : 0;
    this.lastEvalMs = nowMs;
    const nowIso = new Date(nowMs).toISOString();

    const effectiveScreenSec = Math.max(
      analysis.continuousScreenSec,
      sessionActiveSec !== null ? sessionActiveSec : 0
    );
    if (effectiveScreenSec < this.lastObservedScreenSec) {
      this.lastBreakScreenSec = 0;
      this.last202020ScreenSec = 0;
    }
    this.lastObservedScreenSec = effectiveScreenSec;

    this.prunePromptHistory(nowMs);

    // 1. Active break completion check
    if (this.inBreakUntilMs !== null) {
      if (nowMs < this.inBreakUntilMs) {
        const remaining = (this.inBreakUntilMs - nowMs) / 1000;
        return this.storeDecision(
          SchedulerDecisionState.COOLDOWN,
          `Break is currently in progress (${Math.ceil(remaining)}s remaining before monitoring resumes).`,
          {
            timestamp: nowIso,
            urgency: BreakUrgency.IN_BREAK,
            shouldNotify: false,
            recommendedBreakSec: this.lastRecommendedBreakSec,
            reasonCode: 'in_break',
            message: 'Take your time with your current break.',
            cooldownRemainingSec: remaining,
            actionState: BreakAction.ACCEPTED,
            confidence: analysis.confidence,
          }
        );
      }
      const finishedAtMs = this.inBreakUntilMs;
      this.inBreakUntilMs = null;
      this.cooldownUntilMs = finishedAtMs + this.notificationConfig.cooldownSec * 1000;
    }

    // 2. Active snooze window
    if (this.snoozedUntilMs !== null && nowMs < this.snoozedUntilMs) {
      const remaining = (this.snoozedUntilMs - nowMs) / 1000;
      return this.storeDecision(
        SchedulerDecisionState.COOLDOWN,
        `Break reminder was snoozed (${Math.ceil(remaining)}s remaining in snooze window).`,
        {
          timestamp: nowIso,
          urgency: BreakUrgency.SNOOZED,
          shouldNotify: false,
          recommendedBreakSec: null,
          reasonCode: 'snoozed',
          message: 'Break reminder snoozed per your preference.',
          cooldownRemainingSec: remaining,
          actionState: BreakAction.SNOOZED,
          confidence: analysis.confidence,
        }
      );
    }
    this.snoozedUntilMs = null;

    // 3. Post-dismissal / post-break cooldown
    if (this.cooldownUntilMs !== null && nowMs < this.cooldownUntilMs) {
      const remaining = (this.cooldownUntilMs - nowMs) / 1000;
      return this.storeDecision(
        SchedulerDecisionState.COOLDOWN,
        `Notification cooldown active (${Math.ceil(remaining)}s remaining) to prevent repeated interruptions.`,
        {
          timestamp: nowIso,
          urgency: BreakUrgency.NONE,
          shouldNotify: false,
          recommendedBreakSec: null,
          reasonCode: 'cooldown_active',
          message: 'Break notifications are in cooldown.',
          cooldownRemainingSec: remaining,
          actionState: BreakAction.PENDING,
          confidence: analysis.confidence,
        }
      );
    }
    this.cooldownUntilMs = null;

    // 4. Hourly prompt cap
    if (
      this.pendingSinceMs === null &&
      this.promptTimestampsMs.length >= this.notificationConfig.maxBreakPromptsPerHour
    ) {
      const oldest = this.promptTimestampsMs[0];
      const remaining = Math.max(0, (oldest + 3600 * 1000 - nowMs) / 1000);
      return this.storeDecision(
        SchedulerDecisionState.COOLDOWN,
        `Hourly notification cap (${this.notificationConfig.maxBreakPromptsPerHour}/hr) reached; waiting ${Math.ceil(remaining)}s.`,
        {
          timestamp: nowIso,
          urgency: BreakUrgency.NONE,
          shouldNotify: false,
          recommendedBreakSec: null,
          reasonCode: 'hourly_prompt_cap',
          message: 'Paused break notifications to avoid alert fatigue.',
          cooldownRemainingSec: remaining,
          actionState: BreakAction.PENDING,
          confidence: analysis.confidence,
        }
      );
    }

    // 5. Expire stale unanswered prompt
    if (this.pendingSinceMs !== null) {
      const pendingAgeSec = (nowMs - this.pendingSinceMs) / 1000;
      if (pendingAgeSec >= this.preferences.promptExpirySec) {
        this.pendingSinceMs = null;
        this.cooldownUntilMs = nowMs + this.notificationConfig.cooldownSec * 1000;
        return this.storeDecision(
          SchedulerDecisionState.COOLDOWN,
          'Previous break suggestion expired without interaction; entering cooldown.',
          {
            timestamp: nowIso,
            urgency: BreakUrgency.NONE,
            shouldNotify: false,
            recommendedBreakSec: null,
            reasonCode: 'prompt_expired',
            message: 'Previous break reminder expired.',
            cooldownRemainingSec: this.notificationConfig.cooldownSec,
            actionState: BreakAction.EXPIRED,
            confidence: analysis.confidence,
          }
        );
      }
    }

    // 6. Optional 20-20-20 timer check
    const twentyDue =
      this.preferences.enable202020Reminders &&
      effectiveScreenSec - this.last202020ScreenSec >=
        this.preferences.twentyTwentyTwentyIntervalSec;

    // 7. Data sufficiency check
    const hasSufficientData =
      analysis.state !== BehaviouralState.INSUFFICIENT_DATA &&
      analysis.confidence >= this.confidenceConfig.minAnalysisConfidence;

    if (!hasSufficientData) {
      this.deviationDurationSec = 0;
      this.deferralStartedMs = null;
      if (twentyDue && this.preferences.allowFallbackTimerReminders) {
        return this.emitOrDefer({
          nowMs,
          urgency: BreakUrgency.ADVISORY,
          breakSec: this.preferences.twentyTwentyTwentyBreakSec,
          reasonCode: 'twenty_twenty_twenty_reminder',
          message:
            '20-20-20 reminder: consider looking about 20 feet away for 20 seconds.',
          rationale:
            'Optional 20-20-20 timer interval elapsed while sensor confidence was limited.',
          confidence: Math.max(analysis.confidence, 0.5),
          typingActivity,
          screenSec: effectiveScreenSec,
          is202020: true,
        });
      }

      return this.storeDecision(
        SchedulerDecisionState.INSUFFICIENT_DATA,
        `Insufficient reliable behavioural data (state=${analysis.state}, confidence=${analysis.confidence.toFixed(2)}).`,
        {
          timestamp: nowIso,
          urgency: BreakUrgency.NONE,
          shouldNotify: false,
          recommendedBreakSec: null,
          reasonCode: 'insufficient_data',
          message: 'Calibrating personal baseline before evaluating adaptive breaks.',
          cooldownRemainingSec: 0,
          actionState: BreakAction.PENDING,
          confidence: analysis.confidence,
        }
      );
    }

    // 8. Sustained behavioural deviation duration
    const score = analysis.focusLoadScore ?? 0;
    const isDeviating =
      analysis.state === BehaviouralState.ELEVATED_FOCUS_LOAD ||
      analysis.state === BehaviouralState.LOW_BLINK_TREND ||
      analysis.state === BehaviouralState.POSTURE_DRIFT ||
      analysis.state === BehaviouralState.PROLONGED_SESSION ||
      score >= this.preferences.advisoryFocusThreshold;

    if (isDeviating) {
      this.deviationDurationSec += dtSec;
    } else {
      this.deviationDurationSec = Math.max(0, this.deviationDurationSec - dtSec);
    }

    // 9. Evaluate trigger conditions
    const sessionDue =
      effectiveScreenSec - this.lastBreakScreenSec >= this.notificationConfig.breakIntervalSec;
    const sustainedReady =
      this.deviationDurationSec >= this.preferences.sustainedDeviationSec;
    const strongDeviation =
      sustainedReady &&
      (score >= this.preferences.elevatedFocusThreshold ||
        analysis.state === BehaviouralState.ELEVATED_FOCUS_LOAD ||
        analysis.state === BehaviouralState.LOW_BLINK_TREND ||
        analysis.state === BehaviouralState.POSTURE_DRIFT);
    const mildDeviation =
      sustainedReady && score >= this.preferences.advisoryFocusThreshold;

    if (sessionDue) {
      return this.emitOrDefer({
        nowMs,
        urgency: BreakUrgency.RECOMMENDED,
        breakSec: this.notificationConfig.recommendedBreakSec,
        reasonCode: 'prolonged_screen_session',
        message: `You have been on-screen continuously for ${Math.round(effectiveScreenSec / 60)} minutes. A short break may help refresh focus and posture.`,
        rationale: `Continuous screen time (${Math.round(effectiveScreenSec)}s) reached configured break interval.`,
        confidence: analysis.confidence,
        typingActivity,
        screenSec: effectiveScreenSec,
      });
    }

    if (strongDeviation) {
      const signalsText =
        analysis.contributingSignals.length > 0
          ? analysis.contributingSignals.map((s) => s.replaceAll('_', ' ')).join(', ')
          : analysis.state.replaceAll('_', ' ');
      return this.emitOrDefer({
        nowMs,
        urgency: BreakUrgency.RECOMMENDED,
        breakSec: this.notificationConfig.recommendedBreakSec,
        reasonCode: `sustained_${analysis.state}`,
        message: `Sustained shifts in screen-use patterns were observed (${signalsText}). Consider taking a brief wellness break.`,
        rationale: `Sustained behavioural shift (${analysis.state}, score=${score.toFixed(2)}) persisted for ${this.deviationDurationSec.toFixed(1)}s.`,
        confidence: analysis.confidence,
        typingActivity,
        screenSec: effectiveScreenSec,
      });
    }

    if (twentyDue) {
      return this.emitOrDefer({
        nowMs,
        urgency: BreakUrgency.ADVISORY,
        breakSec: this.preferences.twentyTwentyTwentyBreakSec,
        reasonCode: 'twenty_twenty_twenty_reminder',
        message:
          '20-20-20 reminder: consider looking about 20 feet away for 20 seconds.',
        rationale: 'User-enabled 20-20-20 interval elapsed.',
        confidence: analysis.confidence,
        typingActivity,
        screenSec: effectiveScreenSec,
        is202020: true,
      });
    }

    if (mildDeviation) {
      return this.emitOrDefer({
        nowMs,
        urgency: BreakUrgency.ADVISORY,
        breakSec: this.notificationConfig.advisoryBreakSec,
        reasonCode: 'mild_behavioural_shift',
        message:
          'A mild shift from your usual screen-use pattern was observed. A brief 20-second pause may feel helpful.',
        rationale: `Mild behavioural change (score=${score.toFixed(2)}) sustained for ${this.deviationDurationSec.toFixed(1)}s.`,
        confidence: analysis.confidence,
        typingActivity,
        screenSec: effectiveScreenSec,
      });
    }

    // 10. Default OBSERVE
    this.deferralStartedMs = null;
    this.pendingSinceMs = null;
    return this.storeDecision(
      SchedulerDecisionState.OBSERVE,
      `Observing screen use (state=${analysis.state}, score=${score.toFixed(2)}, confidence=${analysis.confidence.toFixed(2)}); no break threshold reached.`,
      {
        timestamp: nowIso,
        urgency: BreakUrgency.NONE,
        shouldNotify: false,
        recommendedBreakSec: null,
        reasonCode: 'observing',
        message: 'Screen-use patterns remain near baseline; continuing quiet observation.',
        cooldownRemainingSec: 0,
        actionState: BreakAction.PENDING,
        confidence: analysis.confidence,
      }
    );
  }

  suggestManualBreak(recommendedBreakSec?: number): BreakRecommendation {
    const nowMs = Date.now();
    const durationSec = recommendedBreakSec ?? this.notificationConfig.advisoryBreakSec;
    this.lastRecommendedBreakSec = durationSec;
    this.pendingSinceMs = nowMs;
    const rec: BreakRecommendation = {
      timestamp: new Date(nowMs).toISOString(),
      urgency: BreakUrgency.ADVISORY,
      shouldNotify: true,
      recommendedBreakSec: durationSec,
      reasonCode: 'manual_break_suggestion',
      message: `Manual break suggested: consider stepping back or looking away from the screen for ${durationSec} seconds.`,
      cooldownRemainingSec: 0,
      actionState: BreakAction.PENDING,
      confidence: 1.0,
    };
    this.lastDecision = {
      decisionState: SchedulerDecisionState.SUGGEST_BREAK,
      explanation: `Manual break suggestion requested (${durationSec}s).`,
      recommendation: rec,
      isManual: true,
    };
    return rec;
  }

  recordAction(action: BreakAction, nowMs: number = Date.now()): BreakRecommendation {
    const nowIso = new Date(nowMs).toISOString();
    this.deferralStartedMs = null;
    this.pendingSinceMs = null;

    if (action === BreakAction.ACCEPTED) {
      const breakSec = this.lastRecommendedBreakSec;
      this.inBreakUntilMs = nowMs + breakSec * 1000;
      this.snoozedUntilMs = null;
      this.cooldownUntilMs = null;
      this.deviationDurationSec = 0;
      this.lastBreakScreenSec = this.lastObservedScreenSec;
      this.last202020ScreenSec = this.lastObservedScreenSec;
      return this.storeDecision(
        SchedulerDecisionState.COOLDOWN,
        `User accepted break (${breakSec}s).`,
        {
          timestamp: nowIso,
          urgency: BreakUrgency.IN_BREAK,
          shouldNotify: false,
          recommendedBreakSec: breakSec,
          reasonCode: 'break_accepted',
          message: 'Break started; enjoy your rest.',
          cooldownRemainingSec: breakSec,
          actionState: BreakAction.ACCEPTED,
          confidence: 1.0,
        }
      ).recommendation;
    }

    if (action === BreakAction.SNOOZED) {
      const snoozeSec = this.notificationConfig.snoozeDurationSec;
      this.snoozedUntilMs = nowMs + snoozeSec * 1000;
      this.inBreakUntilMs = null;
      this.cooldownUntilMs = null;
      return this.storeDecision(
        SchedulerDecisionState.COOLDOWN,
        `Break reminder snoozed for ${snoozeSec}s.`,
        {
          timestamp: nowIso,
          urgency: BreakUrgency.SNOOZED,
          shouldNotify: false,
          recommendedBreakSec: null,
          reasonCode: 'break_snoozed',
          message: 'Break reminder snoozed.',
          cooldownRemainingSec: snoozeSec,
          actionState: BreakAction.SNOOZED,
          confidence: 1.0,
        }
      ).recommendation;
    }

    if (
      action === BreakAction.DISMISSED ||
      action === BreakAction.COMPLETED ||
      action === BreakAction.EXPIRED
    ) {
      const cooldownSec = this.notificationConfig.cooldownSec;
      this.inBreakUntilMs = null;
      this.snoozedUntilMs = null;
      this.cooldownUntilMs = nowMs + cooldownSec * 1000;
      this.deviationDurationSec = 0;
      this.lastBreakScreenSec = this.lastObservedScreenSec;
      this.last202020ScreenSec = this.lastObservedScreenSec;
      return this.storeDecision(
        SchedulerDecisionState.COOLDOWN,
        `Break ${action}; cooldown active for ${cooldownSec}s.`,
        {
          timestamp: nowIso,
          urgency: BreakUrgency.NONE,
          shouldNotify: false,
          recommendedBreakSec: null,
          reasonCode: `break_${action}`,
          message: `Break ${action}; resuming quiet observation.`,
          cooldownRemainingSec: cooldownSec,
          actionState: action,
          confidence: 1.0,
        }
      ).recommendation;
    }

    return this.lastDecision.recommendation;
  }

  getLastDecision(): BreakDecisionDetail {
    return this.lastDecision;
  }

  reset(): void {
    this.lastEvalMs = null;
    this.deviationDurationSec = 0;
    this.deferralStartedMs = null;
    this.snoozedUntilMs = null;
    this.cooldownUntilMs = null;
    this.inBreakUntilMs = null;
    this.promptTimestampsMs = [];
    this.pendingSinceMs = null;
    this.lastRecommendedBreakSec = this.notificationConfig.advisoryBreakSec;
    this.lastBreakScreenSec = 0;
    this.last202020ScreenSec = 0;
    this.lastObservedScreenSec = 0;
    this.lastDecision = {
      decisionState: SchedulerDecisionState.OBSERVE,
      explanation: 'Scheduler reset; observing session activity.',
      recommendation: {
        timestamp: utcNowIso(),
        urgency: BreakUrgency.NONE,
        shouldNotify: false,
        recommendedBreakSec: null,
        reasonCode: null,
        message: null,
        cooldownRemainingSec: 0,
        actionState: BreakAction.PENDING,
        confidence: 0,
      },
      isManual: false,
    };
  }

  private emitOrDefer(params: {
    nowMs: number;
    urgency: BreakUrgency;
    breakSec: number;
    reasonCode: string;
    message: string;
    rationale: string;
    confidence: number;
    typingActivity: TypingActivity | null;
    screenSec: number;
    is202020?: boolean;
  }): BreakDecisionDetail {
    const nowIso = new Date(params.nowMs).toISOString();

    if (!this.preferences.notificationsEnabled) {
      this.pendingSinceMs = null;
      return this.storeDecision(
        SchedulerDecisionState.DEFER_NOTIFICATION,
        `${params.rationale} Notification delivery is disabled by user preferences.`,
        {
          timestamp: nowIso,
          urgency: params.urgency,
          shouldNotify: false,
          recommendedBreakSec: params.breakSec,
          reasonCode: `${params.reasonCode}_muted`,
          message: params.message,
          cooldownRemainingSec: 0,
          actionState: BreakAction.PENDING,
          confidence: params.confidence,
        }
      );
    }

    if (
      this.preferences.deferDuringActiveTyping &&
      this.isActivelyTypingBurst(params.typingActivity)
    ) {
      if (this.deferralStartedMs === null) {
        this.deferralStartedMs = params.nowMs;
      }
      const deferredForSec = (params.nowMs - this.deferralStartedMs) / 1000;
      if (deferredForSec < this.preferences.maxDeferralSec) {
        return this.storeDecision(
          SchedulerDecisionState.DEFER_NOTIFICATION,
          `${params.rationale} Deferring notification during active typing burst (${Math.round(deferredForSec)}s / ${Math.round(this.preferences.maxDeferralSec)}s max).`,
          {
            timestamp: nowIso,
            urgency: params.urgency,
            shouldNotify: false,
            recommendedBreakSec: params.breakSec,
            reasonCode: 'deferred_active_typing',
            message: 'A gentle break suggestion is queued and deferred while active typing is underway.',
            cooldownRemainingSec: 0,
            actionState: BreakAction.PENDING,
            confidence: params.confidence,
          }
        );
      }
    }

    let resolvedUrgency = params.urgency;
    if (
      params.confidence < 0.55 &&
      !params.is202020 &&
      params.reasonCode !== 'prolonged_screen_session'
    ) {
      resolvedUrgency = BreakUrgency.ADVISORY;
    }

    this.deferralStartedMs = null;
    this.lastRecommendedBreakSec = params.breakSec;
    if (this.pendingSinceMs === null) {
      this.pendingSinceMs = params.nowMs;
      this.promptTimestampsMs.push(params.nowMs);
    }
    if (params.is202020) {
      this.last202020ScreenSec = params.screenSec;
    }

    return this.storeDecision(SchedulerDecisionState.SUGGEST_BREAK, params.rationale, {
      timestamp: nowIso,
      urgency: resolvedUrgency,
      shouldNotify: true,
      recommendedBreakSec: params.breakSec,
      reasonCode: params.reasonCode,
      message: params.message,
      cooldownRemainingSec: 0,
      actionState: BreakAction.PENDING,
      confidence: params.confidence,
    });
  }

  private isActivelyTypingBurst(typingActivity: TypingActivity | null): boolean {
    if (
      !typingActivity ||
      !typingActivity.consentGranted ||
      typingActivity.status !== SensorStatus.ACTIVE
    ) {
      return false;
    }
    if (
      typingActivity.keyEventsCount === null ||
      typingActivity.keyEventsCount <= 0 ||
      typingActivity.pauseDurationSec === null
    ) {
      return false;
    }
    return typingActivity.pauseDurationSec < this.preferences.activeTypingPauseThresholdSec;
  }

  private prunePromptHistory(nowMs: number): void {
    const cutoff = nowMs - 3600 * 1000;
    while (this.promptTimestampsMs.length > 0 && this.promptTimestampsMs[0] <= cutoff) {
      this.promptTimestampsMs.shift();
    }
  }

  private storeDecision(
    decisionState: SchedulerDecisionState,
    explanation: string,
    recommendation: BreakRecommendation
  ): BreakDecisionDetail {
    const detail: BreakDecisionDetail = {
      decisionState,
      explanation,
      recommendation,
      isManual: false,
    };
    this.lastDecision = detail;
    return detail;
  }
}
