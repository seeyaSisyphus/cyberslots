// @vitest-environment jsdom
/**
 * EngineSwitchOverDialog 契约测试：
 * 1. tier==='over' 时渲染决策框，正文含预检给的三个数字（estTokens / window / 占比）；
 * 2. 「正文全留」→ 以 handover:{mode:'keep-prose'} 调 sessionForkEngine 并清决策态
 *    （2026-09-27 起它是唯一有损档，「仅带最近 N 轮」已删除）；
 * 3. 取消 → 绝不调 fork（不建会话），只清决策态；
 * 4. 无待决策项时不渲染任何 DOM（常挂载 + open 驱动）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type EngineSwitchPlan,
  type SessionMeta,
} from '@shared/types';

import { useChatStore } from '../store/chatStore';
import EngineSwitchOverDialog from './EngineSwitchOverDialog';

const SID = 's-over';
const TARGET = 'codex';

const PLAN: EngineSwitchPlan = {
  tier: 'over',
  seedChars: 480_000,
  estTokens: 200_000,
  window: 128_000,
  turns: 42,
  targetModelId: 'gpt-5-codex',
  ratio: 1.5625,
};

const TARGET_META: SessionMeta = {
  id: SID,
  engine: TARGET,
  title: 't',
  cwd: '',
  chatMode: 'chat',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
};

const roots: Root[] = [];
let forkEngine: ReturnType<typeof vi.fn>;

async function mount(ui: React.ReactElement): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  // DialogFrame 经 OverlaySurface window 模式 portal 到 document.body；
  // 返回 body 作为查询根，避免测试把「已 portal」误判成「未渲染」。
  return document.body;
}

/** 按可见文字找按钮（决策框只有两个按钮，文案即身份）。 */
function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const btn = [...container.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text));
  if (!btn) throw new Error(`未找到按钮：${text}；现有：${[...container.querySelectorAll('button')].map((b) => b.textContent)}`);
  return btn as HTMLButtonElement;
}

