/**
 * @vitest-environment jsdom
 *
 * 手机端赛马发令的「携带本对话上下文」回归测试：
 * 1. 默认 user-only：只以宿主对话里的用户提问为条目（助手正文不进摘录）；
 * 2. 块头展示已勾选计数，展开后可见条目与状态标签；
 * 3. 发令时摘录随 race.create 上传（序列化格式含【我此前的历次要求】标题）；
 * 4. 关掉选项 → 上传空串（显式不携带），服务端不得回落自动生成；
 * 5. 切到「完整对话脉络」→ 按轮次带助手正文与工具文件定位（不含 user-only 标题）；
 * 6. 单轮胶囊关掉助手分析 → 用户要求仍在、该轮助手正文不再上传。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';



vi.mock('../services/stt/STTClient', () => {
  class MockSTTClient {
    start = vi.fn();
    stop = vi.fn();
    abort = vi.fn();
  }
  return { STTClient: MockSTTClient };
});

const { defaultImpl } = vi.hoisted(() => ({
  defaultImpl: (method: string): Promise<unknown> => {
    if (method === 'engine.listAvailable') return Promise.resolve([{ id: 'codex', label: 'Codex', available: true }]);
    if (method === 'engine.settingsCatalog') return Promise.resolve({ codex: { models: [{ value: 'gpt-5', label: 'GPT-5' }] } });
    if (method === 'race.defaults') {
      return Promise.resolve({
        enableRacerC: false,
        defaultPreJudgeMode: 'off',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
      });
    }
    if (method === 'race.create') return Promise.resolve({ raceId: 'r1', race: { id: 'r1' } });
    return Promise.resolve({});
  },
}));

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), { call: defaultImpl }),
);

import RaceFireSheet from './RaceFireSheet';
import { resetRaceFireDrafts } from '../store/raceFireDraftStore';
import { emitRaceDistillEvent } from '../store/distillEventBus';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteMessage } from '../rpc/protocol';
import { buildSeedItems, serializeContextSeed } from '@shared/raceSeed';

const HOST_MESSAGES = [
  { kind: 'user', id: 'u1', turnId: 1, text: '不要动 X 模块', createdAt: 1 },
  { kind: 'text', id: 'a1', turnId: 1, text: '我来做（助手正文不应进摘录）', streaming: false, createdAt: 2 },
  { kind: 'user', id: 'u2', turnId: 2, text: '继续', createdAt: 3 },
] as unknown as RemoteMessage[];

/** 带助手正文 + 工具文件轨迹的宿主对话（完整脉络模式的数据源）。 */
const RICH_MESSAGES = [
  { kind: 'user', id: 'u1', turnId: 1, text: '不要动 X 模块', createdAt: 1 },
  { kind: 'text', id: 'a1', turnId: 1, text: '已核对 X 模块的调用链', streaming: false, createdAt: 2 },
  {
    kind: 'tool_call',
    id: 't1',
    turnId: 1,
    title: 'Read src/a.ts',
    toolKind: 'read',
    toolName: 'Read',
    status: 'completed',
    locations: ['src/a.ts', 'src/b.ts'],
    createdAt: 3,
  },
  { kind: 'user', id: 'u2', turnId: 2, text: '继续', createdAt: 4 },
] as unknown as RemoteMessage[];

const click = (el: Element): void => {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
};

