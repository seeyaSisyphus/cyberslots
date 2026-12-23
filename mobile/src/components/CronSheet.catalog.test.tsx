/**
 * @vitest-environment jsdom
 *
 * CronSheet 引擎目录四态（手机端）：目录**在途 / 失败 / 段缺失 / 就绪**。
 *
 * 背景：该面板的模型与思考深度都从 `engine.settingsCatalog` 的聚合目录取。此前目录
 * 拉取失败被 `.catch(() => undefined)` 静默吞掉，用户看到的是「模型下拉只剩跟随默认 +
 * 该模型不支持自定义思考深度」—— 与永久坏掉在感知上不可区分（线上实证：dsh 冷启动把
 * 整包扣到 57.6s，截图里就长这样）。
 *
 * 本文件钉死：
 *  1. 在途 → 下拉首项「加载中…」且置灰禁用（契约 173），**不**显示「不支持」；
 *  2. 就绪 → 档位可选；
 *  3. 段就绪但所选模型不在目录里 → 回落引擎级 defaultEfforts，且保留已存档；
 *  4. 失败 → 可见失败 + 重试（重试带 refresh 绕开桌面聚合缓存）；
 *  5. 段缺失（RPC 成功但该引擎段未下发）→ 可见提示，**不**显示「不支持」。
 */
import { createRoot, type Root } from 'react-dom/client';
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

/** 目录响应由每个用例通过 `catalogResponse` 控制（可挂起 / 可 reject / 可给段）。 */
let catalogResponse: () => Promise<unknown> = async () => ({});

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), {
    call: (method: string): Promise<unknown> => {
      if (method === 'engine.listAvailable') {
        return Promise.resolve([{ id: 'omp', label: 'Oh My Pi', available: true }]);
      }
      if (method === 'engine.settingsCatalog') return catalogResponse();
      if (method === 'workspace.list') return Promise.resolve([]);
      return Promise.resolve({});
    },
  }),
);

import CronSheet from './CronSheet';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteCronTask, SessionSummary } from '../rpc/protocol';

const session = {
  id: 's1',
  engine: 'omp',
  title: '会话',
  cwd: '',
  status: 'idle',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  updatedAt: 1,
  createdAt: 1,
} as SessionSummary;

/** 无头任务 + 已存 modelId/effort（复刻用户截图里的那条：omp + workbuddy 模型 + max）。 */
function headlessTask(over: Partial<RemoteCronTask> = {}): RemoteCronTask {
  return {
    id: 't-cat',
    name: 'doc-and-commit',
    cron: '',
    crons: [],
    prompt: '/doc-and-commit',
    engine: 'omp',
    modelId: 'workbuddy/global:deepseek-v4.1-flash',
    effort: 'max',
    cwd: '',
    enabled: true,
    createdAt: 1,
    ...over,
  };
}

/** 进入编辑态：点任务行的「编辑」按钮。 */
async function openEditor(host: HTMLElement): Promise<void> {
  const editBtn = [...host.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '编辑');
  expect(editBtn).toBeDefined();
  await act(async () => {
    editBtn!.click();
  });
  await act(async () => {});
}

/** 渲染 + 进入编辑态；返回宿主节点与 root（供「重开面板」再渲染）。 */
async function renderEditor(task: RemoteCronTask): Promise<{ host: HTMLDivElement; root: ReturnType<typeof createRoot> }> {
  useRemoteStore.setState({ sessions: [session] as never, settings: {} as never, crons: [task] as never, cronRuns: [] as never });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<CronSheet open={true} onClose={() => undefined} />);
  });
  await act(async () => {});
  await openEditor(host);
  return { host, root };
}

/** 思考深度那一行的选择器触发钮（在「思考深度」标签之后）。 */
function effortTrigger(host: HTMLElement): HTMLButtonElement | undefined {
  const label = [...host.querySelectorAll('div')].find((d) => d.textContent?.trim() === '思考深度');
  if (!label) return undefined;
  return label.parentElement?.querySelector('button') as HTMLButtonElement | undefined;
}

/** 打开某个 MobileSelect 抽屉并把选项渲染进 body（portal）。 */
async function openSelect(btn: HTMLButtonElement): Promise<void> {
  await act(async () => {
    btn.click();
  });
  await act(async () => {});
}

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

