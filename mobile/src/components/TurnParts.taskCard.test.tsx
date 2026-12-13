/**
 * @vitest-environment jsdom
 *
 * 手机端子代理卡（TaskCard）折叠/展开契约 + 过程流渲染测试。
 *
 * 契约（本对话新增功能）：
 *  ① 折叠态不得泄漏过程内容（transcript）与收卡摘要（detail）—— 卡面与旧版一致；
 *  ② 有转录时标题行出现放大入口；无转录（旧数据）不出现；
 *  ③ 展开态：出现过程流（思考/正文），且旧 events 摘要行让位；
 *  ④ 旧数据无转录时回落旧 events 渲染（零回归）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ENGINE_GLYPH_PATHS } from '@shared/engineGlyphs';

import { ToolStandalone } from './TurnParts';
import { buildMobileTranscriptItems } from './SubagentTranscript';
import type { RemoteMessage } from '../rpc/protocol';
import { useI18nStore } from '../i18n';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

const BASE = {
  kind: 'tool_call' as const,
  id: 'm1',
  turnId: 1,
  title: '审计代码',
  toolName: 'task',
  toolKind: 'task',
  createdAt: Date.now(),
};

/** 有转录的进行中卡（过程流含工具结果与正文）。 */
const RUNNING: ToolCallMsg = {
  ...BASE,
  status: 'in_progress',
  task: {
    progress: {
      line: 'PROGRESS_LINE',
      transcript: [
        { seq: 1, kind: 'think', text: 'THINK_MARKER', ts: 1 },
        { seq: 2, kind: 'text', text: 'TEXT_MARKER', ts: 2 },
        { seq: 3, kind: 'tool_call', text: 'Read', input: '{"file":"a.ts"}', toolCallId: 'c1', toolKind: 'read', ts: 3 },
        { seq: 4, kind: 'tool_result', output: 'RESULT_MARKER', toolCallId: 'c1', ok: true, ts: 4 },
      ],
    },
  },
};

/** 有转录 + 收卡摘要的终态卡。 */
const DONE: ToolCallMsg = {
  ...BASE,
  id: 'm2',
  status: 'completed',
  detail: 'SUMMARY_MARKER',
  task: {
    progress: {
      line: '',
      transcript: [
        { seq: 1, kind: 'text', text: 'TEXT_MARKER', ts: 1 },
        { seq: 2, kind: 'tool_call', text: 'Read', toolCallId: 'c1', ts: 2 },
      ],
    },
  },
};

/** 旧数据：无转录，只有 events 摘要行。 */
const LEGACY: ToolCallMsg = {
  ...BASE,
  id: 'm3',
  status: 'completed',
  detail: 'SUMMARY_MARKER',
  task: { progress: { line: '', events: [{ kind: 'tool_call', title: 'EVENT_MARKER' }] } },
};

/** 结果摘要已被转录正文覆盖的卡（真机主路径：摘要 == 末条正文，6111 字那张即此形）。 */
const DUP_SUMMARY = 'DUP_BODY_MARKER'.repeat(6); // 72 字 > 短摘要阈值
const REDUNDANT: ToolCallMsg = {
  ...BASE,
  id: 'm-dup',
  status: 'completed',
  detail: DUP_SUMMARY,
  task: {
    progress: {
      line: '',
      transcript: [
        { seq: 1, kind: 'text', text: 'EARLIER_MARKER', ts: 1 },
        { seq: 2, kind: 'tool_call', text: 'Read', toolCallId: 'c9', ts: 2 },
        { seq: 3, kind: 'tool_result', output: 'OUT', toolCallId: 'c9', ok: true, ts: 3 },
        { seq: 4, kind: 'text', text: DUP_SUMMARY, ts: 4 }, // 末条正文 == 摘要
      ],
    },
  },
};

let host: HTMLDivElement;
let root: Root;

/** 「派发回执」段标签的两种语言取值（本文件默认英文文案；正负例都断言全两种，
 *  避免改回中文环境后负例变假绿）。 */
const RECEIPT_LABELS = ['Dispatch receipt', '派发回执'];

async function render(msg: ToolCallMsg): Promise<HTMLElement> {
  await act(async () => {
    root.render(<ToolStandalone msg={msg} />);
  });
  return host;
}

