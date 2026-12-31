// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AntigravityAccountPoolSnapshot, AntigravityCatalogModelView } from '@shared/antigravity';
import type { AntigravityWarmupStatus } from '@shared/antigravityWarmup';

import { useChatStore } from '../store/chatStore';
import { AntigravityWarmupSection } from './AntigravityWarmupSection';

const roots: Root[] = [];
const realState = useChatStore.getState();

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  useChatStore.setState({
    settings: realState.settings,
    saveSettings: realState.saveSettings,
  });
  vi.restoreAllMocks();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();
  });
}

function mockDesktopApi(overrides: Record<string, unknown> = {}) {
  let pushListener: ((status: AntigravityWarmupStatus) => void) | undefined;
  const api = {
    antigravityWarmupStatus: vi.fn(async (): Promise<AntigravityWarmupStatus> => ({
      running: false,
      activeSlots: [1],
      accounts: [],
    })),
    antigravityWarmupRun: vi.fn(async (): Promise<AntigravityWarmupStatus> => ({
      running: false,
      activeSlots: [1],
      lastRunAt: 1_800_000_000_000,
      accounts: [
        {
          slot: 1,
          lastAttemptAt: 1_800_000_000_000,
          lastSuccessAt: 1_800_000_000_000,
          results: {
            thirdParty: { channel: 'thirdParty', outcome: 'ok', modelId: 'claude-sonnet-4-6', at: 1_800_000_000_000 },
            gemini: { channel: 'gemini', outcome: 'skipped-tier', at: 1_800_000_000_000 },
          },
        },
      ],
    })),
    onAntigravityWarmupUpdated: vi.fn((cb: (status: AntigravityWarmupStatus) => void) => {
      pushListener = cb;
      return () => {
        if (pushListener === cb) pushListener = undefined;
      };
    }),
    antigravityCatalogGet: vi.fn(async () => ({ models: [] })),
    ...overrides,
  };
  Object.defineProperty(window, 'cyberslots', { value: api, configurable: true });
  return { api, emitStatus: (s: AntigravityWarmupStatus) => pushListener?.(s) };
}

const sampleModels: AntigravityCatalogModelView[] = [
  { slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', efforts: ['low', 'high'], defaultEffort: 'high' },
  { slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low', 'medium'], defaultEffort: 'low' },
  { slug: 'gemini-4-argon', displayName: 'Gemini 4 Argon', efforts: ['medium', 'high'], defaultEffort: 'medium' },
];

const multiPool: AntigravityAccountPoolSnapshot = {
  activeSlot: 1,
  queriedAt: 1,
  multiAccountSupported: true,
  accounts: [
    {
      slot: 1,
      isolated: false,
      configured: true,
      status: 'ready',
      email: 'paid@example.com',
      quota: {
        queriedAt: 1,
        windows: [
          { channel: 'thirdParty', window: 'weekly', remainingFraction: 1 },
          { channel: 'gemini', window: 'weekly', remainingFraction: 1 },
        ],
      },
    },
    {
      slot: 2,
      isolated: true,
      configured: true,
      status: 'ready',
      email: 'free@example.com',
      quota: {
        queriedAt: 1,
        windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 1 }],
      },
    },
  ],
};

