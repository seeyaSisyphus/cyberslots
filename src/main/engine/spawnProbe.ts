import { spawn } from 'node:child_process';
import { killEngineTree } from './killTree';

/**
 * 异步 CLI 探测 — 与 spawnSync 相同用途（跑 --version / auth status 等短命令），
 * 但不阻塞主进程事件循环。engineConfigs 快照由设置页打开/选择器展开等 IPC
 * 触发；同步版在缺 CLI / CLI 冷启动时会把整个 Electron 主进程占住 2~4s，
 * 表现为设置页打开后窗口无响应。所有 UI 侧快照探测应优先走这里。
 */

export interface SpawnProbeSpec {
  command: string;
  args: string[];
  shell?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface SpawnProbeResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

export function spawnProbe(spec: SpawnProbeSpec, timeoutMs: number): Promise<SpawnProbeResult> {
  return new Promise((resolve) => {
    const child = spawn(spec.command, spec.args, {
      shell: spec.shell ?? false,
      windowsHide: true,
      env: spec.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const finish = (patch: Partial<SpawnProbeResult>): void => {
      if (settled) return;
      settled = true;
      resolve({ status: null, stdout, stderr, timedOut, ...patch });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killEngineTree(child);
      finish({ status: null });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      finish({ error: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({ status: code ?? null });
    });
  });
}
