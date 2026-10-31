/**
 * awaitEngineTreeExit 测试：
 *  - 进程已退出（exitCode 非空）→ 立即返回，不挂监听；
 *  - 进程未退出 → 挂起直到 'exit' 事件才放行（热重启串行等死透语义）；
 *  - 迟迟不退出 → 超时兜底放行，永不悬挂。
 */
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { awaitEngineTreeExit, killEngineTree } from './killTree';

function fakeChild(exitCode: number | null): ChildProcess {
  const ee = new EventEmitter() as ChildProcess;
  (ee as { exitCode: number | null }).exitCode = exitCode;
  return ee;
}

describe('awaitEngineTreeExit', () => {
  it('已退出的进程立即返回', async () => {
    const child = fakeChild(0);
    await expect(awaitEngineTreeExit(child, 50)).resolves.toBeUndefined();
    expect(child.listenerCount('exit')).toBe(0);
  });

  it("未退出的进程挂起直到 'exit' 才放行", async () => {
    const child = fakeChild(null);
    let resolved = false;
    const p = awaitEngineTreeExit(child, 1_000).then(() => {
      resolved = true;
    });
    // 没发 exit 前不得放行（给微任务/定时器一轮机会）。
    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toBe(false);
    child.emit('exit', 1, null);
    await p;
    expect(resolved).toBe(true);
    expect(child.listenerCount('exit')).toBe(0);
  });

  it('迟迟不退出时超时兜底放行', async () => {
    const child = fakeChild(null);
    const started = Date.now();
    await awaitEngineTreeExit(child, 40);
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
    expect(child.listenerCount('exit')).toBe(0);
  });
});

describe('killEngineTree 门面', () => {
  it('保持既有两参数签名（fn.length = 2），已退出目标安全短路', () => {
    expect(killEngineTree.length).toBe(2);
    const child = fakeChild(0);
    expect(() => killEngineTree(child)).not.toThrow();
    expect(child.listenerCount('error')).toBe(0);
  });
});
