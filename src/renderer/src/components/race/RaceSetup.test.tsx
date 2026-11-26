// @vitest-environment jsdom
/**
 * RaceSetup 桌面端赛马发令测试：
 * 1. 选手 A/B/C 等只读角色放开 DSH 引擎选择，并渲染只读模式行（标准模式静态胶囊，非下拉）；
 * 2. 执行者（Builder）选择 DSH 引擎时，独立呈现模式下拉行（标准模式 / 极简模式）；
 * 3. 摘录双模式发令链路（端到端）：默认 user-only 的 contextSeed 不含助手正文；
 *    切「完整对话脉络」后 race.create 收到含助手分析与文件定位的 contextSeed；
 *    关闭后立刻重开（同一实例不卸载）回到 user-only，不沿用上一场选择。
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildSeedItems, serializeContextSeed } from '@shared/raceSeed';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { useToastStore } from '../../store/toastStore';
import RaceSetup from './RaceSetup';

const ENGINE_SNAPSHOT = {
  kimi: { exists: true, providers: [] },
  codex: { exists: true, catalogModels: [], model: '', reasoningEffort: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false },
  opencode: { installed: true },
  'omp': { installed: true },
  claude: { installed: true },
  dsh: { installed: true },
  pi: { installed: false, models: [] },
};

const roots: Root[] = [];
let container: HTMLDivElement;
/** 最近一次 race.create 的入参（发令链路端到端断言用）。 */
let raceCreatePayload: Record<string, unknown> | undefined;

/** 带助手正文 + 工具文件轨迹的宿主对话（完整脉络模式的数据源）。 */
const RICH_MESSAGES = [
  { kind: 'user', id: 'u1', text: '不要动 X 模块' },
  { kind: 'text', id: 'a1', text: '已核对 X 模块的调用链', streaming: false },
  {
    kind: 'tool_call',
    id: 't1',
    locations: ['src/a.ts', 'src/b.ts'],
    status: 'completed',
    toolName: 'Read',
    toolKind: 'read',
  },
  { kind: 'user', id: 'u2', text: '继续' },
];

function renderSetup(): void {
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<RaceSetup />);
  });
}

/** 等待打开效应 / 目录 IPC 结算（act 内推进微任务与定时器）。 */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
}

/** 按可见文案点按钮（portal 到 body，故用 document 查询）。 */
function clickButtonByText(text: string): void {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
  expect(btn).toBeDefined();
  act(() => btn!.click());
}

function click(el: Element): void {
  act(() => (el as HTMLElement).click());
}

function fireButton(): HTMLButtonElement {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('发令'))!;
}

