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
  /** 进程是否已退出或已销毁（测试假进程可省略）。 */
  readonly exited?: boolean;
  /** 1:1 温备移交/回收时原子重绑 client 处理器与退出回调。 */
  rebindHandlers?(
    handlers: AntigravityAcpClientHandlers,
    onExit?: AntigravityAcpProcessOptions['onExit'],
  ): void;
  /** 清空进程 stderr 环形尾（防止跨会话/代际污染失败归因，守契约 173）。 */
  clearStderrTail?(): void;
  dispose(): Promise<void>;
}

export function createAntigravityAcpProcess(options: AntigravityAcpProcessOptions): AntigravityAcpProcess {
  let activeHandlers: AntigravityAcpClientHandlers = options.handlers;
  const delegatedHandlers: AntigravityAcpClientHandlers = {
    sessionUpdate: (params) => activeHandlers.sessionUpdate(params),
    requestPermission: (params) => activeHandlers.requestPermission(params),
    ...(options.handlers.createElicitation
      ? {
          createElicitation: (params) =>
            activeHandlers.createElicitation
              ? activeHandlers.createElicitation(params)
              : Promise.resolve({ action: 'cancel' as const }),
        }
      : {}),
  };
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
    handlers: delegatedHandlers,
    close: () => process.dispose(),
  });
  return {
    connection: channel.connection,
    channel,
    pid: process.pid,
    stderrTail: process.stderrTail,
    get exited() {
      return process.exited === true;
    },
    rebindHandlers(handlers, onExit) {
      activeHandlers = handlers;
      process.setOnExit?.(onExit);
    },
    clearStderrTail() {
      process.clearStderrTail?.();
    },
    dispose: () => channel.close(),
  };
}
