import { RotateCcw, Shield, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { BlinkFlowControllerHook } from '../blinkflow/application/useBlinkFlowController';

interface SettingsPrivacyViewProps {
  controller: BlinkFlowControllerHook;
}

export function SettingsPrivacyView({ controller }: SettingsPrivacyViewProps) {
  const {
    state,
    preferences,
    backgroundStatus,
    setTypingConsent,
    updatePreferences,
    resetBaseline,
    clearAllData,
    setDesktopNotificationsEnabled,
    requestDesktopNotificationPermission,
  } = controller;

  const [confirmClear, setConfirmClear] = useState(false);

  const togglePref = (
    key:
      | 'notificationsEnabled'
      | 'deferDuringActiveTyping'
      | 'enable202020Reminders'
      | 'allowFallbackTimerReminders'
  ) => {
    void updatePreferences({
      ...preferences,
      [key]: !preferences[key],
    });
  };

  return (
    <div className="space-y-8 max-w-4xl">
      <div className="border-b border-[#E5E7EB] pb-4">
        <h1 className="text-2xl font-semibold text-[#111827]">
          Privacy Controls & Preferences
        </h1>
        <p className="mt-1 text-sm text-[#6B7280]">
          Manage explicit sensor consent, break notification pacing, and local data retention.
        </p>
      </div>

      {/* Explicit Privacy Architecture Overview */}
      <section className="rounded-xl border border-[#E5E7EB] bg-white p-6 space-y-4">
        <div className="flex items-center gap-2.5">
          <Shield className="h-5 w-5 text-[#0F766E]" aria-hidden="true" />
          <h2 className="text-base font-semibold text-[#111827]">
            Privacy & Scientific Boundaries
          </h2>
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 text-sm text-[#4B5563]">
          <div className="space-y-1">
            <div className="font-medium text-[#111827]">Ephemeral In-Memory Vision</div>
            <p className="text-xs leading-relaxed">
              Webcam frames are analyzed transiently in browser memory only. BlinkFlow never writes images or video streams to disk or transmits biometric data externally.
            </p>
          </div>
          <div className="space-y-1">
            <div className="font-medium text-[#111827]">Key-Content-Blind Typing Monitor</div>
            <p className="text-xs leading-relaxed">
              Keyboard timing monitoring is strictly opt-in and records only anonymous inter-keystroke intervals. Typed characters, key codes, and text buffers are never inspected or stored.
            </p>
          </div>
          <div className="space-y-1">
            <div className="font-medium text-[#111827]">Non-Diagnostic Wellness Support</div>
            <p className="text-xs leading-relaxed">
              Blink rates and EAR metrics are observable wellness indicators relative to your personal baseline, never medical or dry-eye diagnoses.
            </p>
          </div>
          <div className="space-y-1">
            <div className="font-medium text-[#111827]">Neutral Inactivity Semantics</div>
            <p className="text-xs leading-relaxed">
              Head pose indicates approximate orientation only (not neck fatigue), and typing pauses never assume user availability or idleness.
            </p>
          </div>
        </div>
      </section>

      {/* Consent Controls */}
      <section className="rounded-xl border border-[#E5E7EB] bg-white p-6 space-y-4">
        <h2 className="text-base font-semibold text-[#111827]">
          Sensor Consent Controls
        </h2>
        <div className="flex items-center justify-between gap-4 py-2">
          <div>
            <div className="text-sm font-medium text-[#111827]">
              Keyboard Timing Cadence Consent
            </div>
            <div className="text-xs text-[#6B7280]">
              Enables inter-keystroke timing measurement and active-typing break deferral. Browser security limits keystroke capture to this tab; vision and break alerts stay active across background tabs.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={state.typingConsentGranted}
            onClick={() => setTypingConsent(!state.typingConsentGranted)}
            className={`px-4 py-2 text-xs font-semibold rounded-lg border transition-colors cursor-pointer shrink-0 ${
              state.typingConsentGranted
                ? 'border-[#0F766E] bg-[#0F766E] text-white'
                : 'border-[#D1D5DB] bg-white text-[#374151] hover:bg-[#F9FAFB]'
            }`}
          >
            {state.typingConsentGranted ? 'Consent Granted' : 'Grant Consent'}
          </button>
        </div>
      </section>

      {/* Break Scheduler Preferences */}
      <section className="rounded-xl border border-[#E5E7EB] bg-white p-6 space-y-5">
        <h2 className="text-base font-semibold text-[#111827]">
          Break Notification Pacing
        </h2>

        <div className="divide-y divide-[#F3F4F6]">
          <div className="flex flex-wrap items-center justify-between gap-4 py-3">
            <div>
              <div className="text-sm font-medium text-[#111827]">
                Desktop Break Alerts (Background Tabs)
              </div>
              <div className="text-xs text-[#6B7280]">
                {backgroundStatus.notificationPermission === 'granted'
                  ? 'Show native desktop notifications alongside tab title badges when breaks fire while viewing other tabs.'
                  : backgroundStatus.notificationPermission === 'denied'
                    ? 'Desktop notification permission is blocked in browser site settings. Tab title break badges remain active.'
                    : backgroundStatus.notificationPermission === 'unsupported'
                      ? 'Native desktop notifications are unavailable in this browser. Tab title break badges remain active.'
                      : 'Request browser notification permission to alert you when you are working in another tab.'}
              </div>
            </div>
            {backgroundStatus.notificationPermission === 'granted' ? (
              <input
                type="checkbox"
                aria-label="Desktop Break Alerts"
                checked={backgroundStatus.desktopNotificationsEnabled}
                onChange={() =>
                  void setDesktopNotificationsEnabled(
                    !backgroundStatus.desktopNotificationsEnabled
                  )
                }
                className="h-4 w-4 accent-[#0F766E] cursor-pointer"
              />
            ) : backgroundStatus.notificationPermission === 'default' ? (
              <button
                type="button"
                onClick={() => void requestDesktopNotificationPermission()}
                className="px-3 py-1.5 text-xs font-semibold text-[#0F766E] border border-[#0F766E]/35 rounded-lg hover:bg-[#0F766E]/5 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Allow Browser Alerts
              </button>
            ) : (
              <span className="text-xs font-medium text-[#B45309] whitespace-nowrap shrink-0">
                {backgroundStatus.notificationPermission === 'denied'
                  ? 'Blocked in browser'
                  : 'Unsupported'}
              </span>
            )}
          </div>

          <label className="flex items-center justify-between gap-4 py-3 cursor-pointer">
            <div>
              <div className="text-sm font-medium text-[#111827]">
                Enable Wellness Break Notifications
              </div>
              <div className="text-xs text-[#6B7280]">
                Display non-intrusive break prompts when sustained shifts are observed.
              </div>
            </div>
            <input
              type="checkbox"
              checked={preferences.notificationsEnabled}
              onChange={() => togglePref('notificationsEnabled')}
              className="h-4 w-4 accent-[#0F766E] cursor-pointer"
            />
          </label>

          <label className="flex items-center justify-between gap-4 py-3 cursor-pointer">
            <div>
              <div className="text-sm font-medium text-[#111827]">
                Defer Prompts During Active Typing Bursts
              </div>
              <div className="text-xs text-[#6B7280]">
                Waits for a brief natural pause before showing a break prompt (up to 2 minutes max).
              </div>
            </div>
            <input
              type="checkbox"
              checked={preferences.deferDuringActiveTyping}
              onChange={() => togglePref('deferDuringActiveTyping')}
              className="h-4 w-4 accent-[#0F766E] cursor-pointer"
            />
          </label>

          <label className="flex items-center justify-between gap-4 py-3 cursor-pointer">
            <div>
              <div className="text-sm font-medium text-[#111827]">
                20-20-20 Eye Rest Reminders
              </div>
              <div className="text-xs text-[#6B7280]">
                Suggest looking 20 feet away for 20 seconds after 20 minutes of continuous screen time.
              </div>
            </div>
            <input
              type="checkbox"
              checked={preferences.enable202020Reminders}
              onChange={() => togglePref('enable202020Reminders')}
              className="h-4 w-4 accent-[#0F766E] cursor-pointer"
            />
          </label>

          <label className="flex items-center justify-between gap-4 py-3 cursor-pointer">
            <div>
              <div className="text-sm font-medium text-[#111827]">
                Allow Timer Fallback When Sensors Are Unavailable
              </div>
              <div className="text-xs text-[#6B7280]">
                Keep 20-20-20 reminders active even if camera or baseline confidence is limited.
              </div>
            </div>
            <input
              type="checkbox"
              checked={preferences.allowFallbackTimerReminders}
              onChange={() => togglePref('allowFallbackTimerReminders')}
              className="h-4 w-4 accent-[#0F766E] cursor-pointer"
            />
          </label>
        </div>
      </section>

      {/* Data Management */}
      <section className="rounded-xl border border-[#E5E7EB] bg-white p-6 space-y-4">
        <h2 className="text-base font-semibold text-[#111827]">
          Baseline & Stored Telemetry Management
        </h2>
        <div className="flex flex-wrap items-center gap-4">
          <button
            type="button"
            onClick={() => void resetBaseline()}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] transition-colors cursor-pointer"
          >
            <RotateCcw className="h-4 w-4" aria-hidden="true" />
            Reset Personal Baseline
          </button>

          {!confirmClear ? (
            <button
              type="button"
              onClick={() => setConfirmClear(true)}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-[#B91C1C] bg-white border border-[#FECACA] rounded-lg hover:bg-[#FEF2F2] transition-colors cursor-pointer"
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
              Clear All Stored Telemetry
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  void clearAllData();
                  setConfirmClear(false);
                }}
                className="px-4 py-2 text-sm font-semibold text-white bg-[#DC2626] rounded-lg hover:bg-[#B91C1C] transition-colors cursor-pointer"
              >
                Confirm Delete All
              </button>
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                className="px-3 py-2 text-sm text-[#4B5563] hover:text-[#111827] cursor-pointer"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
