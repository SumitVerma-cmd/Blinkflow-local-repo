import { SessionStatus } from '../blinkflow/models';

export type DashboardTab = 'live' | 'trends' | 'settings';

interface TopNavProps {
  activeTab: DashboardTab;
  onSelectTab: (tab: DashboardTab) => void;
  sessionStatus: SessionStatus;
  onStart: () => void;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
}

export function TopNav({
  activeTab,
  onSelectTab,
  sessionStatus,
  onStart,
  onPause,
  onResume,
  onStop,
}: TopNavProps) {
  const isRunning =
    sessionStatus === SessionStatus.RUNNING ||
    sessionStatus === SessionStatus.DEGRADED;
  const isPaused = sessionStatus === SessionStatus.PAUSED;

  const handlePrimaryAction = () => {
    if (isRunning) {
      onPause();
    } else if (isPaused) {
      onResume();
    } else {
      onStart();
    }
  };

  const primaryLabel = isRunning
    ? 'Pause Monitoring'
    : isPaused
      ? 'Resume Monitoring'
      : 'Start Monitoring';

  return (
    <header className="border-b border-[#E5E7EB] bg-white">
      <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-8 px-6 py-4">
        <button
          type="button"
          onClick={() => onSelectTab('live')}
          className="font-display text-lg font-bold tracking-tight text-[#111827] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0F766E]"
        >
          BlinkFlow
        </button>

        <nav
          aria-label="Primary navigation"
          className="flex items-center gap-6 text-sm font-medium"
        >
          <button
            type="button"
            onClick={() => onSelectTab('live')}
            className={`whitespace-nowrap shrink-0 py-1 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0F766E] ${
              activeTab === 'live'
                ? 'text-[#0F766E] border-b-2 border-[#0F766E]'
                : 'text-[#4B5563] hover:text-[#111827]'
            }`}
          >
            Live Monitor
          </button>
          <button
            type="button"
            onClick={() => onSelectTab('trends')}
            className={`whitespace-nowrap shrink-0 py-1 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0F766E] ${
              activeTab === 'trends'
                ? 'text-[#0F766E] border-b-2 border-[#0F766E]'
                : 'text-[#4B5563] hover:text-[#111827]'
            }`}
          >
            Trends & History
          </button>
          <button
            type="button"
            onClick={() => onSelectTab('settings')}
            className={`whitespace-nowrap shrink-0 py-1 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0F766E] ${
              activeTab === 'settings'
                ? 'text-[#0F766E] border-b-2 border-[#0F766E]'
                : 'text-[#4B5563] hover:text-[#111827]'
            }`}
          >
            Privacy & Settings
          </button>
        </nav>

        <div className="flex items-center gap-3 shrink-0">
          {(isRunning || isPaused) && (
            <button
              type="button"
              onClick={onStop}
              className="px-4 py-2 text-sm font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0F766E]"
            >
              Stop
            </button>
          )}
          <button
            type="button"
            onClick={handlePrimaryAction}
            className={`px-4 py-2 text-sm font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0F766E] ${
              isRunning
                ? 'bg-[#1F2937] text-white hover:bg-[#111827]'
                : 'bg-[#0F766E] text-white hover:bg-[#0D655E]'
            }`}
          >
            {primaryLabel}
          </button>
        </div>
      </div>
    </header>
  );
}
