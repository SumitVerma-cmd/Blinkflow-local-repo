import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BehaviouralAnalysis,
  BreakRecommendation,
  DataOrigin,
  PersonalBaseline,
  SensorSnapshot,
  SensorStatus,
  SessionStatus,
  SessionSummary,
  SettingValue,
  TelemetryRecord,
} from '../blinkflow/models';

export interface BreakHistoryEntry {
  sessionId: string;
  dataOrigin?: DataOrigin;
  recommendation: BreakRecommendation;
}

export interface BlinkFlowRepository {
  saveSession(summary: SessionSummary): void;
  getSession(sessionId: string): SessionSummary | null;
  getSessionHistory(
    limit?: number,
    offset?: number,
    dataOrigin?: DataOrigin
  ): SessionSummary[];
  deleteSession(sessionId: string): boolean;
  saveTelemetrySummary(
    sessionId: string,
    snapshot: SensorSnapshot,
    analysis: BehaviouralAnalysis | null
  ): TelemetryRecord;
  getSessionTelemetry(sessionId: string, limit?: number): TelemetryRecord[];
  getRecentTelemetry(limit?: number, dataOrigin?: DataOrigin): TelemetryRecord[];
  saveBaseline(baseline: PersonalBaseline): void;
  getBaseline(baselineId?: string): PersonalBaseline | null;
  saveBreakRecommendation(
    sessionId: string,
    recommendation: BreakRecommendation,
    dataOrigin?: DataOrigin
  ): void;
  getBreakHistory(sessionId?: string, limit?: number): BreakHistoryEntry[];
  saveSetting(key: string, value: SettingValue): void;
  saveSettingIfMissing(key: string, value: SettingValue): void;
  getAllSettings(): Record<string, SettingValue>;
  deleteAllData(): void;
  close?: () => void;
}

function sanitizeSnapshotForPrivacy(snapshot: SensorSnapshot): {
  origin: DataOrigin;
  sanitized: SensorSnapshot;
} {
  // Enforce privacy boundary: strip typing metrics if consentGranted is false
  const sanitizedTyping = snapshot.typingActivity
    ? snapshot.typingActivity.consentGranted
      ? { ...snapshot.typingActivity }
      : {
          timestamp: snapshot.typingActivity.timestamp,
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
        }
    : null;

  const origin: DataOrigin = snapshot.dataOrigin ?? 'live';
  return {
    origin,
    sanitized: {
      ...snapshot,
      dataOrigin: origin,
      typingActivity: sanitizedTyping,
    },
  };
}

/**
 * Durable SQLite repository backed by Node's built-in `node:sqlite`.
 *
 * Stores strictly aggregate numerical summaries, session metadata, partitioned
 * live ('default') vs demo ('demo') personal baselines, break recommendation
 * events, and scalar user preferences.
 * Never stores webcam frames, facial landmarks, or typed characters.
 */
