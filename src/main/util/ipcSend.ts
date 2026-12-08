import type { BrowserWindow } from 'electron';

import { PerfBudgetViolationError, perfStrictEnabled } from '@shared/channelPerfPolicy';
import { perfLoggingEnabled } from '@shared/perfBudgets';
import { log } from '../log/logger';

export interface RendererSendPolicy {
  readonly mode: 'ordered-stream' | 'coalesce-latest';
}

interface ChannelState {
  readonly win: BrowserWindow;
  readonly channel: string;
  readonly mode: RendererSendPolicy['mode'];
  pendingPayload?: unknown;
  hasPending: boolean;
  flushScheduled: boolean;
  windowStartedAt: number;
  frames: number;
  lastWarnAt: number;
}

const channels = new WeakMap<BrowserWindow, Map<string, ChannelState>>();

function usable(win: BrowserWindow): boolean {
  return !win.isDestroyed() && !win.webContents.isDestroyed();
}

function noteFrame(state: ChannelState): void {
  if (state.mode !== 'coalesce-latest') return;
  const now = Date.now();
  if (now - state.windowStartedAt >= 1000) {
    state.windowStartedAt = now;
    state.frames = 0;
  }
  state.frames += 1;
  if (state.frames <= 60) return;
  if (perfStrictEnabled()) {
    throw new PerfBudgetViolationError(state.channel, state.frames, 60, 'push flood', 'frames');
  }
  if (!perfLoggingEnabled() || now - state.lastWarnAt < 30_000) return;
  state.lastWarnAt = now;
  log.warn('perf.ipc', 'push flood', { channel: state.channel, frames: state.frames, windowMs: now - state.windowStartedAt });
}

function stateFor(win: BrowserWindow, channel: string, policy: RendererSendPolicy): ChannelState {
  const forWindow = channels.get(win) ?? new Map<string, ChannelState>();
  channels.set(win, forWindow);
  const existing = forWindow.get(channel);
  if (existing) {
    if (existing.mode !== policy.mode) throw new TypeError(`renderer channel ${channel} cannot mix ordered-stream and coalesce-latest`);
    return existing;
  }
  const state: ChannelState = {
    win,
    channel,
    mode: policy.mode,
    hasPending: false,
    flushScheduled: false,
    windowStartedAt: Date.now(),
    frames: 0,
    lastWarnAt: Number.NEGATIVE_INFINITY,
  };
  forWindow.set(channel, state);
  return state;
}

function flushLatest(state: ChannelState): void {
  state.flushScheduled = false;
  if (!state.hasPending || !usable(state.win)) return;
  const payload = state.pendingPayload;
  state.pendingPayload = undefined;
  state.hasPending = false;
  try {
    noteFrame(state);
    state.win.webContents.send(state.channel, payload);
  } catch (error) {
    if (!(error instanceof PerfBudgetViolationError)) throw error;
    log.warn('perf.ipc', 'perf.strict', {
      channel: state.channel,
      detail: error.detail,
      estimatedBytes: error.estimatedBytes,
      limitBytes: error.limitBytes,
    });
  }
}

export function sendToRenderer(
  win: BrowserWindow,
  channel: string,
  payload: unknown,
  policy: RendererSendPolicy,
): boolean {
  if (!usable(win)) return false;
  const state = stateFor(win, channel, policy);
  if (policy.mode === 'coalesce-latest') {
    state.pendingPayload = payload;
    state.hasPending = true;
    if (!state.flushScheduled) {
      state.flushScheduled = true;
      queueMicrotask(() => flushLatest(state));
    }
    return true;
  }
  noteFrame(state);
  win.webContents.send(channel, payload);
  return true;
}