/** 点击卡面（展开/收起整卡）。 */
async function toggleCard(el: HTMLElement): Promise<void> {
  const btn = el.querySelector('button');
  await act(async () => {
    btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('手机端子代理卡：折叠态与旧版一致', () => {
  it('折叠态只有标题与进度行 —— 过程流与摘要都不泄漏', async () => {
    const el = await render(RUNNING);
    const text = el.textContent ?? '';
    expect(text).toContain('审计代码');
    expect(text).toContain('PROGRESS_LINE');
    // 过程内容与结果不得泄漏到折叠态。
    expect(text).not.toContain('THINK_MARKER');
    expect(text).not.toContain('TEXT_MARKER');
    expect(text).not.toContain('RESULT_MARKER');
  });

  it('终态折叠态不显示收卡摘要（仅展开可见）', async () => {
    const el = await render(DONE);
    expect(el.textContent ?? '').not.toContain('SUMMARY_MARKER');
  });

  it('放大入口仅有转录时出现（旧数据零变化）', async () => {
    const withTx = await render(RUNNING);
    expect(withTx.querySelector('button[aria-label]')).toBeTruthy();
    act(() => root.unmount());

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const legacy = await render(LEGACY);
    expect(legacy.querySelector('button[aria-label]')).toBeNull();
  });
});

describe('旧版批量卡（legacy）成员名单', () => {
  const LEGACY_BATCH: ToolCallMsg = {
    ...BASE,
    id: 'm-legacy-batch',
    status: 'in_progress',
    detail: 'SUMMARY_A',
    task: {
      taskPrompt: 'PROMPT_A',
      subagent: { agentType: 'scout', model: 'm1', ids: ['B'], transcriptIds: ['A', 'B'] },
      progress: { line: 'LINE_A', transcript: [{ seq: 1, kind: 'text', text: 'MERGED', ts: 1 }] },
    },
  };

  it('卡头显示成员名、展开显示成员名单，且不泄漏单成员任务书/摘要', async () => {
    const el = await render(LEGACY_BATCH);
    const text = el.textContent ?? '';
    expect(text).toContain('A · B');
    // last-writer 的单成员字段不得再冒充整卡。
    expect(text).not.toContain('PROMPT_A');
    expect(text).not.toContain('SUMMARY_A');
    expect(text).not.toContain('MERGED');
    await toggleCard(el);
    const expanded = el.textContent ?? '';
    expect(expanded).toContain('A');
    expect(expanded).toContain('B');
    expect(expanded).toMatch(/Running|运行中/);
    expect(expanded).not.toContain('PROMPT_A');
    expect(expanded).not.toContain('SUMMARY_A');
    expect(expanded).not.toContain('MERGED');
  });
});

describe('子代理类别徽标', () => {
  it('有 agentType 时卡头出现类别徽标（emoji + 显示名）；缺省不渲染', async () => {
    const el = await render({ ...BASE, status: 'in_progress', task: { subagent: { agentType: 'explore' } } });
    expect(el.textContent).toContain('🔍');
    expect(el.textContent).toContain('Explore'); // 引擎内置台账优先于别家同 slug 角色（与桌面同口径）
    act(() => root.unmount());

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const plain = await render(RUNNING);
    expect(plain.textContent).not.toContain('🔍');
    expect(plain.textContent).not.toContain('◇');
  });

  it('未命中预设的自定义类别回落 ◇ + 原文', async () => {
    const el = await render({ ...BASE, status: 'completed', task: { subagent: { agentType: 'my-custom-agent' } } });
    expect(el.textContent).toContain('◇ my-custom-agent');
  });

  it('卡标题已以类别名开头 → 不重复渲染徽标', async () => {
    const el = await render({
      ...BASE,
      title: 'explore · 盘点 shared 层',
      status: 'in_progress',
      task: { subagent: { agentType: 'explore', model: 'union-alpha[262k]' } },
    });
    expect(el.textContent).toContain('explore · 盘点 shared 层');
    expect(el.textContent).not.toContain('🔍');
    // 类别去重后，徽标位留给模型（运行中已可点亮，见适配器的转发帧捕获）。
    expect(el.textContent).toContain('union-alpha[262k]');
  });
});

describe('跨引擎子代理卡（xagent）：卡头图标换引擎字形，引擎名徽标不再占第二行', () => {
  /** 宿主投影口径：`subagent.agentType` = 目标引擎短名（契约 580），name = 角色，模型为推断值。 */
  const XAGENT: ToolCallMsg = {
    ...BASE,
    id: 'm-xagent',
    toolName: 'xagent',
    status: 'in_progress',
    task: {
      background: true,
      subagent: {
        agentType: 'Claude Code',
        name: 'Adversarial Code Reviewer',
        model: 'fable',
        modelSource: 'inherited',
      },
    },
  };
  /** 卡头左侧图标圆片（24px，`aria-hidden`）。 */
  const avatarOf = (el: HTMLElement): HTMLElement => el.querySelector('span[aria-hidden].rounded-full') as HTMLElement;
  /** Bot / 沙漏图标是描边线性图标（内含 <rect>），引擎字形是纯填充 <path>。 */
  const isBotIcon = (el: HTMLElement): boolean => avatarOf(el).querySelector('rect') !== null;

  it('卡头圆片画的是目标引擎字形（真源 @shared/engineGlyphs），不再是 Bot', async () => {
    const el = await render(XAGENT);
    expect(isBotIcon(el), 'Bot 图标的 rect 仍在 = 没换').toBe(false);
    expect(avatarOf(el).querySelector('path')?.getAttribute('d')).toBe(ENGINE_GLYPH_PATHS.claude);
  });

  it('第二行不再渲染引擎名文字徽标（◇ Claude Code），实例名 / 模型 / 后台微标照旧', async () => {
    const el = await render(XAGENT);
    const text = el.textContent ?? '';
    expect(text).not.toContain('Claude Code');
    expect(text).not.toContain('◇');
    expect(text).toContain('Adversarial Code Reviewer');
    expect(text).toContain('≈ fable');
    expect(text).toMatch(/Background|后台/);
  });

  it('终态卡同样换字形（方案 A1 中性圆片 + xagent-done-avatar），「已完成」绿标照旧', async () => {
    const el = await render({ ...XAGENT, id: 'm-xagent-done', status: 'completed' });
    expect(isBotIcon(el)).toBe(false);
    expect(avatarOf(el).querySelector('path')?.getAttribute('d')).toBe(ENGINE_GLYPH_PATHS.claude);
    expect(avatarOf(el).className).toContain('xagent-done-avatar');
    expect(avatarOf(el).className).not.toContain('subagent-done-avatar');
    expect(avatarOf(el).className).not.toContain('ring-');
    expect(avatarOf(el).querySelector('svg')?.style.color).toContain('--claude-brand');
    expect(el.textContent).toMatch(/Done|已完成/);
    expect(el.textContent).not.toContain('Claude Code');
  });

  it('单色引擎字形（Kimi Code）从进行态到完成态保持 var(--ink) 不变色，且完成圆片无绿环', async () => {
    const kimiRunning: ToolCallMsg = {
      ...XAGENT,
      id: 'm-xagent-kimi-run',
      status: 'in_progress',
      task: { ...XAGENT.task, subagent: { ...XAGENT.task?.subagent, agentType: 'Kimi Code' } },
    };
    const running = await render(kimiRunning);
    const runCircle = avatarOf(running);
    const runSvg = runCircle.querySelector('svg')!;
    expect(runSvg.querySelector('path')?.getAttribute('d')).toBe(ENGINE_GLYPH_PATHS.kimi);
    expect(runSvg.getAttribute('fill')).toBe('currentColor');
    expect(runSvg.style.color).toBe('');
    expect(runCircle.className).toContain('text-ink');

    const done = await render({ ...kimiRunning, id: 'm-xagent-kimi-done', status: 'completed' });
    const doneCircle = avatarOf(done);
    const doneSvg = doneCircle.querySelector('svg')!;
    expect(doneSvg.querySelector('path')?.getAttribute('d')).toBe(ENGINE_GLYPH_PATHS.kimi);
    expect(doneSvg.getAttribute('fill')).toBe('currentColor');
    expect(doneSvg.style.color).toBe('');
    expect(doneCircle.className).toContain('xagent-done-avatar');
    expect(doneCircle.className).not.toContain('subagent-done-avatar');
    expect(doneCircle.className).not.toContain('ring-');

    // 验证手机端样式表中的 .xagent-done-avatar 位于 @tailwind utilities 之后且不在 @layer/@media 内：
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

  it('xagent 失败态用中性圆片 + 细红环（不染红底），取消态图标去饱和半透，兜底/回执不亮绿环', async () => {
    const failed = await render({ ...XAGENT, id: 'm-xagent-fail', status: 'failed' });
    expect(avatarOf(failed).className).toContain('bg-bg-hover');
    expect(avatarOf(failed).className).toContain('ring-err/45');
    expect(avatarOf(failed).className).not.toContain('bg-err/10');

    const canceled = await render({ ...XAGENT, id: 'm-xagent-cancel', status: 'canceled' });
    const svg = avatarOf(canceled).querySelector('svg');
    expect(avatarOf(canceled).className).toContain('bg-bg-hover');
    expect(svg?.getAttribute('class') ?? '').toContain('opacity-55');
    expect(svg?.getAttribute('class') ?? '').toContain('grayscale');

    for (const [taskExtra, status] of [
      [{ bgFallbackSettled: true }, 'completed'],
      [{ bgTracking: 'detached' }, 'completed'],
      [{ receipt: true }, 'completed'],
      [{}, 'proposed'],
    ] as const) {
      const edge = await render({
        ...XAGENT,
        id: `m-xagent-edge-${status}`,
        status,
        task: { ...XAGENT.task, ...taskExtra },
      });
      expect(avatarOf(edge).className).toContain('bg-bg-hover');
      expect(avatarOf(edge).className).not.toContain('xagent-done-avatar');
      expect(avatarOf(edge).className).not.toContain('subagent-done-avatar');
    }
  });

  it('原生子代理卡（toolName=task）即使 agentType 同为引擎短名也零变化：Bot + 文字徽标', async () => {
    const el = await render({ ...BASE, status: 'in_progress', task: { subagent: { agentType: 'Claude Code' } } });
    expect(isBotIcon(el)).toBe(true);
    expect(el.textContent).toContain('◇ Claude Code');
  });

  it('xagent 卡但引擎短名认不出 → 回落 Bot + 文字徽标，绝不画错引擎', async () => {
    const el = await render({
      ...BASE,
      id: 'm-xagent-unknown',
      toolName: 'xagent',
      status: 'in_progress',
      task: { subagent: { agentType: 'Some New Engine' } },
    });
    expect(isBotIcon(el)).toBe(true);
    expect(el.textContent).toContain('◇ Some New Engine');
  });

  it('xagent 卡无 agentType（旧数据）→ 回落 Bot，不渲染空徽标', async () => {
    const el = await render({ ...BASE, id: 'm-xagent-bare', toolName: 'xagent', status: 'in_progress' });
    expect(isBotIcon(el)).toBe(true);
    expect(el.textContent).not.toContain('◇');
  });
});

describe('子代理模型徽标：来源诚实标记', () => {
  it('引擎未下发任务书 → 展开区显示中性占位（与桌面同键同文案）', async () => {
    const el = await render({
      ...BASE,
      status: 'completed',
      task: { taskPromptMissing: true },
    });
    // 占位在展开区：先点头部展开（hasDetail 纳入该标记，保证可达）。
    const header = el.querySelector('button');
    await act(async () => { header!.click(); });
    expect(el.textContent).toContain('task brief'); // 测试环境为 en 词典
  });

  it('角色绑定推断（configured）→ ≈ 前缀 + title 解释', async () => {
    const el = await render({
      ...BASE,
      status: 'completed',
      task: { subagent: { model: 'gpt-5.2-codex', modelSource: 'configured' } },
    });
    expect(el.textContent).toContain('≈ gpt-5.2-codex');
    const badge = Array.from(el.querySelectorAll('span')).find((x) => (x.textContent ?? '').includes('≈'));
    expect(badge?.getAttribute('title')).toBeTruthy();
  });


  it('推断模型（引擎未回报实际值）→ ≈ 前缀 + 弱化色 + title 解释', async () => {
    const el = await render({
      ...BASE,
      status: 'completed',
      task: { subagent: { model: 'deepseek-flash', modelSource: 'inherited' } },
    });
    expect(el.textContent).toContain('≈ deepseek-flash');
    const badge = Array.from(el.querySelectorAll('span')).find((s) => (s.textContent ?? '').includes('≈'));
    expect(badge).toBeTruthy();
    // 与权威值（继承容器色 ink-soft）视觉区分：推断值降一档到 ink-faint。
    expect(badge?.className).toContain('text-ink-faint');
    // 手机端无 Tooltip 基件：解释挂在原生 title 上（移动端独立口径，非桌面 Tip）。
    expect(badge?.getAttribute('title')).toBeTruthy();
  });

  it('引擎自报模型 → 原样展示，绝不加推断标记', async () => {
    const el = await render({
      ...BASE,
      status: 'completed',
      task: { subagent: { model: 'k3-256k[1M]', modelSource: 'engine' } },
    });
    expect(el.textContent).toContain('k3-256k[1M]');
    expect(el.textContent).not.toContain('≈');
  });

  it('多模型链（modelsUsed）优先，且不套推断标记（引擎已给出实测链路）', async () => {
    const el = await render({
      ...BASE,
      status: 'completed',
      task: { subagent: { model: 'deepseek-flash', modelsUsed: ['a', 'b'], modelSource: 'inherited' } },
    });
    expect(el.textContent).toContain('a→b');
    expect(el.textContent).not.toContain('≈');
  });

  it('漂移对账（配置值被改写）→ 中性「配置 → 实际」+ title 解释，不带 ⚠ 报警符且非 text-warn', async () => {
    const el = await render({
      ...BASE,
      status: 'completed',
      task: { subagent: { model: 'other-model', configured: 'haiku', drift: true } },
    });
    expect(el.textContent).toContain('haiku → other-model');
    expect(el.textContent).not.toContain('⚠');
    const badge = Array.from(el.querySelectorAll('span')).find((x) => (x.textContent ?? '').includes('haiku → other-model'));
    expect(badge?.getAttribute('title')).toBeTruthy();
    // 手机端徽标自身不带色（颜色由元数据行 `text-ink-soft` 继承）——按「有效样式链」钉死：
    // 链上出现任何警示色 / 错误色即红，且中性墨色必须在场。
    const chain: string[] = [];
    for (let n: HTMLElement | null = badge ?? null; n && chain.length < 5; n = n.parentElement) chain.push(n.className);
    const joined = chain.join(' ');
    expect(joined).not.toContain('text-warn');
    expect(joined).not.toContain('text-err');
    expect(joined).toContain('text-ink-soft');
    expect(el.textContent).not.toContain('≈');
  });

  it('无 modelSource（旧数据 / 服务端未投影）→ 零回归：原样展示不加标记', async () => {
    const el = await render({ ...BASE, status: 'completed', task: { subagent: { model: 'haiku' } } });
    expect(el.textContent).toContain('haiku');
    expect(el.textContent).not.toContain('≈');
  });
});

describe('任务书与结果摘要的位置/去重', () => {
  it('卡内文本 == 派发任务书（KAP）：只在流首气泡呈现一次，末尾不再出「任务/结果摘要」段', async () => {
    const el = await render({
      ...DONE,
      detail: 'PROMPT_MARKER',
      task: { taskPrompt: 'PROMPT_MARKER', progress: { line: '', transcript: [{ seq: 1, kind: 'text', text: 'TEXT_MARKER', ts: 1 }] } },
    });
    await toggleCard(el);
    expect(el.textContent?.match(/PROMPT_MARKER/g) ?? []).toHaveLength(1); // 不重复
    expect(el.textContent).not.toContain('Summary'); // 无末尾摘要段
  });

  it('无任务书（旧卡、运行中）：文本即任务书 → 「任务」段排在最前（过程行之前）', async () => {
    const el = await render({
      ...BASE,
      status: 'in_progress',
      detail: 'BRIEF_MARKER',
      task: { progress: { line: '', events: [{ kind: 'tool_call', title: 'EVENT_MARKER' }] } },
    });
    await toggleCard(el);
    const text = el.textContent ?? '';
    expect(text).toContain('Task'); // 标签 = 任务（运行中）
    expect(text.indexOf('BRIEF_MARKER')).toBeLessThan(text.indexOf('EVENT_MARKER')); // 任务在前
  });

  it('放大弹窗里带上结果摘要段（与卡片同款标签 + markdown）', async () => {
    const el = await render({ ...DONE, detail: '**结论**' });
    await act(async () => { el.querySelector('button[aria-label]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    const overlay = document.body.querySelector('.sheet-overlay-in');
    expect(overlay?.textContent).toContain('Summary');
    expect(overlay?.querySelector('strong')?.textContent).toBe('结论');
  });
});

describe('结果摘要段（标签 + markdown 渲染）', () => {
  it('终态卡：标签为「结果摘要」/ Summary，正文按 markdown 渲染（不再是带星号的纯文本）', async () => {
    const el = await render({ ...DONE, detail: '**加粗结论**\n\n- 逐条核查通过' });
    await toggleCard(el);
    // 测试环境为英文文案（zh 值同为本次改名后的「结果摘要」；键名不变，types 三处同步）。
    expect(el.textContent).toContain('Summary');
    expect(el.querySelector('strong')?.textContent).toBe('加粗结论'); // markdown 生效
    expect(el.textContent).not.toContain('**加粗结论**'); // 不再原样显示标记
    expect(el.querySelector('li')?.textContent).toBe('逐条核查通过'); // 列表渲染
  });

  it('左缘强调条：摘要段与过程流做视觉分层', async () => {
    const el = await render({ ...DONE, detail: '结论' });
    await toggleCard(el);
    const box = [...el.querySelectorAll('div')].find((d) => d.textContent === '结论');
    expect(box?.className).toContain('border-l-2'); // 强调条（结论 ≠ 过程）
  });

  it('无转录（旧数据）分支同款：markdown + 强调条，不留两套样式', async () => {
    const el = await render({ ...LEGACY, detail: '**旧卡结论**' });
    await toggleCard(el);
    expect(el.querySelector('strong')?.textContent).toBe('旧卡结论');
    const box = [...el.querySelectorAll('div')].find((d) => d.textContent === '旧卡结论');
    expect(box?.className).toContain('border-l-2');
  });
});

describe('后台任务等待卡（bgWait → 沙漏）', () => {
  it('等待卡卡头是沙漏、等待中翻转、不显子代理星环；子代理卡仍是 Bot', async () => {
    const el = await render({
      ...BASE,
      // 真实等待卡：toolKind 不是 'task'（KAP 面上没有 display/toolKind），靠
      // `msg.task` 支路进 TaskCard —— fixture 必须保留这个前提，否则测不到该分派。
      toolKind: 'other',
      toolName: 'TaskOutput',
      title: '等待后台任务：跑测试',
      status: 'in_progress',
      task: { wait: true, progress: { line: 'Waiting 1m / 7m' } },
    });
    expect(el.querySelector('[data-ic="hourglass"]')).toBeTruthy();
    expect(el.querySelector('.hourglass-flip')).toBeTruthy(); // 等待中 → 转
    expect(el.querySelector('[data-ic="bot"]')).toBeNull();
    // 星环轨道是子代理的「在跑」隐喻，等待卡不套（等待进度由进度行表达）。
    expect(el.querySelector('.engine-orbit-ring')).toBeNull();
    expect(el.textContent).toContain('Waiting 1m / 7m');
    act(() => root.unmount());

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const subagent = await render({ ...BASE, status: 'in_progress', task: { progress: { line: 'L' } } });
    expect(subagent.querySelector('[data-ic="hourglass"]')).toBeNull();
    expect(subagent.querySelector('[data-ic="bot"]')).toBeTruthy();
    expect(subagent.querySelector('.engine-orbit-ring')).toBeTruthy();
  });

  it('等待结束 → 沙漏静止（停 = 等完了）', async () => {
    const el = await render({
      ...BASE,
      toolKind: 'other',
      toolName: 'TaskOutput',
      title: '等待后台任务：跑测试',
      status: 'completed',
      task: { wait: true, progress: { line: 'Waited 7m' } },
    });
    expect(el.querySelector('[data-ic="hourglass"]')).toBeTruthy();
    expect(el.querySelector('.hourglass-flip')).toBeNull();
  });

  it('等待卡文字容器在卡片里纵向居中（self-center，严禁挂 self-start 导致文字上偏）', async () => {
    const el = await render({
      ...BASE,
      toolKind: 'other',
      toolName: 'TaskOutput',
      title: '等待后台任务：核查 DSH 原生变更能力',
      status: 'completed',
      task: { wait: true },
    });
    const titleText = el.querySelector('span.text-\\[13px\\]');
    expect(titleText).toBeTruthy();
    expect(titleText!.textContent).toBe('等待后台任务：核查 DSH 原生变更能力');

    const titleRow = titleText!.parentElement as HTMLElement;
    expect(titleRow.className).toContain('min-h-5');

    const titleContainer = titleRow.parentElement as HTMLElement;
    expect(titleContainer.className, '纯单行等待卡无徽标且无 ⤢，必须 self-center 纵向居中').toContain('self-center');
    expect(titleContainer.className, '严禁挂 self-start 破坏卡片内纵向居中').not.toContain('self-start');
  });
});


describe('派发提问与顶层详情回归', () => {
  it('派发任务作为首条 user，终态 Worked 不吞提问', () => {
    const items = buildMobileTranscriptItems(RUNNING.task!.progress!.transcript!, true, 'PROMPT_MARKER');
    expect(items[0]).toMatchObject({ type: 'msg', msg: { kind: 'user', text: 'PROMPT_MARKER' } });
    expect(items.some((item) => item.type === 'worked')).toBe(true);
    expect(buildMobileTranscriptItems([], false, '  ')).toEqual([]);
  });

  it('只有派发任务也可打开；气泡与详情在消息容器之外', async () => {
    host.style.maskImage = 'linear-gradient(transparent, black)';
    const el = await render({ ...BASE, status: 'in_progress', task: { taskPrompt: 'PROMPT_MARKER' } });
    expect(el.textContent).not.toContain('PROMPT_MARKER');
    const expand = el.querySelector('button[aria-label]');
    expect(expand).toBeTruthy();
    await act(async () => { expand!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    const overlay = document.body.querySelector('.sheet-overlay-in');
    expect(overlay?.parentElement).toBe(document.body);
    expect(host.contains(overlay)).toBe(false);
    expect(overlay?.querySelector('[data-msg-id="st-prompt"]')?.textContent).toContain('PROMPT_MARKER');
    expect(overlay?.querySelector('textarea')).toBeNull();
  });

  it('只有任务书时仍保留 events、tail、统计与摘要', async () => {
    const el = await render({
      ...LEGACY,
      task: {
        taskPrompt: 'PROMPT_MARKER',
        progress: { ...LEGACY.task!.progress!, tail: ['TAIL_MARKER'] },
        subagent: { stats: { totalTokens: 123, totalDurationMs: 2300, totalToolUseCount: 7 } },
      },
    });
    await toggleCard(el);
    for (const text of ['PROMPT_MARKER', 'EVENT_MARKER', 'TAIL_MARKER', 'SUMMARY_MARKER', '123 tok', '2.3s', '7 tools']) {
      expect(el.textContent).toContain(text);
    }
    expect(el.textContent?.match(/SUMMARY_MARKER/g)).toHaveLength(1);
  });

  it('子代理耗时超过60秒转成分秒展示（如 1560.3s -> 26m 0s），小于60秒保持精确秒数', async () => {
    const el = await render({
      ...LEGACY,
      task: {
        ...LEGACY.task,
        subagent: { stats: { totalTokens: 1000, totalDurationMs: 1560300, totalToolUseCount: 12 } },
      },
    });
    await toggleCard(el);
    expect(el.textContent).toContain('26m 0s');
    expect(el.textContent).not.toContain('1560.3s');
  });

  it('真实转录替代旧事件，但统计仍可见', async () => {
    const el = await render({
      ...RUNNING,
      task: {
        ...RUNNING.task,
        taskPrompt: 'PROMPT_MARKER',
        progress: { ...RUNNING.task!.progress!, events: [{ kind: 'text', title: 'EVENT_MARKER' }], tail: ['TAIL_MARKER'] },
        subagent: { stats: { totalToolUseCount: 7 } },
      },
    });
    await toggleCard(el);
    expect(el.textContent).toContain('PROMPT_MARKER');
    expect(el.textContent).toContain('TEXT_MARKER');
    expect(el.textContent).toContain('7 tools');
    expect(el.textContent).not.toContain('EVENT_MARKER');
    expect(el.textContent).not.toContain('TAIL_MARKER');
  });

  it('过程区只有一条入口分隔线：stats 与转录不再各画一条（旧实现三根连排横线 → 红）', async () => {
    const el = await render({
      ...DONE,
      task: {
        ...DONE.task,
        taskPrompt: 'PROMPT_MARKER',
        subagent: { stats: { totalTokens: 123, totalDurationMs: 2300, totalToolUseCount: 7 } },
      },
    });
    await toggleCard(el);
    // stats 数值行本身不再挂 border-b（旧实现有，纯冗余）。
    const statsRow = [...el.querySelectorAll<HTMLElement>('div')].find((d) => d.textContent === '⚡ 123 tok⏱️ 2.3s🔧 7 tools');
    expect(statsRow, '找不到 stats 数值行').toBeTruthy();
    expect(statsRow!.className).not.toContain('border-b');
    // 卡内（展开面板内）水平线总数：过程区入口 1 条 + 结果摘要段 1 条。
    const panel = statsRow!.closest('.collapsible') ?? el;
    const lines = [...panel.querySelectorAll<HTMLElement>('div')].filter((d) => {
      const c = d.className;
      return /(^|\s)border-t(\s|$)/.test(c) || /(^|\s)border-b(\s|$)/.test(c);
    });
    expect(lines.length, '展开面板内水平线数量（旧实现 4 条 → 新实现 2 条）').toBe(2);
  });

  it('减线不丢模块身份：用量与结论各有自己的段标签（不靠分隔线也能辨出是两块）', async () => {
    // 用户要求：线可以少，但「该要的类别之间还是需要能体现属于不同模块」。
    // 卡内既有设计语言本就靠标签立身份（任务 / 结果摘要 / 执行过程），故 stats 并入
    // 过程区后补「用量」标签，与结果摘要的「结果摘要」标签各自成立。
    const el = await render({
      ...DONE,
      task: {
        ...DONE.task,
        taskPrompt: 'PROMPT_MARKER',
        subagent: { stats: { totalTokens: 123, totalDurationMs: 2300, totalToolUseCount: 7 } },
      },
    });
    await toggleCard(el);
    const text = el.textContent ?? '';
    expect(text).toContain('Usage'); // 用量段标签（测试环境为英文文案）
    expect(text).toContain('Summary'); // 结果摘要段标签
    // 两个标签是两个不同元素，各自独立存在（不是同一份文本）。
    const labels = [...el.querySelectorAll<HTMLElement>('div')].filter(
      (d) => d.textContent === 'Usage' || d.textContent === 'Summary',
    );
    expect(labels.length).toBeGreaterThanOrEqual(2);
  });

  it('摘要已被转录正文覆盖 → 卡尾不再重复渲染（旧实现两个 6111 字 → 红）', async () => {
    const el = await render(REDUNDANT);
    await toggleCard(el);
    const text = el.textContent ?? '';
    // 正文仍在（末条气泡可见、未被抑制），且**只出现一次**。
    expect(text).toContain('DUP_BODY_MARKER');
    expect(text.match(/DUP_BODY_MARKER/g)).toHaveLength(6); // 6 次 = 一条 72 字文本，不是两条
    // 结果摘要段标签不出现（被抑制）；正文没被吞。
    expect(text).not.toContain('Summary');
    // 前面的中间陈述正文被折进 `Worked for`（折叠区默认收起，故不在此断言其可见性）——
    // 它仍在 DOM 之外的折叠内容里，展开 Worked 行才可见，这不是抑制造成的。
    expect(text).toContain('Worked for');
  });

  it('摘要未被覆盖（真正不同）→ 摘要段照旧渲染', async () => {
    const el = await render({ ...REDUNDANT, detail: 'DIFFERENT_CONCLUSION_MARKER' });
    await toggleCard(el);
    const text = el.textContent ?? '';
    expect(text).toContain('Summary'); // 摘要段在
    expect(text).toContain('DIFFERENT_CONCLUSION_MARKER');
  });

  it('无转录（旧卡）→ 摘要段照旧渲染（判据恒 false）', async () => {
    const el = await render(LEGACY);
    await toggleCard(el);
    expect(el.textContent).toContain('SUMMARY_MARKER');
  });

  it('派发回执卡（receipt）→ 回执文案不被等价去重抑制', async () => {
    // 回执文案是派发 ack 不是结论；即使它恰好出现在转录里也必须照常展示。
    const el = await render({
      ...REDUNDANT,
      task: { ...REDUNDANT.task, receipt: true, taskPrompt: 'PROMPT_MARKER' },
    });
    await toggleCard(el);
    expect(el.textContent).toContain('DUP_BODY_MARKER');
  });

  it('★ 回执 + 任务书在场 → 不留下空的旧面板条（入口条件必须与块内实际渲染一致）', async () => {
    // 本次改动的连带缺陷（2026-10-07 自检逮到）：回执行被隐藏后，旧面板的入口条件里
    // `!!summary` 仍为真 → 照常渲染一个 `border-t` + 底色的**空条**（用户看到一条无缘无故
    // 的横线与留白）。旧实现 `boxes=2 empty=1`，修复后 `boxes=1 empty=0`。
    const el = await render({
      ...BASE,
      id: 'm-receipt-empty',
      status: 'completed',
      detail: 'started subagent ac368442-b1f1-4505-8341-acea1e3595fe',
      task: { receipt: true, background: true, taskPrompt: '任务书正文' },
    });
    await toggleCard(el);
    const boxes = [...el.querySelectorAll('div')].filter((d) => /border-t/.test(d.className));
    expect(boxes.filter((d) => !(d.textContent ?? '').trim())).toHaveLength(0);
    // 任务书仍可达（这是隐藏回执行后卡上唯一的内容）。
    expect(el.textContent).toContain('任务书正文');
  });

  it('★ 回执 + 任务书在场 → 回执行不再呈现（与桌面同源判据；旧实现照渲染 → 红）', async () => {
    const el = await render({
      ...DONE,
      id: 'm-receipt-prompt',
      detail: 'started subagent ac368442-b1f1-4505-8341-acea1e3595fe',
      task: { ...DONE.task, receipt: true, taskPrompt: '调研 opencode 目录残缺的根因' },
    });
    await toggleCard(el);
    const text = el.textContent ?? '';
    // 回执文案（裸 childId）不再出现；段标签两种语言都不许在（本文件默认英文文案，
    // 中文键一并断言缺失 —— 否则改回中文环境后这条负例会变假绿）。
    expect(text).not.toContain('started subagent');
    for (const label of RECEIPT_LABELS) expect(text).not.toContain(label);
    // 任务书照旧可见（这张卡的输入，不因回执行隐藏而受影响）。
    expect(text).toContain('调研 opencode 目录残缺的根因');
  });

  it('★ 回执但无任务书 → 回执行照旧呈现（claude 后台 Bash / antigravity：回执是唯一交代去向处）', async () => {
    const el = await render({
      ...DONE,
      id: 'm-receipt-only',
      detail: '已在后台运行，完成后自动汇报…',
      task: { ...DONE.task, receipt: true },
    });
    await toggleCard(el);
    expect(el.textContent).toContain(RECEIPT_LABELS[0]); // 本文件默认英文文案
    expect(el.textContent).toContain('已在后台运行');
  });

  it('★ 回执 + 任务书 + 陈旧 taskPromptMissing → 仍隐藏回执行（双端同构：判据不读 missing）', async () => {
    // 与桌面端逐字同款锚点：投影层在有正文时抹掉 missing，若判据读它，同一张卡两端会相反。
    const el = await render({
      ...DONE,
      id: 'm-receipt-missing',
      detail: 'started subagent ac368442-b1f1-4505-8341-acea1e3595fe',
      task: { ...DONE.task, receipt: true, taskPrompt: '调研 opencode 目录残缺的根因', taskPromptMissing: true },
    });
    await toggleCard(el);
    const text = el.textContent ?? '';
    expect(text).not.toContain('started subagent');
    for (const label of RECEIPT_LABELS) expect(text).not.toContain(label);
    expect(text).toContain('调研 opencode 目录残缺的根因');
  });

  it('旧记录放大仍有输出，但不伪造提问', async () => {
    const el = await render(RUNNING);
    await act(async () => { el.querySelector('button[aria-label]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    const overlay = document.body.querySelector('.sheet-overlay-in');
    expect(overlay?.textContent).toContain('TEXT_MARKER');
    expect(overlay?.querySelector('[data-msg-id="st-prompt"]')).toBeNull();
  });
});

describe('手机端子代理卡：展开态渲染过程流', () => {
  it('展开后有转录 → 渲染过程流，且旧 events 摘要行让位', async () => {
    const el = await render(RUNNING);
    await toggleCard(el);
    const text = el.textContent ?? '';
    expect(text).toContain('TEXT_MARKER');
    // 旧 events 行不再出现（同一份数据的高保真版接管）。
    expect(text).not.toContain('EVENT_MARKER');
  });

  it('展开后终态显示收卡摘要', async () => {
    const el = await render(DONE);
    await toggleCard(el);
    expect(el.textContent ?? '').toContain('SUMMARY_MARKER');
  });

  it('旧数据无转录 → 回落 events 渲染（零回归）', async () => {
    const el = await render(LEGACY);
    await toggleCard(el);
    const text = el.textContent ?? '';
    expect(text).toContain('EVENT_MARKER');
    expect(text).toContain('SUMMARY_MARKER');
  });
});

describe('手机端子代理卡头自适应双行与展开箭头去重', () => {
  it('卡头不渲染折叠箭头（展开箭头已移除，整卡点击即展开）', async () => {
    const el = await render(RUNNING);
    // Ic chevR/chevD 对应的 svg path 路径不应出现在卡头
    expect(el.querySelector('path[d="m9 6 6 6-6 6"]')).toBeNull();
    expect(el.querySelector('path[d="m6 9 6 6 6-6"]')).toBeNull();
  });

  it('有角色/模型时渲染自适应第二行徽标容器，无角色模型时不渲染', async () => {
    // 1. 有角色 + 模型
    const withMeta = await render({
      ...BASE,
      status: 'in_progress',
      task: { subagent: { agentType: 'impl-reviewer', model: 'k3-256k' } },
    });
    expect(withMeta.textContent).toContain('impl-reviewer');
    expect(withMeta.textContent).toContain('k3-256k');
    const metaRow = withMeta.querySelector('.font-mono.text-\\[9\\.5px\\]');
    expect(metaRow).toBeTruthy();

    act(() => root.unmount());
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    // 2. 无角色与模型（如普通任务）
    const withoutMeta = await render(RUNNING);
    const emptyRow = withoutMeta.querySelector('.font-mono.text-\\[9\\.5px\\]');
    expect(emptyRow).toBeNull();
  });

  it('契约 300：紧凑单行（无执行行、未展开）不挂 card-sweep，有执行行才渲染', async () => {
    // 单行紧凑态：没有 progressLine / activity / 展开详情 ⇒ 卡头下方没有分行内容，
    // 此时挂 card-sweep 会在外框底边产生「同位重影 + 圆角截断」。
    const compact: ToolCallMsg = { ...BASE, status: 'in_progress' };
    const singleLine = await render(compact);
    expect(singleLine.querySelector('.card-sweep'), '紧凑单行不得挂底缘流光').toBeNull();

    act(() => root.unmount());
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    // 有执行行（progress.line）⇒ 卡头与下方分行之间需要分割金线。
    const withLine: ToolCallMsg = {
      ...BASE,
      status: 'in_progress',
      task: { progress: { line: 'RUNNING_LINE', transcript: [] } },
    };
    const withProgress = await render(withLine);
    expect(withProgress.querySelector('.card-sweep'), '有执行行时必须挂底缘流光').toBeTruthy();
  });

  it('进行中底缘金线 card-sweep 挂在满宽父容器上，覆盖全宽（包含右侧放大按钮）', async () => {
    const el = await render(RUNNING);
    // card-sweep 必须挂在**卡头满宽父容器**上，而不是仅限左侧 button —— 否则金线在放大
    // 按钮下方断层。`items-stretch` 是历史配方（⤢ 改 absolute 后它不再承载 ⤢ 的纵向拉伸），
    // 这里保留它只为不动既有判据面；真正要守的是下面那条「⤢ 是该容器后代」。
    const sweepContainer = el.querySelector('.card-sweep');
    expect(sweepContainer).toBeTruthy();
    expect(sweepContainer?.className).toContain('flex items-stretch');
    // 放大按钮作为子元素包含在 card-sweep 内部，确保金线贯穿至最右侧底缘
    const maxBtn = sweepContainer?.querySelector('button[aria-label]');
    expect(maxBtn, '⤢ 必须在 card-sweep 容器内（金线才能贯穿到最右）').toBeTruthy();
  });

  it('★ 契约 381：⤢ 上提标题行（原生 button · 绝对定位 · 首行 min-h-5 + pr-4 · 徽标行零右让位）', async () => {
    // 必须用**带徽标行**的 fixture（RUNNING 无 subagent ⇒ 没有第二行，量不到「次行零让位」）。
    const withBadges: ToolCallMsg = {
      ...BASE,
      id: 'm-381-badges',
      status: 'in_progress',
      task: {
        subagent: { agentType: 'impl-reviewer', model: 'k3-256k' },
        progress: {
          line: 'PROGRESS_LINE',
          transcript: [{ seq: 1, kind: 'text', text: 'TEXT_MARKER', ts: 1 }],
        },
      },
    };
    const el = await render(withBadges);
    const zoom = el.querySelector<HTMLButtonElement>('button[aria-label]');
    expect(zoom, '⤢ 入口必须存在').toBeTruthy();

    // 1. **原生 button**（不是 span[role=button]）：Space 由浏览器接管并 preventDefault，
    //    根除「按空格既开抽屉又滚动消息列表」。手机端它与卡头按钮是平级兄弟，无需降级成 span。
    expect(zoom!.tagName, '⤢ 必须是原生 button').toBe('BUTTON');
    expect(zoom!.getAttribute('role'), '原生 button 不得再挂 role').toBeNull();

    // 2. 绝对定位于首行右端，命中盒在「不越徽标行顶缘」约束内取满（h-8 + pt-1 ⇒ 28×32）。
    const zc = zoom!.className;
    for (const cls of ['absolute', 'right-0', 'top-0', 'h-8', 'w-7', 'pt-1']) {
      expect(zc, `⤢ 必须带 ${cls}（契约 381 的几何配方）`).toContain(cls);
    }
    // 纵向贯穿的老形态必须绝迹。
    expect(zoom!.getAttribute('style') ?? '', '⤢ 不得再用内联 alignSelf: stretch').not.toContain('stretch');

    // 3. 定位上下文 + 首行定高带/让位 + 徽标行**零**右让位。
    const head = zoom!.parentElement as HTMLElement;
    expect(head.className, '卡头容器必须是定位上下文（relative）').toContain('relative');
    const headBtn = head.querySelector('button') as HTMLElement;
    const titleRow = [...headBtn.querySelectorAll<HTMLElement>('div')].find((d) =>
      d.className.includes('min-h-5'),
    );
    expect(titleRow, '标题行必须是 min-h-5 定高带（不是定高 h-5）').toBeTruthy();
    expect(titleRow!.className, 'hasZoom 时标题行必须为 ⤢ 让位 pr-4').toContain('pr-4');
    const metaRow = titleRow!.nextElementSibling as HTMLElement;
    expect(metaRow, '徽标行必须存在').toBeTruthy();
    expect(metaRow.className, '徽标行严禁再挂右让位（否则 ⤢ 让位落到第二行）').not.toMatch(/(^|\s)pr-/);
  });

  it('★ 契约 381：无过程流入口时不留空隙（无 ⤢ 且标题行不带 pr-4）', async () => {
    // LEGACY 形态：无 transcript / 无 taskPrompt / 无 *Deferred ⇒ hasZoom 为假。
    const el = await render(LEGACY);
    expect(el.querySelector('button[aria-label]'), '无入口时不得渲染 ⤢').toBeNull();
    const titleRow = [...el.querySelectorAll<HTMLElement>('div')].find((d) =>
      d.className.includes('min-h-5'),
    );
    expect(titleRow, '标题行必须存在').toBeTruthy();
    expect(titleRow!.className, '无 ⤢ 时不得留右让位（不白吃标题宽度）').not.toContain('pr-4');
  });

  it('在途进度行不再自带 border-t：紧贴卡头的 card-sweep 金线，叠线即同位双线（用户 2026-09-26 裁决）', async () => {
    const el = await render(RUNNING); // RUNNING 带 progress.line
    const sweep = el.querySelector('.card-sweep');
    expect(sweep).toBeTruthy();
    // 卡头之后的第一层就是进度行（它与金线物理相邻）。
    const progressRow = sweep!.nextElementSibling as HTMLElement | null;
    expect(progressRow).toBeTruthy();
    expect(progressRow!.textContent).toContain(RUNNING.task!.progress!.line);
    // 双线判据：金线之下再挂 border-t，两条 1px 线会叠在同一个像素行上。
    expect(progressRow!.className).not.toContain('border-t');
    // 与卡头的区分改由底衬承担（不再靠那条线）。
    expect(progressRow!.className).toContain('bg-bg-canvas/30');
  });

  it('单行无执行行且未展开时不渲染底边流光 card-sweep，仅在有执行行或展开分行时显示', async () => {
    // 1. 单行进行中卡（无 progress.line 且未展开，如刚派发的后台子代理）
    const singleLineActive: ToolCallMsg = {
      ...BASE,
      status: 'in_progress',
      task: { background: true, taskPrompt: 'AUDIT_PROMPT' },
    };
    const el = await render(singleLineActive);
    expect(el.querySelector('.card-sweep')).toBeNull();

    // 2. 点击展开后分行：展开区出现，卡头底缘出现 card-sweep 流光作为分界线
    const headerBtn = el.querySelector('button');
    expect(headerBtn).toBeTruthy();
    await act(async () => {
      headerBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(el.querySelector('.card-sweep')).toBeTruthy();

    // 3. 再次点击折叠收起：恢复单行，card-sweep 再次消失
    await act(async () => {
      headerBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(el.querySelector('.card-sweep')).toBeNull();

    // 4. 有 progress.line 时即使未展开，因存在执行状态小行分行，card-sweep 正常渲染
    const withProgress = await render(RUNNING);
    expect(withProgress.querySelector('.card-sweep')).toBeTruthy();
  });
});

describe('手机端子代理执行态微标（运行中 / 已派发不跟踪 / 结束无标）', () => {
  // 词面断言固定英文词典：手机上 locale 取自 localStorage → navigator.language（jsdom 默认
  // en-US），显式钉死可避免换 runner / 换语言环境时断言随词典漂移（评审 F6）。
  beforeAll(() => useI18nStore.setState({ locale: 'en' }));
  it('后台子代理运行中 → 第二行金色「后台」微标（词面不含「运行中」，运行态由星轨动效承载）', async () => {
    const el = await render({ ...BASE, status: 'in_progress', task: { background: true } });
    const badge = el.querySelector('[data-badge="subagent-bg"]');
    expect(badge?.getAttribute('data-badge-kind')).toBe('bg-running');
    expect(badge?.textContent?.toLowerCase()).toContain('background');
    // 反例自检：把词面改回 'Background · running' 即红 —— 运行态已由卡头星轨公转 +
    // 底缘 card-sweep 表达（badge 可见 ⟹ active && !wait ⟹ 动效必然在跑），文案不重复。
    expect(badge?.textContent?.toLowerCase()).not.toContain('running');
    expect(badge?.className).toContain('bg-accent/10');
    // 描边必须画在盒内（`ring-inset`）：`ring-1` 是 box-shadow，绘制在 border-box 之外
    // （每边 +1px），而同一行的角色/模型 chip 没有 ring —— 微标会比邻居大 2px
    // （用户实拍「这个后台标签没必要比旁边标签大吧？」）。像素实测：去掉 ring-inset
    // 绘制盒 20 device px vs 邻居 18；加上后三者同为 18。
    // 反例自检：删掉 `ring-inset` 即红（实测见 scripts/subagent-badge-probe.cjs --revert-ring）。
    expect(badge?.className).toContain('ring-inset');
    // 文字上下留白视觉居中对称：采用 font-sans 消除 monospace baseline 下沉，
    // 配套 pt-px pb-[3px] 补偿字形视心差额，保持 4px 总 padding 与兄弟 chip 等高（18px）。
    // 反例自检：改回 py-0.5 或漏掉 font-sans 即红。
    expect(badge?.className).toContain('font-sans');
    expect(badge?.className).toContain('pt-px');
    expect(badge?.className).toContain('pb-[3px]');
    expect(badge?.className).not.toContain('py-0.5');
    // 与微标同时在场：星轨公转动效必须在运行期存在（「运行中」从词面移除的前提）。
    expect(el.querySelector('.engine-orbit-ring')).toBeTruthy();
  });

  it('后台子代理结束后 → 清标不留痕', async () => {
    const el = await render({ ...BASE, status: 'completed', task: { background: true } });
    expect(el.querySelector('[data-badge="subagent-bg"]')).toBeNull();
    expect(el.textContent?.toLowerCase()).not.toContain('background');
  });

  it('无终态通道（bgTracking=detached）运行中 → 中性「已派发 · 不再跟踪」微标', async () => {
    const el = await render({ ...BASE, status: 'in_progress', task: { bgTracking: 'detached', receipt: true } });
    const badge = el.querySelector('[data-badge="subagent-bg"]');
    expect(badge?.getAttribute('data-badge-kind')).toBe('bg-detached');
    expect(badge?.textContent).toContain('not tracked');
    expect(badge?.className).toContain('bg-bg-hover');
    expect(badge?.className).toContain('font-sans');
    expect(badge?.className).toContain('pt-px');
    expect(badge?.className).toContain('pb-[3px]');
    expect(badge?.className).not.toContain('py-0.5');
  });

  it('无终态通道的卡结束后 → 同样清标', async () => {
    const el = await render({ ...BASE, status: 'completed', task: { bgTracking: 'detached', receipt: true } });
    expect(el.querySelector('[data-badge="subagent-bg"]')).toBeNull();
  });

  it('无终态通道的卡终态 → 徽标清掉，展开区仍留常驻说明', async () => {
    const el = await render({ ...BASE, status: 'completed', task: { bgTracking: 'detached', receipt: true, progress: { line: 'Dispatched' } } });
    expect(el.querySelector('[data-badge="subagent-bg"]')).toBeNull();
    await act(async () => { el.querySelector('button')?.click(); });
    expect(el.textContent).toContain('No terminal event or inner stream');
  });

  it('回合结束兜底收敛的卡 → 展开区留一行"可能仍在跑"的说明（与桌面同键）', async () => {
    const el = await render({ ...BASE, status: 'completed', detail: '收尾', task: { bgFallbackSettled: true } });
    await act(async () => { el.querySelector('button')?.click(); });
    expect(el.textContent).toContain('closed when the turn ended');
  });

  it('重启兜底收尾的后台子代理卡不再显示运行中', async () => {
    const el = await render({ ...BASE, status: 'in_progress', task: { background: true, bgFallbackSettled: true } });
    expect(el.querySelector('[data-badge="subagent-bg"]')).toBeNull();
    expect(el.querySelector('.engine-orbit-ring')).toBeNull();
    expect(el.textContent).toContain('Unknown');
    await act(async () => { el.querySelector('button')?.click(); });
    expect(el.textContent).toContain('closed when the turn ended');
    expect(el.textContent).not.toContain('did not report usage for this subagent');
  });

  it('仅顶层兜底标也驱动未知卡头与展开说明，不退回结果/用量文案', async () => {
    const el = await render({ ...BASE, status: 'in_progress', bgFallbackSettled: true, task: { background: true } });
    expect(el.querySelector('[data-badge="subagent-bg"]')).toBeNull();
    expect(el.textContent).toContain('Unknown');
    await act(async () => { el.querySelector('button')?.click(); });
    expect(el.textContent).toContain('closed when the turn ended');
    expect(el.textContent).not.toContain('did not report usage for this subagent');
  });

  it('引擎未回报用量的终态子代理卡 → 展开区一行中性说明（与桌面同键）', async () => {
    const el = await render({ ...BASE, status: 'completed', detail: '收尾', task: { subagent: { model: 'haiku' } } });
    await act(async () => { el.querySelector('button')?.click(); });
    expect(el.textContent).toContain('did not report usage for this subagent');
  });

  it('前台同步子代理（无 background / 无 detached）→ 不渲染微标', async () => {
    const el = await render({ ...BASE, status: 'in_progress' });
    expect(el.querySelector('[data-badge="subagent-bg"]')).toBeNull();
  });

  it('等待卡（wait）即便带 background 也不渲染子代理微标（仅沙漏）', async () => {
    const el = await render({ ...BASE, status: 'in_progress', task: { wait: true, background: true } });
    expect(el.querySelector('[data-badge="subagent-bg"]')).toBeNull();
  });
});

describe('手机端任务卡元数据行：模型与执行态微标恒同处一行', () => {
  // 用户裁定（2026-09-24）：后台任务绝大多数没有类别徽标（实测全库 codex 217 / omp 150 /
  // kimi 34 张后台卡 agentType 全空），这条窄行只剩「模型 + 微标」；一旦允许折行，
  // 微标会被挤到下一行单独占位（手机截图实证），白吃一行高度。
  // 反例自检：把容器改回 `flex flex-wrap` 即红（见下方 shrink-0 / min-w-0 两条断言）。
  const metaRow = (el: HTMLElement): Element | null => el.querySelector('.font-mono.text-\\[9\\.5px\\]');
  beforeAll(() => useI18nStore.setState({ locale: 'en' }));

  it('无角色徽标 + 超长模型名 → 行容器不折行，微标独占 shrink-0、模型名让位截断', async () => {
    const el = await render({
      ...BASE,
      status: 'in_progress',
      task: { background: true, subagent: { model: 'workbuddy/deepseek-v4.1-flash:max' } },
    });
    const row = metaRow(el);
    expect(row, '找不到元数据行').toBeTruthy();
    expect(row!.className).not.toContain('flex-wrap');
    const badge = el.querySelector('[data-badge="subagent-bg"]');
    // 状态指示绝不截断：微标不参与收缩。
    expect(badge?.className).toContain('shrink-0');
    // 可牺牲的是模型名：chip 可收缩、内部文本 truncate。
    const chip = [...row!.querySelectorAll('span')].find((s) => (s.textContent ?? '').includes('workbuddy/'));
    expect(chip?.className).toContain('min-w-0');
    expect(chip?.querySelector('.truncate'), '模型名需可截断').toBeTruthy();
  });

  it('有角色徽标（claude 后台子代理）→ 同一行容纳三者，仍不折行', async () => {
    const el = await render({
      ...BASE,
      status: 'in_progress',
      task: { background: true, subagent: { agentType: 'impl-reviewer', model: 'claude-haiku-4-5' } },
    });
    const row = metaRow(el);
    expect(row!.className).not.toContain('flex-wrap');
    expect(row!.textContent).toContain('impl-reviewer');
    expect(row!.textContent?.toLowerCase()).toContain('background');
  });

  it('透出 subagent.name 实例名：单卡仅含 name 也渲染元数据行，长名截断且微标不折行，legacy 批量卡屏蔽', async () => {
    const withName = await render({
      ...BASE,
      status: 'completed',
      task: { subagent: { name: 'OS & System Integration Auditor' } },
    });
    const row = metaRow(withName);
    expect(row, '仅有 sub.name 时也应显示元数据行').toBeTruthy();
    const nameBadge = row!.querySelector('[data-badge="subagent-name"]');
    expect(nameBadge?.textContent).toBe('OS & System Integration Auditor');
    expect(nameBadge?.querySelector('.truncate')).toBeTruthy();

    act(() => root.unmount());
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const legacyBatch = await render({
      ...BASE,
      status: 'in_progress',
      task: {
        background: true,
        subagent: { name: 'last-writer-name', transcriptIds: ['A', 'B'] },
      },
    });
    expect(legacyBatch.querySelector('[data-badge="subagent-name"]')).toBeNull();
  });
});

describe('手机端子代理卡「任务」段：长任务书直接全文渲染', () => {
  it('任务书（无派发气泡的卡）长正文直接全文平铺，不再出现「展开长正文」折叠钮', async () => {
    const big = `BRIEF_HEAD_${'x'.repeat(10_000)}_BRIEF_TAIL`;
    const el = await render({ ...RUNNING, detail: big });
    await toggleCard(el);
    const shown = el.textContent ?? '';
    expect(shown).toContain('BRIEF_HEAD_');
    expect(shown).toContain('_BRIEF_TAIL');
    expect(shown).toContain('x'.repeat(10_000));
    expect([...el.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(String(big.length)))).toBeUndefined();
    const rail = el.querySelector('.ml-\\[6px\\].border-l-2.pl-3\\.5') as HTMLElement | null;
    expect(rail).toBeTruthy();
    expect(rail!.className).toContain('scroll-quiet');
  });
});

describe('手机端子代理卡展开底部 padding 留白（消除紧挨底边）', () => {
  it('无结果摘要时，过程区容器挂载 pb-2.5 底部留白（避免转录内容直切底边框）', async () => {
    const el = await render(RUNNING);
    await toggleCard(el);
    const procContainer = el.querySelector('.border-t.border-line\\/60.bg-bg-canvas\\/30');
    expect(procContainer, '找不到过程区容器').toBeTruthy();
    expect(procContainer!.className).toContain('pb-2.5');
  });

  it('有结果摘要时，过程区容器不重复添加 pb-2.5，由摘要段自带 py-2.5 提供底衬', async () => {
    const el = await render({
      ...BASE,
      status: 'completed',
      detail: '这是子代理得出的结果结论',
      task: {
        progress: {
          line: '',
          transcript: [{ seq: 1, kind: 'text', text: '过程流水', ts: 100 }],
        },
      },
    });
    await toggleCard(el);
    const procContainer = el.querySelector('.border-t.border-line\\/60.bg-bg-canvas\\/30');
    expect(procContainer, '找不到过程区容器').toBeTruthy();
    expect(procContainer!.className).not.toContain('pb-2.5');
    // 摘要段自身有 py-2.5
    const summaryBlock = el.querySelector('.bg-bg-canvas\\/40.px-3.py-2\\.5');
    expect(summaryBlock, '找不到摘要段').toBeTruthy();
  });

  it('单行说明提示行挂载 pb-2.5，避免只有提示时贴死底边', async () => {
    const el = await render({
      ...BASE,
      status: 'completed',
      task: { bgTracking: 'detached' },
    });
    await toggleCard(el);
    const p = el.querySelector('p');
    expect(p, '找不到单行说明段').toBeTruthy();
    expect(p!.className).toContain('pb-2.5');
  });
});

/**
 * 契约 29：子代理任务卡「动效赋能 + 极简紧凑状态机」。
 *
 * 两条都在真实用户可见面上：
 *  · 执行态的表现力**全部**由左侧 Bot 圆片的金色星轨承载（`engine-orbit-ring` + 3 颗
 *    `brand-sparkle`，几何见 `AgentOrbitRing.test.tsx`），标题行**绝不**再堆
 *    `Delegating` / `Done` / 免审批（`autoApproved`）这类冗余标签 —— 那会白吃掉
 *    50~60px 标题宽度；
 *  · 完成态静默收敛为纯净中性圆片（`bg-bg-hover text-ink`），完成语义只由右端 ✓ Done 承载，只有异常才显式标红。
 */
describe('子代理任务卡 · 动效承载与极简状态机（契约 29）', () => {
  /** 卡头左侧图标圆片（24px，`aria-hidden`）。 */
  const iconCircle = (el: HTMLElement): HTMLElement | null =>
    el.querySelector('span[aria-hidden].rounded-full') as HTMLElement | null;

  it('★ 执行态：星轨只挂在 Bot 圆片上，标题行不出现 Delegating / Done / 免审批冗余标签', async () => {
    const el = await render({ ...BASE, status: 'in_progress', task: { progress: { line: 'L' } } });
    expect(el.querySelector('.engine-orbit-ring'), '执行态必须有星轨').toBeTruthy();
    expect(el.querySelector('[data-ic="bot"]'), '执行态圆片是 Bot').toBeTruthy();
    // 冗余标签绝迹（中英文都查：这些词一旦回流就是「吃掉标题宽度」的元凶）。
    for (const word of ['Delegating', 'Done', 'autoApproved', '已委派', '已完成', '免审批']) {
      expect(el.textContent, `标题行不得出现冗余标签「${word}」`).not.toContain(word);
    }
  });

  it('★ 完成态：星轨静默收敛、圆片转纯净中性（bg-bg-hover text-ink，不变绿）且右上角显淡绿对号「已完成 / Done」', async () => {
    useI18nStore.setState({ locale: 'en' });
    const el = await render({ ...BASE, status: 'completed' });
    expect(el.querySelector('.engine-orbit-ring'), '完成态不得残留星轨').toBeNull();
    const circle = iconCircle(el);
    expect(circle, '圆片必须在（几何不塌）').toBeTruthy();
    expect(circle!.classList.contains('bg-bg-hover'), '完成态 = 纯净中性圆片底').toBe(true);
    expect(circle!.classList.contains('text-ink'), '完成态 = 主墨色图标').toBe(true);
    expect(circle!.classList.contains('text-ink-faint'), '完成态不得退灰').toBe(false);
    expect(circle!.classList.contains('subagent-done-avatar'), '完成态左圆片不得再染绿').toBe(false);
    expect(circle!.className, '完成态不得加描边环').not.toContain('ring-');
    expect(circle!.className, '完成态不得标红').not.toContain('bg-err/10');
    const badge = el.querySelector('[data-badge="subagent-terminal"]');
    expect(badge?.getAttribute('data-badge-kind')).toBe('done');
    expect(badge?.className).toContain('subagent-done-text');
    expect(badge?.querySelector('.lucide-circle-check')).toBeTruthy();
    expect(badge?.textContent).toContain('Done');

    act(() => root.unmount());
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useI18nStore.setState({ locale: 'zh' });
    const zhEl = await render({ ...BASE, status: 'completed' });
    expect(zhEl.querySelector('[data-badge="subagent-terminal"]')?.textContent).toContain('已完成');
    useI18nStore.setState({ locale: 'en' });
  });

  it('★ 诚实性边界：bgFallbackSettled / detached / receipt / proposed 绝不亮绿标，且与真完成 text-ink 拉开灰阶', async () => {
    const fallback = await render({ ...BASE, status: 'completed', task: { bgFallbackSettled: true } });
    expect(iconCircle(fallback)!.classList.contains('bg-bg-hover')).toBe(true);
    expect(iconCircle(fallback)!.classList.contains('text-ink-faint')).toBe(true);
    expect(iconCircle(fallback)!.classList.contains('text-ink')).toBe(false);
    expect(iconCircle(fallback)!.classList.contains('subagent-done-avatar')).toBe(false);
    expect(fallback.querySelector('[data-badge="subagent-terminal"]')?.getAttribute('data-badge-kind')).toBe('unknown');
    expect(fallback.textContent).not.toContain('Done');

    for (const [taskExtra, status] of [
      [{ bgTracking: 'detached' }, 'completed'],
      [{ receipt: true }, 'completed'],
      [{}, 'proposed'],
    ] as const) {
      act(() => root.unmount());
      host = document.createElement('div');
      document.body.appendChild(host);
      root = createRoot(host);
      const edge = await render({ ...BASE, status, task: taskExtra });
      expect(iconCircle(edge)!.classList.contains('bg-bg-hover')).toBe(true);
      expect(iconCircle(edge)!.classList.contains('text-ink-faint')).toBe(true);
      expect(iconCircle(edge)!.classList.contains('text-ink')).toBe(false);
      expect(iconCircle(edge)!.classList.contains('subagent-done-avatar')).toBe(false);
      expect(edge.querySelector('[data-badge="subagent-terminal"]')).toBeNull();
      expect(edge.textContent).not.toContain('Done');
    }
  });

  it('★ 异常显式标红 / 取消标中性（只有异常才破例上色）', async () => {
    const failed = await render({ ...BASE, status: 'failed' });
    expect(failed.querySelector('.engine-orbit-ring'), '失败态无动效').toBeNull();
    const failedCircle = iconCircle(failed);
    expect(failedCircle!.className, '失败必须标红').toContain('bg-err/10');
    expect(failedCircle!.className).toContain('text-err');

    act(() => root.unmount());
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const canceled = await render({ ...BASE, status: 'canceled' });
    const canceledCircle = iconCircle(canceled);
    expect(canceledCircle!.className, '取消只标中性灰，不标红').toContain('bg-bg-hover');
    expect(canceledCircle!.className).not.toContain('bg-err/10');
  });
});

describe('手机端任务卡结果摘要对齐与全引擎信封去重', () => {
  it('长结果摘要直接平铺在左缘强调条与 scroll-quiet 容器内，无展开长正文按钮', async () => {
    const big = `CARD_SUM_HEAD_${'z'.repeat(10_000)}_CARD_SUM_TAIL`;
    const el = await render({ ...DONE, detail: big });
    await toggleCard(el);
    const btn = [...el.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(String(big.length)));
    expect(btn, '不应再出现结果摘要展开钮').toBeUndefined();
    const rail = el.querySelector('.ml-\\[6px\\].border-l-2.pl-3\\.5') as HTMLElement | null;
    expect(rail).toBeTruthy();
    expect(rail!.className).toContain('scroll-quiet');
    expect(rail!.textContent).toContain('CARD_SUM_HEAD_');
    expect(rail!.textContent).toContain('_CARD_SUM_TAIL');
  });

  it('旧卡分支（无转录）的摘要段走 bare：不叠双层 px-3 与双层 border-t', async () => {
    const el = await render({
      ...BASE,
      id: 'm-legacy-bare',
      status: 'completed',
      detail: '旧卡唯一结论',
    });
    await toggleCard(el);
    const outer = el.querySelector('.bg-bg-canvas\\/40.px-3.py-2\\.5') as HTMLElement | null;
    expect(outer, '找不到旧卡外层容器').toBeTruthy();
    expect(outer!.querySelector('.px-3'), '旧卡内部摘要段不得再套一层 px-3').toBeNull();
    expect(outer!.querySelector('.border-t'), '旧卡内部摘要段不得再叠一条 border-t').toBeNull();
  });

  it('Kimi 信封包裹的同文长摘要在卡内自动隐藏；Claude <usage> 随 subagent.stats 分流', async () => {
    const body = '阶段 1 已完成，以下为核查结论。'.repeat(5);
    const kimiWrapped =
      `agent_id: agent-0\nactual_subagent_type: coder\nstatus: completed\nstop_reason: completed\n\n[summary]\n${body}\n\n` +
      'resume_hint: Continue with Agent(resume="agent-0", prompt="...").';
    const el = await render({
      ...BASE,
      id: 'm-kimi-card',
      status: 'completed',
      detail: kimiWrapped,
      task: { progress: { line: '', transcript: [{ seq: 1, kind: 'text', text: body, ts: 1 }] } },
    });
    await toggleCard(el);
    expect(el.textContent).toContain('阶段 1 已完成');
    expect(el.textContent).not.toContain('Summary');
    expect(el.textContent).not.toContain('结果摘要');
    expect(el.textContent).not.toContain('resume_hint:');

    const usageWrapped = `${body}\n<usage>total_tokens: 88</usage>`;
    const withStats = await render({
      ...BASE,
      id: 'm-claude-stats',
      status: 'completed',
      detail: usageWrapped,
      task: {
        subagent: { stats: { totalTokens: 88 } },
        progress: { line: '', transcript: [{ seq: 1, kind: 'text', text: body, ts: 1 }] },
      },
    });
    await toggleCard(withStats);
    expect(withStats.textContent).not.toContain('Summary');
    expect(withStats.textContent).not.toContain('结果摘要');
  });

  it('终态折叠第二行原样显示图标+指标且不带「用量」标签；展开后隐藏，兜底/detached 不渲染', async () => {
    const el = await render({
      ...BASE,
      id: 'm-mob-settled-footer',
      status: 'completed',
      durationMs: 999_000,
      detail: '总结',
      task: {
        subagent: {
          stats: { totalTokens: 5_030_000, totalDurationMs: 557_000, totalToolUseCount: 88 },
        },
        progress: { line: '', transcript: [{ seq: 1, kind: 'text', text: '过程', ts: 1 }] },
      },
    });
    const footer = el.querySelector('[data-subagent-footer="settled"]');
    expect(footer, '手机端终态折叠卡应渲染底行 stats').toBeTruthy();
    expect(footer!.textContent).toContain('⚡ 5.03M tok');
    expect(footer!.textContent).toContain('⏱️ 9m 17s');
    expect(footer!.textContent).toContain('🔧 88 tools');
    expect(footer!.textContent).not.toContain('用量');
    expect(footer!.textContent).not.toContain('Usage');

    await toggleCard(el);
    expect(el.querySelector('[data-subagent-footer="settled"]')).toBeNull();
    expect(el.textContent).toContain('⚡ 5.03M tok');
    expect(el.textContent).toContain('🔧 88 tools');
    await toggleCard(el);

    const partialEl = await render({
      ...BASE,
      id: 'm-mob-partial-footer',
      status: 'completed',
      durationMs: 2_300,
      detail: '部分',
      task: {
        subagent: { stats: { totalTokens: 500 } },
        progress: { line: '', transcript: [{ seq: 1, kind: 'text', text: 'p', ts: 1 }] },
      },
    });
    expect(partialEl.querySelector('[data-subagent-footer="settled"]')?.textContent).toContain('⏱️ 2.3s');
    await toggleCard(partialEl);
    expect(partialEl.textContent).toContain('⏱️ 2.3s');
    await toggleCard(partialEl);

    const fallbackEl = await render({
      ...BASE,
      id: 'm-mob-fallback-footer',
      status: 'completed',
      durationMs: 2_300,
      bgFallbackSettled: true,
      task: { bgFallbackSettled: true },
    });
    expect(fallbackEl.querySelector('[data-subagent-footer="settled"]')).toBeNull();

    // 无结构化 stats（仅 durationMs 回退 + 空 {}）时，statsPresent 恒为 false —— 折叠底行/展开区保留耗时，内联与 Sheet 均不得误剥 <usage>
    const usageBody = 'TRANSCRIPT_COVERED_BODY';
    const usageOnlyFallbackEl = await render({
      ...BASE,
      id: 'm-mob-duration-only-sheet',
      status: 'completed',
      durationMs: 2_300,
      detail: `${usageBody}\n<usage>total_tokens: 99\ntool_uses: 3</usage>`,
      task: {
        subagent: { stats: {} },
        progress: { line: '', transcript: [{ seq: 1, kind: 'text', text: usageBody, ts: 1 }] },
      },
    });
    expect(usageOnlyFallbackEl.querySelector('[data-subagent-footer="settled"]')?.textContent).toContain('2.3s');
    await toggleCard(usageOnlyFallbackEl);
    expect(usageOnlyFallbackEl.textContent).toContain('2.3s');
    expect(usageOnlyFallbackEl.textContent).toContain('total_tokens: 99');
    // 先收起内联卡片再点放大，保证 body 中仅 portal Sheet 存在该 <usage> 文本（防假绿）
    await toggleCard(usageOnlyFallbackEl);
    const zoomBtn = usageOnlyFallbackEl.querySelectorAll('button')[1];
    expect(zoomBtn).toBeTruthy();
    await act(async () => {
      zoomBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const overlay = document.body.querySelector('.sheet-overlay-in');
    expect(overlay, '移动端大抽屉 portal 应渲染 .sheet-overlay-in').toBeTruthy();
    expect(overlay?.textContent).toContain('total_tokens: 99');
  });
});
