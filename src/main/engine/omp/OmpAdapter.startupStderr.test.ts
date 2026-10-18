/**
 * 启动失败的可诊断性回归（2026-10-17 实机事故）。
 *
 * 事故：某会话落盘的 `modelId` 已被 provider 下线（`wb/global:deepseek-v4.1-flash`），
 * omp 启动时打印 `Model "…" not found. Run "omp models" …` 后 exit 1；ACP 层只报
 * `ACP connection closed`，而启动失败路径又会先 dispose（exit 回调被短路）——
 * 真因在日志与 UI 里同时消失，用户只能看到一句无从下手的握手失败。
 *
 * 本文件钉两件事：
 *  ① `withStartupStderr` 把 stderr 尾巴并进错误消息（幂等）；
 *  ② 无 stderr 时不改原错误（不伪造真因）。
 */
import { describe, expect, it } from 'vitest';

import { OmpAdapter } from './OmpAdapter';

type Internals = {
  stderrTail: string[];
  withStartupStderr(err: unknown): Error;
};

const make = (): Internals => {
  const adapter = new OmpAdapter({ cwd: '.' }, () => undefined);
  return adapter as unknown as Internals;
};

describe('OmpAdapter 启动失败的 stderr 透出', () => {
  it('★ stderr 尾巴并入错误消息（真因不再只剩 "ACP connection closed"）', () => {
    const as = make();
    as.stderrTail.push('Model "wb/global:deepseek-v4.1-flash" not found. Run "omp models" to see available models.');
    const out = as.withStartupStderr(new Error('ACP connection closed'));
    expect(out.message).toContain('ACP connection closed');
    expect(out.message).toContain('Model "wb/global:deepseek-v4.1-flash" not found');
  });

  it('幂等：首行已在消息里 → 不重复拼', () => {
    const as = make();
    const line = 'Model "x/y" not found.';
    as.stderrTail.push(line);
    const once = as.withStartupStderr(new Error(`ACP connection closed\n${line}`));
    expect(once.message.split(line).length - 1).toBe(1);
  });

  it('无 stderr → 原错误原样返回（不伪造真因）', () => {
    const as = make();
    const err = new Error('ACP connection closed');
    expect(as.withStartupStderr(err)).toBe(err);
  });
});