function typeInto(ta: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(ta, value);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function typePrompt(value: string): void {
  typeInto(document.querySelector('textarea') as HTMLTextAreaElement, value);
}

/** 宿主对话注入当前活动会话（摘录条目来源）。 */
function useRichMessages(): void {
  useChatStore.setState({ ui: { s1: { messages: RICH_MESSAGES } } as never });
}

describe('RaceSetup DSH 角色选择与模式独立呈现', () => {
  beforeEach(() => {
    raceCreatePayload = undefined;
    useToastStore.setState({ active: null });
    const base: Record<string, unknown> = {
      engineConfigsGet: async () => ENGINE_SNAPSHOT,
      opencodeCatalogGet: async () => ({ models: [] }),
      ompCatalogGet: async () => ({ models: [] }),
      dshCatalogGet: async () => ({ models: [] }),
      trustCheck: async () => ({ trusted: true }),
      raceCreate: async (payload: Record<string, unknown>) => {
        raceCreatePayload = payload;
        return { id: 'r1' };
      },
    };
    (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(base, {
      get: (target, prop: string) => target[prop] ?? (() => Promise.resolve([])),
    });

    container = document.createElement('div');
    useRaceStore.setState({
      setupOpen: true,
      races: {},
    });

    useChatStore.setState({
      sessions: [{ id: 's1', title: '测试会话', engine: 'codex', cwd: '/test' } as never],
      activeSessionId: 's1',
      ui: {},
      settings: {
        language: 'zh',
        engineOrder: ['codex', 'dsh', 'kimi'],
        race: {
          enableRacerC: false,
          defaultPreJudgeMode: 'off',
          roles: {
            racerA: { engine: 'codex', modelId: 'gpt-5', effort: '' },
            racerB: { engine: 'codex', modelId: 'gpt-5', effort: '' },
            judge: { engine: 'codex', modelId: 'gpt-5', effort: '' },
            builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max' },
            auditor: { engine: 'codex', modelId: 'gpt-5', effort: '' },
          },
        },
      } as never,
      engineAvailability: { codex: true, dsh: true, kimi: true } as never,
    });
  });

  afterEach(() => {
    while (roots.length > 0) {
      const r = roots.pop();
      act(() => r?.unmount());
    }
    container.remove();
    document.body.innerHTML = '';
  });

  it('只读角色（如选手 A）可选 DSH 引擎，并渲染只读模式行（非下拉）', () => {
    renderSetup();

    // 找到所有角色行的第一列 span（RaceSetup 经 OverlaySurface portal 到 body）
    const spans = Array.from(document.querySelectorAll('span'));
    const racerASpan = spans.find((s) => s.textContent?.trim() === '选手 A');
    expect(racerASpan).toBeDefined();

    // 找到选手 A 所在行并定位引擎 combobox 触发器
    const racerARow = racerASpan!.closest('.grid') as HTMLElement;
    expect(racerARow).toBeDefined();
    const engineCombobox = racerARow.querySelector('button[role="combobox"]') as HTMLButtonElement;
    expect(engineCombobox).toBeDefined();
    expect(engineCombobox.textContent).toContain('Codex');

    // 点击展开引擎下拉浮层
    act(() => {
      engineCombobox.click();
    });

    // 校验 DSH 选项存在且未被禁用，且文本不含「仅执行者」
    const options = Array.from(document.body.querySelectorAll('[role="option"]'));
    const dshOption = options.find((el) => el.getAttribute('data-value') === 'dsh') as HTMLElement;
    expect(dshOption).toBeDefined();
    expect(dshOption?.getAttribute('aria-disabled')).toBeNull();
    expect(dshOption?.textContent).not.toContain('仅执行者');

    // 切换选手 A 到 DSH 引擎
    act(() => {
      dshOption.click();
    });

    // 验证选手 A 引擎显示为 DeepSeek Harness
    expect(engineCombobox.textContent).toContain('DeepSeek Harness');

    // 验证选手 A 所在容器渲染只读模式行（零点击即可知固定标准模式）
    const racerAContainer = racerARow.parentElement as HTMLElement;
    expect(racerAContainer.textContent).toContain('模式');
    expect(racerAContainer.textContent).toContain('标准模式');
    // 只读呈现：不存在展示「标准模式」的可点 combobox（区别于 Builder 行的 Select）
    const comboboxes = Array.from(racerAContainer.querySelectorAll('button[role="combobox"]'));
    expect(comboboxes.some((b) => b.textContent?.includes('标准模式'))).toBe(false);
  });

  it('执行者（Builder）选 DSH 引擎时，独立展示模式下拉行', () => {
    renderSetup();

    // 找到执行者角色行（portal 到 body）
    const spans = Array.from(document.querySelectorAll('span'));
    const builderSpan = spans.find((s) => s.textContent?.trim() === '执行者');
    expect(builderSpan).toBeDefined();

    const builderRow = builderSpan!.closest('.grid') as HTMLElement;
    expect(builderRow).toBeDefined();
    const builderContainer = builderRow.parentElement as HTMLElement;

    // 执行者默认即为 dsh，应该独立展示模式选择行
    expect(builderContainer.textContent).toContain('模式');
    expect(builderContainer.textContent).toContain('标准模式');

    // 模式 combobox 存在且显示标准模式
    const comboboxes = Array.from(builderContainer.querySelectorAll('button[role="combobox"]'));
    const presetCombobox = comboboxes.find((b) => b.textContent?.includes('标准模式'));
    expect(presetCombobox).toBeDefined();
  });

  it('默认仅我的要求发令：race.create 的 contextSeed 不含助手正文（防锚定默认档）', async () => {
    useRichMessages();
    renderSetup();
    await flush();
    // 有助手产出 → 双模式分段出现，但默认档仍是「仅我的要求」。
    expect([...document.querySelectorAll('button')].find((b) => b.textContent?.includes('完整对话脉络'))).toBeDefined();
    const userOnlyChars = serializeContextSeed(buildSeedItems(RICH_MESSAGES as never, ''), 'zh', 'user-only').length;
    expect(document.body.textContent).toContain(`约 ${userOnlyChars} 字`);
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(raceCreatePayload).toBeTruthy();
    const seed = String(raceCreatePayload!.contextSeed ?? '');
    expect(seed).toContain('【我此前的历次要求（按时间顺序）】');
    expect(seed).toContain('1. 不要动 X 模块');
    expect(seed).not.toContain('已核对 X 模块的调用链');
    expect(seed).not.toContain('【前序对话脉络');
    expect(raceCreatePayload!.contextRecipe).toMatchObject({ version: 1, mode: 'user-only', includedIds: ['u1'] });
  });

  it('user-only 空窗口不上传配方，保留主进程旧兜底', async () => {
    useChatStore.setState({ ui: { s1: { messages: [] } } as never });
    renderSetup();
    await flush();
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(raceCreatePayload!.contextRecipe).toBeUndefined();
    expect(raceCreatePayload!.contextSeed).toBeUndefined();
  });

  it('主进程拒绝发令时展示错误，不再只有按钮闪烁', async () => {
    useRichMessages();
    (window.cyberslots as unknown as { raceCreate: () => Promise<never> }).raceCreate = async () => {
      throw new Error('部分所选历史已变化');
    };
    renderSetup();
    await flush();
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(useToastStore.getState().active?.message).toBe('部分所选历史已变化');
  });

  it('切到完整对话脉络发令：race.create 的 contextSeed 含助手正文与工具文件定位', async () => {
    useRichMessages();
    renderSetup();
    await flush();
    clickButtonByText('完整对话脉络');
    // 模式必须真正接到子组件（否则载荷是 conversation、分段却高亮 user-only）：
    // aria-pressed 与块头字数都按当前模式呈现。
    const userOnly = [...document.querySelectorAll('button')].find((b) => b.textContent === '仅我的要求')!;
    const conversation = [...document.querySelectorAll('button')].find((b) => b.textContent === '完整对话脉络')!;
    expect(conversation.getAttribute('aria-pressed')).toBe('true');
    expect(userOnly.getAttribute('aria-pressed')).toBe('false');
    const expectedChars = serializeContextSeed(buildSeedItems(RICH_MESSAGES as never, ''), 'zh', 'conversation').length;
    expect(document.body.textContent).toContain(`约 ${expectedChars} 字`);
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(raceCreatePayload).toBeTruthy();
    const seed = String(raceCreatePayload!.contextSeed ?? '');
    expect(seed).toContain('【前序对话脉络');
    expect(seed).toContain('【助手分析与定位】');
    expect(seed).toContain('涉及文件：src/a.ts、src/b.ts');
    expect(seed).toContain('已核对 X 模块的调用链');
    expect(seed).not.toContain('【我此前的历次要求');
    expect(raceCreatePayload!.contextRecipe).toMatchObject({ version: 1, mode: 'conversation', includedIds: ['u1'] });
  });

  it('单轮助手分析胶囊端到端：关掉后该轮助手正文不上传，再点恢复', async () => {
    useRichMessages();
    renderSetup();
    await flush();
    clickButtonByText('完整对话脉络');
    const expand = document.querySelector('button[aria-label="展开 / 收起"]') as HTMLButtonElement;
    expect(expand).toBeTruthy();
    act(() => expand.click());
    const chip = (): HTMLButtonElement =>
      [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        /含助手分析|不带本轮助手分析/.test(b.textContent ?? ''),
      )!;
    // 关 → 开 → 再关：每次点击都走父级 onToggleAssistant 的真实接线。
    act(() => chip().click());
    expect(document.body.textContent).toContain('不带本轮助手分析（点按恢复）');
    act(() => chip().click());
    expect(document.body.textContent).toContain('含助手分析 · 约');
    act(() => chip().click());
    expect(document.body.textContent).toContain('不带本轮助手分析（点按恢复）');
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const seed = String(raceCreatePayload!.contextSeed ?? '');
    // 唯一一轮助手分析被关掉 → 退回 user-only 口径（不冒充完整脉络）。
    expect(seed).toContain('【我此前的历次要求（按时间顺序）】');
    expect(seed).toContain('1. 【我的要求】不要动 X 模块');
    expect(seed).not.toContain('已核对 X 模块的调用链');
    expect(seed).not.toContain('涉及文件');
  });

  it('两轮助手只关一轮：stripAssistantIds 随 conversation 配方出网', async () => {
    useChatStore.setState({ ui: { s1: { messages: [
      { kind: 'user', id: 'u1', text: '第一项要求' },
      { kind: 'text', id: 'a1', text: '第一轮分析', streaming: false },
      { kind: 'user', id: 'u2', text: '第二项要求' },
      { kind: 'text', id: 'a2', text: '第二轮分析', streaming: false },
    ] } } as never });
    renderSetup();
    await flush();
    clickButtonByText('完整对话脉络');
    click(document.querySelector('button[aria-label="展开 / 收起"]')!);
    const firstChip = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('含助手分析'))!;
    click(firstChip);
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(raceCreatePayload!.contextRecipe).toMatchObject({ mode: 'conversation', includedIds: ['u1', 'u2'], stripAssistantIds: ['u1'] });
  });

  it('切到完整脉络 → 关闭 → 重开：回到仅我的要求（不沿用上一场）', async () => {
    useRichMessages();
    renderSetup();
    await flush();
    clickButtonByText('完整对话脉络');
    // 复用同一实例：关闭后立刻重开（仍在离场动画窗口内，组件不卸载），
    // 只有「打开时显式重置」能把模式拉回 user-only。
    act(() => useRaceStore.getState().closeSetup());
    act(() => useRaceStore.setState({ setupOpen: true }));
    await flush();
    const userOnly = [...document.querySelectorAll('button')].find((b) => b.textContent === '仅我的要求')!;
    const conversation = [...document.querySelectorAll('button')].find((b) => b.textContent === '完整对话脉络')!;
    expect(userOnly.getAttribute('aria-pressed')).toBe('true');
    expect(conversation.getAttribute('aria-pressed')).toBe('false');
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const seed = String(raceCreatePayload!.contextSeed ?? '');
    expect(seed).toContain('【我此前的历次要求（按时间顺序）】');
    expect(seed).not.toContain('已核对 X 模块的调用链');
  });

  it('关闭→重开重置摘录编辑与单轮助手开关（不沿用上一场）', async () => {
    useRichMessages();
    renderSetup();
    await flush();
    clickButtonByText('完整对话脉络');
    const label = [...document.querySelectorAll('label')].find((l) => l.textContent?.includes('携带本对话上下文'))!;
    const editor = label.closest('div.rounded-xl') as HTMLElement;
    click(editor.querySelector('button[aria-label="展开 / 收起"]')!);
    click([...editor.querySelectorAll('button')].find((b) => b.textContent === '不要动 X 模块')!);
    typeInto(editor.querySelectorAll('textarea')[0]!, '上一场编辑');
    click([...editor.querySelectorAll('button')].find((b) => b.textContent?.includes('含助手分析'))!);
    expect(editor.textContent).toContain('不带本轮助手分析（点按恢复）');
    act(() => useRaceStore.getState().closeSetup());
    act(() => useRaceStore.setState({ setupOpen: true }));
    await flush();
    const label2 = [...document.querySelectorAll('label')].find((l) => l.textContent?.includes('携带本对话上下文'))!;
    const editor2 = label2.closest('div.rounded-xl') as HTMLElement;
    click(editor2.querySelector('button[aria-label="展开 / 收起"]')!);
    expect(editor2.textContent).toContain('不要动 X 模块');
    expect(editor2.textContent).not.toContain('上一场编辑');
    expect(editor2.textContent).toContain('含助手分析 · 约');
  });

  it('关闭携带后发令 → contextSeed 为 undefined（桌面关闭路径）', async () => {
    useRichMessages();
    renderSetup();
    await flush();
    const label = [...document.querySelectorAll('label')].find((l) => l.textContent?.includes('携带本对话上下文'))!;
    expect(label).toBeTruthy();
    const cb = label.querySelector('input[type="checkbox"]') as HTMLInputElement;
    act(() => cb.click());
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(raceCreatePayload).toBeTruthy();
    expect(raceCreatePayload!.contextSeed).toBeUndefined();
    expect(raceCreatePayload!.contextRecipe).toMatchObject({ version: 1, mode: 'none', includedIds: [] });
  });

  it('打开期间助手流式完成 → 摘录自动补出完整脉络（无需关闭重开）', async () => {
    const user = { kind: 'user', id: 'u1', text: '不要动 X 模块' };
    useChatStore.setState({
      ui: {
        s1: {
          messages: [user, { kind: 'text', id: 'a1', text: '正在分析', streaming: true }],
        },
      } as never,
    });
    renderSetup();
    await flush();
    expect(document.body.textContent).not.toContain('完整对话脉络');
    act(() =>
      useChatStore.setState({
        ui: {
          s1: {
            messages: [
              user,
              { kind: 'text', id: 'a1', text: '分析完成', streaming: false },
              { kind: 'tool_call', id: 't1', locations: ['src/a.ts'], status: 'completed' },
            ],
          },
        } as never,
      }),
    );
    await flush();
    expect(document.body.textContent).toContain('完整对话脉络');
    clickButtonByText('完整对话脉络');
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const seed = String(raceCreatePayload!.contextSeed ?? '');
    expect(seed).toContain('分析完成');
    expect(seed).toContain('涉及文件：src/a.ts');
  });

  it('消息更新保留用户编辑/勾选/单轮助手开关（merge 接线）', async () => {
    useRichMessages();
    renderSetup();
    await flush();
    clickButtonByText('完整对话脉络');
    const label = [...document.querySelectorAll('label')].find((l) => l.textContent?.includes('携带本对话上下文'))!;
    const editor = label.closest('div.rounded-xl') as HTMLElement;
    expect(editor).toBeTruthy();
    click(editor.querySelector('button[aria-label="展开 / 收起"]')!);
    click([...editor.querySelectorAll('button')].find((b) => b.textContent === '不要动 X 模块')!);
    typeInto(editor.querySelectorAll('textarea')[0]!, '用户改过的要求');
    click(editor.querySelectorAll('input[type="checkbox"]')[1]!);
    click([...editor.querySelectorAll('button')].find((b) => b.textContent?.includes('含助手分析'))!);
    expect(editor.textContent).toContain('不带本轮助手分析（点按恢复）');
    act(() =>
      useChatStore.setState({
        ui: {
          s1: {
            messages: [
              ...RICH_MESSAGES,
              { kind: 'text', id: 'a2', text: '追加分析', streaming: false },
            ],
          },
        } as never,
      }),
    );
    await flush();
    const label2 = [...document.querySelectorAll('label')].find((l) => l.textContent?.includes('携带本对话上下文'))!;
    const editor2 = label2.closest('div.rounded-xl') as HTMLElement;
    expect(editor2.textContent).toContain('用户改过的要求');
    expect(editor2.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1]!.checked).toBe(false);
    expect(editor2.textContent).toContain('不带本轮助手分析（点按恢复）');
    // 恢复勾选与助手开关后发令：载荷必须使用合并后的编辑文本与最新助手素材。
    click(editor2.querySelectorAll('input[type="checkbox"]')[1]!);
    click([...editor2.querySelectorAll('button')].find((b) => b.textContent?.includes('不带本轮助手分析'))!);
    typePrompt('把 X 改成 Y');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const seed = String(raceCreatePayload!.contextSeed ?? '');
    expect(seed).toContain('用户改过的要求');
    expect(seed).toContain('已核对 X 模块的调用链');
  });

  it('英文设置 → contextSeed 使用英文标签（无中文）', async () => {
    useRichMessages();
    useChatStore.setState({
      settings: { ...(useChatStore.getState().settings as object), language: 'en' } as never,
    });
    renderSetup();
    await flush();
    const conv = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Full conversation'))!;
    expect(conv).toBeTruthy();
    click(conv);
    typePrompt('change X to Y');
    const start = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Start'))!;
    expect(start).toBeTruthy();
    await act(async () => {
      start.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const seed = String(raceCreatePayload!.contextSeed ?? '');
    expect(seed).toContain('[Prior conversation context');
    expect(seed).toContain('Files: src/a.ts, src/b.ts');
    expect(seed).not.toContain('涉及文件');
    expect(seed).not.toContain('【我的要求】');
  });

  it('AI 初审分段胶囊挂载 seg-track / seg-pill（ease-spring），选中项带 data-active + font-semibold', async () => {
    renderSetup();
    await flush();

    const track = [...document.querySelectorAll('.seg-track')].find((el) => el.textContent?.includes('仅建议'));
    expect(track).toBeTruthy();
    const pill = track!.querySelector('.seg-pill');
    expect(pill).toBeTruthy();
    expect(pill!.className).toContain('ease-spring');

    const offBtn = [...track!.querySelectorAll('button')].find((b) => b.textContent?.includes('关闭'))!;
    const suggestBtn = [...track!.querySelectorAll('button')].find((b) => b.textContent?.includes('仅建议'))!;
    expect(offBtn.getAttribute('data-active')).toBe('true');
    expect(offBtn.className).toContain('font-semibold');
    expect(offBtn.querySelector('span[aria-hidden]')?.className).toContain('font-semibold');
    expect(suggestBtn.getAttribute('data-active')).toBe('false');

    click(suggestBtn);
    expect(suggestBtn.getAttribute('data-active')).toBe('true');
    expect(suggestBtn.className).toContain('font-semibold');
    expect(offBtn.getAttribute('data-active')).toBe('false');
  });

  it('从设置预填 defaultMaxRepairRounds 并在本场可覆盖（透传 maxRepairRounds 给 raceCreate）', async () => {
    useChatStore.setState({
      settings: {
        ...(useChatStore.getState().settings as unknown as Record<string, unknown>),
        race: {
          ...((useChatStore.getState().settings as unknown as { race: Record<string, unknown> }).race),
          defaultMaxRepairRounds: 3,
        },
      } as never,
    });
    renderSetup();
    await flush();

    const opt3 = document.querySelector('[data-race-repair-option="3"]') as HTMLButtonElement | null;
    const opt8 = document.querySelector('[data-race-repair-option="8"]') as HTMLButtonElement | null;
    expect(opt3?.getAttribute('aria-checked')).toBe('true');
    expect(opt8?.getAttribute('aria-checked')).toBe('false');

    click(opt8!);
    expect(opt8?.getAttribute('aria-checked')).toBe('true');
    typePrompt('修复轮次测试');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(raceCreatePayload?.maxRepairRounds).toBe(8);
  });

  it('P1-3 & P2-4：禁用选手 C 时收敛 defaultDesignateStrategy / clone / checkbox 切换，并克隆恢复 designateComment', async () => {
    const latestPayload = (): Record<string, unknown> | undefined => raceCreatePayload;
    // 1. 默认设置禁用选手 C 但残留 adoptC：打开即收敛到 adoptA，发令不提交 adoptC
    useChatStore.setState({
      settings: {
        ...(useChatStore.getState().settings as unknown as Record<string, unknown>),
        race: {
          ...((useChatStore.getState().settings as unknown as { race: Record<string, unknown> }).race),
          enableRacerC: false,
          defaultPreJudgeMode: 'designate',
          defaultDesignateStrategy: 'adoptC',
        },
      } as never,
    });
    renderSetup();
    await flush();

    expect(document.body.textContent).not.toContain('采纳 C');
    typePrompt('默认收敛测试');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(latestPayload()?.preJudgeMode).toBe('designate');
    expect(latestPayload()?.designateStrategy).toBe('adoptA');

    // 2. 克隆启用 C + preferC + designateComment，随后关闭选手 C 立即收敛并保留评语
    raceCreatePayload = undefined;
    act(() => {
      useRaceStore.getState().openSetup({
        raceId: 'r-prev',
        prompt: 'prev',
        cwd: '/test',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          racerC: { engine: 'kimi', modelId: 'k3' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
        includeC: true,
        preJudgeMode: 'designate',
        designateStrategy: 'preferC',
        designateComment: '保留边界校验',
        maxRepairRounds: 5,
      });
    });
    await flush();

    const commentBox = [...document.querySelectorAll('textarea')].find(
      (el) => el.getAttribute('placeholder')?.includes('评语') || el.value === '保留边界校验',
    ) as HTMLTextAreaElement | undefined;
    expect(commentBox?.value).toBe('保留边界校验');
    expect(document.body.textContent).toContain('以 C 为准');

    const racerCLabel = [...document.querySelectorAll('label')].find((l) => l.textContent?.includes('选手 C'));
    const racerCCheckbox = racerCLabel?.querySelector('input[type="checkbox"]') as HTMLInputElement | undefined;
    expect(racerCCheckbox?.checked).toBe(true);
    act(() => racerCCheckbox!.click());
    await flush();

    expect(document.body.textContent).not.toContain('以 C 为准');
    typePrompt('关闭 C 收敛测试');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(latestPayload()?.designateStrategy).toBe('adoptA');
    expect(latestPayload()?.designateComment).toBe('保留边界校验');

    // 3. 克隆时若 includeC 已为 false 且携带 adoptC，打开即收敛
    raceCreatePayload = undefined;
    act(() => {
      useRaceStore.getState().openSetup({
        raceId: 'r-prev-2',
        prompt: 'prev-2',
        cwd: '/test',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
        includeC: false,
        preJudgeMode: 'designate',
        designateStrategy: 'preferC',
        designateComment: '只保留注释',
        maxRepairRounds: 3,
      });
    });
    await flush();
    typePrompt('克隆已禁用 C 收敛测试');
    await act(async () => {
      fireButton().click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(latestPayload()?.designateStrategy).toBe('adoptA');
    expect(latestPayload()?.designateComment).toBe('只保留注释');
  });
});