const type = (el: HTMLTextAreaElement, value: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

describe('RaceFireSheet 摘录（携带本对话上下文）', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    vi.clearAllMocks();
    resetRaceFireDrafts();
    useRemoteStore.setState({ sessions: [], settings: { stt: { enabled: false } } as never });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    resetRaceFireDrafts();
    host.remove();
  });

  async function render(messages: RemoteMessage[], historyIncomplete = false, historyGapIndex?: number): Promise<void> {
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <RaceFireSheet
          open
          onClose={() => undefined}
          sessionId="sess-1"
          historyWindow={{
            sessionId: 'sess-1',
            total: messages.length + (historyIncomplete ? 1 : 0) + (historyGapIndex === undefined ? 0 : 1),
            start: historyIncomplete ? 1 : 0,
            items: messages,
            gap: historyGapIndex === undefined ? undefined : { start: historyGapIndex + (historyIncomplete ? 1 : 0), end: historyGapIndex + (historyIncomplete ? 1 : 0) + 1 },
          }}
        />,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
  }

  it('条目只取用户提问，块头显示计数，展开后可见条目与状态标签', async () => {
    await render(HOST_MESSAGES);
    expect(host.textContent).toContain('携带本对话上下文');
    expect(host.textContent).toContain('已勾选 1/2 条'); // 确认类「继续」默认不勾
    click(host.querySelector('button[aria-label="展开 / 收起"]')!);
    expect(host.textContent).toContain('不要动 X 模块');
    expect(host.textContent).toContain('确认类，默认不带');
    expect(host.textContent).not.toContain('助手正文不应进摘录');
  });

  it('历史未加载完时如实提示覆盖范围（展开前即常驻可见）', async () => {
    await render(HOST_MESSAGES, true);
    // 提示必须在点击展开钮**之前**就可见：藏进展开区会让用户看不到「只覆盖
    // 已加载窗口」这一硬信息（本机生成的是权威载荷，服务端不兜底）。
    expect(host.textContent).toContain('只列出本机已加载的提问');
    click(host.querySelector('button[aria-label="展开 / 收起"]')!);
    expect(host.textContent).toContain('只列出本机已加载的提问');
  });

  it('发令时按勾选序列化上传 contextSeed', async () => {
    await render(HOST_MESSAGES);
    type(host.querySelector('textarea')!, '把 X 改成 Y');
    const fire = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!;
    click(fire);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    expect(call).toBeTruthy();
    const seed = (call![1] as { contextSeed?: string }).contextSeed ?? '';
    expect(seed).toContain('【我此前的历次要求（按时间顺序）】');
    expect(seed).toContain('1. 不要动 X 模块');
    expect(seed).not.toContain('继续');
    expect(seed).not.toContain('助手正文不应进摘录');
  });

  it('关掉选项 → 上传空串（显式不携带，服务端不兜底）', async () => {
    await render(HOST_MESSAGES);
    type(host.querySelector('textarea')!, '把 X 改成 Y');
    const option = host.querySelector('button[aria-label="携带本对话上下文"]')!;
    click(option);
    const fire = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!;
    click(fire);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    expect((call![1] as { contextSeed?: string }).contextSeed).toBe('');
    expect((call![1] as { contextRecipe?: unknown }).contextRecipe).toMatchObject({ version: 1, mode: 'none', includedIds: [] });
  });

  it('宿主对话没有用户提问时整块不渲染', async () => {
    await render([]);
    expect(host.textContent).not.toContain('携带本对话上下文');
  });

  it('user-only 空窗口不上传配方，保留服务端旧兜底', async () => {
    await render([]);
    type(host.querySelector('textarea')!, '把 X 改成 Y');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    expect((call![1] as { contextSeed?: string }).contextSeed).toBeUndefined();
    expect((call![1] as { contextRecipe?: unknown }).contextRecipe).toBeUndefined();
  });

  it('没有助手产出时不渲染双模式分段（保持旧块头）', async () => {
    await render([{ kind: 'user', id: 'u1', turnId: 1, text: '不要动 X 模块', createdAt: 1 }] as unknown as RemoteMessage[]);
    expect(host.textContent).toContain('携带本对话上下文');
    expect(host.textContent).not.toContain('完整对话脉络');
  });

  it('切到完整对话脉络后，上传助手正文与工具文件定位', async () => {
    await render(RICH_MESSAGES);
    const userOnlyBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '仅我的要求')!;
    const conversationBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '完整对话脉络')!;
    const items = buildSeedItems(RICH_MESSAGES as never, '');
    const userOnlyChars = serializeContextSeed(items, 'zh', 'user-only').length;
    const conversationChars = serializeContextSeed(items, 'zh', 'conversation').length;
    expect(userOnlyChars).not.toBe(conversationChars);
    // 默认档必须真的高亮 user-only 且字数按 user-only 统计（硬编码 conversation 会红）。
    expect(userOnlyBtn.classList.contains('text-ink')).toBe(true);
    expect(conversationBtn.classList.contains('text-ink-soft')).toBe(true);
    expect(host.textContent).toContain(`约 ${userOnlyChars} 字`);
    click(conversationBtn);
    // 模式必须真正接到叶子组件（否则载荷是 conversation、分段却仍高亮 user-only）：
    // 高亮 class 与块头字数都按当前模式呈现。
    expect(conversationBtn.classList.contains('text-ink')).toBe(true);
    expect(conversationBtn.classList.contains('text-ink-soft')).toBe(false);
    expect(userOnlyBtn.classList.contains('text-ink-soft')).toBe(true);
    expect(host.textContent).toContain(`约 ${conversationChars} 字`);
    // 点回 user-only 再切回：onModeChange 不能被硬编码成 conversation。
    click(userOnlyBtn);
    expect(userOnlyBtn.classList.contains('text-ink')).toBe(true);
    expect(host.textContent).toContain(`约 ${userOnlyChars} 字`);
    click(conversationBtn);
    click(host.querySelector('button[aria-label="展开 / 收起"]')!);
    // 胶囊精确给出本轮助手分析的体量与文件数（正文本身不进面板）
    const assistantChars = items[0]!.assistantText!.length;
    expect(host.textContent).toContain(`含助手分析 · 约 ${assistantChars} 字 · 2 个文件`);
    expect(host.textContent).not.toContain('已核对 X 模块的调用链');
    type(host.querySelector('textarea')!, '把 X 改成 Y');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    const seed = (call![1] as { contextSeed?: string }).contextSeed ?? '';
    expect(seed).toContain('【前序对话脉络');
    expect(seed).toContain('1. 【我的要求】不要动 X 模块');
    expect(seed).toContain('涉及文件：src/a.ts、src/b.ts');
    expect(seed).toContain('已核对 X 模块的调用链');
    expect(seed).not.toContain('【我此前的历次要求');
    expect((call![1] as { contextRecipe?: unknown }).contextRecipe).toMatchObject({ version: 1, mode: 'conversation', includedIds: ['u1'] });
  });

  it('英文 locale → contextSeed 使用英文标签（无中文）', async () => {
    useI18nStore.setState({ locale: 'en' });
    await render(RICH_MESSAGES);
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Full conversation'))!);
    type(host.querySelector('textarea')!, 'change X to Y');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Start'))!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    const seed = (call![1] as { contextSeed?: string }).contextSeed ?? '';
    expect(seed).toContain('[Prior conversation context');
    expect(seed).toContain('Files: src/a.ts, src/b.ts');
    expect(seed).not.toContain('涉及文件');
    expect(seed).not.toContain('【我的要求】');
  });

  it('胶囊关掉单轮助手分析后，用户要求仍在、助手正文不再上传', async () => {
    await render(RICH_MESSAGES);
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('完整对话脉络'))!);
    click(host.querySelector('button[aria-label="展开 / 收起"]')!);
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('含助手分析'))!);
    expect(host.textContent).toContain('不带本轮助手分析（点按恢复）');
    type(host.querySelector('textarea')!, '把 X 改成 Y');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    const seed = (call![1] as { contextSeed?: string }).contextSeed ?? '';
    // 唯一一轮助手分析被关掉 → 退回 user-only 口径（不冒充完整脉络）。
    expect(seed).toContain('【我此前的历次要求（按时间顺序）】');
    expect(seed).toContain('1. 【我的要求】不要动 X 模块');
    expect(seed).not.toContain('已核对 X 模块的调用链');
  });

  it('两轮助手只关一轮：stripAssistantIds 随 conversation 配方出网', async () => {
    await render([
      { kind: 'user', id: 'u1', turnId: 1, text: '第一项要求', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '第一轮分析', streaming: false, createdAt: 2 },
      { kind: 'user', id: 'u2', turnId: 2, text: '第二项要求', createdAt: 3 },
      { kind: 'text', id: 'a2', turnId: 2, text: '第二轮分析', streaming: false, createdAt: 4 },
    ] as unknown as RemoteMessage[]);
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('完整对话脉络'))!);
    click(host.querySelector('button[aria-label="展开 / 收起"]')!);
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('含助手分析'))!);
    type(host.querySelector('textarea')!, '把 X 改成 Y');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    expect((call![1] as { contextRecipe?: unknown }).contextRecipe).toMatchObject({ mode: 'conversation', includedIds: ['u1', 'u2'], stripAssistantIds: ['u1'] });
  });

  it('切到完整脉络 → 关闭 → 重开：模式重置为仅我的要求（不沿用上一场）', async () => {
    // 必须复用同一个 root（组件实例不卸载）：否则重挂载的初始 state 本来就是
    // user-only，测不出「打开时显式重置」这条契约。
    const root = createRoot(host);
    roots.push(root);
    const renderSheet = async (open: boolean): Promise<void> => {
      await act(async () => {
        root.render(
          <RaceFireSheet
            open={open}
            onClose={() => undefined}
            sessionId="sess-1"
            historyWindow={{ sessionId: 'sess-1', total: RICH_MESSAGES.length, start: 0, items: RICH_MESSAGES }}
          />,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });
    };
    await renderSheet(true);
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('完整对话脉络'))!);
    await renderSheet(false);
    await renderSheet(true);
    // 重开后必须回到 user-only 高亮与 user-only 字数（硬编码 conversation 会红）。
    const userOnlyBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '仅我的要求')!;
    const conversationBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '完整对话脉络')!;
    expect(userOnlyBtn.classList.contains('text-ink')).toBe(true);
    expect(conversationBtn.classList.contains('text-ink-soft')).toBe(true);
    const userOnlyChars = serializeContextSeed(buildSeedItems(RICH_MESSAGES as never, ''), 'zh', 'user-only').length;
    expect(host.textContent).toContain(`约 ${userOnlyChars} 字`);
    type(host.querySelector('textarea')!, '把 X 改成 Y');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    expect(call).toBeTruthy();
    const seed = (call![1] as { contextSeed?: string }).contextSeed ?? '';
    expect(seed).toContain('【我此前的历次要求（按时间顺序）】');
    expect(seed).not.toContain('【前序对话脉络');
    expect(seed).not.toContain('已核对 X 模块的调用链');
  });

  it('关闭携带时条目勾选框与助手胶囊禁用', async () => {
    await render(RICH_MESSAGES);
    const option = host.querySelector('button[aria-label="携带本对话上下文"]')!;
    click(option);
    click(host.querySelector('button[aria-label="展开 / 收起"]')!);
    const editor = option.closest('.rounded-2xl') as HTMLElement;
    expect(editor).toBeTruthy();
    const boxes = [...editor.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes.length).toBeGreaterThan(0);
    expect(boxes.every((b) => b.disabled)).toBe(true);
    const chip = [...editor.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('含助手分析'))!;
    expect(chip.disabled).toBe(true);
    // 模式分段与桌面同口径：关闭携带时不可切换（Segmented 无 disabled，走容器禁用 + onChange 守卫）。
    const modeWrap = [...host.querySelectorAll<HTMLElement>('[aria-disabled="true"]')].find((el) =>
      el.textContent?.includes('仅我的要求'),
    )!;
    expect(modeWrap).toBeTruthy();
    const conv = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '完整对话脉络')!;
    click(conv);
    const userOnly = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '仅我的要求')!;
    expect(userOnly.classList.contains('text-ink')).toBe(true);
  });

  it('关闭→离场窗口内重开：摘录展开区收起（不保留上一场 UI 状态）', async () => {
    const root = createRoot(host);
    roots.push(root);
    const renderSheet = async (open: boolean): Promise<void> => {
      await act(async () => {
        root.render(
          <RaceFireSheet
            open={open}
            onClose={() => undefined}
            sessionId="sess-1"
            historyWindow={{ sessionId: 'sess-1', total: RICH_MESSAGES.length, start: 0, items: RICH_MESSAGES }}
          />,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });
    };
    await renderSheet(true);
    click(host.querySelector('button[aria-label="展开 / 收起"]')!);
    expect(host.textContent).toContain('全选');
    // 展开后进入条目编辑态并打开说明浮层：三个 UI 状态都要在重开时复位。
    click([...host.querySelectorAll('button')].find((b) => b.textContent === '不要动 X 模块')!);
    expect(host.querySelectorAll('textarea')).toHaveLength(2); // 主输入框 + 条目编辑框
    type(host.querySelectorAll('textarea')[1]!, '上一场编辑');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('含助手分析'))!);
    expect(host.textContent).toContain('不带本轮助手分析（点按恢复）');
    click(host.querySelector('button[aria-label="这份摘录会传给"]')!);
    expect(host.textContent).toContain('这份摘录会传给');
    await renderSheet(false);
    await renderSheet(true);
    // 先证明仍是同一实例（离场窗口内未卸载），再逐项断言三态已复位。
    expect(host.textContent).toContain('携带本对话上下文');
    expect(host.textContent).not.toContain('全选');
    expect(host.querySelectorAll('textarea')).toHaveLength(1);
    expect(host.textContent).not.toContain('这份摘录会传给');
    click(host.querySelector('button[aria-label="展开 / 收起"]')!);
    expect(host.textContent).toContain('不要动 X 模块');
    expect(host.textContent).not.toContain('上一场编辑');
    expect(host.textContent).toContain('含助手分析 · 约');
  });

  it('条目就地编辑后的文本进入最终载荷', async () => {
    await render(RICH_MESSAGES);
    click(host.querySelector('button[aria-label="展开 / 收起"]')!);
    click([...host.querySelectorAll('button')].find((b) => b.textContent === '不要动 X 模块')!);
    const editor = host.querySelectorAll('textarea')[1]!;
    type(editor, '用户改过的要求');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('完整对话脉络'))!);
    type(host.querySelector('textarea')!, '把 X 改成 Y');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    const seed = (call![1] as { contextSeed?: string }).contextSeed ?? '';
    expect(seed).toContain('1. 【我的要求】用户改过的要求');
    expect(seed).toContain('已核对 X 模块的调用链');
  });

  it('全不选后发令 → 上传空串（显式不携带）', async () => {
    await render(RICH_MESSAGES);
    click(host.querySelector('button[aria-label="展开 / 收起"]')!);
    click([...host.querySelectorAll('button')].find((b) => b.textContent === '全不选')!);
    type(host.querySelector('textarea')!, '把 X 改成 Y');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    expect((call![1] as { contextSeed?: string }).contextSeed).toBe('');
  });

  it('消息窗口有缺口时，尾部前导助手内容不挂到 prefix 用户轮', async () => {
    const messages = [
      { kind: 'user', id: 'u1', turnId: 0, text: 'follow-up A' },
      { kind: 'text', id: 'a2', turnId: 2, text: 'answer B' },
      { kind: 'tool_call', id: 't2', turnId: 2, locations: ['b.ts'], status: 'completed' },
      { kind: 'user', id: 'u2', turnId: 2, text: 'follow-up B' },
      { kind: 'text', id: 'a3', turnId: 2, text: 'answer B2' },
    ] as unknown as RemoteMessage[];
    await render(messages, true, 1);
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('完整对话脉络'))!);
    type(host.querySelector('textarea')!, '把 X 改成 Y');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    const seed = (call![1] as { contextSeed?: string }).contextSeed ?? '';
    expect(seed).toContain('1. 【我的要求】follow-up A');
    expect(seed).not.toMatch(/answer B(?!2)/);
    expect(seed).not.toContain('b.ts');
    expect(seed).toContain('2. 【我的要求】follow-up B');
    expect(seed).toContain('answer B2');
  });

  it('historyWindow 缺口变化时重建摘录（不沿用旧缺口边界）', async () => {
    const root = createRoot(host);
    roots.push(root);
    const messages = [
      { kind: 'user', id: 'u1', turnId: 0, text: 'follow-up A' },
      { kind: 'text', id: 'a2', turnId: 2, text: 'answer B', streaming: false },
    ] as unknown as RemoteMessage[];
    const renderSheet = async (gapIndex?: number): Promise<void> => {
      await act(async () => {
        root.render(
          <RaceFireSheet
            open
            onClose={() => undefined}
            sessionId="sess-1"
            historyWindow={{
              sessionId: 'sess-1',
              total: gapIndex === undefined ? 2 : 4,
              start: 0,
              items: messages,
              gap: gapIndex === undefined ? undefined : { start: gapIndex, end: gapIndex + 1 },
            }}
          />,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });
    };
    await renderSheet(1);
    expect(host.textContent).not.toContain('完整对话脉络');
    await renderSheet();
    expect(host.textContent).toContain('完整对话脉络');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('完整对话脉络'))!);
    type(host.querySelector('textarea')!, '把 X 改成 Y');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    const seed = (call![1] as { contextSeed?: string }).contextSeed ?? '';
    expect(seed).toContain('answer B');
  });

  it('打开期间助手流式完成 → 自动补出完整脉络并保留用户编辑', async () => {
    const root = createRoot(host);
    roots.push(root);
    const user = { kind: 'user', id: 'u1', turnId: 1, text: '不要动 X 模块' };
    const renderSheet = async (messages: RemoteMessage[]): Promise<void> => {
      await act(async () => {
        root.render(
          <RaceFireSheet open onClose={() => undefined} sessionId="sess-1" historyWindow={{ sessionId: 'sess-1', total: messages.length, start: 0, items: messages }} />,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });
    };
    await renderSheet([
      user,
      { kind: 'text', id: 'a1', turnId: 1, text: '正在分析', streaming: true },
    ] as unknown as RemoteMessage[]);
    expect(host.textContent).not.toContain('完整对话脉络');
    click(host.querySelector('button[aria-label="展开 / 收起"]')!);
    click([...host.querySelectorAll('button')].find((b) => b.textContent === '不要动 X 模块')!);
    type(host.querySelectorAll('textarea')[1]!, '用户改过的要求');
    await renderSheet([
      user,
      { kind: 'text', id: 'a1', turnId: 1, text: '分析完成', streaming: false },
      { kind: 'tool_call', id: 't1', turnId: 1, locations: ['src/a.ts'], status: 'completed' },
    ] as unknown as RemoteMessage[]);
    expect(host.textContent).toContain('完整对话脉络');
    expect(host.textContent).toContain('用户改过的要求');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('完整对话脉络'))!);
    type(host.querySelector('textarea')!, '把 X 改成 Y');
    click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const call = (client.call as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === 'race.create');
    const seed = (call![1] as { contextSeed?: string }).contextSeed ?? '';
    expect(seed).toContain('1. 【我的要求】用户改过的要求');
    expect(seed).toContain('分析完成');
    expect(seed).toContain('涉及文件：src/a.ts');
  });

  it('长对话窗口未加载完时经 race.seedCandidates 拉全会话提问、隐藏残缺警告并全量入发令配方', async () => {
    const fullHistory = [
      { kind: 'user', id: 'u0', turnId: 1, text: '最早一轮架构底线：零外部依赖', createdAt: 1 },
      { kind: 'text', id: 'a0', turnId: 1, text: '已记录零外部依赖约束', streaming: false, createdAt: 2 },
      { kind: 'user', id: 'u1', turnId: 2, text: '不要动 X 模块', createdAt: 3 },
      { kind: 'text', id: 'a1', turnId: 2, text: '已核对 X 模块的调用链', streaming: false, createdAt: 4 },
    ] as unknown as RemoteMessage[];
    const fullItems = buildSeedItems(fullHistory as never, '', 'zh');
    const callMock = client.call as unknown as ReturnType<typeof vi.fn>;
    callMock.mockImplementation((method: string) => {
      if (method === 'race.seedCandidates') {
        return Promise.resolve({ totalMessages: fullHistory.length, items: fullItems });
      }
      return defaultImpl(method);
    });
    try {
      // 本地窗口仅持有最后 1 轮（start = 2，incomplete = true）
      await render(fullHistory.slice(2), true);

      expect(callMock).toHaveBeenCalledWith('race.seedCandidates', { sessionId: 'sess-1', lang: 'zh' }, 15_000);
      // 全量拉取成功后黄色残缺提示消失，展示全部 2/2 轮（含未加载到聊天页的 u0）
      expect(host.textContent).not.toContain('只列出本机已加载的提问');
      expect(host.textContent).toContain('已勾选 2/2 条');
      click(host.querySelector('button[aria-label="展开 / 收起"]')!);
      expect(host.textContent).toContain('最早一轮架构底线：零外部依赖');
      expect(host.textContent).toContain('不要动 X 模块');

      // 切到完整对话脉络并发令：contextRecipe 与 contextSeed 同时包含最早的 u0
      click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('完整对话脉络'))!);
      type(host.querySelector('textarea')!, '审辩完整方案');
      click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      const createCall = callMock.mock.calls.find((c) => c[0] === 'race.create');
      expect(createCall).toBeTruthy();
      const payload = createCall![1] as { contextSeed?: string; contextRecipe?: { includedIds?: string[]; mode?: string } };
      expect(payload.contextRecipe?.mode).toBe('conversation');
      expect(payload.contextRecipe?.includedIds).toEqual(['u0', 'u1']);
      expect(payload.contextSeed).toContain('最早一轮架构底线：零外部依赖');
      expect(payload.contextSeed).toContain('已记录零外部依赖约束');
    } finally {
      callMock.mockImplementation(defaultImpl);
    }
  });

  it('本地窗口已完整时不发多余 race.seedCandidates；RPC 拒绝时自动降级回本地窗口并保留警告', async () => {
    const callMock = client.call as unknown as ReturnType<typeof vi.fn>;
    await render(HOST_MESSAGES, false);
    expect(callMock.mock.calls.some((c) => c[0] === 'race.seedCandidates')).toBe(false);

    // 切到未加载完的窗口且服务端报旧版本 -32601
    callMock.mockClear();
    callMock.mockImplementation((method: string) => {
      if (method === 'race.seedCandidates') return Promise.reject(new Error('method_not_found'));
      return defaultImpl(method);
    });
    try {
      for (const r of roots.splice(0)) act(() => { r.unmount(); });
      await render(HOST_MESSAGES, true);
      expect(callMock).toHaveBeenCalledWith('race.seedCandidates', { sessionId: 'sess-1', lang: 'zh' }, 15_000);
      expect(host.textContent).toContain('只列出本机已加载的提问');
      expect(host.textContent).toContain('已勾选 1/2 条');
    } finally {
      callMock.mockImplementation(defaultImpl);
    }
  });

  it('build_audit 默认隔离提示与「全部带上」热区生效，并透传 contextRecipe.assistantPolicy', async () => {
    const stagedMessages = [
      { kind: 'user', id: 'u1', turnId: 1, text: '先改按钮' },
      { kind: 'tool_call', id: 'tc1', turnId: 1, toolKind: 'edit', toolName: 'Edit', locations: ['src/btn.ts'], status: 'completed' },
      { kind: 'text', id: 'a1', turnId: 1, text: '已改按钮样式', streaming: false },
      { kind: 'user', id: 'u2', turnId: 2, text: '确认颜色' },
      { kind: 'text', id: 'a2', turnId: 2, text: '红色没问题', streaming: false },
    ] as unknown as RemoteMessage[];
    const callMock = client.call as unknown as ReturnType<typeof vi.fn>;

    const fireBuildAudit = async (setup: () => void): Promise<Record<string, unknown>> => {
      callMock.mockClear();
      for (const r of roots.splice(0)) act(() => { r.unmount(); });
      await render(stagedMessages, false);
      click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('执行并审计'))!);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      setup();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      const createCall = callMock.mock.calls.find((c) => c[0] === 'race.create');
      expect(createCall).toBeTruthy();
      return ((createCall![1] as { contextRecipe?: Record<string, unknown> }).contextRecipe ?? {});
    };

    const defRecipe = await fireBuildAudit(() => {
      const notice = host.querySelector('[data-seed-default-isolated]');
      expect(notice).not.toBeNull();
      expect(notice?.textContent).toContain('已默认隔离 1 轮实施汇报');
      const includeAllBtn = [...notice!.querySelectorAll('button')].find((b) => b.textContent?.includes('全部带上'));
      expect(includeAllBtn).toBeDefined();
      expect(includeAllBtn!.className).toContain('min-h-[44px]');
    });
    expect(defRecipe.mode).toBe('conversation');
    expect(defRecipe.assistantPolicy).toBe('default-isolated');

    const incRecipe = await fireBuildAudit(() => {
      click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('全部带上'))!);
    });
    expect(incRecipe.mode).toBe('conversation');
    expect(incRecipe.assistantPolicy).toBe('include-all');

    const excRecipe = await fireBuildAudit(() => {
      click([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('仅我的要求'))!);
    });
    expect(excRecipe.mode).toBe('user-only');
    expect(excRecipe.assistantPolicy).toBe('exclude-all');
  });

  it('输入框支持点击放大占满主体并保留同一 textarea 与内容，可通过顶栏「收起」还原', async () => {
    await render(HOST_MESSAGES, false);
    const ta = host.querySelector('textarea') as HTMLTextAreaElement;
    type(ta, '移动端长需求规格');

    const expandBtn = host.querySelector('button[aria-label="放大输入框"]') as HTMLButtonElement;
    expect(expandBtn).toBeTruthy();
    click(expandBtn);
    expect(ta.className).toContain('flex-1');
    expect(host.querySelector('textarea')).toBe(ta);
    expect(ta.value).toBe('移动端长需求规格');

    const headerCollapse = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '收起');
    expect(headerCollapse).toBeDefined();
    click(headerCollapse!);
    expect(ta.className).toContain('min-h-[78px]');
    expect(ta.value).toBe('移动端长需求规格');
  });
});


