import { useState } from 'react';
import { useBlinkFlowController } from './blinkflow/application/useBlinkFlowController';
import { SessionStatus } from './blinkflow/models';
import { LiveMonitorView } from './components/LiveMonitorView';
import { SettingsPrivacyView } from './components/SettingsPrivacyView';
import { DashboardTab, TopNav } from './components/TopNav';
import { TrendsHistoryView } from './components/TrendsHistoryView';

export function App() {
  const [activeTab, setActiveTab] = useState<DashboardTab>('live');
  const controller = useBlinkFlowController();
  const isMonitoring =
    controller.state.sessionStatus === SessionStatus.RUNNING ||
    controller.state.sessionStatus === SessionStatus.DEGRADED;

  return (
    <div className="min-h-screen flex flex-col bg-[#F6F8FA] text-[#111827]">
      {/* Persistent offscreen video host so internal tab switches or background fallback never drop stream frames */}
      <video
        ref={controller.backgroundVideoRef}
        muted
        playsInline
        aria-hidden="true"
        className="fixed -left-[9999px] top-0 h-px w-px opacity-0 pointer-events-none"
      />

      <TopNav
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        sessionStatus={controller.state.sessionStatus}
        onStart={() => void controller.startMonitoring()}
        onPause={controller.pauseMonitoring}
        onResume={() => void controller.resumeMonitoring()}
        onStop={() => void controller.stopMonitoring()}
      />

      <main className="mx-auto w-full max-w-[1440px] flex-1 px-6 py-8">
        {isMonitoring && activeTab !== 'live' && (
          <div
            role="status"
            aria-label="Background monitoring active"
            className="mb-6 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#0F766E]/25 bg-white px-5 py-3 text-xs text-[#374151]"
          >
            <span>
              <strong className="font-semibold text-[#0F766E]">
                Background monitoring active:
              </strong>{' '}
              30 FPS vision capture, blink detection, posture tracking, and break alerts remain running while you view other tabs.
            </span>
            <button
              type="button"
              onClick={() => setActiveTab('live')}
              className="font-semibold text-[#0F766E] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
            >
              Return to Live Monitor
            </button>
          </div>
        )}

        {activeTab === 'live' && <LiveMonitorView controller={controller} />}
        {activeTab === 'trends' && <TrendsHistoryView controller={controller} />}
        {activeTab === 'settings' && <SettingsPrivacyView controller={controller} />}
      </main>

      <footer className="border-t border-[#E5E7EB] bg-white">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-4 px-6 py-4 text-xs text-[#6B7280]">
          <span>BlinkFlow · Local-first adaptive screen-wellness assistant</span>
          <span>Non-diagnostic wellness telemetry · Frames remain in memory only</span>
        </div>
      </footer>
    </div>
  );
}

export default App;
