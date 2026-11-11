/**
 * antigravity 的 ACP 进程工厂 —— 公开面（`createAntigravityAcpProcess` / options /
 * 返回的 `connection`/`pid`/`stderrTail`/`dispose`）保持不变，spawn 与 stderr/清理
 * 已下沉到 `../acp/acpProcess`，SDK 协议栈已收进 `../acp/acpChannel`。
 *
 * 录制器的 `tap` 仍在这一层透传给基座（6 个回放夹具的帧级入口）。
 */

import type {
  ClientSideConnection,
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from '@agentclientprotocol/sdk';

import { createSdkAcpChannel, type AcpChannel } from '../acp/acpChannel';
import { spawnAcpProcess } from '../acp/acpProcess';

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
  /** 帧级观测（录制器专用接缝）：把原始 NDJSON 分片原样透传出去，只读、不改收发行为。
   *  录制器据此落 wire 夹具；生产不传 → 零行为变化。 */
  tap?: {
    onWrite?: (chunk: Uint8Array) => void;
    onRead?: (chunk: Uint8Array) => void;
  };
}

export interface AntigravityAcpProcess {
  readonly connection: ClientSideConnection;
  /** 基座窄通道。测试注入的假进程可省略，适配器会从 `connection` 收一个只读通道。 */
  readonly channel?: AcpChannel;
  readonly pid: number | undefined;
  readonly stderrTail: readonly string[];
  dispose(): Promise<void>;
}

export function createAntigravityAcpProcess(options: AntigravityAcpProcessOptions): AntigravityAcpProcess {
  const process = spawnAcpProcess({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: options.env,
    shell: options.shell,
    tap: options.tap,
    onExit: options.onExit,
    logScope: 'engine.antigravity',
  });
  const channel = createSdkAcpChannel({
    writable: process.writable,
    readable: process.readable,
    handlers: options.handlers,
    close: () => process.dispose(),
  });
  return {
    connection: channel.connection,
    channel,
    pid: process.pid,
    stderrTail: process.stderrTail,
    dispose: () => channel.close(),
  };
}