describe('RaceFireSheet · 提炼 running 态状态条', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    vi.clearAllMocks();
    resetRaceFireDrafts();
    useRemoteStore.setState({ sessions: [], settings: { stt: { enabled: false } } as never });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    resetRaceFireDrafts();
    host.remove();
  });

  it('running 行提升到含语音按钮的外层工具容器正下方，并注入目录短模型名 / 实际档位 / 滚尾预览', async () => {
    const prevCall = client.call.bind(client);
    let startedRunId = '1';
    (client as unknown as { call: (method: string, params?: unknown, timeoutMs?: number) => Promise<unknown> }).call = async (
      method,
      params,
      timeoutMs,
    ) => {
      if (method === 'race.distillStart') {
        startedRunId = (params as { launchRunId: string }).launchRunId;
        return { taskId: 'd-run' };
      }
      if (method === 'race.distillGet') return null;
      return prevCall(method, params, timeoutMs);
    };

    try {
      const root = createRoot(host);
      roots.push(root);
      await act(async () => {
        root.render(
          <RaceFireSheet
            open
            onClose={() => undefined}
            sessionId="sess-1"
            historyWindow={{ sessionId: 'sess-1', total: HOST_MESSAGES.length, start: 0, items: HOST_MESSAGES }}
          />,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });

      const trigger = host.querySelector('[data-testid="race-distill-trigger"]') as HTMLButtonElement;
      expect(trigger).toBeTruthy();
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 30));
      });

      const emitRunning = (extra: Record<string, unknown>): void => {
        act(() => {
          emitRaceDistillEvent({
            hostSessionId: 'sess-1',
            taskId: 'd-run',
            launchRunId: startedRunId,
            mode: 'full',
            status: 'running',
            snapshot: {
              taskId: 'd-run',
              hostSessionId: 'sess-1',
              mode: 'full',
              launchRunId: startedRunId,
              status: 'running',
              startedAt: 1,
              ...extra,
            },
            ts: 1,
          } as never);
        });
      };

      // 首字前：等待文案 + 身份锚点（目录短名走 wire catalog 真源）
      emitRunning({ engine: 'codex', modelId: 'gpt-5', effort: 'low' });
      const slot = host.querySelector('[data-testid="mobile-race-distill-running-slot"]') as HTMLElement;
      expect(slot).toBeTruthy();
      const row = slot.querySelector('[data-testid="race-distill-running"]') as HTMLElement;
      expect(row).toBeTruthy();
      // 提升到外层 justify-between 工具容器正下方（不被右侧语音按钮挤窄）
      expect(slot.previousElementSibling?.className).toContain('justify-between');
      expect(host.querySelector('.flex.min-w-0.flex-wrap [data-testid="race-distill-running"]')).toBeNull();
      expect(row.querySelector('[data-testid="race-distill-running-header"]')?.className).toContain('h-8');
      expect(row.querySelector('[data-testid="race-distill-running-model"]')?.textContent).toContain('GPT-5');
      expect(row.querySelector('[data-testid="race-distill-running-effort"]')?.textContent).toBe('Low');
      expect(row.querySelector('svg')).not.toBeNull();
      expect(row.querySelector('.activity-text')).not.toBeNull();
      expect(row.querySelector('[data-testid="race-distill-running-cursor"]')).toBeNull();
      expect(row.textContent).toContain('✦');

      // 流式到达：撤掉流光切实色滚尾 + 细光标；无有效档位省略胶囊
      emitRunning({ engine: 'codex', modelId: 'gpt-5', streamPreview: '正在整理目标范围与待确认项' });
      const row2 = slot.querySelector('[data-testid="race-distill-running"]') as HTMLElement;
      expect(row2.querySelector('.activity-text')).toBeNull();
      expect(row2.querySelector('[data-testid="race-distill-running-preview"]')?.textContent).toContain(
        '正在整理目标范围与待确认项',
      );
      expect(row2.querySelector('[data-testid="race-distill-running-cursor"]')).not.toBeNull();
      expect(row2.querySelector('[data-testid="race-distill-running-effort"]')).toBeNull();
    } finally {
      (client as unknown as { call: unknown }).call = prevCall;
    }
  });

  it('静默草稿：关闭自动存稿、重开自动恢复（无有草稿/已恢复提示）、发令成功后清空、删空回默认后关闭清空', async () => {
    const mountSheet = async (open: boolean, sid = 'sess-draft'): Promise<Root> => {
      const root = createRoot(host);
      roots.push(root);
      await act(async () => {
        root.render(<RaceFireSheet open={open} onClose={() => undefined} sessionId={sid} />);
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      return root;
    };

    const rerenderSheet = async (root: Root, open: boolean, sid = 'sess-draft'): Promise<void> => {
      await act(async () => {
        root.render(<RaceFireSheet open={open} onClose={() => undefined} sessionId={sid} />);
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    };

    // 1) 打开编辑任务与开启选手 C，不发令直接关闭
    const root = await mountSheet(true);
    const ta = host.querySelector('textarea') as HTMLTextAreaElement;
    expect(ta).toBeTruthy();
    type(ta, '未发送的赛马任务草稿');
    const cToggle = host.querySelector('button[aria-label*="选手 C"], [aria-label*="选手 C"]') as HTMLElement | null;
    if (cToggle) click(cToggle);
    await rerenderSheet(root, false);

    // 2) 重开同一会话：静默恢复，且无「有草稿 / 已恢复草稿 / 丢弃」等提示
    await rerenderSheet(root, true);
    const taRestored = host.querySelector('textarea') as HTMLTextAreaElement;
    expect(taRestored.value).toBe('未发送的赛马任务草稿');
    expect(host.textContent).not.toContain('已恢复草稿');
    expect(host.textContent).not.toContain('有草稿');
    expect(host.textContent).not.toContain('丢弃');

    // 3) 另一会话打开不应串草稿
    await rerenderSheet(root, true, 'sess-other');
    expect((host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('');

    // 4) 切回原会话并直接发令成功，随后再打开应为空表单
    await rerenderSheet(root, true, 'sess-draft');
    expect((host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('未发送的赛马任务草稿');
    const fireBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '发令') as HTMLButtonElement;
    expect(fireBtn).toBeTruthy();
    expect(fireBtn.disabled).toBe(false);
    await act(async () => {
      fireBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await rerenderSheet(root, false, 'sess-draft');
    await rerenderSheet(root, true, 'sess-draft');
    expect((host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('');

    // 5) 写入草稿后删空并关闭，再次打开保持空
    type(host.querySelector('textarea') as HTMLTextAreaElement, '临时文字');
    await rerenderSheet(root, false, 'sess-draft');
    await rerenderSheet(root, true, 'sess-draft');
    expect((host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('临时文字');
    type(host.querySelector('textarea') as HTMLTextAreaElement, '');
    await rerenderSheet(root, false, 'sess-draft');
    await rerenderSheet(root, true, 'sess-draft');
    expect((host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('');
  });
});
