import {
  BehaviouralAnalysis,
  BreakRecommendation,
  DataOrigin,
  PersonalBaseline,
  SensorSnapshot,
  SessionSummary,
  SettingValue,
  TelemetryRecord,
} from '../models';

export interface HydratedStorageState {
  baseline: PersonalBaseline | null;
  demoBaseline?: PersonalBaseline | null;
  sessions: SessionSummary[];
  recentTelemetry: TelemetryRecord[];
  breakHistory: Array<{
    sessionId: string;
    dataOrigin?: DataOrigin;
    recommendation: BreakRecommendation;
  }>;
  settings: Record<string, SettingValue>;
}

/**
 * Persistence boundary interface consumed by ApplicationController.
 * Satisfied by HttpTelemetryStorage in the browser and InMemoryTelemetryStorage in tests.
 */
export interface TelemetryStoragePort {
  loadInitialState(): Promise<HydratedStorageState | null>;
  saveSession(summary: SessionSummary): Promise<void>;
  saveTelemetry(
    sessionId: string,
    snapshot: SensorSnapshot,
    analysis: BehaviouralAnalysis | null
  ): Promise<TelemetryRecord | null>;
  saveBaseline(baseline: PersonalBaseline): Promise<void>;
  saveBreakRecommendation(
    sessionId: string,
    recommendation: BreakRecommendation,
    dataOrigin?: DataOrigin
  ): Promise<void>;
  saveSettings(settings: Record<string, SettingValue>): Promise<void>;
  deleteAllData(): Promise<void>;
}

/**
 * Browser HTTP adapter talking to Express /api/* endpoints.
 */
export class HttpTelemetryStorage implements TelemetryStoragePort {
  async loadInitialState(): Promise<HydratedStorageState | null> {
    try {
      const res = await fetch('/api/state');
      if (!res.ok) return null;
      return (await res.json()) as HydratedStorageState;
    } catch {
      return null;
    }
  }

  async saveSession(summary: SessionSummary): Promise<void> {
    await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(summary),
    });
  }

  async saveTelemetry(
    sessionId: string,
    snapshot: SensorSnapshot,
    analysis: BehaviouralAnalysis | null
  ): Promise<TelemetryRecord | null> {
    const res = await fetch('/api/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, snapshot, analysis }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { record?: TelemetryRecord };
    return data.record ?? null;
  }

  async saveBaseline(baseline: PersonalBaseline): Promise<void> {
    await fetch('/api/baseline', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(baseline),
    });
  }

  async saveBreakRecommendation(
    sessionId: string,
    recommendation: BreakRecommendation,
    dataOrigin?: DataOrigin
  ): Promise<void> {
    await fetch('/api/breaks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, dataOrigin, recommendation }),
    });
  }

  async saveSettings(settings: Record<string, SettingValue>): Promise<void> {
    await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings),
    });
  }

  async deleteAllData(): Promise<void> {
    await fetch('/api/data', { method: 'DELETE' });
  }
}
