/**
 * modelContextWindow 单测：目录 slug 与「用户实际选定的 model 值」不同形时的兜底。
 *
 * 事故背景（2026-09-24 手机端实测）：cc-switch 生成的 codex 目录里 9 条 slug **全带
 * 供应商前缀**（`wb:global:deepseek-v4.1-flash` / `deepseek:deepseek-flash`），而
 * `settings.engineDefaults.codex.modelId` 存的是短名 `deepseek-flash` → 精确匹配落空 →
 * 窗口 undefined → 切引擎预检判不了 tier（分母没了）、「正文全留」档静默消失（它的预算
 * 也是窗口的函数）。用户看到的正是「对话框里目标窗口显示 ——，且没有第三档」。
 */

import { describe, expect, it } from 'vitest';

import { windowByCatalogSlug } from './modelContextWindow';

interface M {
  slug: string;
  contextWindow?: number;
}
const slugOf = (m: M): string => m.slug;
const windowOf = (m: M): number | undefined => m.contextWindow;

describe('windowByCatalogSlug（精确优先 + 唯一后缀兜底）', () => {
  const catalog: M[] = [
    { slug: 'wb:global:deepseek-v4.1-flash', contextWindow: 1_000_000 },
    { slug: 'deepseek:deepseek-flash', contextWindow: 1_000_000 },
    { slug: 'deepseek:deepseek-v4-pro', contextWindow: 1_000_000 },
    { slug: 'wb:global:glm-5.3', contextWindow: 1_000_000 },
  ];

  it('精确命中优先（目录里就是全名时行为不变）', () => {
    expect(windowByCatalogSlug(catalog, 'wb:global:deepseek-v4.1-flash', slugOf, windowOf)).toBe(1_000_000);
    expect(windowByCatalogSlug(catalog, 'deepseek:deepseek-v4-pro', slugOf, windowOf)).toBe(1_000_000);
  });

  it('★ 短名未精确命中 → 唯一后缀命中（本次事故的修法）', () => {
    expect(windowByCatalogSlug(catalog, 'deepseek-flash', slugOf, windowOf)).toBe(1_000_000);
    expect(windowByCatalogSlug(catalog, 'glm-5.3', slugOf, windowOf)).toBe(1_000_000);
  });

  it('多义（同一短名有多个前缀）→ 不猜，维持 undefined', () => {
    const ambiguous: M[] = [
      { slug: 'a:x', contextWindow: 100 },
      { slug: 'b:x', contextWindow: 200 },
    ];
    expect(windowByCatalogSlug(ambiguous, 'x', slugOf, windowOf)).toBeUndefined();
    // 全名仍然精确命中（歧义只影响兜底那一支）
    expect(windowByCatalogSlug(ambiguous, 'b:x', slugOf, windowOf)).toBe(200);
  });

  it('目录里没有 → undefined（绝不编值）', () => {
    expect(windowByCatalogSlug(catalog, '不存在的模型', slugOf, windowOf)).toBeUndefined();
    expect(windowByCatalogSlug([], 'deepseek-flash', slugOf, windowOf)).toBeUndefined();
  });

  it('命中了条目但该条没报窗口 → undefined（不拿别人的窗口顶上）', () => {
    const noWin: M[] = [{ slug: 'wb:global:deepseek-flash' }];
    expect(windowByCatalogSlug(noWin, 'deepseek-flash', slugOf, windowOf)).toBeUndefined();
  });
});
