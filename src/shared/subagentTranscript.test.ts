/**
 * `captureTaskPrompt`（子代理任务书捕获，双端 + 各引擎唯一真源）单测。
 * 覆盖四条验收线：① 非字面字符串 / 空串不产出字段（绝不 String(value) 兜成
 * `[object Object]`、绝不产出空任务书让卡片展开区空一块）；② 正常字符串 trim
 * 后原样产出且显式给出 `taskPromptTruncated: false`；③ 超长按 truncateMiddle
 * 截到 TASK_PROMPT_MAX（头 + … + 尾）并显式置 true；④ 边界值恰为上限时不截断。
 */
import { describe, expect, it } from 'vitest';

import { captureTaskPrompt, TASK_PROMPT_MAX, truncateMiddle } from './subagentTranscript';

describe('captureTaskPrompt 子代理任务书捕获', () => {
  it('非字面字符串一律不产出字段（结构化派发 / 数字 / null / undefined）', () => {
    expect(captureTaskPrompt(undefined)).toBeUndefined();
    expect(captureTaskPrompt(null)).toBeUndefined();
    expect(captureTaskPrompt(42)).toBeUndefined();
    expect(captureTaskPrompt(true)).toBeUndefined();
    expect(captureTaskPrompt(['派发'])).toBeUndefined();
    expect(captureTaskPrompt({ prompt: '派发' })).toBeUndefined();
  });

  it('空串 / 纯空白不产出字段（宁可缺字段也不要空任务书）', () => {
    expect(captureTaskPrompt('')).toBeUndefined();
    expect(captureTaskPrompt('   ')).toBeUndefined();
    expect(captureTaskPrompt('\n\t  \r\n')).toBeUndefined();
  });

  it('正常任务书 trim 后原样产出，并显式给出未截断布尔', () => {
    expect(captureTaskPrompt('  审计 SessionManager 的重试链  ')).toEqual({
      taskPrompt: '审计 SessionManager 的重试链',
      taskPromptTruncated: false,
    });
  });

  it('上限足够容纳真实长任务书：10KB 级派发任务书不截断（绝对断言，防上限被调回过小）', () => {
    // 回归锚点：竞赛定稿类任务书（用户原话 + 两份选手方案）实测 8.2KB，曾被 8KB 上限
    // 拦腰截断、手机端打出「派发任务内容已截断」。这里用**绝对长度**断言（不随常量缩放），
    // 上限一旦被调回 ≤10KB 这条即红 —— 其余用例都相对 TASK_PROMPT_MAX 取值，锁不住这一点。
    const REALISTIC_PROMPT = 12 * 1024;
    const captured = captureTaskPrompt('x'.repeat(REALISTIC_PROMPT));
    expect(captured?.taskPromptTruncated).toBe(false);
    expect(captured?.taskPrompt.length).toBe(REALISTIC_PROMPT);
    expect(TASK_PROMPT_MAX).toBeGreaterThanOrEqual(REALISTIC_PROMPT);
  });

  it('恰为上限不截断；超一字符即截断且显式置 true', () => {
    const exact = 'x'.repeat(TASK_PROMPT_MAX);
    expect(captureTaskPrompt(exact)).toEqual({ taskPrompt: exact, taskPromptTruncated: false });

    const over = `${'x'.repeat(TASK_PROMPT_MAX)}TAIL`;
    const capped = captureTaskPrompt(over);
    expect(capped?.taskPromptTruncated).toBe(true);
    expect(capped?.taskPrompt).toBe(truncateMiddle(over, TASK_PROMPT_MAX));
    // 头 + … + 尾：总长 = 上限 + 1（省略号），尾部结论保留。
    expect(capped!.taskPrompt.length).toBe(TASK_PROMPT_MAX + 1);
    expect(capped!.taskPrompt).toContain('…');
    expect(capped!.taskPrompt.endsWith('TAIL')).toBe(true);
  });
});
