/**
 * @vitest-environment jsdom
 *
 * 桌面端子代理任务卡「类别徽标」契约单测：
 *  ① 有 agentType → 卡头渲染 emoji + 显示名（命中内置角色表）；
 *  ② 未命中 → ◇ + 原文（不伪造角色映射）；
 *  ③ 缺省 / 空白 → 不渲染任何徽标（旧卡零变化，且不出现占位符）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { ENGINE_GLYPH_PATHS } from '@shared/engineGlyphs';
import MessageItem from './MessageItem';
import type { UnifiedMessage } from '../../../shared/types';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

function taskMsg(agentType?: string, title = '审计代码', sub?: Record<string, unknown>, extra?: Record<string, unknown>, overrides?: Partial<UnifiedMessage>): UnifiedMessage {
  return {
    kind: 'tool_call',
    id: 'm-task-1',
    turnId: 1,
    toolCallId: 'tc-1',
    title,
    toolName: 'task',
    toolKind: 'task',
    status: 'completed',
    createdAt: 1,
    content: { subagent: { model: 'haiku', ...(agentType === undefined ? {} : { agentType }), ...(sub ?? {}) }, ...(extra ?? {}) },
    ...(overrides ?? {}),
  } as UnifiedMessage;
}

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="test-session" />);
  });
  return host;
}

describe('桌面端任务卡类别徽标', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  it('命中内置角色 → 🔍 + 显示名，与模型徽标并存', async () => {
    const host = await render(taskMsg('explore'));
    expect(host.textContent).toContain('🔍');
    expect(host.textContent).toContain('Explore'); // 引擎内置台账优先于别家同 slug 角色
    expect(host.textContent).toContain('haiku');
  });

  it('未命中 → ◇ + 原文', async () => {
    const host = await render(taskMsg('my-custom-agent'));
    expect(host.textContent).toContain('◇ my-custom-agent');
  });

  it('缺省与空白类别不渲染徽标（旧卡零变化）', async () => {
    for (const value of [undefined, '   ']) {
      const host = await render(taskMsg(value));
      expect(host.textContent).not.toContain('◇');
      expect(host.textContent).not.toContain('🔍');
      expect(host.textContent).toContain('审计代码');
    }
  });

  it('卡标题已以类别名开头 → 不重复渲染徽标（模型徽标位不再被同字占住）', async () => {
    const host = await render(taskMsg('explore', 'explore · 盘点 shared 层'));
    expect(host.textContent).toContain('explore · 盘点 shared 层');
    expect(host.textContent).not.toContain('🔍');
  });
});

describe('桌面端任务卡模型徽标：来源诚实标记', () => {
  it('引擎未下发任务书 → 展开区显示中性占位（不留白、不猜内容）', async () => {
    const host = await render(taskMsg(undefined, '审计代码', undefined, { taskPromptMissing: true }));
    // 占位在展开区：卡片本身可展开（hasDetail 纳入该标记），先点头部再断言。
    await act(async () => { host.querySelector('button')?.click(); });
    expect(host.textContent).toContain('引擎未下发任务书'); // 桌面测试环境为 zh 词典
  });

  it('角色绑定推断（configured）→ 同样 ≈ 前缀（与继承推断同形不同因）', async () => {
    const host = await render(taskMsg(undefined, '审计代码', { model: 'gpt-5.2-codex', modelSource: 'configured' }));
    expect(host.textContent).toContain('≈ gpt-5.2-codex');
    expect(host.textContent).not.toContain('⚠');
  });


  it('推断模型（引擎未回报实际值）→ ≈ 前缀 + 弱化色', async () => {
    const host = await render(taskMsg(undefined, '审计代码', { model: 'deepseek-flash', modelSource: 'inherited' }));
    expect(host.textContent).toContain('≈ deepseek-flash');
  });

  it('引擎自报模型 → 原样展示，绝不加推断标记', async () => {
    const host = await render(taskMsg(undefined, '审计代码', { model: 'k3-256k[1M]', modelSource: 'engine' }));
    expect(host.textContent).toContain('k3-256k[1M]');
    expect(host.textContent).not.toContain('≈');
  });

  it('漂移对账（配置值被改写）→ 中性「配置 → 实际」+ 提示，不带 ⚠ 报警符且不套推断标记', async () => {
    const host = await render(taskMsg(undefined, '审计代码', { model: 'other-model', configured: 'haiku', drift: true }));
    expect(host.textContent).toContain('haiku → other-model');
    expect(host.textContent).not.toContain('⚠');
    expect(host.textContent).not.toContain('≈');
    const badge = Array.from(host.querySelectorAll('span')).find((x) => (x.textContent ?? '').includes('haiku → other-model'));
    expect(badge?.className).not.toContain('text-warn');
    expect(badge?.className).toContain('text-ink-soft'); // 正向钉死中性墨色：换任何警示色都会红
  });

  it('有 configured 但未漂移 → 不加警示（对账字段本身不制造噪声）', async () => {
    const host = await render(taskMsg(undefined, '审计代码', { model: 'mapped-haiku', configured: 'haiku', drift: false }));
    expect(host.textContent).toContain('mapped-haiku');
    expect(host.textContent).not.toContain('⚠');
  });

  it('多模型链（modelsUsed）优先，且不套推断标记（引擎已给出实测链路）', async () => {
    const host = await render(taskMsg(undefined, '审计代码', { model: 'deepseek-flash', modelsUsed: ['a', 'b'], modelSource: 'inherited' }));
    expect(host.textContent).toContain('a→b');
    expect(host.textContent).not.toContain('≈');
  });
});
describe('桌面端任务卡执行态微标（运行中 / 已派发不跟踪 / 结束无标）', () => {
  it('后台子代理运行中 → 金色「后台」微标（词面不含「运行中」，运行态由星轨动效承载）', async () => {
    const host = await render(taskMsg(undefined, '扫描任务', undefined, { background: true }, { status: 'in_progress' }));
    const badge = host.querySelector('[data-badge="subagent-bg"]');
    expect(badge?.getAttribute('data-badge-kind')).toBe('bg-running');
    expect(badge?.textContent).toContain('后台');
    // 反例自检：把词面改回 '后台 · 运行中' 即红 —— 运行态已由卡头星轨公转 + 底缘
    // card-sweep 表达（badge 可见 ⟹ active && !wait ⟹ 动效必然在跑），文案不重复。
    expect(badge?.textContent).not.toContain('运行中');
    expect(badge?.className).toContain('bg-accent/10');
    // 描边必须画在盒内（`ring-inset`）：`ring-1` 是 box-shadow，绘制在 border-box 之外
    // （每边 +1px），而同一行的角色/模型 chip 没有 ring —— 微标会比邻居大 2px
    // （用户实拍「这个后台标签没必要比旁边标签大吧？」）。像素实测：去掉 ring-inset
    // 绘制盒 17 device px vs 邻居 15；加上后三者同为 15。
    // 反例自检：删掉 `ring-inset` 即红（实测见 scripts/subagent-badge-probe.cjs --revert-ring）。
    expect(badge?.className).toContain('ring-inset');
    // 与微标同时在场：星轨公转动效必须在运行期存在（「运行中」从词面移除的前提）。
    expect(host.querySelector('.engine-orbit-ring')).toBeTruthy();
  });

  it('后台子代理结束后 → 清标不留痕（同一张卡不留灰标）', async () => {
    const host = await render(taskMsg(undefined, '扫描任务', undefined, { background: true }, { status: 'completed' }));
    expect(host.querySelector('[data-badge="subagent-bg"]')).toBeNull();
    expect(host.textContent).not.toContain('后台');
  });

  it('无终态通道（bgTracking=detached）运行中 → 中性「已派发 · 不再跟踪」微标', async () => {
    const host = await render(taskMsg(undefined, '调研方案', undefined, { bgTracking: 'detached', receipt: true }, { status: 'in_progress' }));
    const badge = host.querySelector('[data-badge="subagent-bg"]');
    expect(badge?.getAttribute('data-badge-kind')).toBe('bg-detached');
    expect(badge?.textContent).toContain('不再跟踪');
    expect(badge?.className).toContain('bg-bg-hover');
  });

  it('无终态通道的卡结束后 → 同样清标（终态与运行态绝不共用词面）', async () => {
    const host = await render(taskMsg(undefined, '调研方案', undefined, { bgTracking: 'detached', receipt: true }, { status: 'completed' }));
    expect(host.querySelector('[data-badge="subagent-bg"]')).toBeNull();
  });

  it('无终态通道的卡终态 → 徽标清掉，展开区仍留常驻说明（不停在"已完成"的假象上）', async () => {
    const host = await render(taskMsg(undefined, '调研方案', undefined, { bgTracking: 'detached', receipt: true }, { status: 'completed' }));
    expect(host.querySelector('[data-badge="subagent-bg"]')).toBeNull();
    await act(async () => { host.querySelector('button')?.click(); });
    expect(host.textContent).toContain('引擎不提供该子代理的终态与内部过程');
  });

  it('回合结束兜底收敛的卡 → 展开区留一行"可能仍在跑"的说明（"已完成"不得被读成引擎确认）', async () => {
    const host = await render(taskMsg(undefined, '调研方案', undefined, { bgFallbackSettled: true }, { status: 'completed' }));
    await act(async () => { host.querySelector('button')?.click(); });
    expect(host.textContent).toContain('已按回合结束兜底收尾');
  });

  it('重启兜底收尾的后台子代理卡不再显示运行中', async () => {
    const host = await render(taskMsg(undefined, '调研方案', undefined, { background: true, bgFallbackSettled: true }, { status: 'in_progress' }));
    expect(host.querySelector('[data-badge="subagent-bg"]')).toBeNull();
    expect(host.querySelector('.engine-orbit-ring')).toBeNull();
    expect(host.textContent).toContain('状态未知');
    await act(async () => { host.querySelector('button')?.click(); });
    expect(host.textContent).toContain('已按回合结束兜底收尾');
    expect(host.textContent).not.toContain('引擎未回报该子代理的用量');
  });

  it('引擎未回报用量的终态子代理卡 → 展开区一行中性说明（不留空白）', async () => {
    const host = await render(taskMsg(undefined, '审计代码', { model: 'haiku' }, undefined, { status: 'completed' }));
    await act(async () => { host.querySelector('button')?.click(); });
    expect(host.textContent).toContain('引擎未回报该子代理的用量');
  });

  it('已回报用量 / 派发回执卡 → 不挂该说明（不制造噪声）', async () => {
    const withStats = await render(taskMsg(undefined, '审计代码', { model: 'haiku', stats: { totalTokens: 100 } }, undefined, { status: 'completed' }));
    await act(async () => { withStats.querySelector('button')?.click(); });
    expect(withStats.textContent).not.toContain('引擎未回报该子代理的用量');
    const receipt = await render(taskMsg(undefined, '调研方案', { model: 'haiku' }, { receipt: true }, { status: 'completed' }));
    expect(receipt.textContent).not.toContain('引擎未回报该子代理的用量');
  });

  it('前台同步子代理（无 background / 无 detached）→ 不渲染微标', async () => {
    const host = await render(taskMsg(undefined, '同步任务', undefined, undefined, { status: 'in_progress' }));
    expect(host.querySelector('[data-badge="subagent-bg"]')).toBeNull();
  });

  it('等待卡（bgWait）即便带 background 也不渲染子代理微标（仅沙漏）', async () => {
    const host = await render(taskMsg(undefined, '等待长任务', undefined, { background: true, bgWait: true }, { status: 'in_progress' }));
    expect(host.querySelector('[data-badge="subagent-bg"]')).toBeNull();
  });
});

describe('桌面端任务卡完成态视觉区分与诚实性边界（契约 29）', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  const iconCircle = (host: HTMLElement): HTMLElement | null =>
    host.querySelector('span[aria-hidden].rounded-full') as HTMLElement | null;

  it('真完成态：左侧 Bot 圆片纯净中性（bg-bg-hover + text-ink，不变绿），右侧显示淡绿对号「已完成」', async () => {
    const host = await render(taskMsg(undefined, '审计任务', { model: 'deepseek-flash' }, undefined, { status: 'completed' }));
    expect(host.querySelector('.engine-orbit-ring')).toBeNull();
    const circle = iconCircle(host);
    expect(circle?.classList.contains('bg-bg-hover')).toBe(true);
    expect(circle?.classList.contains('text-ink')).toBe(true);
    expect(circle?.classList.contains('text-ink-faint')).toBe(false);
    expect(circle?.classList.contains('subagent-done-avatar')).toBe(false);
    expect(circle?.className).not.toContain('ring-');
    const badge = host.querySelector('[data-badge="subagent-terminal"]');
    expect(badge?.getAttribute('data-badge-kind')).toBe('done');
    expect(badge?.className).toContain('subagent-done-text');
    expect(badge?.querySelector('.lucide-circle-check')).toBeTruthy();
    expect(badge?.textContent).toContain('已完成');
  });

  it('进行态：不渲染终态徽标，不占标题空间', async () => {
    const host = await render(taskMsg(undefined, '扫描任务', undefined, undefined, { status: 'in_progress' }));
    expect(host.querySelector('.engine-orbit-ring')).toBeTruthy();
    expect(host.querySelector('[data-badge="subagent-terminal"]')).toBeNull();
    expect(host.textContent).not.toContain('已完成');
    expect(host.textContent).not.toContain('Done');
  });

  it('异常与取消：失败红底红字 Failed、取消中性灰底 Canceled', async () => {
    const failed = await render(taskMsg(undefined, '失败任务', undefined, undefined, { status: 'failed' }));
    expect(iconCircle(failed)?.className).toContain('bg-err/10');
    expect(iconCircle(failed)?.className).toContain('text-err');
    const failedBadge = failed.querySelector('[data-badge="subagent-terminal"]');
    expect(failedBadge?.getAttribute('data-badge-kind')).toBe('failed');
    expect(failedBadge?.textContent).toBe('Failed');

    const canceled = await render(taskMsg(undefined, '取消任务', undefined, undefined, { status: 'canceled' }));
    expect(iconCircle(canceled)?.classList.contains('bg-bg-hover')).toBe(true);
    expect(iconCircle(canceled)?.classList.contains('text-ink-faint')).toBe(true);
    expect(iconCircle(canceled)?.classList.contains('text-ink')).toBe(false);
    expect(iconCircle(canceled)?.classList.contains('subagent-done-avatar')).toBe(false);
    const canceledBadge = canceled.querySelector('[data-badge="subagent-terminal"]');
    expect(canceledBadge?.getAttribute('data-badge-kind')).toBe('canceled');
    expect(canceledBadge?.textContent).toBe('Canceled');
  });

  it('诚实性边界：bgFallbackSettled / detached / receipt / proposed 绝不亮绿标', async () => {
    const fallback = await render(taskMsg(undefined, '兜底任务', undefined, { bgFallbackSettled: true }, { status: 'completed' }));
    expect(iconCircle(fallback)?.classList.contains('text-ink-faint')).toBe(true);
    expect(iconCircle(fallback)?.classList.contains('text-ink')).toBe(false);
    expect(iconCircle(fallback)?.classList.contains('subagent-done-avatar')).toBe(false);
    expect(fallback.querySelector('[data-badge="subagent-terminal"]')?.getAttribute('data-badge-kind')).toBe('unknown');
    expect(fallback.textContent).not.toContain('已完成');

    for (const [extra, status] of [
      [{ bgTracking: 'detached' }, 'completed'],
      [{ receipt: true }, 'completed'],
      [{}, 'proposed'],
    ] as const) {
      const host = await render(taskMsg(undefined, '边界任务', undefined, { ...extra }, { status }));
      expect(iconCircle(host)?.classList.contains('bg-bg-hover')).toBe(true);
      expect(iconCircle(host)?.classList.contains('text-ink-faint')).toBe(true);
      expect(iconCircle(host)?.classList.contains('text-ink')).toBe(false);
      expect(iconCircle(host)?.classList.contains('subagent-done-avatar')).toBe(false);
      expect(host.querySelector('[data-badge="subagent-terminal"]')).toBeNull();
      expect(host.textContent).not.toContain('已完成');
      expect(host.textContent).not.toContain('Done');
    }
  });
});

describe('桌面端跨引擎子代理卡（xagent · 方案 A1）', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  const iconCircle = (host: HTMLElement): HTMLElement | null =>
    host.querySelector('span[aria-hidden].rounded-full') as HTMLElement | null;

  const xagentMsg = (
    agentType: string | undefined,
    status: Extract<UnifiedMessage, { kind: 'tool_call' }>['status'],
    extra?: Record<string, unknown>,
    sub?: Record<string, unknown>,
  ): UnifiedMessage =>
    taskMsg(
      agentType,
      '跨引擎审核',
      { name: 'Principal Auditor', model: 'minimax/MiniMax-M4', configured: 'fable', drift: true, ...(sub ?? {}) },
      { background: true, ...(extra ?? {}) },
      { toolName: 'xagent', status },
    );

  it('进行中与完成后均画目标引擎字形，且不再渲染冗余 ◇ Claude Code 徽标', async () => {
    const running = await render(xagentMsg('Claude Code', 'in_progress'));
    const runCircle = iconCircle(running)!;
    expect(running.querySelector('.lucide-bot')).toBeNull();
    expect(runCircle.querySelector('path')?.getAttribute('d')).toBe(ENGINE_GLYPH_PATHS.claude);
    expect(runCircle.className).toContain('text-ink');
    expect(running.querySelector('.engine-orbit-ring')).toBeTruthy();
    expect(running.textContent).not.toContain('Claude Code');
    expect(running.textContent).not.toContain('◇');
    expect(running.textContent).toContain('Principal Auditor');
    expect(running.textContent).toContain('fable → minimax/MiniMax-M4');

    const done = await render(xagentMsg('Claude Code', 'completed'));
    const doneCircle = iconCircle(done)!;
    expect(done.querySelector('.lucide-bot')).toBeNull();
    expect(doneCircle.querySelector('path')?.getAttribute('d')).toBe(ENGINE_GLYPH_PATHS.claude);
    expect(doneCircle.className).toContain('xagent-done-avatar');
    expect(doneCircle.className).not.toContain('subagent-done-avatar');
    expect(doneCircle.className).not.toContain('ring-');
    expect(doneCircle.querySelector('svg')?.style.color).toContain('--claude-brand');
    expect(done.querySelector('.engine-orbit-ring')).toBeNull();
    expect(done.querySelector('[data-badge="subagent-terminal"]')?.className).toContain('subagent-done-text');
    expect(done.textContent).toContain('已完成');
    expect(done.textContent).not.toContain('Claude Code');
  });

  it('单色引擎字形（Kimi Code）从进行态到完成态保持 var(--ink) 不变色，且完成圆片无绿环', async () => {
    const running = await render(xagentMsg('Kimi Code', 'in_progress'));
    const runCircle = iconCircle(running)!;
    const runSvg = runCircle.querySelector('svg')!;
    expect(runSvg.querySelector('path')?.getAttribute('d')).toBe(ENGINE_GLYPH_PATHS.kimi);
    expect(runSvg.getAttribute('fill')).toBe('currentColor');
    expect(runSvg.style.color).toBe('');
    expect(runCircle.className).toContain('text-ink');

    const done = await render(xagentMsg('Kimi Code', 'completed'));
    const doneCircle = iconCircle(done)!;
    const doneSvg = doneCircle.querySelector('svg')!;
    expect(doneSvg.querySelector('path')?.getAttribute('d')).toBe(ENGINE_GLYPH_PATHS.kimi);
    expect(doneSvg.getAttribute('fill')).toBe('currentColor');
    expect(doneSvg.style.color).toBe('');
    expect(doneCircle.className).toContain('xagent-done-avatar');
    expect(doneCircle.className).not.toContain('subagent-done-avatar');
    expect(doneCircle.className).not.toContain('ring-');

    // 验证桌面端样式表中的 .xagent-done-avatar 位于 @tailwind utilities 之后且不在 @layer/@media 内：
    // 必须为纯净中性 bg-hover + 主墨色 var(--ink)，禁止套绿环（box-shadow/border）或染绿/降灰。
    const css = readFileSync(resolve(__dirname, '../styles/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const utilMatch = [...css.matchAll(/@tailwind\s+utilities\s*;/g)].at(-1);
    expect(utilMatch, '缺少 @tailwind utilities;').toBeTruthy();
    const utilEnd = utilMatch!.index! + utilMatch![0].length;
    const topLevelBlocks: Array<{ pos: number; selectors: string[]; body: string }> = [];
    const nestedAtMatches: string[] = [];
    let i = 0;
    let segStart = 0;
    const stack: Array<{ isAt: boolean; start: number }> = [];
    while (i < css.length) {
      const ch = css[i];
      if (ch === '{') {
        const header = css.slice(segStart, i).trim();
        stack.push({ isAt: header.startsWith('@'), start: i });
        if (stack.length === 1 && !header.startsWith('@')) {
          const close = css.indexOf('}', i);
          if (close < 0) break;
          topLevelBlocks.push({
            pos: segStart,
            selectors: header.split(',').map((s) => s.trim()).filter(Boolean),
            body: css.slice(i + 1, close),
          });
          stack.pop();
          i = close + 1;
          segStart = i;
          continue;
        }
        i += 1;
        segStart = i;
        continue;
      }
      if (ch === '}') {
        const frame = stack.pop();
        if (frame?.isAt && css.slice(frame.start, i).includes('.xagent-done-avatar')) {
          nestedAtMatches.push(css.slice(frame.start, i));
        }
        i += 1;
        segStart = i;
        continue;
      }
      if (ch === ';' && stack.length === 0) {
        i += 1;
        segStart = i;
        continue;
      }
      i += 1;
    }
    expect(nestedAtMatches).toEqual([]);
    const beforeUtilHits = topLevelBlocks.filter(
      (b) => b.pos < utilEnd && b.selectors.includes('.xagent-done-avatar'),
    );
    expect(beforeUtilHits).toEqual([]);
    const matches = topLevelBlocks.filter(
      (b) => b.pos >= utilEnd && b.selectors.includes('.xagent-done-avatar'),
    );
    expect(matches.length).toBeGreaterThanOrEqual(1);
    const decls = new Map<string, string>();
    for (const block of matches) {
      expect(block.body).not.toMatch(/--subagent-done|--ink-soft/);
      for (const raw of block.body.split(';')) {
        const idx = raw.indexOf(':');
        if (idx < 0) continue;
        decls.set(raw.slice(0, idx).trim().toLowerCase(), raw.slice(idx + 1).trim());
      }
    }
    expect(decls.get('background-color')).toBe('var(--bg-hover)');
    expect(decls.has('background')).toBe(false);
    expect(decls.get('color')).toBe('var(--ink)');
    expect(decls.has('box-shadow')).toBe(false);
    expect(decls.has('border')).toBe(false);
    expect(decls.has('border-color')).toBe(false);
    expect(decls.has('outline')).toBe(false);
  });

  it('失败态保持中性圆片 + 细红环（不染红底），取消态图标去饱和半透退隐', async () => {
    const failed = await render(xagentMsg('Claude Code', 'failed'));
    const failedCircle = iconCircle(failed)!;
    expect(failedCircle.className).toContain('bg-bg-hover');
    expect(failedCircle.className).toContain('ring-err/45');
    expect(failedCircle.className).not.toContain('bg-err/10');
    expect(failed.querySelector('[data-badge="subagent-terminal"]')?.textContent).toBe('Failed');

    const canceled = await render(xagentMsg('Codex', 'canceled'));
    const canceledCircle = iconCircle(canceled)!;
    const svg = canceledCircle.querySelector('svg');
    expect(canceledCircle.className).toContain('bg-bg-hover');
    expect(svg?.getAttribute('class') ?? '').toContain('opacity-55');
    expect(svg?.getAttribute('class') ?? '').toContain('grayscale');
    expect(canceled.querySelector('[data-badge="subagent-terminal"]')?.textContent).toBe('Canceled');
  });

  it('诚实性边界：bgFallbackSettled / detached / receipt / proposed 只用纯中性圆片，绝不挂 xagent-done-avatar', async () => {
    for (const [extra, status] of [
      [{ bgFallbackSettled: true }, 'completed'],
      [{ bgTracking: 'detached' }, 'completed'],
      [{ receipt: true }, 'completed'],
      [{}, 'proposed'],
    ] as const) {
      const host = await render(xagentMsg('Claude Code', status, { ...extra }));
      const circle = iconCircle(host)!;
      expect(circle.querySelector('path')?.getAttribute('d')).toBe(ENGINE_GLYPH_PATHS.claude);
      expect(circle.className).toContain('bg-bg-hover');
      expect(circle.className).not.toContain('xagent-done-avatar');
      expect(circle.className).not.toContain('subagent-done-avatar');
    }
  });

  it('未知引擎短名回落 Bot + 文字徽标；bgWait 等待卡保持沙漏（完成态同为纯净中性）；原生 task 即使同短名也不变', async () => {
    const unknown = await render(xagentMsg('Some New Engine', 'completed'));
    expect(unknown.querySelector('.lucide-bot')).toBeTruthy();
    expect(iconCircle(unknown)?.classList.contains('bg-bg-hover')).toBe(true);
    expect(iconCircle(unknown)?.classList.contains('text-ink')).toBe(true);
    expect(iconCircle(unknown)?.classList.contains('subagent-done-avatar')).toBe(false);
    expect(unknown.textContent).toContain('◇ Some New Engine');

    const waiting = await render(xagentMsg('Claude Code', 'in_progress', { bgWait: true }));
    expect(waiting.querySelector('.lucide-hourglass')).toBeTruthy();

    const waitingDone = await render(xagentMsg('Claude Code', 'completed', { bgWait: true }));
    expect(waitingDone.querySelector('.lucide-hourglass')).toBeTruthy();
    expect(iconCircle(waitingDone)?.classList.contains('bg-bg-hover')).toBe(true);
    expect(iconCircle(waitingDone)?.classList.contains('text-ink')).toBe(true);
    expect(iconCircle(waitingDone)?.classList.contains('subagent-done-avatar')).toBe(false);

    const nativeSameLabel = await render(taskMsg('Claude Code', '原生任务', undefined, undefined, { status: 'completed' }));
    expect(nativeSameLabel.querySelector('.lucide-bot')).toBeTruthy();
    expect(iconCircle(nativeSameLabel)?.classList.contains('bg-bg-hover')).toBe(true);
    expect(iconCircle(nativeSameLabel)?.classList.contains('text-ink')).toBe(true);
    expect(iconCircle(nativeSameLabel)?.classList.contains('subagent-done-avatar')).toBe(false);
    expect(nativeSameLabel.textContent).toContain('◇ Claude Code');
  });
});
