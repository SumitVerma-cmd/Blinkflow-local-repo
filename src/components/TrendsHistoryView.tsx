import { useState } from 'react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { BlinkFlowControllerHook } from '../blinkflow/application/useBlinkFlowController';
import { DataOrigin } from '../blinkflow/models';

interface TrendsHistoryViewProps {
  controller: BlinkFlowControllerHook;
}

type HistoryOriginFilter = 'all' | DataOrigin;

function formatTimeShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatDurationMinutes(sec: number): string {
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

function formatOriginLabel(origin?: DataOrigin): string {
  return origin === 'demo' ? 'Demo (Simulated)' : 'Live Webcam';
}

export function TrendsHistoryView({ controller }: TrendsHistoryViewProps) {
  const { telemetryHistory, sessionsHistory, breakHistory, state } = controller;
  const [originFilter, setOriginFilter] = useState<HistoryOriginFilter>('all');

  const filteredTelemetry = telemetryHistory.filter((rec) => {
    const recOrigin: DataOrigin = rec.dataOrigin ?? rec.snapshot.dataOrigin ?? 'live';
    return originFilter === 'all' || recOrigin === originFilter;
  });

  const filteredSessions = sessionsHistory.filter((sess) => {
    const sessOrigin: DataOrigin = sess.dataOrigin ?? 'live';
    return originFilter === 'all' || sessOrigin === originFilter;
  });

  const filteredBreaks = breakHistory.filter((entry) => {
    const entryOrigin: DataOrigin = entry.dataOrigin ?? 'live';
    return originFilter === 'all' || entryOrigin === originFilter;
  });

  const chartData = filteredTelemetry.map((rec) => ({
    time: formatTimeShort(rec.timestamp),
    blinkRate: rec.snapshot.eyeActivity?.blinkRatePerMin ?? null,
    earMean: rec.snapshot.eyeActivity?.earMean ?? null,
    perclosPct:
      rec.snapshot.eyeActivity?.perclos !== null &&
      rec.snapshot.eyeActivity?.perclos !== undefined
        ? Number((rec.snapshot.eyeActivity.perclos * 100).toFixed(1))
        : null,
    focusLoadPct:
      rec.analysis?.focusLoadScore !== null &&
      rec.analysis?.focusLoadScore !== undefined
        ? Number((rec.analysis.focusLoadScore * 100).toFixed(1))
        : null,
    postureDrift:
      rec.analysis?.postureDriftDeg ?? rec.snapshot.headPose?.postureDeviationDeg ?? null,
  }));

  const baselineBlink =
    originFilter === 'demo'
      ? state.isDemoMode
        ? state.baseline?.baselineBlinkRatePerMin ?? null
        : null
      : originFilter === 'live'
        ? !state.isDemoMode
          ? state.baseline?.baselineBlinkRatePerMin ?? null
          : null
        : state.baseline?.baselineBlinkRatePerMin ?? null;

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#E5E7EB] pb-4">
        <div>
          <h1 className="text-2xl font-semibold text-[#111827]">
            Wellness Trends & Session History
          </h1>
          <p className="mt-1 text-sm text-[#6B7280]">
            Aggregate numerical telemetry and break adherence. Live and Demo sessions are tagged and isolated.
          </p>
        </div>

        {/* Interactive Origin Filter Controls */}
        <div
          role="group"
          aria-label="Filter history by data origin"
          className="flex items-center gap-1 rounded-lg bg-[#E5E7EB]/60 p-1"
        >
          {(
            [
              { id: 'all', label: 'All Sessions' },
              { id: 'live', label: 'Live Only' },
              { id: 'demo', label: 'Demo Only' },
            ] as Array<{ id: HistoryOriginFilter; label: string }>
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setOriginFilter(opt.id)}
              className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                originFilter === opt.id
                  ? 'bg-white text-[#111827] shadow-xs'
                  : 'text-[#4B5563] hover:text-[#111827]'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Time-Series Charts */}
      {chartData.length === 0 ? (
        <div className="rounded-xl border border-[#E5E7EB] bg-white p-10 text-center">
          <h2 className="text-base font-semibold text-[#111827]">
            No Telemetry Intervals Recorded for Selected Filter
          </h2>
          <p className="mt-2 text-sm text-[#6B7280] max-w-md mx-auto">
            Start a monitoring session from Live Monitor (Live Webcam or Demo Mode). Aggregate metrics flush automatically every 10 seconds and on session completion.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Chart 1: Blink Rate vs Personal Baseline */}
          <div className="rounded-xl border border-[#E5E7EB] bg-white p-6">
            <div className="mb-4 flex items-baseline justify-between">
              <div>
                <h2 className="text-base font-semibold text-[#111827]">
                  Blink Frequency Over Time
                </h2>
                <p className="text-xs text-[#6B7280]">
                  Rolling blinks per minute ({originFilter === 'demo' ? 'Demo signals' : originFilter === 'live' ? 'Live signals' : 'Selected series'})
                </p>
              </div>
              {baselineBlink !== null && (
                <span className="font-mono text-xs text-[#0F766E] tabular-nums">
                  Baseline: {baselineBlink.toFixed(1)}/min
                </span>
              )}
            </div>
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#F3F4F6" />
                  <XAxis
                    dataKey="time"
                    tick={{ fontSize: 11, fill: '#6B7280' }}
                    minTickGap={24}
                  />
                  <YAxis
                    tick={{ fontSize: 11, fill: '#6B7280' }}
                    domain={[0, 'auto']}
                  />
                  <Tooltip />
                  {baselineBlink !== null && (
                    <ReferenceLine
                      y={baselineBlink}
                      stroke="#0F766E"
                      strokeDasharray="4 4"
                    />
                  )}
                  <Area
                    type="monotone"
                    dataKey="blinkRate"
                    name="Blink Rate (/min)"
                    stroke="#0F766E"
                    fill="#0F766E"
                    fillOpacity={0.12}
                    strokeWidth={2}
                    connectNulls={false}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Chart 2: Focus Load & Head Orientation Shift */}
          <div className="rounded-xl border border-[#E5E7EB] bg-white p-6">
            <div className="mb-4">
              <h2 className="text-base font-semibold text-[#111827]">
                Focus Load & Head Orientation Shift
              </h2>
              <p className="text-xs text-[#6B7280]">
                Composite behavioural shift (%) and approximate head posture drift (°)
              </p>
            </div>
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={chartData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#F3F4F6" />
                  <XAxis
                    dataKey="time"
                    tick={{ fontSize: 11, fill: '#6B7280' }}
                    minTickGap={24}
                  />
                  <YAxis tick={{ fontSize: 11, fill: '#6B7280' }} />
                  <Tooltip />
                  <Line
                    type="monotone"
                    dataKey="focusLoadPct"
                    name="Focus Load (%)"
                    stroke="#1D4ED8"
                    strokeWidth={2}
                    dot={false}
                    connectNulls={false}
                  />
                  <Line
                    type="monotone"
                    dataKey="postureDrift"
                    name="Orientation Shift (°)"
                    stroke="#D97706"
                    strokeWidth={2}
                    dot={false}
                    connectNulls={false}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>
      )}

      {/* Sessions History Table */}
      <section className="rounded-xl border border-[#E5E7EB] bg-white overflow-hidden">
        <div className="border-b border-[#E5E7EB] px-6 py-4">
          <h2 className="text-base font-semibold text-[#111827]">
            Recorded Sessions
          </h2>
        </div>
        {filteredSessions.length === 0 ? (
          <div className="px-6 py-8 text-sm text-[#6B7280]">
            No sessions recorded for this filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-[#F9FAFB] text-xs font-medium text-[#6B7280]">
                <tr>
                  <th className="px-6 py-3">Started</th>
                  <th className="px-6 py-3">Origin</th>
                  <th className="px-6 py-3">Status</th>
                  <th className="px-6 py-3">Active Time</th>
                  <th className="px-6 py-3">Mean Blink Rate</th>
                  <th className="px-6 py-3">Mean EAR</th>
                  <th className="px-6 py-3">Mean Drift</th>
                  <th className="px-6 py-3">Breaks (Accept / Total)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F3F4F6] text-[#374151]">
                {filteredSessions.map((sess) => (
                  <tr key={sess.sessionId} className="hover:bg-[#F9FAFB]">
                    <td className="px-6 py-3 font-mono text-xs tabular-nums">
                      {new Date(sess.startedAt).toLocaleString()}
                    </td>
                    <td
                      className={`px-6 py-3 text-xs font-medium ${
                        sess.dataOrigin === 'demo'
                          ? 'text-[#B45309]'
                          : 'text-[#0F766E]'
                      }`}
                    >
                      {formatOriginLabel(sess.dataOrigin)}
                    </td>
                    <td className="px-6 py-3 capitalize">{sess.status}</td>
                    <td className="px-6 py-3 font-mono tabular-nums">
                      {formatDurationMinutes(sess.activeMonitoringSec)}
                    </td>
                    <td className="px-6 py-3 font-mono tabular-nums">
                      {sess.meanBlinkRatePerMin !== null
                        ? `${sess.meanBlinkRatePerMin.toFixed(1)} / min`
                        : '—'}
                    </td>
                    <td className="px-6 py-3 font-mono tabular-nums">
                      {sess.meanEar !== null ? sess.meanEar.toFixed(3) : '—'}
                    </td>
                    <td className="px-6 py-3 font-mono tabular-nums">
                      {sess.meanPostureDeviationDeg !== null
                        ? `${sess.meanPostureDeviationDeg.toFixed(1)}°`
                        : '—'}
                    </td>
                    <td className="px-6 py-3 font-mono tabular-nums">
                      {sess.breaksAccepted} / {sess.breaksSuggested}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Recent Break Events */}
      <section className="rounded-xl border border-[#E5E7EB] bg-white overflow-hidden">
        <div className="border-b border-[#E5E7EB] px-6 py-4">
          <h2 className="text-base font-semibold text-[#111827]">
            Break Recommendation Log
          </h2>
        </div>
        {filteredBreaks.length === 0 ? (
          <div className="px-6 py-8 text-sm text-[#6B7280]">
            No break prompts or user responses logged for this filter.
          </div>
        ) : (
          <div className="divide-y divide-[#F3F4F6]">
            {filteredBreaks.slice(0, 15).map((entry, idx) => (
              <div
                key={`${entry.sessionId}-${entry.recommendation.timestamp}-${idx}`}
                className="flex flex-wrap items-center justify-between gap-4 px-6 py-3.5 text-sm"
              >
                <div className="space-y-0.5">
                  <div className="font-medium text-[#111827]">
                    {entry.recommendation.message ?? 'Break event'}
                  </div>
                  <div className="text-xs text-[#6B7280]">
                    {formatOriginLabel(entry.dataOrigin)} ·{' '}
                    {formatTimeShort(entry.recommendation.timestamp)} · Urgency:{' '}
                    {entry.recommendation.urgency} · Action:{' '}
                    {entry.recommendation.actionState}
                  </div>
                </div>
                <div className="font-mono text-xs text-[#4B5563] tabular-nums">
                  {entry.recommendation.recommendedBreakSec
                    ? `${entry.recommendation.recommendedBreakSec}s break`
                    : '—'}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
