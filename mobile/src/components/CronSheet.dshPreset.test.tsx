/**
 * @vitest-environment jsdom
 *
 * 验证自动任务中 DSH 模式选择与交互闭环：
 * 1. 列表卡片：任务配置 DSH + agentPreset 时，展示对应的友好名模式微标；
 * 2. 无头任务新建/编辑：选择 DSH 引擎后展开附翼并展示预设，点击切换为极简模式后保存，cron.save 载荷携带 agentPreset: 'minimal'；
 * 3. 无头任务切离 DSH 引擎后保存，cron.save 载荷的 agentPreset 为 undefined；
 * 4. 绑定任务统一切换到 DSH：展开附翼并支持选模式，保存时 cron.save 载荷携带 switchEngine: 'dsh' 与对应的 agentPreset。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../services/stt/STTClient', () => {
  class MockSTTClient {
    start = vi.fn(async () => undefined);
    stop = vi.fn();
    abort = vi.fn();
  }
  return { STTClient: MockSTTClient };
});

// Vitest mock factory: dynamic import required by vi.mock hoist lifecycle.
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import CronSheet from './CronSheet';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteCronTask, SessionSummary } from '../rpc/protocol';

interface CronSavePayload {
  task: RemoteCronTask;
}

function extractSaveTask(callParams: unknown): RemoteCronTask | undefined {
  if (callParams && typeof callParams === 'object' && 'task' in callParams) {
    const typed = callParams as CronSavePayload;
    return typed.task;
  }
  return undefined;
}

function typeNative(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  act(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

const MOCK_SESSION: SessionSummary = {
  id: 's1',
  engine: 'codex',
  title: '测试会话 1',
  cwd: '',
  status: 'idle',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  updatedAt: 1,
  createdAt: 1,
};

const MOCK_ENGINES = [
  { id: 'claude', label: 'Claude Code', available: true },
  { id: 'dsh', label: 'DeepSeek Harness', available: true },
  { id: 'codex', label: 'Codex', available: true },
];

describe('CronSheet — DSH 模式交互与保存闭环', () => {
  let host: HTMLElement;

  /** 模式生效态只看 Segmented 的 aria-pressed（说明小字已于 2026-11-03 移除）。 */
  function presetPressed(label: string): boolean {
    const btn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as
      | HTMLButtonElement
      | undefined;
    return btn?.getAttribute('aria-pressed') === 'true';
  }

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    vi.mocked(client.call).mockClear();
    useRemoteStore.setState({
      sessions: [MOCK_SESSION],
      archivedSessions: [],
      crons: [],
      cronRuns: [],
      settings: {
        engineOrder: ['claude', 'dsh', 'codex'],
        engineDefaults: {},
      } as never,
    });
    vi.mocked(client.call).mockImplementation(async (method: string) => {
      if (method === 'engine.listAvailable') {
        return MOCK_ENGINES;
      }
      if (method === 'workspace.list') {
        return [];
      }
      if (method === 'cron.runs') {
        return { runs: [] };
      }
      if (method === 'engine.settingsCatalog') {
        return {
          dsh: {
            models: [],
            defaultEfforts: [],
            presets: [
              { id: 'standard', isDefault: true },
              { id: 'ptc' },
              { id: 'minimal' },
              { id: 'cordis' },
            ],
          },
        };
      }
      if (method === 'cron.save') {
        return [];
      }
      return undefined as never;
    });
  });

  afterEach(() => {
    host.remove();
    vi.restoreAllMocks();
  });

  it('任务列表行在 dsh 引擎下呈现 agentPreset 模式徽标', async () => {
    const task: RemoteCronTask = {
      id: 't-dsh-1',
      name: '极简分析任务',
      cron: '0 9 * * *',
      crons: ['0 9 * * *'],
      prompt: '查日志',
      engine: 'dsh',
      agentPreset: 'minimal',
      enabled: true,
      createdAt: 100,
    };
    useRemoteStore.setState({ crons: [task] });

    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} onClose={vi.fn()} />);
    });

    expect(host.textContent).toContain('极简分析任务');
    expect(host.textContent).toContain('极简模式');

    await act(async () => root.unmount());
  });

  it('无头任务选择 DSH 切换为极简模式并保存，cron.save 携带 agentPreset: minimal', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} initialCreate={true} onClose={vi.fn()} />);
    });

    // 填写任务名称与 prompt
    const nameInput = host.querySelector('input') as HTMLInputElement;
    expect(nameInput).toBeDefined();
    typeNative(nameInput, 'DSH 定时任务');

    const promptArea = host.querySelector('textarea') as HTMLTextAreaElement;
    expect(promptArea).toBeDefined();
    typeNative(promptArea, '每天执行统计');

    // 点击 DSH 引擎按钮
    const dshBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'DSH');
    expect(dshBtn).toBeDefined();
    await act(async () => {
      dshBtn?.click();
    });

    // 附翼展开，找到「极简模式」按钮并点击
    const minimalBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '极简模式');
    expect(minimalBtn).toBeDefined();
    await act(async () => {
      minimalBtn?.click();
    });

    // 点击保存
    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '保存');
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn?.click();
    });

    const saveCalls = vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'cron.save');
    const saveCall = saveCalls[saveCalls.length - 1];
    expect(saveCall).toBeDefined();
    const payload = extractSaveTask(saveCall?.[1]);
    expect(payload).toBeDefined();
    expect(payload?.engine).toBe('dsh');
    expect(payload?.agentPreset).toBe('minimal');

    await act(async () => root.unmount());
  });

  it('切回 Claude 引擎时，保存 payload 自动清除 agentPreset', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} initialCreate={true} onClose={vi.fn()} />);
    });

    const nameInput = host.querySelector('input') as HTMLInputElement;
    typeNative(nameInput, '非 DSH 任务');
    const promptArea = host.querySelector('textarea') as HTMLTextAreaElement;
    typeNative(promptArea, '运行构建');

    // 先选 DSH
    const dshBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'DSH');
    await act(async () => {
      dshBtn?.click();
    });

    const btns = Array.from(host.querySelectorAll('button'));
    const claudeBtn = btns.find((b) => b.textContent?.trim() === 'Claude Code');
    expect(claudeBtn).toBeDefined();
    await act(async () => {
      claudeBtn?.click();
    });

    // 点击保存
    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '保存');
    await act(async () => {
      saveBtn?.click();
    });

    const saveCalls = vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'cron.save');
    const saveCall = saveCalls[saveCalls.length - 1];
    expect(saveCall).toBeDefined();
    const payload = extractSaveTask(saveCall?.[1]);
    expect(payload).toBeDefined();
    expect(payload?.engine).toBe('claude');
    expect(payload?.agentPreset).toBeUndefined();

    await act(async () => root.unmount());
  });

  it('目录未到（roster 空）时编辑既有 dsh 任务并保存，不得抹掉 agentPreset', async () => {
    // 反例锚点：旧实现在 roster 为空时 resolveEffectiveDshPreset 返回 undefined，
    // 「编辑 dsh 任务但目录没拉到就保存」会把 minimal 静默擦成「跟随默认模式」。
    vi.mocked(client.call).mockImplementation(async (method: string) => {
      if (method === 'engine.listAvailable') return MOCK_ENGINES;
      if (method === 'workspace.list') return [];
      if (method === 'cron.runs') return { runs: [] };
      if (method === 'engine.settingsCatalog') return { dsh: { models: [], defaultEfforts: [], presets: [] } };
      if (method === 'cron.save') return [];
      return undefined as never;
    });
    useRemoteStore.setState({
      crons: [
        {
          id: 't-keep',
          name: '极简巡检任务',
          cron: '0 9 * * *',
          crons: ['0 9 * * *'],
          prompt: '查日志',
          engine: 'dsh',
          agentPreset: 'minimal',
          enabled: true,
          createdAt: 1,
        },
      ],
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} onClose={vi.fn()} />);
    });

    const editBtn = host.querySelector('button[aria-label="编辑"]') as HTMLButtonElement | null;
    expect(editBtn).not.toBeNull();
    await act(async () => {
      editBtn?.click();
    });

    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '保存');
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn?.click();
    });

    const saveCalls = vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'cron.save');
    const payload = extractSaveTask(saveCalls[saveCalls.length - 1]?.[1]);
    expect(payload).toBeDefined();
    expect(payload?.engine).toBe('dsh');
    expect(payload?.agentPreset).toBe('minimal');

    await act(async () => root.unmount());
  });

  it('绑定模式选统一切换到 DSH 并选 PTC 模式，保存 payload 带 switchEngine 与 agentPreset', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} sessionId="s1" initialCreate={true} onClose={vi.fn()} />);
    });

    const nameInput = host.querySelector('input') as HTMLInputElement;
    typeNative(nameInput, '绑定切换任务');

    const promptArea = host.querySelector('textarea') as HTMLTextAreaElement;
    typeNative(promptArea, '批量分析');

    // 引擎方式切到「统一切换到」
    const switchModeBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '统一切换到');
    expect(switchModeBtn).toBeDefined();
    await act(async () => {
      switchModeBtn?.click();
    });

    // 在统一切换到的 EnginePicker 中选择 DSH
    const dshBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'DSH');
    expect(dshBtn).toBeDefined();
    await act(async () => {
      dshBtn?.click();
    });

    // 附翼中切换到 PTC 模式
    const ptcBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'PTC 模式');
    expect(ptcBtn).toBeDefined();
    await act(async () => {
      ptcBtn?.click();
    });

    // 点击保存
    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '保存');
    await act(async () => {
      saveBtn?.click();
    });

    const saveCalls = vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'cron.save');
    const saveCall = saveCalls[saveCalls.length - 1];
    expect(saveCall).toBeDefined();
    const payload = extractSaveTask(saveCall?.[1]);
    expect(payload).toBeDefined();
    expect(payload?.switchEngine).toBe('dsh');
    expect(payload?.agentPreset).toBe('ptc');

    await act(async () => root.unmount());
  });

  it('服务端下发包含用户自建 preset 的 roster 时，展示自定义模式名并保存对应 id', async () => {
    vi.mocked(client.call).mockImplementation(async (method: string) => {
      if (method === 'engine.listAvailable') return MOCK_ENGINES;
      if (method === 'workspace.list') return [];
      if (method === 'cron.runs') return { runs: [] };
      if (method === 'engine.settingsCatalog') {
        return {
          dsh: {
            models: [],
            defaultEfforts: [],
            presets: [
              { id: 'standard', isDefault: true },
              { id: 'custom-tooling', label: '自定义工具模式', description: '专有研发自动化工具集' },
            ],
          },
        };
      }
      if (method === 'cron.save') return [];
      return undefined as never;
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} initialCreate={true} onClose={vi.fn()} />);
    });

    const nameInput = host.querySelector('input') as HTMLInputElement;
    typeNative(nameInput, '自建工具任务');
    const promptArea = host.querySelector('textarea') as HTMLTextAreaElement;
    typeNative(promptArea, '自动化巡检');

    // 选择 DSH
    const dshBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'DSH');
    await act(async () => {
      dshBtn?.click();
    });

    // 自定义模式选项渲染并高亮（说明小字已移除，仅保留模式名）
    const customBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '自定义工具模式');
    expect(customBtn).toBeDefined();
    await act(async () => {
      customBtn?.click();
    });
    expect(customBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(host.textContent).not.toContain('专有研发自动化工具集');

    // 保存
    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '保存');
    await act(async () => {
      saveBtn?.click();
    });

    const saveCalls = vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'cron.save');
    const saveCall = saveCalls[saveCalls.length - 1];
    const payload = extractSaveTask(saveCall?.[1]);
    expect(payload?.engine).toBe('dsh');
    expect(payload?.agentPreset).toBe('custom-tooling');

    await act(async () => root.unmount());
  });

  it('设置默认 minimal 与 roster 默认 standard 不一致：新建 dsh 显示并保存设置默认值', async () => {
    useRemoteStore.setState({
      settings: {
        engineOrder: ['claude', 'dsh', 'codex'],
        // 设置默认 = minimal，但 roster 的 isDefault 是 standard —— 配置值在 roster
        // 内时恒优先，否则主进程/dsh 侧会按 standard 建会话而界面显示 minimal。
        engineDefaults: { dsh: { agentPreset: 'minimal' } },
      } as never,
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} initialCreate={true} onClose={vi.fn()} />);
    });

    typeNative(host.querySelector('input') as HTMLInputElement, '设置默认任务');
    typeNative(host.querySelector('textarea') as HTMLTextAreaElement, '统计日志');

    const dshBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'DSH');
    await act(async () => {
      dshBtn?.click();
    });

    // 生效值 minimal 由滑块高亮（不再外显描述）
    expect(presetPressed('极简模式')).toBe(true);
    expect(presetPressed('标准模式')).toBe(false);

    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '保存');
    await act(async () => {
      saveBtn?.click();
    });

    const saveCalls = vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'cron.save');
    const payload = extractSaveTask(saveCalls[saveCalls.length - 1]?.[1]);
    expect(payload?.engine).toBe('dsh');
    expect(payload?.agentPreset).toBe('minimal');

    await act(async () => root.unmount());
  });

  it('设置默认不在 roster（已下线的 preset id）→ 显示与保存都落回 roster 默认 standard', async () => {
    useRemoteStore.setState({
      settings: {
        engineOrder: ['claude', 'dsh', 'codex'],
        engineDefaults: { dsh: { agentPreset: 'retired-mode' } },
      } as never,
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} initialCreate={true} onClose={vi.fn()} />);
    });

    typeNative(host.querySelector('input') as HTMLInputElement, '失效默认任务');
    typeNative(host.querySelector('textarea') as HTMLTextAreaElement, '巡检');

    const dshBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'DSH');
    await act(async () => {
      dshBtn?.click();
    });

    expect(presetPressed('标准模式')).toBe(true);
    expect(presetPressed('极简模式')).toBe(false);

    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '保存');
    await act(async () => {
      saveBtn?.click();
    });

    const saveCalls = vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'cron.save');
    const payload = extractSaveTask(saveCalls[saveCalls.length - 1]?.[1]);
    expect(payload?.agentPreset).toBe('standard');

    await act(async () => root.unmount());
  });

  it('编辑既有 dsh 任务：手选的 minimal 不被设置默认/roster 默认覆盖，保存保留', async () => {
    useRemoteStore.setState({
      settings: {
        engineOrder: ['claude', 'dsh', 'codex'],
        engineDefaults: { dsh: { agentPreset: 'standard' } },
      } as never,
      crons: [
        {
          id: 't-edit',
          name: '既有极简任务',
          cron: '0 9 * * *',
          crons: ['0 9 * * *'],
          prompt: '查日志',
          engine: 'dsh',
          agentPreset: 'minimal',
          enabled: true,
          createdAt: 1,
        },
      ],
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} onClose={vi.fn()} />);
    });

    const editBtn = host.querySelector('button[aria-label="编辑"]') as HTMLButtonElement | null;
    expect(editBtn).not.toBeNull();
    await act(async () => {
      editBtn?.click();
    });

    // 既有值（roster 内）优先于设置默认：滑块高亮 minimal
    expect(presetPressed('极简模式')).toBe(true);

    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '保存');
    await act(async () => {
      saveBtn?.click();
    });

    const saveCalls = vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'cron.save');
    const payload = extractSaveTask(saveCalls[saveCalls.length - 1]?.[1]);
    expect(payload?.engine).toBe('dsh');
    expect(payload?.agentPreset).toBe('minimal');

    await act(async () => root.unmount());
  });
});
