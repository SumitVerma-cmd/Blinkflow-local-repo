import express, { Express } from 'express';
import http from 'node:http';
import type { Socket } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ViteDevServer } from 'vite';
import { BlinkFlowConfig, defaultConfig } from './src/blinkflow/config';
import {
  BehaviouralAnalysis,
  BreakRecommendation,
  DataOrigin,
  PersonalBaseline,
  SensorSnapshot,
  SessionSummary,
  SettingValue,
} from './src/blinkflow/models';
import { BlinkFlowRepository, initializeRepository } from './src/server/repository';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface RuntimeConfig {
  port: number;
  host: string;
  isProduction: boolean;
  blinkFlowConfig: BlinkFlowConfig;
}

export interface ServerHandle {
  app: Express;
  repo: BlinkFlowRepository;
  config: RuntimeConfig;
  start: () => Promise<http.Server>;
  shutdown: () => Promise<void>;
}

/**
 * Step 1 of startup: load explicit server and wellness configuration.
 */
export function loadRuntimeConfig(
  overrides: Partial<RuntimeConfig> = {}
): RuntimeConfig {
  return {
    port: overrides.port ?? (Number(process.env.PORT) || 3000),
    host: overrides.host ?? '0.0.0.0',
    isProduction: overrides.isProduction ?? process.env.NODE_ENV === 'production',
    blinkFlowConfig: overrides.blinkFlowConfig ?? defaultConfig(),
  };
}

function parseDataOriginQuery(raw: unknown): DataOrigin | undefined {
  if (raw === 'live' || raw === 'demo') return raw;
  return undefined;
}

/**
 * Step 2 & 3 of startup: wire Express API over the initialized repository
 * and attach SPA / Vite middleware with explicit graceful shutdown hooks.
 */
export async function createAppServer(options: {
  config?: RuntimeConfig;
  repo?: BlinkFlowRepository;
  enableVite?: boolean;
} = {}): Promise<ServerHandle> {
  const config = options.config ?? loadRuntimeConfig();
  const repo = options.repo ?? initializeRepository();
  const app = express();

  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'blinkflow',
      privacy: {
        inMemoryFramesOnly: config.blinkFlowConfig.privacy.inMemoryFramesOnly,
        storeTypedCharacters: config.blinkFlowConfig.privacy.storeTypedCharacters,
      },
    });
  });

  app.get('/api/state', (_req, res) => {
    res.json({
      baseline: repo.getBaseline('default'),
      demoBaseline: repo.getBaseline('demo'),
      sessions: repo.getSessionHistory(50, 0),
      recentTelemetry: repo.getRecentTelemetry(300),
      breakHistory: repo.getBreakHistory(undefined, 100),
      settings: repo.getAllSettings(),
    });
  });

  app.get('/api/sessions', (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const origin = parseDataOriginQuery(req.query.origin);
    res.json({ sessions: repo.getSessionHistory(limit, offset, origin) });
  });

  app.post('/api/sessions', (req, res) => {
    const summary = req.body as SessionSummary;
    if (!summary || typeof summary.sessionId !== 'string' || !summary.sessionId.trim()) {
      res.status(400).json({ error: 'sessionId is required' });
      return;
    }
    repo.saveSession(summary);
    res.json({ ok: true, session: repo.getSession(summary.sessionId) });
  });

  app.get('/api/sessions/:id/telemetry', (req, res) => {
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 500));
    res.json({ telemetry: repo.getSessionTelemetry(req.params.id, limit) });
  });

  app.post('/api/telemetry', (req, res) => {
    const { sessionId, snapshot, analysis } = req.body as {
      sessionId?: string;
      snapshot?: SensorSnapshot;
      analysis?: BehaviouralAnalysis | null;
    };
    if (!sessionId || !snapshot) {
      res.status(400).json({ error: 'sessionId and snapshot are required' });
      return;
    }
    const record = repo.saveTelemetrySummary(sessionId, snapshot, analysis ?? null);
    res.json({ ok: true, record });
  });

  app.put('/api/baseline', (req, res) => {
    const baseline = req.body as PersonalBaseline;
    if (!baseline || typeof baseline.baselineId !== 'string' || !baseline.baselineId.trim()) {
      res.status(400).json({ error: 'baselineId is required' });
      return;
    }
    repo.saveBaseline(baseline);
    res.json({ ok: true, baseline: repo.getBaseline(baseline.baselineId) });
  });

  app.post('/api/breaks', (req, res) => {
    const { sessionId, dataOrigin, recommendation } = req.body as {
      sessionId?: string;
      dataOrigin?: DataOrigin;
      recommendation?: BreakRecommendation;
    };
    if (!sessionId || !recommendation) {
      res.status(400).json({ error: 'sessionId and recommendation are required' });
      return;
    }
    repo.saveBreakRecommendation(sessionId, recommendation, dataOrigin);
    res.json({ ok: true });
  });

  app.get('/api/breaks', (req, res) => {
    const sessionId =
      typeof req.query.sessionId === 'string' && req.query.sessionId.trim()
        ? req.query.sessionId.trim()
        : undefined;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
    res.json({ breaks: repo.getBreakHistory(sessionId, limit) });
  });

  app.put('/api/settings', (req, res) => {
    const entries = req.body as Record<string, SettingValue>;
    if (!entries || typeof entries !== 'object') {
      res.status(400).json({ error: 'Settings object is required' });
      return;
    }
    for (const [key, value] of Object.entries(entries)) {
      if (
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean'
      ) {
        repo.saveSetting(key, value);
      }
    }
    res.json({ ok: true, settings: repo.getAllSettings() });
  });

  app.delete('/api/data', (_req, res) => {
    repo.deleteAllData();
    res.json({ ok: true });
  });

  let viteServer: ViteDevServer | null = null;
  const shouldUseVite = options.enableVite ?? !config.isProduction;

  if (config.isProduction) {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else if (shouldUseVite) {
    const { createServer: createViteServer } = await import('vite');
    viteServer = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(viteServer.middlewares);
  }

  let server: http.Server | null = null;
  const activeSockets = new Set<Socket>();
  let shutdownPromise: Promise<void> | null = null;

  const start = async (): Promise<http.Server> => {
    if (server) return server;
    server = http.createServer(app);
    server.on('connection', (socket) => {
      activeSockets.add(socket);
      socket.on('close', () => {
        activeSockets.delete(socket);
      });
    });

    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(config.port, config.host, () => {
        server!.removeListener('error', reject);
        resolve();
      });
    });
    return server;
  };

  const shutdown = async (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      if (viteServer) {
        await viteServer.close();
        viteServer = null;
      }
      if (server) {
        for (const socket of activeSockets) {
          socket.destroy();
        }
        activeSockets.clear();
        await new Promise<void>((resolve) => {
          server!.close(() => resolve());
        });
        server = null;
      }
      repo.close?.();
    })();
    return shutdownPromise;
  };

  return { app, repo, config, start, shutdown };
}

async function main(): Promise<void> {
  const config = loadRuntimeConfig();
  const repo = initializeRepository();
  const handle = await createAppServer({ config, repo });

  const handleSignal = (signal: string) => {
    console.log(`BlinkFlow shutting down cleanly (${signal})...`);
    void handle
      .shutdown()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error('Error during shutdown:', err);
        process.exit(1);
      });
  };

  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));

  await handle.start();
  console.log(`BlinkFlow server listening on http://${config.host}:${config.port}`);
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entryPath === __filename) {
  main().catch((err) => {
    console.error('Failed to start BlinkFlow server:', err);
    process.exit(1);
  });
}