beforeEach(() => {
  document.body.innerHTML = '';
  forkEngine = vi.fn(async () => TARGET_META);
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
    {
      sessionForkEngine: forkEngine,
      sessionMessagesGet: vi.fn(async () => []),
      cronList: vi.fn(async () => []),
      sessionAppendNote: vi.fn(async () => undefined),
    },
    {
      get: (target, key) =>
        key in target ? (target as Record<PropertyKey, unknown>)[key] : () => Promise.resolve(undefined),
    },
  );
  useChatStore.setState({
    sessions: [{ ...TARGET_META, engine: 'kimi' }],
    activeSessionId: SID,
    // workspaceAutoTrust：本用例集不测信任确认流。
    settings: { language: 'zh', workspaceAutoTrust: true } as never,
    engineSwitch: null,
    engineSwitchOver: { sessionId: SID, engine: TARGET, plan: PLAN },
  });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('EngineSwitchOverDialog', () => {
  it('tier=over 渲染决策框，并带出预检的三个数字', async () => {
    const container = await mount(<EngineSwitchOverDialog />);
    const text = container.textContent ?? '';
    expect(text).toContain('无法整体交接历史');
    expect(text).toContain('200000'); // estTokens
    expect(text).toContain('128000'); // window
    expect(text).toContain('156%'); // ratio 1.5625
  });

  it('★ 已删除的「仅带最近 N 轮」不再出现（唯一有损档是 keep-prose）', async () => {
    const container = await mount(<EngineSwitchOverDialog />);
    expect(container.textContent ?? '').not.toContain('仅带最近');
    // 只剩「取消」（本 fixture 无 keepProseFit，见上方窗口未知用例）
    expect([...container.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['取消']);
  });

  it('取消 → 不 fork（不建会话）、只清决策态', async () => {
    const container = await mount(<EngineSwitchOverDialog />);
    await act(async () => {
      buttonByText(container, '取消').click();
    });

    expect(forkEngine).not.toHaveBeenCalled();
    expect(useChatStore.getState().engineSwitchOver).toBeNull();
  });

  it('无待决策项时不渲染（常挂载 + open 驱动）', async () => {
    useChatStore.setState({ engineSwitchOver: null });
    const container = await mount(<EngineSwitchOverDialog />);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
});
/** 「正文全留」档的预检测算（与主进程 keepProseFitFor 同形）：窗口已知时才有。 */
const FIT = {
  seedChars: 151_000,
  budgetChars: 96_000,
  keptToolOutputs: 24,
  droppedToolOutputs: 7,
  droppedTurns: 0,
  truncated: false,
  keptSubagentOutputs: 3,
  historyImagesBridged: false,
};

describe('EngineSwitchOverDialog · 正文全留档（keep-prose）', () => {
  /** 预检给全量 over + 该档取舍（真实数字：留 24 条 / 丢 7 条 / 子代理 3 条全留）。 */
  const withFit = (): void => {
    useChatStore.setState({ engineSwitchOver: { sessionId: SID, engine: TARGET, plan: { ...PLAN, keepProseFit: FIT } } });
  };

  it('给出该档按钮与真实取舍：留多少条、丢多少条、子代理全留、本档实际 tokens', async () => {
    withFit();
    const container = await mount(<EngineSwitchOverDialog />);
    const text = container.textContent ?? '';
    // 按钮文案报**总数**（含豁免的子代理卡），故不写「最近 24 条」——豁免的那些
    // 可以来自最早轮次，「最近」对它们不成立。
    expect(text).toContain('正文全留（保留 24 条完整输出）');
    expect(text).toContain('全部 42 轮的提问与回答、每条工具调用的标题都会带过去');
    expect(text).toContain('较早的 7 条工具输出只保留标题行与改动标记');
    expect(text).toContain('子代理/任务卡结论 3 条不受裁剪');
    expect(text).toContain('151000'); // 该档真实字符数（≠ 全量档的 480000）
    // 边界：全量档数字仍在，且**不再**出现「先压缩本会话再重试」这条无效建议
    //（种子由 IR 历史全量重建，压缩不改交接量）。
    expect(text).not.toContain('压缩');
  });

  it('点「正文全留」→ 以 keep-prose 档 fork 并清决策态', async () => {
    withFit();
    const container = await mount(<EngineSwitchOverDialog />);
    await act(async () => {
      buttonByText(container, '正文全留').click();
    });

    expect(forkEngine).toHaveBeenCalledWith(SID, TARGET, { handover: { mode: 'keep-prose' } });
    expect(useChatStore.getState().engineSwitchOver).toBeNull();
  });

  it('窗口未知但有 keepProseFit → 仍提供该档，并披露 40k 声明预算（不是窗口容量）', async () => {
    // 窗口未知不再抽走唯一的有损出路：预算回落到 40k 声明地板，按钮必须出现，
    // 且文案必须说清「这不是目标窗口容量」。
    useChatStore.setState({
      engineSwitchOver: {
        sessionId: SID,
        engine: TARGET,
        plan: {
          ...PLAN,
          window: undefined,
          ratio: undefined,
          keepProseFit: { ...FIT, seedChars: 39_000, budgetChars: 40_000 },
        },
      },
    });
    const container = await mount(<EngineSwitchOverDialog />);
    const text = container.textContent ?? '';
    expect(text).toContain('正文全留（保留 24 条完整输出）');
    expect(text).toContain('保守 40000 字符预算');
    expect(text).toContain('不是目标窗口容量');
    expect(text).toContain('—'); // 窗口那一格如实显示破折号
    expect(text).not.toContain('这一档本次不可用');
    expect(text).not.toContain('仅带最近');
  });

  it('旧主进程/异常缺 keepProseFit → 不提供该档，且说明原因（不得静默消失）', async () => {
    // 兼容面：主进程未给 fit（旧版本/异常）时，窗口未知的说明仍然保留。
    useChatStore.setState({
      engineSwitchOver: { sessionId: SID, engine: TARGET, plan: { ...PLAN, window: undefined, ratio: undefined } },
    });
    const container = await mount(<EngineSwitchOverDialog />);
    const text = container.textContent ?? '';
    expect(text).not.toContain('正文全留（保留');
    expect(text).toContain('这一档本次不可用');
    expect(text).toContain('未上报上下文窗口');
    expect(text).toContain('—');
    expect(buttonByText(container, '取消')).toBeTruthy();
    expect(text).not.toContain('仅带最近');
  });

  it('窗口已知但非 over（不弹本框的情形）不受影响：有 fit 时不出现「不可用」说明', async () => {
    withFit();
    const container = await mount(<EngineSwitchOverDialog />);
    expect(container.textContent ?? '').not.toContain('这一档本次不可用');
  });

  it('该档自身也有损失时如实披露：整轮省略 / 尾部截断都写进框里', async () => {
    useChatStore.setState({
      engineSwitchOver: {
        sessionId: SID,
        engine: TARGET,
        plan: { ...PLAN, keepProseFit: { ...FIT, droppedToolOutputs: 0, droppedTurns: 4, truncated: true } },
      },
    });
    const container = await mount(<EngineSwitchOverDialog />);
    const text = container.textContent ?? '';
    expect(text).toContain('全部 38 轮的提问与回答、每条工具调用的标题都会带过去，工具输出一条不裁');
    expect(text).toContain('正文本身已超出窗口，最早 4 轮仍会整轮省略');
    expect(text).toContain('带过来的部分尾部还会截断');
  });

  it('kept=0 的会话（地板本身超预算，实测 77M 字符级）→ 按钮不写「保留 0 条」', async () => {
    useChatStore.setState({
      engineSwitchOver: {
        sessionId: SID,
        engine: TARGET,
        plan: { ...PLAN, keepProseFit: { ...FIT, keptToolOutputs: 0, droppedToolOutputs: 1829, droppedTurns: 28 } },
      },
    });
    const container = await mount(<EngineSwitchOverDialog />);
    const text = container.textContent ?? '';
    expect(text).toContain('正文全留（工具输出只留标题行）');
    expect(text).not.toContain('保留 0 条');
    expect(text).toContain('正文本身已超出窗口，最早 28 轮仍会整轮省略');
  });

  it('含图会话（预检不跑转写）→ 明确说清上面的条数只是上界', async () => {
    useChatStore.setState({
      engineSwitchOver: {
        sessionId: SID,
        engine: TARGET,
        plan: { ...PLAN, keepProseFit: { ...FIT, historyImagesBridged: true } },
      },
    });
    const container = await mount(<EngineSwitchOverDialog />);
    expect(container.textContent ?? '').toContain('预检不做图片转写');
  });

  it('不含图转写的会话 → 不刷这句免责（数字是恒等值）', async () => {
    withFit();
    const container = await mount(<EngineSwitchOverDialog />);
    expect(container.textContent ?? '').not.toContain('预检不做图片转写');
  });
});
