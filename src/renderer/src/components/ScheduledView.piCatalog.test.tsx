// @vitest-environment jsdom
/**
 * ScheduledView · Pi 冷目录到达后的思考档刷新。
 *
 * 回归点：`effortOptions` 的 useMemo 依赖必须含 `piModels`；否则无活会话时
 * 目录从一次性探针到达后，已有 modelId 的 Pi 定时任务会一直停在「不支持思考档」。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CronTask } from '@shared/types';
import { zh } from '../i18n/domains/scheduled';
import { useChatStore } from '../store/chatStore';
import ScheduledView from './ScheduledView';

const ENGINE_SNAPSHOT = {
  kimi: { exists: true, providers: [] },
  codex: { exists: true, catalogModels: [], model: '', reasoningEffort: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false },
  opencode: { installed: true },
  omp: { installed: true },
  claude: { installed: true },
  dsh: { installed: true },
  pi: { installed: true, models: [] },
};

const PI_MODEL = {
  slug: 'anthropic/faux-chat',
  provider: 'anthropic',
  modelID: 'faux-chat',
  displayName: 'Faux Chat',
  efforts: ['off', 'low', 'high', 'max'],
  defaultEffort: 'max',
};

// 多 Provider 才渲染分组头（205e3d3e：单 Provider 列表平铺）；补第二条跨 Provider 模型保留分组覆盖。
const PI_MODEL_OTHER = {
  slug: 'openai/gpt-x',
  provider: 'openai',
  modelID: 'gpt-x',
  displayName: 'GPT X',
  efforts: ['low', 'high'],
  defaultEffort: 'high',
};

const TASK: CronTask = {
  id: 't-pi',
  name: 'Pi 定时任务',
  cron: '0 9 * * *',
  crons: ['0 9 * * *'],
  prompt: '干活',
  engine: 'pi',
  modelId: PI_MODEL.slug,
  effort: 'low',
  cwd: '',
  enabled: true,
  createdAt: 1,
};

let container: HTMLDivElement;
let root: Root;

async function flush(times = 8): Promise<void> {
  await act(async () => {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
  });
}

beforeEach(async () => {
  const base: Record<string, unknown> = {
    cronList: async () => [],
    cronRunsList: async () => [],
    engineConfigsGet: async () => ENGINE_SNAPSHOT,
    opencodeCatalogGet: async () => ({ models: [] }),
    ompCatalogGet: async () => ({ models: [] }),
    dshCatalogGet: async () => ({ models: [], presets: [] }),
    piCatalogGet: async () => ({ models: [] }),
    onCronChanged: () => () => undefined,
    onCronRunsChanged: () => () => undefined,
    onDshCatalogUpdated: () => () => undefined,
  };
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(base, {
    get: (target, key) => (key in target ? target[key as string] : async () => []),
  });
  useChatStore.setState({
    settings: {
      language: 'zh',
      engineOrder: ['pi'],
      engineDefaults: {},
      workspaces: [],
      cronParallelConcurrency: 5,
    } as never,
    engineAvailability: { pi: true } as never,
    piModels: [],
    shellView: { kind: 'cron', scope: { mode: 'edit', task: TASK } },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<ScheduledView />);
  });
  await flush();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  useChatStore.setState({ shellView: null, piModels: [] });
});

describe('ScheduledView · Pi 冷目录到达', () => {
  it('★ 模型下拉复用共享 ModelList：pi provider 组头 + 短名 + 哨兵在首', async () => {
    await act(async () => {
      useChatStore.setState({ piModels: [PI_MODEL, PI_MODEL_OTHER] as never });
    });
    await flush();

    const trigger = [...document.querySelectorAll<HTMLButtonElement>('button[role="combobox"]')].find((b) =>
      (b.textContent ?? '').includes('Faux Chat'),
    );
    expect(trigger, '未找到模型触发钮（应显示短名 Faux Chat）').toBeTruthy();
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const menu = document.body.querySelector<HTMLElement>('[role="listbox"]');
    expect(menu).toBeTruthy();
    // 组头只对非空 group 渲染；无「跟随默认」哨兵行。
    expect(
      [...menu!.querySelectorAll('[data-model-group-header]')].map((g) => g.getAttribute('data-model-group-header')),
    ).toEqual(['anthropic', 'openai']);
    expect(
      [...menu!.querySelectorAll('[data-model-option]')].map((o) => o.getAttribute('data-value')),
    ).toEqual([PI_MODEL.slug, PI_MODEL_OTHER.slug]);
  });

  it('★ piModels 到达后 effort 值域立即刷新（冷目录期先保留已存档，不误报「不支持思考档」）', async () => {
    // 目录未就绪时保留已存的 Low，不误报不支持思考档，且尚无滑块可选档位
    expect(document.body.textContent).toContain('Low');
    expect(document.body.textContent).not.toContain('High');
    expect(document.body.textContent).not.toContain(zh.cronEffortUnsupported);

    await act(async () => {
      useChatStore.setState({ piModels: [PI_MODEL] as never });
    });
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).not.toContain(zh.cronEffortUnsupported);
    expect(text).toContain('High');
    expect(text).toContain('Max');
  });

  it('★ 未显式指定 modelId/effort 的定时任务直接加载 settings.engineDefaults，且不显示「引擎默认 / 跟随默认」', async () => {
    await act(async () => {
      useChatStore.setState({
        piModels: [PI_MODEL] as never,
        settings: {
          language: 'zh',
          engineOrder: ['pi'],
          engineDefaults: { pi: { modelId: PI_MODEL.slug, effort: 'high' } },
          workspaces: [],
          cronParallelConcurrency: 5,
        } as never,
      });
      root.render(<ScheduledView />);
    });
    await flush();

    // 通过编辑未设 modelId/effort 的新/空白任务触发回显
    act(() => root.unmount());
    useChatStore.setState({
      shellView: { kind: 'cron', scope: { mode: 'edit', task: { ...TASK, modelId: undefined, effort: undefined } } },
    });
    root = createRoot(container);
    await act(async () => {
      root.render(<ScheduledView />);
    });
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('Faux Chat');
    expect(text).toContain('High');
    expect(text).not.toContain('引擎默认');
    expect(text).not.toContain('跟随默认');
  });
});
