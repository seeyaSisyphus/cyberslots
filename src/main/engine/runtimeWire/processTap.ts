/**
 * processTap — 给「stdio 子进程」形态的引擎（claude / codex）挂运行期 wire 采集。
 *
 * 与脚本录制器（`scripts/engine-wire-recorder.mjs` 的 `createRecordingProcess`）的差别：
 * 这里**不转发 stdout**——适配器拿到的仍是真实 `child.stdout`，我们只在它旁边多挂一个
 * `data` 监听器取副本。这样：
 *   · 不存在「双写/背压被我们改坏」的风险（生产路径零改动）；
 *   · readline 本来就让流进入 flowing，额外监听器不会改变节奏；
 *   · 采集错误只影响这一条帧，不影响链路。
 *
 * 方向约定同脚本录制器：`out` = 适配器写 stdin，`in` = 适配器从 stdout 读。
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import type { RuntimeWireRecorder } from './recorder';

/** `child.stdin.write` 的参数元组（转发原样，不改返回值语义）。 */
type WriteArgs = Parameters<ChildProcessWithoutNullStreams['stdin']['write']>;

export interface RuntimeProcessOptions {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  shell?: boolean;
}

/** 与 `node:child_process` 的 spawn 同型（含重载）：调用方直接传生产 spawn 即可。 */
export type RuntimeSpawn = typeof import('node:child_process').spawn;

/** 单行切分器：容忍 chunk 边界把一行劈开（NDJSON 常态）。 */
function createLineTap(onLine: (line: string) => void): { push(chunk: string): void; flush(): void } {
  let buffer = '';
  const emit = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    onLine(trimmed);
  };
  return {
    push(chunk: string): void {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        emit(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
      }
      // 缓冲上界（对端不换行时防内存膨胀）：超 4MiB 丢弃半截行，只记长度。
      if (buffer.length > 4 * 1024 * 1024) {
        onLine(JSON.stringify({ __truncated__: true, chars: buffer.length }));
        buffer = '';
      }
    },
    flush(): void {
      if (buffer.length > 0) {
        emit(buffer);
        buffer = '';
      }
    },
  };
}

/** 非 JSON 行（CLI 横幅/警告）：只记长度，不落原文（可能含路径/凭据提示）。 */
function parseWireLine(line: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { __non_object__: true, kind: Array.isArray(parsed) ? 'array' : typeof parsed };
  } catch {
    return { __non_json__: true, chars: line.length };
  }
}

/** 采集接缝只碰 stdin.write 与 stdout 的 data/end/close —— 按真实用法收最小面，
 *  替身（测试假子进程）不必实现整个 ChildProcess。 */
export interface TappableChild {
  stdin: Pick<ChildProcessWithoutNullStreams['stdin'], 'write'>;
  stdout: Pick<ChildProcessWithoutNullStreams['stdout'], 'on' | 'once' | 'off'>;
}

/**
 * 给已 spawn 的子进程挂采集（就地修改 `stdin.write`，不改其它字段）。
 * 返回解绑函数（测试/收尾用；生产中随进程退出自然失效）。
 */
export function tapChildProcessForRecording(
  child: TappableChild,
  recorder: RuntimeWireRecorder,
): () => void {
  const inbound = createLineTap((line) => {
    try {
      recorder.record('proc', 'in', parseWireLine(line));
    } catch {
      /* 采集旁路：不许影响读链路 */
    }
  });
  const outbound = createLineTap((line) => {
    try {
      recorder.record('proc', 'out', parseWireLine(line));
    } catch {
      /* 采集旁路：不许影响写链路 */
    }
  });

  const onStdout = (chunk: Buffer | string): void => {
    try {
      inbound.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    } catch {
      /* 同上 */
    }
  };
  const onStdoutEnd = (): void => {
    try {
      inbound.flush();
    } catch {
      /* 同上 */
    }
    child.stdout.off('data', onStdout);
  };
  child.stdout.on('data', onStdout);
  child.stdout.once('end', onStdoutEnd);
  child.stdout.once('close', onStdoutEnd);

  const originalWrite = child.stdin.write.bind(child.stdin);
  const patched = (...args: WriteArgs): boolean => {
    const chunk = args[0];
    try {
      outbound.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    } catch {
      /* 采集旁路 */
    }
    return originalWrite(...args);
  };
  child.stdin.write = patched as typeof child.stdin.write;

  return () => {
    child.stdout.off('data', onStdout);
    child.stdin.write = originalWrite;
  };
}

/** `createProcess` 工厂：spawn 参数与生产逐字段一致，仅在返回前挂采集。 */
export function createRuntimeRecordingProcess(
  spawnImpl: RuntimeSpawn,
  recorder: RuntimeWireRecorder,
): (options: RuntimeProcessOptions) => ChildProcessWithoutNullStreams {
  return (options: RuntimeProcessOptions): ChildProcessWithoutNullStreams => {
    const child = spawnImpl(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      shell: options.shell === true,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    tapChildProcessForRecording(child, recorder);
    return child;
  };
}
