/**
 * stdioLines — 子进程 stdout 行帧器（codex / claude / omp 三份行缓冲的唯一真源）。
 *
 * 只做三件事：按 `\n` 切行、残 buffer 上限、溢出回调。**不做** trim / CR 剥离 /
 * 空行过滤 / JSON.parse / 畸形帧留账 / turnId 分派 / rpc_chunk 重组 —— 这些留在
 * 各调用方（三家的帧语义各不相同，收进来就会变成第二个协议层）。
 *
 * 不变式（回归锚点见 stdioLines.test.ts）：
 *   · 只按 `\n` 切分，跨 chunk 不丢字节（`\r` 原样留在行尾，是否剥离由调用方决定）；
 *   · 完整行按到达顺序**同步**回调 onLine；空行也照常回调（由调用方自行跳过）；
 *   · 残 buffer（最后一个 `\n` 之后）按 **UTF-8 字节**计量：超过 maxBufferedBytes
 *     时只丢残 buffer —— 已切出的完整行不受影响、buffer 归零、onOverflow 恰好一次
 *     （同一段残 buffer 不会在后续 push 里重复上报）；
 *   · 回调不包 try/catch —— 调用方的异常照常抛出（吞掉会把解析失败伪装成静默丢帧）；
 *   · maxBufferedBytes 每次 push 读取（不是构造时快照），调用方可跟随协商值调整
 *     （omp 的 `ready.maxFrameBytes` 就是握手后才读到的）。
 */

export interface StdioLineReaderOpts {
  /** 残 buffer 上限（UTF-8 字节）。恰等于上限不算溢出，超过才丢。 */
  maxBufferedBytes: number;
  /** 残 buffer 超限：已切出的完整行已交付，残 buffer 已归零。 */
  onOverflow: (bufferedBytes: number) => void;
  /** 一个完整行（不含 `\n`；`\r` 与空白原样保留）。 */
  onLine: (line: string) => void;
}

export interface StdioLineReader {
  push(chunk: string): void;
  reset(): void;
  bufferedBytes(): number;
}

export function createStdioLineReader(opts: StdioLineReaderOpts): StdioLineReader {
  let buffer = '';
  return {
    push(chunk: string): void {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        opts.onLine(line);
      }
      const bytes = Buffer.byteLength(buffer, 'utf8');
      if (bytes > opts.maxBufferedBytes) {
        // 先归零再回调：记账侧即使抛错也不会把毒 buffer 留给下一次 push。
        buffer = '';
        opts.onOverflow(bytes);
      }
    },
    reset(): void {
      buffer = '';
    },
    bufferedBytes(): number {
      return Buffer.byteLength(buffer, 'utf8');
    },
  };
}
