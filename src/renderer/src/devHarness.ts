import { rlog } from './log/logger';
import { rendererPerfMonitor } from './log/perfMonitor';

export interface DevHarnessRendererApi {
  readonly rendererEpoch: string;
  state(): { visibilityState: string; dpr: number; zoomFactor: number; perfLoggingEnabled: boolean };
  flushAndAck(token: string): boolean;
  probeLog(message: string): void;
  logStats(): ReturnType<typeof rlog.stats> & { perf: ReturnType<typeof rendererPerfMonitor.snapshotWindow> };
}

declare global {
  interface Window {
    __CS_HARNESS__?: DevHarnessRendererApi;
  }
}

export function installDevHarness(): void {
  if (new URLSearchParams(window.location.search).get('csHarness') !== '1') return;
  const expose = (): void => {
    const root = document.getElementById('root');
    if (!root || root.childElementCount === 0) {
      requestAnimationFrame(expose);
      return;
    }
    const rendererEpoch = crypto.randomUUID();
    window.__CS_HARNESS__ = {
      rendererEpoch,
      state: () => ({
        visibilityState: document.visibilityState,
        dpr: window.devicePixelRatio,
        zoomFactor: Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--cs-zoom')) || 1,
        perfLoggingEnabled: new URLSearchParams(window.location.search).get('csPerfLog') !== 'off',
      }),
      flushAndAck: (token) => {
        rendererPerfMonitor.forceFlush();
        return rlog.flushAndAck(token);
      },
      probeLog: (message) => rlog.warn('harness.e2e', message),
      logStats: () => ({ ...rlog.stats(), perf: rendererPerfMonitor.snapshotWindow() }),
    };
  };
  expose();
}
