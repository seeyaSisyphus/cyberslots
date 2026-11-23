import type { ListSessionsResponse, NewSessionResponse, SessionNotification } from '@agentclientprotocol/sdk';

import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import {
  createAntigravityAcpProcess,
  type AntigravityAcpProcess,
  type AntigravityAcpProcessOptions,
} from './AntigravityAcpProcess';
import {
  isAntigravityAuthRequired,
  parseAntigravityInitialize,
  type AntigravityInitializeInfo,
} from './antigravityProtocol';
import {
  antigravityCliMissingMessage,
  antigravitySpawnEnv,
  resolveAntigravityCli,
  type AntigravitySpawnSpec,
} from './resolveAntigravity';

export type AntigravityAcpProbeResult =
  | { status: 'initialized'; initialize: AntigravityInitializeInfo; sessionUpdates: SessionNotification[] }
  | { status: 'auth-required'; initialize: AntigravityInitializeInfo; sessionUpdates: SessionNotification[] }
  | {
      status: 'session-created';
      initialize: AntigravityInitializeInfo;
      session: NewSessionResponse;
      sessions?: ListSessionsResponse['sessions'];
      sessionUpdates: SessionNotification[];
    };

export interface AntigravityAcpProbeOptions {
  cliPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  createSession?: boolean;
  requestTimeoutMs?: number;
  resolveSpawn?: (args: string[], explicitPath?: string) => AntigravitySpawnSpec;
  createProcess?: (options: AntigravityAcpProcessOptions) => AntigravityAcpProcess;
  onError?: (phase: 'initialize' | 'session/new' | 'session/list' | 'session/close', error: Error) => void;
}

export async function probeAntigravityAcp(options: AntigravityAcpProbeOptions = {}): Promise<AntigravityAcpProbeResult> {
  const cwd = options.cwd ?? process.cwd();
  const spec = (options.resolveSpawn ?? resolveAntigravityCli)(['acp'], options.cliPath);
  // 诊断探针同样遵守 `missing` 约定：定位不到 agy 时不得 spawn 占位命令，
  // 直接以可读文案 reject（本函数的返回值没有 error 变体，调用方是诊断脚本/单测）。
  if (spec.missing) throw new Error(antigravityCliMissingMessage(options.cliPath));
  const sessionUpdates: SessionNotification[] = [];
  const acpProcess = (options.createProcess ?? createAntigravityAcpProcess)({
    command: spec.command,
    args: spec.args,
    cwd,
    env: antigravitySpawnEnv(spec, options.env),
    shell: spec.shell === true,
    handlers: {
      sessionUpdate: async (params) => {
        sessionUpdates.push(params);
      },
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    },
  });
  const timeoutMs = options.requestTimeoutMs ?? 10_000;
  const deadline = <T>(promise: Promise<T>, phase: string): Promise<T> => withDeadline(
    promise,
    timeoutMs,
    () => {
      void acpProcess.dispose();
      return new Error(`Antigravity ACP ${phase} timed out after ${timeoutMs}ms`);
    },
  );

  let phase: 'initialize' | 'session/new' | 'session/list' | 'session/close' = 'initialize';
  try {
    const rawInitialize = await deadline(acpProcess.connection.initialize({
      protocolVersion: 1,
      clientInfo: { name: 'CyberSlots', version: '0.1.0' },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    }), 'initialize');
    const initialize = parseAntigravityInitialize(rawInitialize);
    if (initialize.protocolVersion !== 1) {
      throw new Error(`Unsupported Antigravity ACP protocol version: ${initialize.protocolVersion}`);
    }
    if (options.createSession === false) return { status: 'initialized', initialize, sessionUpdates };

    phase = 'session/new';
    let session: NewSessionResponse;
    try {
      session = await deadline(acpProcess.connection.newSession({ cwd, mcpServers: [] }), 'session/new');
    } catch (error) {
      if (isAntigravityAuthRequired(error)) return { status: 'auth-required', initialize, sessionUpdates };
      throw error;
    }

    let sessions: ListSessionsResponse['sessions'] | undefined;
    if (acpProcess.connection.listSessions && initialize.capabilities.sessions.list) {
      phase = 'session/list';
      sessions = (await deadline(acpProcess.connection.listSessions({}), 'session/list')).sessions;
    }
    if (acpProcess.connection.closeSession && initialize.capabilities.sessions.close) {
      phase = 'session/close';
      await deadline(acpProcess.connection.closeSession({ sessionId: session.sessionId }), 'session/close');
    }
    return { status: 'session-created', initialize, session, ...(sessions ? { sessions } : {}), sessionUpdates };
  } catch (error) {
    const normalized = error instanceof Error ? error : new Error(String(error));
    options.onError?.(phase, normalized);
    throw normalized;
  } finally {
    await acpProcess.dispose();
  }
}

export function logAntigravityAcpProbeError(phase: 'initialize' | 'session/new' | 'session/list' | 'session/close', error: Error): void {
  log.warn('engine.antigravity', 'ACP probe failed', { phase, error: error.message });
}
