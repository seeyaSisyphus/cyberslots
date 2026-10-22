/**
 * @vitest-environment jsdom
 *
 * 会话用量明细卡（桌面 SessionUsageChip）行集合回归锚点。
 *
 * 2026-10-11 用户裁决（截图逐行画线）：M4 时期加的整块披露面**移除** ——
 *  ① 标题下的口径行（「自创建以来累计（可跨天）…」）不再渲染；
 *  ② 「其中今日」行（含今日费用）不再渲染，面板也不再调 `turnUsageCosts` 算今日价；
 *  ③ 「其中台账补账」行与其两条说明文字不再渲染；
 *  ④ 「首 token 平均」「生成速率」标签后的括号小字去掉，两行本身保留。
 * 但**算术不回退**：台账/赛马归并仍进合计，「生成速率」分子仍与「↓ 下行」同一集合。
 *
 * 「能红」自检（2026-10-10 实测，2026-10-11 沿用）：把 mergeSessionUsageTotals 的
 * 速率分子从合并集 `output` 改回只取 `summary.output` 后重跑本文件 —— 用例 ② 期望
 * '150 tok/s' 实得 '100 tok/s' 转红；还原实现后本文件全绿。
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
  ledger: { calls: 3, input: 900_000, output: 500, cached: 0, genMs: 0, toolCalls: 0 },
  race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
};

let host: HTMLDivElement;
let root: Root;
let dayStart = 0;
let turnUsageCosts: ReturnType<typeof vi.fn>;

/** 昨日回合只进累计（无耗时、无下行）；今日回合带耗时与速率分母。 */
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
  turnUsageCosts = vi.fn(async () => [{ messageId: 'te-today', cost: 0.25, currency: 'usd' }]);
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    sessionUsageCost: vi.fn(async () => COST),
    turnUsageCosts,
  };
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.restoreAllMocks();
});

/** 冲掉 fetchCost 的微任务续体。 */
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

describe('SessionUsageChip 行集合（2026-10-11 用户裁决：披露面移除）', () => {
  it('口径行 / 其中今日 / 其中台账补账与两条说明 / 括号小字逐条不再上屏', async () => {
    await openPanel();
    const text = panelText();
    // ① 口径行（M4 加的「不是「当天」窗口」说明）
    expect(text).not.toContain('不是「当天」窗口');
    // ② 「其中今日」行与今日费用（今日回合 ↓1k 的费用 $0.25 也不再出现）
    expect(text).not.toContain('其中今日');
    expect(text).not.toContain('$0.25');
    expect(turnUsageCosts).not.toHaveBeenCalled();
    // ③ 台账补账行与两条来源/边界说明
    expect(text).not.toContain('其中台账补账');
    expect(text).not.toContain('非引擎上报');
    expect(text).not.toContain('不计入该行');
    // ④ 括号小字（标签本身保留）
    expect(text).toContain('首 token 平均');
    expect(text).not.toContain('提问 → 首字');
    expect(text).toContain('生成速率');
    expect(text).not.toContain('↓ ÷ LLM 耗时');
    // 保留的行仍在（避免「删多了」）
    expect(text).toContain('本对话累计用量');
    expect(text).toContain('API 调用');
    expect(text).toContain('墙钟合计');
    expect(text).toContain('预估费用');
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

  it('LLM 行与速率分母读 genMs（父级 llmMs + 派生流 + 台账 + 存量回算）：退回 llmMs 即红', async () => {
    // genMs = 本会话 10s（apiDuration）+ 派生流 30s（turn_end.subagentDurationMs）
    //       + 台账 5s + 存量回算 5s = 50s；↓ = 1000 + 500 = 1.5k ⇒ 30 tok/s。
    // 面板恒等式逐位成立：30 tok/s × 50s = 1500 = ↓ 1.5k。
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionUsageCost: vi.fn(async () => ({
        ...COST,
        ledger: { ...COST.ledger, genMs: 5_000 },
        backfillGenMs: 5_000,
      })),
      turnUsageCosts,
    };
    const msgs = messages();
    const today = msgs[1]!;
    useChatStore.setState({
      ui: {
        [SID]: {
          messages: [msgs[0]!, { ...today, subagentDurationMs: 30_000 }],
          hydrated: true,
        },
      },
    } as never);
    await openPanel();
    const text = panelText();
    expect(text).toContain('50s'); // LLM 行 = genMs（退回 llmMs 的 10s 即红）
    expect(text).toContain('30 tok/s'); // 1500 / 50s（退回 llmMs 得 150 tok/s 即红）
    expect(text).not.toContain('150 tok/s');
    expect(text).toContain('1.5k'); // ↓ 行分子一个 token 不动
  });
});
