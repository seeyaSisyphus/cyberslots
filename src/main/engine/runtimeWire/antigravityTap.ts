/**
 * antigravityTap — antigravity（ACP/NDJSON over stdio）的运行期 wire 采集。
 *
 * 与 claude/codex 的差别：antigravity 的 `createProcess` 返回的是 **ACP 连接对象**，
 * 不是 `ChildProcess`。它的进程层已提供只读 `tap`（onWrite / onRead 原始 NDJSON 分片），
 * 这里把分片按行切开后交给 `RuntimeWireRecorder`。
 *
 * 方向约定：`out` = 适配器→引擎（onWrite，写 stdin），`in` = 引擎→适配器（onRead，读 stdout）。
 */
import type { RuntimeWireRecorder } from './recorder';

/** 单行切分器（字节分片 → 行；chunk 边界可能劈开一行）。 */
function createByteLineTap(onLine: (line: string) => void): (chunk: Uint8Array) => void {
  let buffer = '';
  return (chunk: Uint8Array): void => {
    buffer += Buffer.from(chunk).toString('utf8');
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.length > 0) onLine(line);
      index = buffer.indexOf('\n');
    }
    // 对端一直不换行时的上界：只记长度，防内存膨胀。
    if (buffer.length > 4 * 1024 * 1024) {
      onLine(JSON.stringify({ __truncated__: true, chars: buffer.length }));
      buffer = '';
    }
  };
}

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

/** 生成可直接塞进 `createAntigravityAcpProcess({ tap })` 的两个回调。 */
export function createAntigravityRuntimeTap(recorder: RuntimeWireRecorder): {
  onWrite: (chunk: Uint8Array) => void;
  onRead: (chunk: Uint8Array) => void;
} {
  const inbound = createByteLineTap((line) => {
    try {
      recorder.record('proc', 'in', parseWireLine(line));
    } catch {
      /* 采集旁路 */
    }
  });
  const outbound = createByteLineTap((line) => {
    try {
      recorder.record('proc', 'out', parseWireLine(line));
    } catch {
      /* 采集旁路 */
    }
  });
  return {
    onWrite: (chunk: Uint8Array): void => {
      try {
        outbound(chunk);
      } catch {
        /* 采集旁路 */
      }
    },
    onRead: (chunk: Uint8Array): void => {
      try {
        inbound(chunk);
      } catch {
        /* 采集旁路 */
      }
    },
  };
}