describe('AntigravityWarmupSection (Desktop)', () => {
  it('展示账号分级桶标识、复选账号与预热词，并可手动触发与接收推送状态', async () => {
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ settings: { language: 'zh' } as never, saveSettings });
    const { api, emitStatus } = mockDesktopApi();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<AntigravityWarmupSection pool={multiPool} activeModels={sampleModels} />);
    });
    await flush();

    // 账号列表采用契约 149 中性复选行，含检测桶摘要；且扁平化去内层边框（整块仅一层 SettingGroup 外框）
    expect(container.querySelector('[data-warmup-slot-badge="1"]')?.textContent).toBe('#1');
    expect(container.querySelector('[data-warmup-slot-badge="2"]')?.textContent).toBe('#2');
    expect(container.textContent).toContain('paid@example.com');
    expect(container.textContent).toContain('free@example.com');
    expect(container.textContent).toContain('已检测桶：Claude / GPT · Gemini');
    expect(container.textContent).toContain('已检测桶：Gemini');
    expect(container.querySelectorAll('div.divide-y.rounded-xl.border')).toHaveLength(1);
    const firstCheckbox = container.querySelector('[role="checkbox"]');
    expect(firstCheckbox?.parentElement?.className).not.toContain('border');
    const modelTrigger = container.querySelector('[aria-label="Claude / GPT · 模型"]') as HTMLButtonElement | null;
    expect(modelTrigger?.className).toContain('border');
    expect(modelTrigger?.className).toContain('bg-bg-input');

    // 勾选账号 2
    const checkboxes = [...container.querySelectorAll('[role="checkbox"]')];
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]?.getAttribute('aria-checked')).toBe('true');
    expect(checkboxes[1]?.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      checkboxes[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        antigravityWarmup: expect.objectContaining({ slots: [1, 2] }),
      }),
    );

    // 修改预热词并失焦落盘
    const input = container.querySelector('input[type="text"]') as HTMLInputElement;
    expect(input.value).toBe('hi');
    await act(async () => {
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'wakeup');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.blur();
    });
    expect(saveSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        antigravityWarmup: expect.objectContaining({ prompt: 'wakeup' }),
      }),
    );

    // 立即预热
    const runBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('立即预热'));
    expect(runBtn?.disabled).toBe(false);
    await act(async () => {
      runBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(api.antigravityWarmupRun).toHaveBeenCalledWith([1]);
    // 预热结果收进按钮触发弹窗，设置页内不铺开逐账号/逐桶详情
    expect(container.textContent).not.toContain('已预热 · claude-sonnet-4-6');
    expect(container.textContent).not.toContain('账号无此桶');

    const viewBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('查看预热结果'),
    );
    expect(viewBtn).toBeTruthy();
    await act(async () => {
      viewBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const dialog = document.body.querySelector('[role="dialog"][aria-label="预热结果"]');
    expect(dialog).toBeTruthy();
    expect(dialog?.textContent).toContain('已预热 · claude-sonnet-4-6');
    expect(dialog?.textContent).toContain('账号无此桶');

    // 账号邮箱行与通道结果行严格分层，禁止同一行混排
    const accHeader = dialog?.querySelector('[data-warmup-account-header="1"]');
    const channelRow = dialog?.querySelector('[data-warmup-channel-row="thirdParty"]');
    expect(accHeader).toBeTruthy();
    expect(channelRow).toBeTruthy();
    expect(accHeader?.contains(channelRow!)).toBe(false);
    expect(accHeader?.querySelector('[data-warmup-slot-badge="1"]')?.textContent).toBe('#1');
    expect(accHeader?.textContent).toContain('paid@example.com');
    expect(accHeader?.textContent).not.toContain('Claude / GPT');
    expect(channelRow?.textContent).toContain('Claude / GPT');
    expect(channelRow?.textContent).toContain('已预热 · claude-sonnet-4-6');
    expect(channelRow?.textContent).not.toContain('paid@example.com');

    const closeBtn = dialog?.querySelector('button[aria-label="关闭"]') as HTMLButtonElement | null;
    expect(closeBtn).toBeTruthy();
    await act(async () => {
      closeBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260));
    });
    expect(document.body.querySelector('[role="dialog"][aria-label="预热结果"]')).toBeNull();

    // 实时推送 running=true 更新 UI
    await act(async () => {
      emitStatus({ running: true, activeSlots: [1], accounts: [] });
    });
    expect(container.textContent).toContain('预热中…');
  });

  it('校验 pool 缺省禁按、Enter 单次保存与卸载冲刷、旧 status 回包不覆盖新推送、失败错误横幅', async () => {
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ settings: { language: 'zh' } as never, saveSettings });

    let resolveStatus!: (snap: AntigravityWarmupStatus) => void;
    const pendingStatus = new Promise<AntigravityWarmupStatus>((r) => {
      resolveStatus = r;
    });
    const { emitStatus } = mockDesktopApi({
      antigravityWarmupStatus: vi.fn(() => pendingStatus),
      antigravityWarmupRun: vi.fn(async () => {
        throw new Error('warm rpc failed');
      }),
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    // pool === undefined 时「立即预热」禁用
    await act(async () => {
      root.render(<AntigravityWarmupSection pool={undefined} activeModels={sampleModels} />);
    });
    const runBtnDisabled = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('立即预热'),
    );
    expect(runBtnDisabled?.disabled).toBe(true);

    // 先收到实时推送 running=true，再解决旧的初始化 warmupStatus（running=false）-> 不能覆盖新状态
    await act(async () => {
      emitStatus({ running: true, activeSlots: [1], accounts: [] });
    });
    await act(async () => {
      resolveStatus({ running: false, activeSlots: [], accounts: [] });
    });
    await flush();
    expect(container.textContent).toContain('预热中…');

    // 推回空闲并传入 pool 测试空结果弹窗、Enter 单次提交、触发失败横幅及卸载冲刷未失焦预热词
    await act(async () => {
      emitStatus({ running: false, activeSlots: [], accounts: [] });
      root.render(<AntigravityWarmupSection pool={multiPool} activeModels={sampleModels} />);
    });

    const viewEmptyBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('查看预热结果'),
    );
    await act(async () => {
      viewEmptyBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    const emptyDialog = document.body.querySelector('[role="dialog"][aria-label="预热结果"]');
    expect(emptyDialog?.textContent).toContain('暂无预热结果');
    const closeEmptyBtn = emptyDialog?.querySelector('button[aria-label="关闭"]') as HTMLButtonElement | null;
    await act(async () => {
      closeEmptyBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260));
    });

    const input = container.querySelector('input[type="text"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      input.focus();
      setter?.call(input, 'enter-msg');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(saveSettings).toHaveBeenCalledTimes(1);
    expect(saveSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ antigravityWarmup: expect.objectContaining({ prompt: 'enter-msg' }) }),
    );

    const runBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('立即预热'));
    await act(async () => {
      runBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('warm rpc failed');

    // 未失焦直接卸载应冲刷最新修改
    await act(async () => {
      input.focus();
      setter?.call(input, 'unmount-flush');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      root.unmount();
    });
    expect(saveSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ antigravityWarmup: expect.objectContaining({ prompt: 'unmount-flush' }) }),
    );
  });

  it('模型展示黑名单过滤预热候选，当前已配置模型仍保留', async () => {
    useChatStore.setState({
      settings: {
        language: 'zh',
        antigravityWarmup: {
          enabled: true,
          slots: [1],
          prompt: '',
          channels: {
            thirdParty: { enabled: true, modelId: 'claude-sonnet-4-6' },
            gemini: { enabled: true, modelId: 'gemini-4-argon' },
          },
        },
      } as never,
    });
    mockDesktopApi();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const models = [...sampleModels, { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['low'], defaultEffort: 'low' }];
    await act(async () => {
      root.render(
        <AntigravityWarmupSection
          pool={multiPool}
          activeModels={models}
          hiddenSlugs={['claude-sonnet-4-6', 'gemini-3-flash']}
        />,
      );
    });
    await flush();

    const optionsFor = async (channel: string): Promise<Array<{ value: string; text: string }>> => {
      const trigger = container.querySelector(`[aria-label="${channel} · 模型"]`) as HTMLButtonElement;
      expect(trigger).toBeTruthy();
      await act(async () => trigger.click());
      const list = [...document.body.querySelectorAll('[data-model-list]')].at(-1);
      expect(list).toBeTruthy();
      return [...list!.querySelectorAll('[data-model-option]')].map((node) => ({
        value: node.getAttribute('data-value') ?? '',
        text: node.textContent ?? '',
      }));
    };
    const claudeOptions = await optionsFor('Claude / GPT');
    expect(claudeOptions.map((option) => option.value)).toEqual(['claude-sonnet-4-6', 'claude-opus-4-6']);
    expect(claudeOptions.find((option) => option.value === 'claude-sonnet-4-6')?.text).toContain('Claude Sonnet 4.6');
    expect((await optionsFor('Gemini')).map((option) => option.value)).toEqual(['gemini-4-argon']);
  });

  it('当前账号缺桶时不主动跨号补采备用槽目录，且对当前目录严格按桶过滤 <Select> 模型与思考深度', async () => {
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ settings: { language: 'zh' } as never, saveSettings });
    const slot2Catalog = vi.fn(async () => ({ models: [] }));
    mockDesktopApi({ antigravityCatalogGet: slot2Catalog });

    // Slot 1 是只有 gemini 桶的账号，Slot 2 有 thirdParty + gemini：挂载设置页不得后台唤醒备用槽跑目录探针
    const freeActivePool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'free@example.com', quota: { queriedAt: 1, windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 1 }] } },
        { slot: 2, isolated: true, configured: true, status: 'ready', email: 'ultra@example.com', quota: { queriedAt: 1, windows: [{ channel: 'thirdParty', window: 'weekly', remainingFraction: 1 }, { channel: 'gemini', window: 'weekly', remainingFraction: 1 }] } },
      ],
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <AntigravityWarmupSection
          pool={freeActivePool}
          activeModels={[{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low'], defaultEffort: 'low' }]}
        />,
      );
    });
    await flush();

    expect(slot2Catalog).not.toHaveBeenCalled();

    // 当前目录含全桶模型时，打开 Claude / GPT 的模型 Select：仅包含 Claude / GPT 模型，不含 Gemini 3 Flash
    await act(async () => {
      root.render(
        <AntigravityWarmupSection
          pool={freeActivePool}
          activeModels={[
            ...sampleModels,
            { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['low', 'high'], defaultEffort: 'low' },
          ]}
        />,
      );
    });
    await flush();

    expect(container.textContent).not.toContain('自动选该桶首个模型');
    expect(container.textContent).not.toContain('跟随模型默认');
    const claudeModelTrigger = container.querySelector('[aria-label="Claude / GPT · 模型"]') as HTMLButtonElement;
    expect(claudeModelTrigger).toBeTruthy();
    expect(claudeModelTrigger.textContent).toContain('Claude Sonnet 4.6');
    await act(async () => {
      claudeModelTrigger.click();
    });
    const list = [...document.body.querySelectorAll('[data-model-list]')].at(-1);
    expect(list).toBeTruthy();
    const listText = list?.textContent ?? '';
    expect(listText).toContain('Claude Sonnet 4.6');
    expect(listText).toContain('Claude Opus 4.6');
    expect(listText).not.toContain('Gemini 3 Flash');

    const claudeOpt = [...list!.querySelectorAll('[data-idx]')].find((el) =>
      el.textContent?.includes('Claude Opus 4.6'),
    ) as HTMLElement | undefined;
    expect(claudeOpt).toBeTruthy();
    await act(async () => {
      claudeOpt?.click();
    });
    expect(saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        antigravityWarmup: expect.objectContaining({
          channels: expect.objectContaining({
            thirdParty: expect.objectContaining({ modelId: 'claude-opus-4-6' }),
          }),
        }),
      }),
    );

    // 单账号平台隐藏多账号复选块
    const singlePool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: false,
      accounts: [{ slot: 1, isolated: false, configured: true, status: 'ready', email: 'win@example.com' }],
    };
    await act(async () => {
      root.render(<AntigravityWarmupSection pool={singlePool} activeModels={sampleModels} />);
    });
    await flush();
    expect(container.querySelectorAll('[role="checkbox"]')).toHaveLength(0);
  });

  it('反例回归：陈旧不支持 effort 回落默认档、选回首模型归一空串、多账号自动提示与空桶显示 —', async () => {
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({
      settings: {
        language: 'zh',
        antigravityWarmup: {
          enabled: true,
          slots: [1, 2],
          prompt: 'hi',
          channels: {
            thirdParty: { enabled: true, effort: 'max' },
            gemini: { enabled: true },
          },
        },
      } as never,
      saveSettings,
    });
    mockDesktopApi();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const models: AntigravityCatalogModelView[] = [
      { slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', efforts: ['low', 'high'], defaultEffort: 'high' },
      { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['low', 'medium'], defaultEffort: 'medium' },
    ];
    await act(async () => {
      root.render(<AntigravityWarmupSection pool={multiPool} activeModels={models} />);
    });
    await flush();

    // 陈旧不支持 effort='max' 必须回落显示 High（绝不冒充 Max），且多账号自动态明确提示当前目录来源
    const effortTrigger = container.querySelector('[aria-label="Claude / GPT · 思考深度"]') as HTMLButtonElement;
    expect(effortTrigger.textContent).toContain('High');
    expect(effortTrigger.textContent).not.toContain('Max');
    expect(container.textContent).toContain('当前按账号 #1 目录解析');

    // Gemini 空桶不显示旧文案「自动选该桶首个模型」，改显示 —
    expect(container.textContent).not.toContain('自动选该桶首个模型');
    expect(container.textContent).not.toContain('跟随模型默认');
    const geminiTrigger = container.querySelector('[aria-label="Gemini · 模型"]') as HTMLButtonElement;
    expect(geminiTrigger.textContent?.trim()).toBe('—');

    // Option 2：从非首模型 Opus 切回首模型 Sonnet → 写空串 ''
    await act(async () => {
      useChatStore.setState({
        settings: {
          language: 'zh',
          antigravityWarmup: {
            enabled: true,
            slots: [1, 2],
            prompt: 'hi',
            channels: { thirdParty: { enabled: true, modelId: 'claude-opus-4-6' }, gemini: { enabled: false } },
          },
        } as never,
      });
    });
    const claudeTrigger = container.querySelector('[aria-label="Claude / GPT · 模型"]') as HTMLButtonElement;
    await act(async () => claudeTrigger.click());
    const sonnetOpt = [...document.body.querySelectorAll('[data-model-option]')].find(
      (el) => el.getAttribute('data-value') === 'claude-sonnet-4-6',
    ) as HTMLElement;
    await act(async () => sonnetOpt.click());
    expect(saveSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        antigravityWarmup: expect.objectContaining({
          channels: expect.objectContaining({
            thirdParty: { enabled: true },
          }),
        }),
      }),
    );
  });
});
