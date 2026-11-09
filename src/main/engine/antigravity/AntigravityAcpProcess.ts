import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import {
  ClientSideConnection,
  ndJsonStream,
  type Client,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk';

import { log } from '../../log/logger';
import { awaitEngineTreeExit, killEngineTree } from '../killTree';

export interface AntigravityAcpClientHandlers {
  sessionUpdate(params: SessionNotification): Promise<void>;
  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  createElicitation?(params: CreateElicitationRequest): Promise<CreateElicitationResponse>;
}

export interface AntigravityAcpProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  shell?: boolean;
  handlers: AntigravityAcpClientHandlers;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: readonly string[]; error?: Error }) => void;
}

export interface AntigravityAcpProcess {
  readonly connection: ClientSideConnection;
  readonly pid: number | undefined;
  readonly stderrTail: readonly string[];
  dispose(): Promise<void>;
}

export function createAntigravityAcpProcess(options: AntigravityAcpProcessOptions): AntigravityAcpProcess {
  const child: ChildProcessWithoutNullStreams = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    shell: options.shell === true,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const stderrTail: string[] = [];
  let disposed = false;
  let exited = false;

  const handlers: Client = {
    sessionUpdate: (params) => options.handlers.sessionUpdate(params),
    requestPermission: (params) => options.handlers.requestPermission(params),
    ...(options.handlers.createElicitation
      ? { unstable_createElicitation: (params: CreateElicitationRequest) => options.handlers.createElicitation!(params) }
      : {}),
  };
  const output = new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise<void>((resolve, reject) => {
        child.stdin.write(chunk, (error) => error ? reject(error) : resolve());
      });
    },
  });
  const input = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const chunk of child.stdout) controller.enqueue(new Uint8Array(chunk));
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
  const connection = new ClientSideConnection(
    () => handlers,
    ndJsonStream(output, input),
  );

  const notifyExit = (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: readonly string[]; error?: Error }): void => {
    if (exited) return;
    exited = true;
    options.onExit?.(info);
  };

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    for (const line of chunk.split(/\r?\n/)) {
      if (!line.trim()) continue;
      stderrTail.push(line);
      if (stderrTail.length > 60) stderrTail.shift();
    }
  });
  child.on('error', (error) => {
    log.warn('engine.antigravity', 'ACP process error', { pid: child.pid }, error);
    notifyExit({ code: null, signal: null, stderrTail: [...stderrTail], error });
  });
  child.on('exit', (code, signal) => {
    notifyExit({ code, signal, stderrTail: [...stderrTail] });
  });

  return {
    connection,
    pid: child.pid,
    stderrTail,
    async dispose() {
      if (disposed) return;
      disposed = true;
      try {
        child.stdin.end();
      } catch {
        // The process may already have closed its stdin.
      }
      killEngineTree(child, { group: process.platform !== 'win32' });
      await awaitEngineTreeExit(child);
    },
  };
}
