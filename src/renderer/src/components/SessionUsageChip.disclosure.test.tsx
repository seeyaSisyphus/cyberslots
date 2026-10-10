/**
 * @vitest-environment jsdom
 *
 * M4 口径披露回归锚点（桌面 SessionUsageChip 明细卡）—— 用户原话「这个对话一个对话的
 * 用量都没计入总统计吗？对话是今天触发的吧？用量统计比总量还多？」的根因是面板不披露
 * 口径：面板是**会话全生命周期累计（可跨天）**、全局统计是**当天窗口**，两者直接相减
 * 必然「多出来」。数字本身没错，错在没有任何一行说明。
 *
 * 用例逐条钉住披露面：
 *  ① 标题下方常驻口径行（累计可跨天、非「当天」窗口）；
 *  ② 「其中今日」只统计今日（本地日切）回合：昨日回合与台账补账都不进该行；
 *  ③ 「墙钟合计」与 LLM / 工具两栏并列（wallMs 只覆盖引擎上报回合）；
 *  ④ 生成速率与「↓ 下行」同一集合：分子含台账补账的下行、分母为本会话 llmMs；
 *  ⑤ 「其中台账补账」如实披露来源（无回合行、非引擎上报），不冒认为引擎回合。
 *
 * 「能红」自检（2026-10-10 实测）：把 mergeSessionUsageTotals 的速率分子从合并集
 * `output` 改回只取 `summary.output` 后重跑本文件 —— 用例 ④ 期望 '150 tok/s'
 * 实得 '100 tok/s' 转红；还原实现后本文件全绿。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionUsageChip } from './SessionUsageChip';
import { useChatStore } from '../store/chatStore';
import type { SessionUsageCost, UnifiedMessage } from '../../../shared/types';

const SID = 's-uspd';

/** 台账补账：3 次调用 / ↑900k / ↓500（无回合行、非引擎上报）。 */
const COST: SessionUsageCost = {
  costUsd: 1.5,
  costPartial: false,
  byModel: [],
  ledger: { calls: 3, input: 900_000, output: 500, cached: 0 },
  race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false },
};

let host: HTMLDivElement;
let root: Root;
let dayStart = 0;

/** 昨日回合只进累计（无耗时、无下行）；今日回合进今日行与耗时/速率栏。 */
function messages(): UnifiedMessage[] {
  return [
    {
      kind: 'turn_end',
      id: 'te-old',
      turnId: 1,
      stopReason: 'end_turn',
      usage: { inputTokens: 1_000_000 },
      createdAt: dayStart - 60_000,
    },
    {
      kind: 'turn_end',
      id: 'te-today',
      turnId: 2,
      stopReason: 'end_turn',
      durationMs: 20_000,
      apiDurationMs: 10_000,
      usage: { inputTokens: 2_000, outputTokens: 1_000, cachedInputTokens: 500 },
      createdAt: dayStart + 60_000,
    },
  ] as UnifiedMessage[];
}

beforeEach(() => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  dayStart = d.getTime();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  useChatStore.setState({
    settings: { language: 'zh', displayCurrency: 'usd', cnyRate: 7.2 },
    sessions: [{ id: SID, createdAt: 0 }],
    ui: { [SID]: { messages: messages(), hydrated: true } },
  } as never);
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    sessionUsageCost: vi.fn(async () => COST),
    turnUsageCosts: vi.fn(async () => [{ messageId: 'te-today', cost: 0.25, currency: 'usd' }]),
  };
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.restoreAllMocks();
});

/** 冲掉 fetchCost / turnUsageCosts 的微任务续体。 */
async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

/** 明细卡经 createPortal 挂到 document.body（不是测试容器），故断言读 body。
 *  滚动数字（RollingNumber）在动画期可见文本是 0-9 卷轴，只有 `aria-label` 两态
 *  都带完整文本 —— 取它才是该行的真值（否则断言会被 1.35s 滚动动画窗口打红）。 */
function panelText(): string {
  const labels = [...document.body.querySelectorAll('[aria-label]')].map(
    (e) => e.getAttribute('aria-label') ?? '',
  );
  return `${document.body.textContent ?? ''} ${labels.join(' ')}`;
}

/** 渲染 chip 并点击展开明细卡（点击 = pinned 常驻，不依赖 hover 定时器）。 */
async function openPanel(): Promise<void> {
  await act(async () => {
    root.render(<SessionUsageChip sessionId={SID} />);
  });
  await flush();
  const chip = host.querySelector('button');
  expect(chip).not.toBeNull();
  await act(async () => {
    chip!.click();
  });
  await flush();
}

describe('SessionUsageChip 口径披露（M4）', () => {
  it('口径行 + 其中今日 + 墙钟合计 + 台账来源披露逐行上屏', async () => {
    await openPanel();
    const text = panelText();
    // ① 累计口径常驻一行：与全局统计的「当天」窗口不是一回事
    expect(text).toContain('本对话累计用量');
    expect(text).toContain('不是「当天」窗口');
    // ② 其中今日：只含今日回合（↑2k / ↓1k / $0.25，费用走主进程算价）
    expect(text).toContain('其中今日');
    expect(text).toContain('↑2k · ↓1k · $0.25');
    // ③ 墙钟合计 = 今日回合墙钟 20s（昨日回合无 durationMs，不进墙钟）
    expect(text).toContain('墙钟合计');
    expect(text).toContain('20s');
    // ⑤ 台账补账如实披露来源（zh 口径下 90 万走 fmtShort 的「万」档）
    expect(text).toContain('其中台账补账');
    expect(text).toContain('↑90.0 万 · ↓500 · 3 次调用');
    expect(text).toContain('非引擎上报');
    // 台账/赛马存在时，「其中今日」的边界也披露（它们无逐回合时间）
    expect(text).toContain('不计入该行');
  });

  it('生成速率与「↓ 下行」同集合：分子含台账补账下行（150 = (1000 + 500) / 10s）', async () => {
    await openPanel();
    const text = panelText();
    // 只算自有回合是 1000 / 10s = 100 tok/s —— 那正是用户「两行数字对不上」的旧口径
    expect(text).toContain('150 tok/s');
    expect(text).not.toContain('100 tok/s');
    // 面板 ↓ 行含台账补账的 500（自有 1000 + 台账 500 = 1.5k）
    expect(text).toContain('↓ 下行');
    expect(text).toContain('1.5k');
  });

  it('台账/赛马为空时不留「其中台账补账」行与今日边界说明', async () => {
    (window as unknown as { cyberslots: { sessionUsageCost: unknown } }).cyberslots.sessionUsageCost = vi.fn(
      async () => ({
        costUsd: 0.5,
        costPartial: false,
        byModel: [],
        ledger: { calls: 0, input: 0, output: 0, cached: 0 },
        race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false },
      }),
    );
    await openPanel();
    const text = panelText();
    expect(text).toContain('其中今日');
    expect(text).not.toContain('其中台账补账');
    expect(text).not.toContain('不计入该行');
  });
});