describe('CronSheet 引擎目录四态', () => {
  let hosts: HTMLDivElement[] = [];

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    vi.mocked(client.call).mockClear();
    hosts = [];
    catalogResponse = async () => ({});
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    for (const h of hosts) h.remove();
    document.body.innerHTML = '';
  });

  async function mount(task: RemoteCronTask): Promise<HTMLDivElement> {
    const { host, root } = await renderEditor(task);
    hosts.push(host);
    roots.push(root);
    return host;
  }

  it('在途：思考深度不显示「不支持」，改为「加载中…」且选择器置灰禁用（契约 173）', async () => {
    // 永不 resolve = 目录在途（真实场景里这段可达数十秒）。
    catalogResponse = () => new Promise(() => undefined);
    const host = await mount(headlessTask());

    // 核心回归：这句话在没拿到目录时是**对用户撒谎**，必须消失。
    expect(host.textContent).not.toContain('该模型不支持自定义思考深度');
    expect(host.textContent).toContain('加载中…');

    // 契约 173：在途时下拉置灰禁用，且首项就是「加载中…」。
    const modelLabel = [...host.querySelectorAll('div')].find((d) => d.textContent?.trim() === '模型');
    const modelBtn = modelLabel?.parentElement?.querySelector('button') as HTMLButtonElement;
    expect(modelBtn.disabled).toBe(true);
    expect(modelBtn.textContent).toContain('加载中…');
  });

  it('就绪：该模型档位齐全时不显示「不支持」', async () => {
    catalogResponse = async () => ({
      'omp': {
        models: [
          {
            value: 'workbuddy/global:deepseek-v4.1-flash',
            label: 'wb/global:deepseek-flash',
            efforts: ['off', 'auto', 'low', 'high', 'max'],
          },
        ],
        defaultEfforts: ['off', 'auto'],
      },
    });
    const host = await mount(headlessTask());
    expect(host.textContent).not.toContain('该模型不支持自定义思考深度');

    const btn = effortTrigger(host);
    expect(btn).toBeDefined();
    expect(btn!.disabled).toBe(false);
    await openSelect(btn!);
    // 选项在 portal 里（document.body），已存档 Max 与目录档位都应在。
    expect(document.body.textContent).toContain('Max');
    expect(document.body.textContent).toContain('Auto');
  });

  it('模型选择器：provider 组头 + 短名 + 当前值恰一行勾选（与对话内模型列表同源）', async () => {
    catalogResponse = async () => ({
      'omp': {
        models: [
          { value: 'workbuddy/global:deepseek-v4.1-flash', label: 'wb / DeepSeek V4.1 Flash', efforts: ['max'], provider: 'wb', providerLabel: 'WorkBuddy' },
          { value: 'workbuddy/glm-5.3', label: 'wb / GLM 5.3', efforts: ['low'], provider: 'wb', providerLabel: 'WorkBuddy' },
          { value: 'google-antigravity/claude-opus-4-6', label: 'google-antigravity / Claude Opus 4.6', efforts: ['low'], provider: 'google-antigravity', providerLabel: 'Antigravity' },
        ],
        defaultEfforts: ['off', 'auto'],
      },
    });
    const host = await mount(headlessTask());
    const modelLabel = [...host.querySelectorAll('div')].find((d) => d.textContent?.trim() === '模型');
    const modelBtn = modelLabel?.parentElement?.querySelector('button') as HTMLButtonElement;
    expect(modelBtn).toBeDefined();
    // 触发器显示短名（组头才表达 provider，行内不再重复）
    expect(modelBtn.textContent).toContain('DeepSeek V4.1 Flash');
    expect(modelBtn.textContent).not.toContain('wb / ');

    await openSelect(modelBtn);
    const list = document.body.querySelector('[data-model-list]');
    expect(list, '模型选择器必须走共享 ModelList（契约 455）').toBeTruthy();
    // 模型选择器不再注入「跟随默认」哨兵，按 wire provider 分组展示具体模型。
    const groups = Array.from(list!.querySelectorAll('[data-model-group]'));
    expect(groups.map((g) => g.getAttribute('data-provider'))).toEqual(['wb', 'google-antigravity']);
    expect(groups[0]!.textContent).toContain('WorkBuddy');
    expect(groups[1]!.textContent).toContain('Antigravity');
    // 当前值（任务已存档 modelId）恰一行且打勾（契约 102）
    const currentRows = Array.from(list!.querySelectorAll('[data-model-option][data-current]'));
    expect(currentRows).toHaveLength(1);
    expect(currentRows[0]!.getAttribute('data-value')).toBe('workbuddy/global:deepseek-v4.1-flash');
    expect(list!.querySelectorAll('svg.lucide-check')).toHaveLength(1);
  });

  it('未配置 modelId/effort 时直接加载 settings.engineDefaults，且不显示「跟随默认」', async () => {
    catalogResponse = async () => ({
      omp: {
        models: [
          { value: 'workbuddy/global:deepseek-v4.1-flash', label: 'wb / DeepSeek V4.1 Flash', efforts: ['low', 'high', 'max'] },
          { value: 'workbuddy/glm-5.3', label: 'wb / GLM 5.3', efforts: ['low', 'high'] },
        ],
        defaultModelId: 'workbuddy/global:deepseek-v4.1-flash',
        defaultEffort: 'max',
        defaultEfforts: ['off', 'auto'],
      },
    });
    useRemoteStore.setState({
      sessions: [session] as never,
      settings: { engineDefaults: { omp: { modelId: 'workbuddy/glm-5.3', effort: 'high' } } } as never,
      crons: [headlessTask({ modelId: '', effort: '' })] as never,
      cronRuns: [] as never,
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    hosts.push(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    await openEditor(host);

    const modelBtn = [...host.querySelectorAll('div')]
      .find((d) => d.textContent?.trim() === '模型')
      ?.parentElement?.querySelector('button') as HTMLButtonElement;
    const effortBtn = effortTrigger(host)!;
    expect(modelBtn.textContent).toContain('GLM 5.3');
    expect(effortBtn.textContent).toContain('High');
    expect(host.textContent).not.toContain('跟随默认');
  });

  it('claude：目录行按网关映射显示（旧实现两参调用丢掉映射名）', async () => {
    // 事故形态（2026-10-27）：旧实现 `modelDisplayLabel(engine, id)` 只传两个参数 →
    // 网关映射名丢失，选择器只显示槽位友好名（Claude Sonnet），用户选完仍不知实际跑哪个模型。
    catalogResponse = async () => ({
      claude: {
        models: [
          { value: 'sonnet', label: 'Claude Sonnet', efforts: ['low'] },
          { value: 'opus', label: 'Claude Opus', efforts: ['low'] },
        ],
        modelLabels: { sonnet: 'k3-256k', haiku: 'haiku-x' },
        defaultEfforts: [],
      },
    });
    const host = await mount(headlessTask({ engine: 'claude', modelId: 'sonnet', effort: '' }));
    const modelBtn = [...host.querySelectorAll('div')]
      .find((d) => d.textContent?.trim() === '模型')
      ?.parentElement?.querySelector('button') as HTMLButtonElement;
    expect(modelBtn.textContent).toContain('k3-256k（Sonnet）');
  });

  it('claude：已存档槽位不在目录里时，当前值兜底行同样走网关映射', async () => {
    catalogResponse = async () => ({
      claude: {
        models: [
          { value: 'sonnet', label: 'Claude Sonnet', efforts: ['low'] },
          { value: 'opus', label: 'Claude Opus', efforts: ['low'] },
        ],
        modelLabels: { sonnet: 'k3-256k', haiku: 'haiku-x' },
        defaultEfforts: [],
      },
    });
    const host = await mount(headlessTask({ engine: 'claude', modelId: 'haiku', effort: '' }));
    const modelBtn = [...host.querySelectorAll('div')]
      .find((d) => d.textContent?.trim() === '模型')
      ?.parentElement?.querySelector('button') as HTMLButtonElement;
    expect(modelBtn.textContent).toContain('haiku-x（Haiku）');
  });

  it('兜底：段就绪但所选模型不在目录里 → 回落 defaultEfforts，且保留已存档', async () => {
    catalogResponse = async () => ({
      // 段在（models 非空），但**不含**任务存的 modelId —— 正是「模型被改名/隐藏」后的形态。
      'omp': { models: [{ value: 'workbuddy/glm-5.3', label: 'wb/GLM 5.3', efforts: ['low', 'high'] }], defaultEfforts: ['off', 'auto'] },
    });
    const host = await mount(headlessTask());

    // 关键：兜底档位生效 → 不再显示「不支持」（此前手机端缺这层兜底，
    // 「默认模型保持跟随」就永远改不了思考深度）。
    expect(host.textContent).not.toContain('该模型不支持自定义思考深度');
    const btn = effortTrigger(host);
    expect(btn).toBeDefined();
    await openSelect(btn!);
    // 引擎级兜底档位出现，且已存的 Max 仍保留（不回退成「跟随默认」）。
    expect(document.body.textContent).toContain('Off');
    expect(document.body.textContent).toContain('Auto');
    expect(document.body.textContent).toContain('Max');
  });

  it('就绪但模型明确无思考档位（efforts: []）→ UI 显示不支持且保存剥离陈旧 effort（前后端一致）', async () => {
    catalogResponse = async () => ({
      omp: {
        models: [{ value: 'workbuddy/global:deepseek-v4.1-flash', label: 'wb / DeepSeek', efforts: [] }],
        defaultEfforts: [],
      },
    });
    const host = await mount(headlessTask({ effort: 'max' }));

    expect(host.textContent).toContain('该模型不支持自定义思考深度');
    expect(effortTrigger(host)).toBeNull();

    vi.mocked(client.call).mockClear();
    const saveBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存');
    expect(saveBtn).toBeDefined();
    expect((saveBtn as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      saveBtn!.click();
    });
    await act(async () => {});
    const saveCall = vi.mocked(client.call).mock.calls.find((c) => c[0] === 'cron.save');
    expect(saveCall).toBeDefined();
    expect((saveCall![1] as { task: RemoteCronTask }).task).toMatchObject({ id: 't-cat', effort: undefined });
  });

  it('DSH 降级段（models: [] 但 presets 存活）不误报不支持且保存保留原 effort', async () => {
    catalogResponse = async () => ({
      dsh: {
        models: [],
        defaultEfforts: [],
        presets: [{ id: 'standard', isDefault: true }, { id: 'minimal' }],
      },
    });
    const host = await mount(headlessTask({ engine: 'dsh', modelId: 'deepseek/chat', effort: 'high' }));

    expect(host.textContent).not.toContain('该模型不支持自定义思考深度');
    expect(host.textContent).toContain('模型目录加载失败');

    vi.mocked(client.call).mockClear();
    const saveBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存');
    await act(async () => {
      saveBtn!.click();
    });
    await act(async () => {});
    const saveCall = vi.mocked(client.call).mock.calls.find((c) => c[0] === 'cron.save');
    expect(saveCall).toBeDefined();
    expect((saveCall![1] as { task: RemoteCronTask }).task).toMatchObject({
      id: 't-cat',
      modelId: 'deepseek/chat',
      effort: 'high',
    });
  });

  it('目录外/隐藏模型（空 defaultEfforts 引擎）不误报不支持且保存保留原 effort', async () => {
    catalogResponse = async () => ({
      kimi: {
        models: [{ value: 'kimi/other', label: 'Kimi Other', efforts: ['low', 'high'] }],
        defaultEfforts: [],
      },
    });
    const host = await mount(headlessTask({ engine: 'kimi', modelId: 'kimi/hidden-old', effort: 'high' }));

    expect(host.textContent).not.toContain('该模型不支持自定义思考深度');
    expect(effortTrigger(host)?.textContent).toContain('High');

    vi.mocked(client.call).mockClear();
    const saveBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存');
    await act(async () => {
      saveBtn!.click();
    });
    await act(async () => {});
    const saveCall = vi.mocked(client.call).mock.calls.find((c) => c[0] === 'cron.save');
    expect(saveCall).toBeDefined();
    expect((saveCall![1] as { task: RemoteCronTask }).task).toMatchObject({
      id: 't-cat',
      modelId: 'kimi/hidden-old',
      effort: 'high',
    });
  });

  it('失败：可见失败提示 + 重试，重试带 refresh 绕开桌面聚合缓存', async () => {
    catalogResponse = async () => {
      throw new Error('timeout');
    };
    const host = await mount(headlessTask());

    expect(host.textContent).not.toContain('该模型不支持自定义思考深度');
    expect(host.textContent).toContain('模型目录加载失败');

    const retryBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '重试');
    expect(retryBtn).toBeDefined();

    vi.mocked(client.call).mockClear();
    await act(async () => {
      retryBtn!.click();
    });
    await act(async () => {});

    const call = vi.mocked(client.call).mock.calls.find((c) => c[0] === 'engine.settingsCatalog');
    expect(call).toBeDefined();
    // 段级失败时若仍走缓存，60s 内重试永远得到同一份缺段目录 → 重试必须绕缓存。
    expect(call![1]).toEqual({ refresh: true });
  });

  it('段缺失：RPC 成功但该引擎段未下发 → 可见提示，不显示「不支持」', async () => {
    // 载荷契约：段不可得时桌面**不下发该键**（区别于「目录确实为空」）。
    catalogResponse = async () => ({ codex: { models: [] } });
    const host = await mount(headlessTask());

    expect(host.textContent).not.toContain('该模型不支持自定义思考深度');
    // 文案必须是「加载失败」而非「目录刷新失败，以下为上次结果」—— 本面板段缺失时
    // catalog 仍是空对象，没有「上次结果」可展示，用后者是撒谎。
    expect(host.textContent).toContain('模型目录加载失败');
    expect(host.textContent).not.toContain('以下为上次结果');
    expect([...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === '重试')).toBe(true);
  });

  it('旧目录可用但隐藏刷新失败时，无档位分支也保留失败提示与重试', async () => {
    let fail = false;
    catalogResponse = async () => {
      if (fail) throw new Error('refresh failed');
      return {
        omp: {
          models: [{ value: 'workbuddy/global:deepseek-v4.1-flash', label: 'Flash', efforts: [] }],
          defaultEfforts: [],
        },
      };
    };
    const host = await mount(headlessTask());
    expect(host.textContent).toContain('该模型不支持自定义思考深度');
    fail = true;
    await act(async () => {
      useRemoteStore.setState({ settings: { ompHiddenModels: ['other'] } as never });
      await Promise.resolve();
    });
    expect(host.textContent).toContain('模型目录加载失败');
    expect([...host.querySelectorAll('button')].some((button) => button.textContent?.trim() === '重试')).toBe(true);
  });

  it('refresh 是一次性的：重试过后重开面板，参数回到不带 refresh', async () => {
    catalogResponse = async () => ({});
    const { host, root } = await renderEditor(headlessTask());
    hosts.push(host);

    // 首次：不带 refresh（带的话就永远绕开桌面聚合缓存，重写照走纯浪费）。
    let call = vi.mocked(client.call).mock.calls.find((c) => c[0] === 'engine.settingsCatalog');
    expect(call![1]).toEqual({ force: false });

    // 点重试 → 该次带 refresh。
    const retryBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '重试');
    // 段缺失态（目录是空对象、无 omp 段）才有重试按钮。
    expect(retryBtn).toBeDefined();
    vi.mocked(client.call).mockClear();
    await act(async () => {
      retryBtn!.click();
    });
    await act(async () => {});
    call = vi.mocked(client.call).mock.calls.find((c) => c[0] === 'engine.settingsCatalog');
    expect(call![1]).toEqual({ refresh: true });

    // 重开面板（真实路径：open false→true，组件不卸载、state 存活）→ **必须回到不带 refresh**。
    // 若实现用 `retry > 0` 这类恒真判据，这里会失败。
    vi.mocked(client.call).mockClear();
    await act(async () => {
      root.render(<CronSheet open={false} onClose={() => undefined} />);
    });
    await act(async () => {
      root.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    const calls = vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'engine.settingsCatalog');
    // 必须真的重新拉了一次（否则本用例会因「零次调用」而假绿）。
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c[1]).toEqual({ force: false });
  });
});
