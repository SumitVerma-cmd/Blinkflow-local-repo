export interface TickerHandle {
  isUsingWorker: () => boolean;
  stop: () => void;
}

const WORKER_SCRIPT = `
let visionTimer = null;
let intelTimer = null;

self.onmessage = (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'start') {
    if (visionTimer !== null) clearInterval(visionTimer);
    if (intelTimer !== null) clearInterval(intelTimer);
    const vMs = Math.max(16, Number(msg.visionIntervalMs) || 33);
    const iMs = Math.max(100, Number(msg.intelligenceIntervalMs) || 1500);
    visionTimer = setInterval(() => {
      self.postMessage('vision');
    }, vMs);
    intelTimer = setInterval(() => {
      self.postMessage('intelligence');
    }, iMs);
  } else if (msg.type === 'stop') {
    if (visionTimer !== null) {
      clearInterval(visionTimer);
      visionTimer = null;
    }
    if (intelTimer !== null) {
      clearInterval(intelTimer);
      intelTimer = null;
    }
  }
};
`;

/**
 * Starts dual vision + intelligence intervals backed by a dedicated Web Worker
 * whenever available so browser tab backgrounding does not throttle main-thread
 * timers down to 1 Hz. Automatically falls back to setInterval in Node/tests or
 * restricted environments, and releases all timers/URLs deterministically on stop().
 */
export function startBackgroundTicker(options: {
  visionIntervalMs: number;
  intelligenceIntervalMs: number;
  onVisionTick: () => void;
  onIntelligenceTick: () => void;
}): TickerHandle {
  const vMs = Math.max(16, Math.round(options.visionIntervalMs));
  const iMs = Math.max(100, Math.round(options.intelligenceIntervalMs));

  const canUseWorker =
    typeof Worker !== 'undefined' &&
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function';

  if (canUseWorker) {
    let blobUrl: string | null = null;
    let worker: Worker | null = null;
    try {
      const blob = new Blob([WORKER_SCRIPT], { type: 'application/javascript' });
      blobUrl = URL.createObjectURL(blob);
      worker = new Worker(blobUrl);
      worker.onmessage = (event: MessageEvent<unknown>) => {
        if (event.data === 'vision') {
          options.onVisionTick();
        } else if (event.data === 'intelligence') {
          options.onIntelligenceTick();
        }
      };
      worker.postMessage({
        type: 'start',
        visionIntervalMs: vMs,
        intelligenceIntervalMs: iMs,
      });

      let stopped = false;
      return {
        isUsingWorker: () => !stopped,
        stop: () => {
          if (stopped) return;
          stopped = true;
          try {
            worker?.postMessage({ type: 'stop' });
            worker?.terminate();
          } catch {
            // Ignore cleanup errors
          }
          worker = null;
          if (blobUrl) {
            try {
              URL.revokeObjectURL(blobUrl);
            } catch {
              // Ignore revoke errors
            }
            blobUrl = null;
          }
        },
      };
    } catch {
      if (worker) {
        try {
          worker.terminate();
        } catch {
          // ignore
        }
      }
      if (blobUrl) {
        try {
          URL.revokeObjectURL(blobUrl);
        } catch {
          // ignore
        }
      }
    }
  }

  let visionTimer: ReturnType<typeof setInterval> | null = setInterval(
    options.onVisionTick,
    vMs
  );
  let intelTimer: ReturnType<typeof setInterval> | null = setInterval(
    options.onIntelligenceTick,
    iMs
  );

  return {
    isUsingWorker: () => false,
    stop: () => {
      if (visionTimer !== null) {
        clearInterval(visionTimer);
        visionTimer = null;
      }
      if (intelTimer !== null) {
        clearInterval(intelTimer);
        intelTimer = null;
      }
    },
  };
}
