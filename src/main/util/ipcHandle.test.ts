/**
 * summarizeIpcArgs 单测 —— IPC 失败日志的入参摘要口径。
 *
 * 契约（用户裁决：失败必须可定位，但不得把正文/密钥写进日志）：
 *  - 字段名全量保留（定位靠它）；
 *  - 值只有「ASCII 无空白短串」（id / 路径 / URL / 枚举）原样记；
 *  - 含 CJK 或空白的字符串（正文、消息流）只记长度；
 *  - 数组记长度 + 前两项，嵌套深度封顶 3。
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { ipcMain } from 'electron';

import { log } from '../log/logger';
import { handleIpc, summarizeIpcArgs } from './ipcHandle';

describe('summarizeIpcArgs — 可定位但不记正文', () => {
  it('标识/路径类字段原样保留（定位价值所在）', () => {
    const out = summarizeIpcArgs([
      { sessionId: 's-1a2b', path: 'D:\\proj\\src\\a.ts', mode: 'work', count: 3, hard: true },
    ]) as Array<Record<string, unknown>>;
    expect(out[0]).toEqual({
      sessionId: 's-1a2b',
      path: 'D:\\proj\\src\\a.ts',
      mode: 'work',
      count: 3,
      hard: true,
    });
  });

  it('正文/消息流只记长度：CJK、含空格英文、超长串一律降级', () => {
    const out = summarizeIpcArgs([
      { text: '帮我把这段代码重构一下', prompt: 'refactor this module please', url: 'x'.repeat(300) },
    ]) as Array<Record<string, unknown>>;
    expect(out[0]).toEqual({
      text: { len: '帮我把这段代码重构一下'.length },
      prompt: { len: 'refactor this module please'.length },
      url: { len: 300 },
    });
  });

  it('密钥类字段名退化为长度（不依赖下游 logger 打码）', () => {
    const out = summarizeIpcArgs([{ password: 'hunter2', hostSecret: 'deadbeefcafe', apiToken: 'abcd1234' }]) as Array<
      Record<string, unknown>
    >;
    expect(out[0]).toEqual({
      password: { len: 7 },
      hostSecret: { len: 12 },
      apiToken: { len: 8 },
    });
  });

  it('数组记长度 + 前两项；嵌套深度封顶 3', () => {
    const out = summarizeIpcArgs([[{ id: 'a' }, { id: 'b' }, { id: 'c' }], [{ a: [{ b: [{ c: 1 }] }] }]]) as Array<
      Record<string, unknown>
    >;
    expect(out[0]).toEqual({ arr: 3, head: [{ id: 'a' }, { id: 'b' }] });
    expect(JSON.stringify(out[1])).toContain('<deep>');
  });

  it('裸字符串：ASCII 无空白短串原样，其余只记长度；null/undefined 保持原值', () => {
    const out = summarizeIpcArgs(['web-3', '这是一段中文', null, undefined]) as unknown[];
    expect(out[0]).toBe('web-3');
    expect(out[1]).toEqual({ len: 6 });
    expect(out[2]).toBeNull();
    expect(out[3]).toBeUndefined();
  });

  it('循环引用入参不得让摘要无限递归（标识名字段的深度不能被归零）', () => {
    // Electron 的 structured clone 保留循环引用，渲染层真能传出这种形状。
    // 标识名字段走 locatorOrLen，若那里把 depth 重置为 0，环就永远走不到封顶。
    const a: Record<string, unknown> = {};
    const b: Record<string, unknown> = { url: a };
    a.url = b;
    let out: unknown;
    expect(() => {
      out = summarizeIpcArgs([a]);
    }).not.toThrow();
    expect(JSON.stringify(out)).toContain('<deep>');
  });
});

/** handler 失败路径：错误对象本身要落进日志（不能只留通道名与入参）。 */
describe('handleIpc — 失败日志', () => {
  const registered = (): ((e: unknown, ...args: unknown[]) => Promise<unknown>) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ipcMain.handle as any).mock.calls.at(-1)[1];

  it('非 Error 抛值也原样交给 logger（旧实现如此，serializeErr 支持任意值）', async () => {
    handleIpc('t:throwString', () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw 'boom-string';
    });
    await expect(registered()({}, 'arg1')).rejects.toBe('boom-string');
    // scope 缺省为 'ipc'（非通道名）；通道名始终在 data.channel 里，定位不受阻。
    expect(log.error).toHaveBeenLastCalledWith('ipc', 'handler failed', expect.anything(), 'boom-string');
  });

  it('Error 抛值原样回抛渲染层，并带 scope 落日志', async () => {
    const err = new Error('nope');
    handleIpc('t:throwErr', () => Promise.reject(err), 'web');
    await expect(registered()({})).rejects.toBe(err);
    expect(log.error).toHaveBeenLastCalledWith('web', 'handler failed', expect.anything(), err);
  });

  it('通道可覆盖参数摘要：授权码与 localhost 回调 URL 均不进入日志', async () => {
    const secret = '4/test-only-authorization-code';
    const input = `http://localhost:12345/callback?code=${secret}&state=test`;
    handleIpc('t:auth', () => { throw new Error('invalid authorization'); }, 'ipc', (args) => [
      { slot: args[0], input: { len: typeof args[1] === 'string' ? args[1].length : 0 } },
    ]);
    await expect(registered()({}, 2, input)).rejects.toThrow('invalid authorization');
    const call = vi.mocked(log.error).mock.calls.at(-1);
    expect(call?.[2]).toEqual({
      channel: 't:auth',
      args: [{ slot: 2, input: { len: input.length } }],
    });
    expect(JSON.stringify(call)).not.toContain(secret);
    expect(JSON.stringify(call)).not.toContain(input);
  });
});
