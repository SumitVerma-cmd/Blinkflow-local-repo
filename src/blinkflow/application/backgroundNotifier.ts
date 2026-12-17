import {
  BreakRecommendation,
  BreakUrgency,
  DesktopNotificationPermission,
  SessionStatus,
} from '../models';

export const DEFAULT_DOCUMENT_TITLE =
  'BlinkFlow — Adaptive Screen-Wellness Assistant';

export interface NotificationLike {
  onclick: (() => void) | null;
  close: () => void;
}

export interface NotifierEnvironment {
  getDocumentTitle?: () => string;
  setDocumentTitle?: (title: string) => void;
  getPermission?: () => DesktopNotificationPermission;
  requestPermission?: () => Promise<DesktopNotificationPermission>;
  createNotification?: (title: string, body: string) => NotificationLike | null;
  focusWindow?: () => void;
}

/**
 * Synchronizes browser tab title alerts and in-browser break notification
 * signals strictly within the browser environment.
 */
export class BackgroundNotifier {
  private readonly env: NotifierEnvironment;
  private lastNotifiedKey: string | null = null;
  private activeBreakNotification: any | null = null;

  constructor(env: NotifierEnvironment = {}) {
    this.env = env;
  }

  getPermissionStatus(): DesktopNotificationPermission {
    if (this.env.getPermission) {
      return this.env.getPermission();
    }
    if (typeof Notification === 'undefined') {
      return 'unsupported';
    }
    const perm = Notification.permission;
    if (perm === 'granted' || perm === 'denied' || perm === 'default') {
      return perm;
    }
    return 'default';
  }

  async requestPermission(): Promise<DesktopNotificationPermission> {
    if (this.env.requestPermission) {
      return this.env.requestPermission();
    }
    if (typeof Notification === 'undefined') {
      return 'unsupported';
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm === 'granted' || perm === 'denied' || perm === 'default') {
        return perm;
      }
      return 'default';
    } catch {
      return this.getPermissionStatus();
    }
  }

  syncDocumentTitle(params: {
    sessionStatus: SessionStatus;
    isDemoMode: boolean;
    breakRecommendation: BreakRecommendation | null;
  }): void {
    const setTitle =
      this.env.setDocumentTitle ??
      ((next: string) => {
        if (typeof document !== 'undefined') {
          document.title = next;
        }
      });

    const { sessionStatus, isDemoMode, breakRecommendation } = params;
    if (
      sessionStatus === SessionStatus.IDLE ||
      sessionStatus === SessionStatus.COMPLETED ||
      sessionStatus === SessionStatus.STOPPING
    ) {
      setTitle(DEFAULT_DOCUMENT_TITLE);
      return;
    }

    if (sessionStatus === SessionStatus.PAUSED) {
      setTitle('BlinkFlow · Paused');
      return;
    }

    if (breakRecommendation) {
      if (breakRecommendation.urgency === BreakUrgency.IN_BREAK) {
        const secs = Math.max(1, Math.ceil(breakRecommendation.cooldownRemainingSec));
        setTitle(`(Break ${secs}s) BlinkFlow`);
        return;
      }
      if (
        breakRecommendation.shouldNotify ||
        breakRecommendation.urgency === BreakUrgency.RECOMMENDED ||
        breakRecommendation.urgency === BreakUrgency.ADVISORY
      ) {
        setTitle('(Break Ready) BlinkFlow');
        return;
      }
    }

    setTitle(isDemoMode ? 'BlinkFlow · Demo Active' : 'BlinkFlow · Monitoring');
  }

  maybeNotifyBreak(params: {
    recommendation: BreakRecommendation | null;
    isTabHidden: boolean;
    enabled?: boolean;
    eventKey?: string;
  }): boolean {
    const { recommendation, isTabHidden, enabled = true, eventKey } = params;
    if (!recommendation || !recommendation.shouldNotify) {
      this.lastNotifiedKey = null;
      return false;
    }

    if (!isTabHidden || !enabled) {
      return false;
    }

    if (this.getPermissionStatus() !== 'granted') {
      return false;
    }

    const dedupeKey =
      eventKey ?? `${recommendation.reasonCode ?? 'break'}:${recommendation.urgency}`;
    if (this.lastNotifiedKey === dedupeKey) {
      return false;
    }
    this.lastNotifiedKey = dedupeKey;

    const title =
      recommendation.urgency === BreakUrgency.RECOMMENDED
        ? 'BlinkFlow · Wellness Break Recommended'
        : 'BlinkFlow · Gentle Eye Rest Advisory';
    const body =
      recommendation.message ??
      'Consider looking away for 20 seconds to rest your eyes.';

    try {
      const notif = this.spawnNotification(title, body);
      if (notif) {
        if (this.activeBreakNotification) {
          try {
            this.activeBreakNotification.close();
          } catch {
            // ignore
          }
        }
        this.activeBreakNotification = notif;
        (notif as any).onclick = () => {
          if (this.env.focusWindow) {
            this.env.focusWindow();
          } else if (typeof window !== 'undefined') {
            window.focus();
          }
          try {
            notif.close();
          } catch {
            // ignore
          }
        };
        return true;
      }
    } catch {
      // Ignore
    }
    return false;
  }

  clearNotificationState(): void {
    this.lastNotifiedKey = null;
    if (this.activeBreakNotification) {
      try {
        this.activeBreakNotification.close();
      } catch {
        // ignore
      }
      this.activeBreakNotification = null;
    }
    if (this.env.setDocumentTitle) {
      this.env.setDocumentTitle(DEFAULT_DOCUMENT_TITLE);
    } else if (typeof document !== 'undefined') {
      document.title = DEFAULT_DOCUMENT_TITLE;
    }
  }

  private spawnNotification(
    title: string,
    body: string
  ): Notification | NotificationLike | null {
    if (this.env.createNotification) {
      return this.env.createNotification(title, body);
    }
    if (typeof Notification === 'undefined') {
      return null;
    }
    return new Notification(title, {
      body,
      tag: 'blinkflow-break-reminder',
      requireInteraction: false,
    });
  }
}
