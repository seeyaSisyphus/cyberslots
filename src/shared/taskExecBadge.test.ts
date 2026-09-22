/**
 * taskExecBadge 单测 —— 双端共用的执行态微标判据（桌面/手机消费同一份源码）。
 *
 * 钉住的契约（用户裁定 2026-09-22）：
 *   ① 只有**运行中**才有标；结束后一律清标不留痕；
 *   ② 无终态通道（detached）的卡用中性词面「已派发 · 不再跟踪」，绝不复用「后台」词面；
 *   ③ 等待卡（bgWait/wait）不是执行卡，永不渲染执行态微标。
 */
import { describe, expect, it } from 'vitest';

import { TASK_EXEC_BADGE_KEYS, taskExecBadge } from './taskExecBadge';

describe('taskExecBadge —— 子代理任务卡执行态微标判据', () => {
  it('后台子代理运行中 → bg-running', () => {
    expect(taskExecBadge({ background: true }, 'running')).toBe('bg-running');
  });

  it('后台子代理结束 → none（清标不留痕，绝不与运行态共用词面）', () => {
    expect(taskExecBadge({ background: true }, 'settled')).toBe('none');
  });

  it('无终态通道（detached）运行中 → bg-detached', () => {
    expect(taskExecBadge({ tracking: 'detached' }, 'running')).toBe('bg-detached');
  });

  it('无终态通道的卡结束 → none', () => {
    expect(taskExecBadge({ tracking: 'detached' }, 'settled')).toBe('none');
  });

  it('前台卡（无 background / 无 detached / tracking=live）→ none', () => {
    expect(taskExecBadge({}, 'running')).toBe('none');
    expect(taskExecBadge({ tracking: 'live' }, 'running')).toBe('none');
    expect(taskExecBadge(undefined, 'running')).toBe('none');
  });

  it('等待卡优先于一切 → none（沙漏卡不是执行卡）', () => {
    expect(taskExecBadge({ background: true, wait: true }, 'running')).toBe('none');
    expect(taskExecBadge({ tracking: 'detached', wait: true }, 'running')).toBe('none');
  });

  it('两字段同时出现时 background 优先（取值顺序是契约的一部分）', () => {
    expect(taskExecBadge({ background: true, tracking: 'detached' }, 'running')).toBe('bg-running');
  });

  it('两态文案键齐备（各端字典同名键，缺一即类型报错）', () => {
    for (const kind of ['bg-running', 'bg-detached'] as const) {
      expect(TASK_EXEC_BADGE_KEYS[kind].label).toBeTruthy();
      expect(TASK_EXEC_BADGE_KEYS[kind].tip).toBeTruthy();
    }
  });
});
