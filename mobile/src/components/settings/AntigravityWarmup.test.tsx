/**
 * @vitest-environment jsdom
 *
 * AntigravityWarmup 移动端设置卡单测：
 * - 多账号池勾选槽位、各桶开关展开/折叠、MobileSelect（ModelList + neutral effortLabel）、prompt 失焦保存；
 * - 手动「立即预热」先冲刷未保存 prompt、传目标账号槽位调 `antigravity.warmupRun`，并同步状态与通道结果；
 * - 实时 `antigravity.warmup` store 推送回显；单账号平台隐藏多账号选择行；
 * - `applyPublicSettingsPatch` 局部修改单个通道/开关时不覆盖兄弟配置。
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { __BUILD_AT__: string }).__BUILD_AT__ = '2026-11-14T00:00:00.000Z';

vi.mock('../../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal<typeof import('../../rpc/client')>()),
);
vi.mock('../../hooks/useAutoUpdate', () => ({ useAutoUpdate: () => ({ checking: false, checkNow: vi.fn() }) }));
vi.mock('../PushSettings', () => ({ PushSettings: () => null }));
vi.mock('../PushDeviceManager', () => ({ PushDeviceManager: () => null }));

import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';
import type { AntigravityWarmupStatus } from '@shared/antigravityWarmup';

import { useI18nStore } from '../../i18n';
import type { PublicSettings, PublicSettingsPatch, RemoteEngineModelOption } from '../../rpc/protocol';
import { applyPublicSettingsPatch } from '../../pages/SettingsPage';
import { client, useRemoteStore } from '../../store/remoteStore';
import { AntigravityWarmup } from './AntigravityWarmup';

const callMock = vi.spyOn(client, 'call');
const roots: Root[] = [];
const realSettings = useRemoteStore.getState().settings;
const realWarmupStatus = useRemoteStore.getState().antigravityWarmupStatus;

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  useRemoteStore.setState({ settings: realSettings, antigravityWarmupStatus: realWarmupStatus });
  vi.clearAllMocks();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();
  });
}

function baseSettings(over: Partial<PublicSettings> = {}): PublicSettings {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['antigravity'],
    workspaces: [],
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: true, mode: 'builtin' },
    computerUse: false,
    computerUseMode: 'foreground',
    engineTurnTimeoutMin: 60,
    engineDefaults: {},
    antigravityWarmup: {
      enabled: false,
      slots: [1],
      prompt: 'hi',
      channels: {
        thirdParty: { enabled: true },
        gemini: { enabled: true },
      },
    },
    ...over,
  };
}

const sampleModels: RemoteEngineModelOption[] = [
  { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', efforts: ['low', 'high'], defaultEffort: 'high' },
  { value: 'claude-opus-4-6', label: 'Claude Opus 4.6', efforts: ['low', 'medium'], defaultEffort: 'medium' },
  { value: 'gemini-3-flash', label: 'Gemini 3 Flash', efforts: ['low', 'medium'], defaultEffort: 'low' },
  { value: 'gemini-4-argon', label: 'Gemini 4 Argon', efforts: ['medium', 'high'], defaultEffort: 'medium' },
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
    {
      slot: 3,
      isolated: true,
      configured: true,
      status: 'unverified',
    },
  ],
};

describe('AntigravityWarmup (mobile)', () => {
  it('多账号勾选、开关折叠、MobileSelect 选模型与思考深度、prompt 失焦保存与立即预热闭环', async () => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      settings: baseSettings(),
      antigravityWarmupStatus: null,
    });
    const committed: PublicSettingsPatch[] = [];
    const commit = vi.fn((patch: PublicSettingsPatch) => {
      committed.push(patch);
      const cur = useRemoteStore.getState().settings;
      if (cur) useRemoteStore.setState({ settings: applyPublicSettingsPatch(cur, patch) });
    });

    callMock.mockImplementation(async (method) => {
      if (method === 'antigravity.warmupStatus') {
        return { running: false, activeSlots: [1], accounts: [] } satisfies AntigravityWarmupStatus;
      }
      if (method === 'antigravity.warmupRun') {
        return {
          running: false,
          activeSlots: [1],
          lastRunAt: 1_800_000_000_000,
          accounts: [
            {
              slot: 1,
              lastAttemptAt: 1_800_000_000_000,
              lastSuccessAt: 1_800_000_000_000,
              results: {
                thirdParty: {
                  channel: 'thirdParty',
                  outcome: 'ok',
                  modelId: 'claude-sonnet-4-6',
                  at: 1_800_000_000_000,
                },
                gemini: { channel: 'gemini', outcome: 'skipped-tier', at: 1_800_000_000_000 },
              },
            },
          ],
        } satisfies AntigravityWarmupStatus;
      }
      throw new Error(`unexpected rpc ${method}`);
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<AntigravityWarmup pool={multiPool} models={sampleModels} commit={commit} />);
    });
    await flush();

    // 契约 127：移动端严禁原生 <select>
    expect(container.querySelectorAll('select')).toHaveLength(0);
    expect(callMock).toHaveBeenCalledWith('antigravity.warmupStatus', {}, 20_000);
    expect(container.querySelector('[data-warmup-slot-badge="1"]')?.textContent).toBe('#1');
    expect(container.querySelector('[data-warmup-slot-badge="2"]')?.textContent).toBe('#2');
    expect(container.textContent).toContain('paid@example.com');
    expect(container.textContent).toContain('free@example.com');
    expect(container.textContent).not.toContain('#3');

    // 勾选账号 2 → 增量提交 slots: [1, 2]，不丢其余配置
    const checkboxes = [...container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')];
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]!.getAttribute('aria-checked')).toBe('true');
    expect(checkboxes[1]!.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      checkboxes[1]!.click();
    });
    expect(committed.at(-1)).toEqual({ antigravityWarmup: { slots: [1, 2] } });
    expect(useRemoteStore.getState().settings?.antigravityWarmup?.channels?.thirdParty?.enabled).toBe(true);

    // 关闭 Gemini 通道 → 原地折叠掉该通道的「模型」「思考深度」两行
    const geminiToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Gemini · 预热此限额桶"]',
    )!;
    await act(async () => {
      geminiToggle.click();
    });
    expect(committed.at(-1)).toEqual({
      antigravityWarmup: { channels: { gemini: { enabled: false } } },
    });
    // 关闭 1 个通道后，仅剩 1 组 模型 + 思考深度 行
    expect(container.textContent?.match(/思考深度/g)).toHaveLength(1);

    // 点开 Claude / GPT 模型 MobileSelect（走 SelectSheet + ModelList）：直接显示首个实际模型，不再显示「自动选该桶首个模型」
    expect(container.textContent).not.toContain('自动选该桶首个模型');
    expect(container.textContent).not.toContain('跟随模型默认');
    const claudeModelTrigger = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.includes('Claude Sonnet 4.6'),
    )!;
    await act(async () => {
      claudeModelTrigger.click();
    });
    expect(document.body.querySelector('[data-model-list]')).toBeTruthy();
    const claudeOption = document.body.querySelector<HTMLButtonElement>(
      '[data-model-option="claude-opus-4-6"]',
    )!;
    await act(async () => {
      claudeOption.click();
    });
    expect(committed.at(-1)).toEqual({
      antigravityWarmup: { channels: { thirdParty: { modelId: 'claude-opus-4-6', effort: '' } } },
    });

    // 点开思考深度 MobileSelect → 契约 107（中性墨色 text-ink-soft + 切到 claude-opus-4-6 后直接显示其默认档 Medium）
    const effortTriggers = [...container.querySelectorAll<HTMLButtonElement>('button')].filter(
      (btn) => btn.textContent?.includes('Medium'),
    );
    expect(effortTriggers.length).toBeGreaterThan(0);
    expect(effortTriggers[0]!.className).toContain('text-ink-soft');
    await act(async () => {
      effortTriggers[0]!.click();
    });
    const lowOpt = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.includes('Low'),
    )!;
    expect(lowOpt).toBeTruthy();
    await act(async () => {
      lowOpt.click();
    });
    expect(committed.at(-1)).toEqual({
      antigravityWarmup: { channels: { thirdParty: { effort: 'low' } } },
    });

    // 修改预热词并失焦保存；再修改但不失焦直接点「立即预热」，验证也会先冲刷再执行
    const promptInput = container.querySelector<HTMLInputElement>('input[aria-label="预热词"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      promptInput.focus();
      setter.call(promptInput, '  ping  ');
      promptInput.dispatchEvent(new Event('input', { bubbles: true }));
      promptInput.blur();
    });
    expect(committed.at(-1)).toEqual({ antigravityWarmup: { prompt: 'ping' } });

    await act(async () => {
      setter.call(promptInput, '  wakeup  ');
      promptInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const runBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('立即预热'),
    )!;
    await act(async () => {
      runBtn.click();
    });
    await flush();

    expect(committed.at(-1)).toEqual({ antigravityWarmup: { prompt: 'wakeup' } });
    expect(callMock).toHaveBeenCalledWith('antigravity.warmupRun', { slots: [1, 2] }, 120_000);
    // 预热结果收进弹窗，默认设置页内不铺开逐桶细节
    expect(container.textContent).not.toContain('已预热 · claude-sonnet-4-6');
    expect(container.textContent).not.toContain('账号无此桶');

    const viewBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('查看预热结果'),
    )!;
    expect(viewBtn).toBeTruthy();
    await act(async () => {
      viewBtn.click();
    });
    await flush();

    const dialog = document.body.querySelector('[role="dialog"][aria-label="预热结果"]');
    expect(dialog).toBeTruthy();
    expect(dialog?.textContent).toContain('已预热 · claude-sonnet-4-6');
    expect(dialog?.textContent).toContain('账号无此桶');

    // 账号邮箱行与通道结果行严格分行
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

    const closeBtn = dialog?.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!;
    expect(closeBtn).toBeTruthy();
    await act(async () => {
      closeBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(document.body.querySelector('[role="dialog"][aria-label="预热结果"]')).toBeNull();
  });

  it('模型展示黑名单过滤预热候选，当前已配置模型仍保留', async () => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      settings: baseSettings({
        antigravityWarmup: {
          enabled: true,
          slots: [1],
          prompt: '',
          channels: {
            thirdParty: { enabled: true, modelId: 'claude-sonnet-4-6' },
            gemini: { enabled: true, modelId: 'gemini-4-argon' },
          },
        },
      }),
      antigravityWarmupStatus: null,
    });
    callMock.mockResolvedValue({ running: false, activeSlots: [1], accounts: [] });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const models = sampleModels;
    await act(async () => {
      root.render(
        <AntigravityWarmup
          pool={multiPool}
          models={models}
          hiddenSlugs={['claude-sonnet-4-6', 'gemini-3-flash']}
          commit={vi.fn()}
        />,
      );
    });
    await flush();

    const optionsFor = async (currentLabel: string): Promise<string[]> => {
      const trigger = [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent?.includes(currentLabel));
      expect(trigger, container.textContent ?? '').toBeTruthy();
      await act(async () => trigger?.click());
      const list = [...document.body.querySelectorAll('[data-model-list]')].at(-1);
      expect(list).toBeTruthy();
      return [...list!.querySelectorAll('[data-model-option]')].map((node) => node.getAttribute('data-value') ?? '');
    };
    expect(await optionsFor('Claude Sonnet 4.6')).toEqual(['claude-sonnet-4-6', 'claude-opus-4-6']);
    expect(await optionsFor('Gemini 4 Argon')).toEqual(['gemini-4-argon']);
  });

  it('单账号平台隐藏多账号选择卡，并响应实时 antigravity.warmup 状态推送', async () => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ settings: baseSettings(), antigravityWarmupStatus: null });
    callMock.mockResolvedValue({ running: false, activeSlots: [1], accounts: [] });

    const singlePool: AntigravityAccountPoolSnapshot = {
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: false,
      accounts: [{ slot: 1, isolated: false, configured: true, status: 'ready', email: 'win@example.com' }],
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<AntigravityWarmup pool={singlePool} models={sampleModels} commit={vi.fn()} />);
    });
    await flush();

    expect(container.textContent).not.toContain('参与预热的账号');

    await act(async () => {
      useRemoteStore.setState({
        antigravityWarmupStatus: {
          running: true,
          activeSlots: [1],
          accounts: [],
        },
      });
    });
    expect(container.textContent).toContain('预热中…');
  });

  it('applyPublicSettingsPatch 对 antigravityWarmup 执行字段级合并而非整段覆盖', () => {
    const prev = baseSettings({
      antigravityWarmup: {
        enabled: true,
        slots: [1, 3],
        prompt: 'ping',
        channels: {
          thirdParty: { enabled: true, modelId: 'claude-sonnet-4-6', effort: 'high' },
          gemini: { enabled: true, modelId: 'gemini-4-argon' },
        },
      },
    });
    const next = applyPublicSettingsPatch(prev, {
      antigravityWarmup: { channels: { thirdParty: { enabled: false } } },
    });
    expect(next.antigravityWarmup).toEqual({
      enabled: true,
      slots: [1, 3],
      prompt: 'ping',
      channels: {
        thirdParty: { enabled: false, modelId: 'claude-sonnet-4-6', effort: 'high' },
        gemini: { enabled: true, modelId: 'gemini-4-argon' },
      },
    });
  });

  it('卸载时冲刷未失焦预热词、专注输入时不被 store 推送覆盖、withCurrent 回显已选但缺席目录的模型，并展示运行错误横幅', async () => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      settings: baseSettings({
        antigravityWarmup: {
          enabled: true,
          slots: [1],
          prompt: 'initial-p',
          channels: {
            thirdParty: { enabled: true, modelId: 'legacy-claude-custom' },
            gemini: { enabled: false },
          },
        },
      }),
      antigravityWarmupStatus: null,
    });
    const commit = vi.fn();
    callMock.mockImplementation(async (method) => {
      if (method === 'antigravity.warmupStatus') {
        return { running: false, activeSlots: [1], accounts: [] } satisfies AntigravityWarmupStatus;
      }
      if (method === 'antigravity.warmupRun') {
        throw new Error('mobile warmup rpc down');
      }
      throw new Error(`unexpected rpc ${method}`);
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<AntigravityWarmup pool={multiPool} models={sampleModels} commit={commit} />);
    });
    await flush();

    // 目录未包含 legacy-claude-custom，via withCurrent 仍应在触发器保留当前值回显
    expect(container.textContent).toContain('legacy-claude-custom');

    // 无预热记录时打开结果弹窗应展示空态提示并可关闭
    const viewEmptyBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('查看预热结果'),
    )!;
    await act(async () => {
      viewEmptyBtn.click();
    });
    await flush();
    const emptyDialog = document.body.querySelector('[role="dialog"][aria-label="预热结果"]');
    expect(emptyDialog?.textContent).toContain('暂无预热结果');
    const closeEmptyBtn = emptyDialog?.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!;
    await act(async () => {
      closeEmptyBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });

    // 点击立即预热报错时显示 role="alert"
    const runBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('立即预热'),
    )!;
    await act(async () => {
      runBtn.click();
    });
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('mobile warmup rpc down');

    // 输入框获得焦点编辑时，即使 store settings 更新也不打断正在输入的内容；卸载时主动冲刷
    const promptInput = container.querySelector<HTMLInputElement>('input[aria-label="预热词"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      promptInput.focus();
      setter.call(promptInput, 'editing-now');
      promptInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      useRemoteStore.setState({
        settings: baseSettings({
          antigravityWarmup: {
            enabled: true,
            slots: [1],
            prompt: 'external-push',
            channels: { thirdParty: { enabled: true, modelId: 'legacy-claude-custom' } },
          },
        }),
      });
    });
    expect(promptInput.value).toBe('editing-now');

    await act(async () => {
      root.unmount();
    });
    expect(commit).toHaveBeenLastCalledWith({ antigravityWarmup: { prompt: 'editing-now' } });
  });

  it('反例回归：陈旧 effort 回落默认、缺 defaultEffort/空桶显 —、选回首模型归一空串及多账号提示', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const commit = vi.fn();
    useRemoteStore.setState({
      settings: baseSettings({
        antigravityWarmup: {
          enabled: true,
          slots: [1, 2],
          prompt: 'hi',
          channels: {
            thirdParty: { enabled: true, modelId: 'claude-opus-4-6', effort: 'max' },
            gemini: { enabled: true },
          },
        },
      }),
      antigravityWarmupStatus: null,
    });
    callMock.mockResolvedValue({ running: false, activeSlots: [1, 2], accounts: [] });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    // 刻意提供缺 defaultEffort 的模型，并让 Gemini 桶为空
    const models: RemoteEngineModelOption[] = [
      { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', efforts: ['low', 'high'], defaultEffort: 'high' },
      { value: 'claude-opus-4-6', label: 'Claude Opus 4.6', efforts: ['low', 'medium'] },
    ];
    await act(async () => {
      root.render(<AntigravityWarmup pool={multiPool} models={models} commit={commit} />);
    });
    await flush();

    // 不得出现旧文案
    expect(container.textContent).not.toContain('自动选该桶首个模型');
    expect(container.textContent).not.toContain('跟随模型默认');

    // Opus 缺 defaultEffort 且旧 effort='max' 不支持 → 显示 —（绝不冒充 Max），Gemini 空桶亦显示 —
    const dashButtons = [...container.querySelectorAll<HTMLButtonElement>('button')].filter(
      (b) => (b.textContent ?? '').trim() === '—',
    );
    expect(dashButtons.length).toBeGreaterThanOrEqual(2);

    // 切回首模型 Sonnet → Option 2 归一化为空串 ''
    const opusTrigger = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Claude Opus 4.6'),
    )!;
    await act(async () => opusTrigger.click());
    const sonnetOpt = document.body.querySelector<HTMLButtonElement>('[data-model-option="claude-sonnet-4-6"]')!;
    await act(async () => sonnetOpt.click());
    expect(commit).toHaveBeenLastCalledWith({
      antigravityWarmup: { channels: { thirdParty: { modelId: '', effort: '' } } },
    });

    // 多账号自动态（未锁模型）→ 显示当前解析目录来源账号提示
    await act(async () => {
      useRemoteStore.setState({
        settings: baseSettings({
          antigravityWarmup: {
            enabled: true,
            slots: [1, 2],
            prompt: 'hi',
            channels: { thirdParty: { enabled: true }, gemini: { enabled: false } },
          },
        }),
      });
    });
    expect(container.textContent).toContain('当前按账号 #1 目录解析');
  });
});