export class SQLiteRepository implements BlinkFlowRepository {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(
    public readonly dbPath: string = path.resolve(
      process.cwd(),
      'data',
      'blinkflow.db'
    )
  ) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.createSchema();
  }

  private createSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        data_origin TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        status TEXT NOT NULL,
        camera_enabled INTEGER NOT NULL,
        typing_consent_enabled INTEGER NOT NULL,
        total_duration_sec REAL NOT NULL,
        active_monitoring_sec REAL NOT NULL,
        mean_blink_rate_per_min REAL,
        mean_ear REAL,
        mean_posture_deviation_deg REAL,
        mean_iki_ms REAL,
        breaks_suggested INTEGER NOT NULL,
        breaks_accepted INTEGER NOT NULL,
        breaks_snoozed INTEGER NOT NULL,
        breaks_dismissed INTEGER NOT NULL,
        confidence REAL NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_started_at
        ON sessions (started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_origin
        ON sessions (data_origin, started_at DESC);

      CREATE TABLE IF NOT EXISTS telemetry_intervals (
        record_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        data_origin TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        analysis_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_telemetry_session
        ON telemetry_intervals (session_id, record_id DESC);
      CREATE INDEX IF NOT EXISTS idx_telemetry_origin
        ON telemetry_intervals (data_origin, record_id DESC);

      CREATE TABLE IF NOT EXISTS personal_baselines (
        baseline_id TEXT PRIMARY KEY,
        data_origin TEXT NOT NULL,
        baseline_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS break_recommendations (
        break_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        data_origin TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        recommendation_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_breaks_session
        ON break_recommendations (session_id, break_id DESC);

      CREATE TABLE IF NOT EXISTS user_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  saveSession(summary: SessionSummary): void {
    const origin: DataOrigin = summary.dataOrigin ?? 'live';
    const stmt = this.db.prepare(`
      INSERT INTO sessions (
        session_id,
        data_origin,
        started_at,
        ended_at,
        status,
        camera_enabled,
        typing_consent_enabled,
        total_duration_sec,
        active_monitoring_sec,
        mean_blink_rate_per_min,
        mean_ear,
        mean_posture_deviation_deg,
        mean_iki_ms,
        breaks_suggested,
        breaks_accepted,
        breaks_snoozed,
        breaks_dismissed,
        confidence
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        data_origin = excluded.data_origin,
        started_at = excluded.started_at,
        ended_at = excluded.ended_at,
        status = excluded.status,
        camera_enabled = excluded.camera_enabled,
        typing_consent_enabled = excluded.typing_consent_enabled,
        total_duration_sec = excluded.total_duration_sec,
        active_monitoring_sec = excluded.active_monitoring_sec,
        mean_blink_rate_per_min = excluded.mean_blink_rate_per_min,
        mean_ear = excluded.mean_ear,
        mean_posture_deviation_deg = excluded.mean_posture_deviation_deg,
        mean_iki_ms = excluded.mean_iki_ms,
        breaks_suggested = excluded.breaks_suggested,
        breaks_accepted = excluded.breaks_accepted,
        breaks_snoozed = excluded.breaks_snoozed,
        breaks_dismissed = excluded.breaks_dismissed,
        confidence = excluded.confidence
    `);

    stmt.run(
      summary.sessionId,
      origin,
      summary.startedAt,
      summary.endedAt ?? null,
      summary.status,
      summary.cameraEnabled ? 1 : 0,
      summary.typingConsentEnabled ? 1 : 0,
      summary.totalDurationSec,
      summary.activeMonitoringSec,
      summary.meanBlinkRatePerMin ?? null,
      summary.meanEar ?? null,
      summary.meanPostureDeviationDeg ?? null,
      summary.meanIkiMs ?? null,
      summary.breaksSuggested,
      summary.breaksAccepted,
      summary.breaksSnoozed,
      summary.breaksDismissed,
      summary.confidence
    );
  }

  getSession(sessionId: string): SessionSummary | null {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE session_id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? this.mapSessionRow(row) : null;
  }

  getSessionHistory(
    limit = 50,
    offset = 0,
    dataOrigin?: DataOrigin
  ): SessionSummary[] {
    const rows = dataOrigin
      ? (this.db
          .prepare(
            'SELECT * FROM sessions WHERE data_origin = ? ORDER BY started_at DESC LIMIT ? OFFSET ?'
          )
          .all(dataOrigin, limit, offset) as Record<string, unknown>[])
      : (this.db
          .prepare(
            'SELECT * FROM sessions ORDER BY started_at DESC LIMIT ? OFFSET ?'
          )
          .all(limit, offset) as Record<string, unknown>[]);
    return rows.map((row) => this.mapSessionRow(row));
  }

  deleteSession(sessionId: string): boolean {
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare('DELETE FROM telemetry_intervals WHERE session_id = ?')
        .run(sessionId);
      this.db
        .prepare('DELETE FROM break_recommendations WHERE session_id = ?')
        .run(sessionId);
      const res = this.db
        .prepare('DELETE FROM sessions WHERE session_id = ?')
        .run(sessionId);
      this.db.exec('COMMIT');
      return Number(res.changes) > 0;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  saveTelemetrySummary(
    sessionId: string,
    snapshot: SensorSnapshot,
    analysis: BehaviouralAnalysis | null
  ): TelemetryRecord {
    const { origin, sanitized } = sanitizeSnapshotForPrivacy(snapshot);
    const analysisCopy = analysis ? { ...analysis } : null;

    const info = this.db
      .prepare(
        `
        INSERT INTO telemetry_intervals (
          session_id,
          data_origin,
          timestamp,
          snapshot_json,
          analysis_json
        ) VALUES (?, ?, ?, ?, ?)
      `
      )
      .run(
        sessionId,
        origin,
        sanitized.timestamp,
        JSON.stringify(sanitized),
        analysisCopy ? JSON.stringify(analysisCopy) : null
      );

    // Keep telemetry table bounded to the newest 5000 intervals
    this.db
      .prepare(
        `
        DELETE FROM telemetry_intervals
        WHERE record_id <= (
          SELECT MAX(record_id) - 5000 FROM telemetry_intervals
        )
      `
      )
      .run();

    return {
      recordId: Number(info.lastInsertRowid),
      sessionId,
      dataOrigin: origin,
      timestamp: sanitized.timestamp,
      snapshot: sanitized,
      analysis: analysisCopy,
    };
  }

  getSessionTelemetry(sessionId: string, limit = 500): TelemetryRecord[] {
    const rows = this.db
      .prepare(
        `
        SELECT * FROM (
          SELECT * FROM telemetry_intervals
          WHERE session_id = ?
          ORDER BY record_id DESC
          LIMIT ?
        ) sub
        ORDER BY record_id ASC
      `
      )
      .all(sessionId, limit) as Record<string, unknown>[];
    return rows.map((row) => this.mapTelemetryRow(row));
  }

  getRecentTelemetry(limit = 300, dataOrigin?: DataOrigin): TelemetryRecord[] {
    const rows = dataOrigin
      ? (this.db
          .prepare(
            `
            SELECT * FROM (
              SELECT * FROM telemetry_intervals
              WHERE data_origin = ?
              ORDER BY record_id DESC
              LIMIT ?
            ) sub
            ORDER BY record_id ASC
          `
          )
          .all(dataOrigin, limit) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `
            SELECT * FROM (
              SELECT * FROM telemetry_intervals
              ORDER BY record_id DESC
              LIMIT ?
            ) sub
            ORDER BY record_id ASC
          `
          )
          .all(limit) as Record<string, unknown>[]);
    return rows.map((row) => this.mapTelemetryRow(row));
  }

  saveBaseline(baseline: PersonalBaseline): void {
    const inferredOrigin: DataOrigin =
      baseline.dataOrigin ?? (baseline.baselineId === 'demo' ? 'demo' : 'live');
    const payload: PersonalBaseline = {
      ...baseline,
      dataOrigin: inferredOrigin,
    };

    this.db
      .prepare(
        `
        INSERT INTO personal_baselines (
          baseline_id,
          data_origin,
          baseline_json,
          updated_at
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(baseline_id) DO UPDATE SET
          data_origin = excluded.data_origin,
          baseline_json = excluded.baseline_json,
          updated_at = excluded.updated_at
      `
      )
      .run(
        payload.baselineId,
        inferredOrigin,
        JSON.stringify(payload),
        payload.updatedAt ?? new Date().toISOString()
      );
  }

  getBaseline(baselineId = 'default'): PersonalBaseline | null {
    const row = this.db
      .prepare('SELECT baseline_json FROM personal_baselines WHERE baseline_id = ?')
      .get(baselineId) as { baseline_json: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.baseline_json) as PersonalBaseline;
  }

  saveBreakRecommendation(
    sessionId: string,
    recommendation: BreakRecommendation,
    dataOrigin?: DataOrigin
  ): void {
    const origin: DataOrigin = dataOrigin ?? 'live';
    const recCopy = { ...recommendation };
    this.db
      .prepare(
        `
        INSERT INTO break_recommendations (
          session_id,
          data_origin,
          timestamp,
          recommendation_json
        ) VALUES (?, ?, ?, ?)
      `
      )
      .run(
        sessionId,
        origin,
        recCopy.timestamp ?? new Date().toISOString(),
        JSON.stringify(recCopy)
      );

    this.db
      .prepare(
        `
        DELETE FROM break_recommendations
        WHERE break_id <= (
          SELECT MAX(break_id) - 500 FROM break_recommendations
        )
      `
      )
      .run();
  }

  getBreakHistory(sessionId?: string, limit = 100): BreakHistoryEntry[] {
    const rows = sessionId
      ? (this.db
          .prepare(
            `
            SELECT session_id, data_origin, recommendation_json
            FROM break_recommendations
            WHERE session_id = ?
            ORDER BY break_id DESC
            LIMIT ?
          `
          )
          .all(sessionId, limit) as Array<{
          session_id: string;
          data_origin: string;
          recommendation_json: string;
        }>)
      : (this.db
          .prepare(
            `
            SELECT session_id, data_origin, recommendation_json
            FROM break_recommendations
            ORDER BY break_id DESC
            LIMIT ?
          `
          )
          .all(limit) as Array<{
          session_id: string;
          data_origin: string;
          recommendation_json: string;
        }>);

    return rows.map((row) => ({
      sessionId: row.session_id,
      dataOrigin: row.data_origin === 'demo' ? 'demo' : 'live',
      recommendation: JSON.parse(row.recommendation_json) as BreakRecommendation,
    }));
  }

  saveSetting(key: string, value: SettingValue): void {
    this.db
      .prepare(
        `
        INSERT INTO user_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value_json = excluded.value_json,
          updated_at = excluded.updated_at
      `
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  saveSettingIfMissing(key: string, value: SettingValue): void {
    this.db
      .prepare(
        `
        INSERT OR IGNORE INTO user_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
      `
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  getAllSettings(): Record<string, SettingValue> {
    const rows = this.db
      .prepare('SELECT key, value_json FROM user_settings')
      .all() as Array<{ key: string; value_json: string }>;
    const result: Record<string, SettingValue> = {};
    for (const row of rows) {
      result[row.key] = JSON.parse(row.value_json) as SettingValue;
    }
    return result;
  }

  deleteAllData(): void {
    this.db.exec('BEGIN');
    try {
      this.db.exec(`
        DELETE FROM telemetry_intervals;
        DELETE FROM break_recommendations;
        DELETE FROM sessions;
        DELETE FROM personal_baselines;
        DELETE FROM user_settings;
      `);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  private mapSessionRow(row: Record<string, unknown>): SessionSummary {
    return {
      sessionId: String(row.session_id),
      dataOrigin: row.data_origin === 'demo' ? 'demo' : 'live',
      startedAt: String(row.started_at),
      endedAt: row.ended_at !== null ? String(row.ended_at) : null,
      status: String(row.status) as SessionStatus,
      cameraEnabled: Number(row.camera_enabled) === 1,
      typingConsentEnabled: Number(row.typing_consent_enabled) === 1,
      totalDurationSec: Number(row.total_duration_sec),
      activeMonitoringSec: Number(row.active_monitoring_sec),
      meanBlinkRatePerMin:
        row.mean_blink_rate_per_min !== null
          ? Number(row.mean_blink_rate_per_min)
          : null,
      meanEar: row.mean_ear !== null ? Number(row.mean_ear) : null,
      meanPostureDeviationDeg:
        row.mean_posture_deviation_deg !== null
          ? Number(row.mean_posture_deviation_deg)
          : null,
      meanIkiMs: row.mean_iki_ms !== null ? Number(row.mean_iki_ms) : null,
      breaksSuggested: Number(row.breaks_suggested),
      breaksAccepted: Number(row.breaks_accepted),
      breaksSnoozed: Number(row.breaks_snoozed),
      breaksDismissed: Number(row.breaks_dismissed),
      confidence: Number(row.confidence),
    };
  }

  private mapTelemetryRow(row: Record<string, unknown>): TelemetryRecord {
    return {
      recordId: Number(row.record_id),
      sessionId: String(row.session_id),
      dataOrigin: row.data_origin === 'demo' ? 'demo' : 'live',
      timestamp: String(row.timestamp),
      snapshot: JSON.parse(String(row.snapshot_json)) as SensorSnapshot,
      analysis:
        row.analysis_json !== null
          ? (JSON.parse(String(row.analysis_json)) as BehaviouralAnalysis)
          : null,
    };
  }
}

/**
 * In-memory numerical telemetry repository retained for isolated unit tests.
 */
export class InMemoryRepository implements BlinkFlowRepository {
  private sessions = new Map<string, SessionSummary>();
  private telemetry: TelemetryRecord[] = [];
  private baselines = new Map<string, PersonalBaseline>();
  private breakHistory: BreakHistoryEntry[] = [];
  private settings = new Map<string, SettingValue>();
  private nextTelemetryId = 1;

  saveSession(summary: SessionSummary): void {
    this.sessions.set(summary.sessionId, {
      ...summary,
      dataOrigin: summary.dataOrigin ?? 'live',
    });
  }

  getSession(sessionId: string): SessionSummary | null {
    return this.sessions.get(sessionId) ?? null;
  }

  getSessionHistory(
    limit = 50,
    offset = 0,
    dataOrigin?: DataOrigin
  ): SessionSummary[] {
    const all = Array.from(this.sessions.values())
      .filter((s) => !dataOrigin || (s.dataOrigin ?? 'live') === dataOrigin)
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    return all.slice(offset, offset + limit);
  }

  deleteSession(sessionId: string): boolean {
    const existed = this.sessions.delete(sessionId);
    if (existed) {
      this.telemetry = this.telemetry.filter((t) => t.sessionId !== sessionId);
      this.breakHistory = this.breakHistory.filter((b) => b.sessionId !== sessionId);
    }
    return existed;
  }

  saveTelemetrySummary(
    sessionId: string,
    snapshot: SensorSnapshot,
    analysis: BehaviouralAnalysis | null
  ): TelemetryRecord {
    const { origin, sanitized } = sanitizeSnapshotForPrivacy(snapshot);
    const record: TelemetryRecord = {
      recordId: this.nextTelemetryId++,
      sessionId,
      dataOrigin: origin,
      timestamp: sanitized.timestamp,
      snapshot: sanitized,
      analysis: analysis ? { ...analysis } : null,
    };

    this.telemetry.push(record);
    if (this.telemetry.length > 5000) {
      this.telemetry.shift();
    }
    return record;
  }

  getSessionTelemetry(sessionId: string, limit = 500): TelemetryRecord[] {
    const filtered = this.telemetry.filter((r) => r.sessionId === sessionId);
    if (filtered.length <= limit) return filtered;
    return filtered.slice(filtered.length - limit);
  }

  getRecentTelemetry(limit = 300, dataOrigin?: DataOrigin): TelemetryRecord[] {
    const filtered = dataOrigin
      ? this.telemetry.filter((r) => (r.dataOrigin ?? 'live') === dataOrigin)
      : this.telemetry;
    if (filtered.length <= limit) return [...filtered];
    return filtered.slice(filtered.length - limit);
  }

  saveBaseline(baseline: PersonalBaseline): void {
    const inferredOrigin: DataOrigin =
      baseline.dataOrigin ?? (baseline.baselineId === 'demo' ? 'demo' : 'live');
    this.baselines.set(baseline.baselineId, {
      ...baseline,
      dataOrigin: inferredOrigin,
    });
  }

  getBaseline(baselineId = 'default'): PersonalBaseline | null {
    return this.baselines.get(baselineId) ?? null;
  }

  saveBreakRecommendation(
    sessionId: string,
    recommendation: BreakRecommendation,
    dataOrigin?: DataOrigin
  ): void {
    this.breakHistory.unshift({
      sessionId,
      dataOrigin: dataOrigin ?? 'live',
      recommendation: { ...recommendation },
    });
    if (this.breakHistory.length > 500) {
      this.breakHistory.pop();
    }
  }

  getBreakHistory(sessionId?: string, limit = 100): BreakHistoryEntry[] {
    const filtered = sessionId
      ? this.breakHistory.filter((item) => item.sessionId === sessionId)
      : this.breakHistory;
    return filtered.slice(0, limit);
  }

  saveSetting(key: string, value: SettingValue): void {
    this.settings.set(key, value);
  }

  saveSettingIfMissing(key: string, value: SettingValue): void {
    if (!this.settings.has(key)) {
      this.settings.set(key, value);
    }
  }

  getAllSettings(): Record<string, SettingValue> {
    const result: Record<string, SettingValue> = {};
    for (const [k, v] of this.settings.entries()) {
      result[k] = v;
    }
    return result;
  }

  deleteAllData(): void {
    this.sessions.clear();
    this.telemetry = [];
    this.baselines.clear();
    this.breakHistory = [];
    this.settings.clear();
  }
}

/**
 * Explicit repository initializer invoked during server startup.
 * Defaults to durable local SQLite at `data/blinkflow.db` (or `BLINKFLOW_DB_PATH`).
 */
export function initializeRepository(
  initialSettings?: Record<string, SettingValue>,
  options: { dbPath?: string } = {}
): SQLiteRepository {
  const resolvedDbPath =
    options.dbPath ??
    process.env.BLINKFLOW_DB_PATH ??
    path.resolve(process.cwd(), 'data', 'blinkflow.db');
  const repo = new SQLiteRepository(resolvedDbPath);
  if (initialSettings) {
    for (const [key, value] of Object.entries(initialSettings)) {
      repo.saveSettingIfMissing(key, value);
    }
  }
  return repo;
}
