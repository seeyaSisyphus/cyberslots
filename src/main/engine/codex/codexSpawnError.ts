import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import {
  managedChildPathHint,
  registerDarwinManagedChild,
  unregisterDarwinManagedChild,
} from '../../platform/processOwnership';
import { isolateLinuxChildProcess } from '../../platform/linuxChildIsolation';
import { EngineStartError } from '../engineError';
import { mcpServerNamesFromCodexArgs } from '../mcpServerNames';
import { codexSpawnEnv, type CodexSpawnSpec } from './resolveCodex';

/** 同步 spawn 失败也走同一归因；异步 ChildProcess 'error' 由适配器调用下方工厂。 */
export function spawnCodexProcess(
  spec: CodexSpawnSpec,
  cwd: string,
  extraEnv?: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  try {
    const baseEnv = codexSpawnEnv(spec.managedRoot, spec.command);
    const child = spawn(spec.command, spec.args, {
      cwd,
      shell: spec.shell ?? false,
      env: extraEnv ? { ...baseEnv, ...extraEnv } : baseEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true, // 防止 Windows 下闪出 cmd 控制台窗口
    });
    if (child.pid && process.platform === 'darwin') {
      registerDarwinManagedChild({
        pid: child.pid,
        pathHint: managedChildPathHint(spec.command, spec.args, 'codex'),
        kind: 'codex-app-server',
      });
      const pid = child.pid;
      child.once('exit', () => unregisterDarwinManagedChild(pid));
      child.once('error', () => unregisterDarwinManagedChild(pid));
    }
    if (child.pid) {
      void isolateLinuxChildProcess({ pid: child.pid, kind: 'engine-session', tag: 'codex' });
    }
    return child;
  } catch (err) {
    throw codexSpawnError(err, spec.command, spec.args);
  }
}

/** spawn 失败在同步 throw 与 ChildProcess 'error' 事件两条路径共用人话归因。 */
export function codexSpawnError(err: unknown, command: string, args: string[]): EngineStartError {
  const error = err instanceof Error ? err : new Error(String(err));
  if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENAMETOOLONG') {
    return new EngineStartError(
      { source: 'client', cause: 'environment', impact: 'blocking', phase: 'spawn', code: 'cli.not-found' },
      `${L('无法启动 codex CLI', 'Failed to launch the codex CLI')}: ${error.message}`,
    );
  }
  const argChars = command.length + args.reduce((sum, arg) => sum + arg.length + 1, 0);
  const mcpServers = mcpServerNamesFromCodexArgs(args);
  log.error('engine.codex', 'engine spawn failed: argv too long', { command, argChars, mcpServers }, error);
  return new EngineStartError(
    { source: 'client', cause: 'environment', impact: 'blocking', phase: 'spawn', code: 'cli.args-too-long' },
    L(
      `无法启动 codex CLI：启动参数过长（约 ${argChars} 字符，Windows 上限 32767${mcpServers.length ? `；MCP：${mcpServers.join(', ')}` : ''}）。请减少 MCP 注入或系统提示词体积。`,
      `Failed to launch the codex CLI: command line too long (~${argChars} chars; Windows limit 32767${mcpServers.length ? `; MCP: ${mcpServers.join(', ')}` : ''}). Reduce MCP injection or system prompt size.`,
    ),
  );
}
