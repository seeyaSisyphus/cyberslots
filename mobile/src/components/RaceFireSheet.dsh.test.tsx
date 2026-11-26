/**
 * @vitest-environment jsdom
 *
 * 手机端赛马发令抽屉 DSH 引擎思考深度与模式附属行交互测试：
 * 1. 当 Builder 是 DSH 引擎时，卡片主行独立保留思考深度位（点击可调 effort，如 low/high/max）；
 * 2. 同时下方渲染模式附属行（展示「模式」及「标准模式 / 极简模式」，点击可切 preset）；
 * 3. 发令时，payloadRoles.builder 同时带上选中的 effort 与 agentPreset；
 * 4. 切换为非 DSH 引擎时，模式附属行消失；切回 DSH 引擎时模式附属行恢复；
 * 5. 只读角色（选手等）选 DSH 时渲染只读模式附翼（静态「标准模式」胶囊 + ⓘ 原因说明，无可点档位）。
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

let createPayload: Record<string, unknown> | null = null;

const { defaultImpl } = vi.hoisted(() => ({
  defaultImpl: (method: string, params?: unknown): Promise<unknown> => {
    if (method === 'engine.listAvailable') {
      return Promise.resolve([
        { id: 'codex', label: 'Codex', available: true },
        { id: 'dsh', label: 'DeepSeek Harness', available: true },
      ]);
    }
    if (method === 'engine.settingsCatalog') {
      return Promise.resolve({
        codex: {
          models: [{ value: 'gpt-5', label: 'GPT-5', efforts: ['low', 'high'] }],
        },
        dsh: {
          models: [
            { value: 'deepseek-r1', label: 'DeepSeek R1', efforts: ['low', 'high', 'max'], provider: 'deepseek', providerLabel: 'DeepSeek' },
            { value: 'wb/glm-5.3', label: 'wb / GLM 5.3', efforts: ['low'], provider: 'wb', providerLabel: 'WorkBuddy' },
          ],
        },
      });
    }
    if (method === 'race.defaults') {
      return Promise.resolve({
        enableRacerC: false,
        defaultPreJudgeMode: 'off',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
      });
    }
    if (method === 'race.create') {
      createPayload = params as Record<string, unknown>;
      return Promise.resolve({ raceId: 'r1', race: { id: 'r1' } });
    }
    return Promise.resolve({});
  },
}));

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), { call: defaultImpl }),
);

import RaceFireSheet from './RaceFireSheet';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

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

describe('RaceFireSheet DSH 思考深度与模式附属行', () => {
  let host: HTMLDivElement;
  let root: Root;

  // 行锚点用 data-race-role（不依赖容器外观：容器已统一为 grouped，
  // 精确锚点也避免把整张分组卡误当成某个角色行）。
  const getBuilderCard = (): HTMLElement => {
    const found = host.querySelector('[data-race-role="builder"]');
    expect(found).not.toBeNull();
    return found as HTMLElement;
  };

  beforeEach(() => {
    createPayload = null;
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      raceDefaults: null,
      settings: null,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    document.body.innerHTML = '';
  });

  it('DSH 引擎时主行保留思考深度按钮，并在卡片下方独立渲染模式附属行', async () => {
    await act(async () => {
      root.render(<RaceFireSheet open onClose={() => undefined} sessionId="sess-1" />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });

    // 确认卡片中有执行者
    const text = host.textContent || '';
    expect(text).toContain('执行者');
    expect(text).toContain('DSH');
    expect(text).toContain('DeepSeek R1');
    // 主行依然保留思考深度 max，且不被模式冲掉
    expect(text).toContain('max');
    // 附属行展示模式和标准模式
    expect(text).toContain('模式');
    expect(text).toContain('标准模式');
    // 附属行去除了重复的次级鲸鱼图标，由 w-3.5 占位让「模式」与上方角色名垂直对齐
    expect(getBuilderCard().querySelector('.text-accent')).toBeNull();
    expect(getBuilderCard().querySelector('.w-3\\.5')).not.toBeNull();
    // 1. 点击思考深度按钮，验证能弹出思考深度并切换
    const builderCard = getBuilderCard();
    const mainButtons = Array.from(builderCard.querySelectorAll('button'));
    const maxBtn = mainButtons.find((b) => b.textContent?.trim() === 'max');
    expect(maxBtn).toBeDefined();
    click(maxBtn!);

    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // 弹出了思考深度选项（排除 host 内部的按钮）
    const effortOptions = Array.from(document.body.querySelectorAll('button')).filter((b) =>
      !host.contains(b) && (b.textContent?.trim() === 'high' || b.textContent?.trim() === 'low'),
    );
    expect(effortOptions.length).toBeGreaterThan(0);
    const highOption = effortOptions.find((b) => b.textContent?.trim() === 'high');
    expect(highOption).toBeDefined();
    click(highOption!);

    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // 主行思考深度更新为 high
    expect(host.textContent).toContain('high');

    // 2. 验证内联 Segmented 分段滑动胶囊：无需二级弹层，直接在卡内点击「极简模式」切换
    const minimalBtn = Array.from(getBuilderCard().querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '极简模式',
    );
    expect(minimalBtn).toBeDefined();
    click(minimalBtn!);

    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 20);
      await promise;
    });

    // 确认没有弹出活动中的 SelectSheet 二级抽屉（排除前一步关闭后 240ms 离场淡出中的残影）
    const extraSheets = Array.from(document.body.querySelectorAll('[role="dialog"], .bg-bg:not(.sheet-card-fade-out)')).filter(
      (el) => !host.contains(el),
    );
    expect(extraSheets.length).toBe(0);

    // 3. 输入 prompt 并发令提交，校验 payloadRoles.builder 既含 effort 又含 agentPreset
    const promptArea = host.querySelector('textarea');
    expect(promptArea).toBeDefined();
    type(promptArea!, '测试发令任务');

    const submitBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('发令') || b.textContent?.includes('发布'),
    );
    expect(submitBtn).toBeDefined();
    click(submitBtn!);

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(createPayload).toBeDefined();
    const rolesPayload = (createPayload?.roles ?? {}) as Record<string, { engine?: string; effort?: string; agentPreset?: string }>;
    expect(rolesPayload.builder).toBeDefined();
    expect(rolesPayload.builder.engine).toBe('dsh');
    // effort 是独立选择的 high
    expect(rolesPayload.builder.effort).toBe('high');
    // agentPreset 是独立选择的 minimal
    expect(rolesPayload.builder.agentPreset).toBe('minimal');
  });

  it('切换到非 DSH 引擎后模式附属行收起，切回 DSH 重新展示', async () => {
    await act(async () => {
      root.render(<RaceFireSheet open onClose={() => undefined} sessionId="sess-1" />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });

    expect(getBuilderCard().textContent).toContain('模式');

    // 找到执行者的引擎选择按钮（执行者卡片内第一个按钮）
    const builderCard = getBuilderCard();
    const engineBtn = Array.from(builderCard.querySelectorAll('button'))[0];
    expect(engineBtn?.textContent?.trim()).toBe('DSH');
    click(engineBtn!);

    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // 选择 Codex（在弹出层中选择，排除 host 内部）
    const codexOption = Array.from(document.body.querySelectorAll('button')).find(
      (b) => !host.contains(b) && b.textContent?.trim() === 'Codex',
    );
    expect(codexOption).toBeDefined();
    click(codexOption!);

    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // 模式附属行应该消失
    expect(getBuilderCard().textContent).not.toContain('模式');

    // 再切回 DeepSeek Harness
    const newEngineBtn = Array.from(getBuilderCard().querySelectorAll('button'))[0];
    expect(newEngineBtn?.textContent?.trim()).toBe('Codex');
    click(newEngineBtn!);

    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const dshOption = Array.from(document.body.querySelectorAll('button')).find(
      (b) => !host.contains(b) && b.textContent?.trim() === 'DSH',
    );
    expect(dshOption).toBeDefined();
    click(dshOption!);

    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // 模式附属行重新出现
    expect(getBuilderCard().textContent).toContain('模式');
  });

  it('模型选择器：provider 组头 + 短名 + 当前值恰一行勾选（与对话内模型列表同源）', async () => {
    await act(async () => {
      root.render(<RaceFireSheet open onClose={() => undefined} sessionId="sess-1" />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });

    const builderCard = getBuilderCard();
    const modelBtn = Array.from(builderCard.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'DeepSeek R1',
    );
    expect(modelBtn, '执行者卡片的模型选择器触发器').toBeDefined();
    click(modelBtn!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const list = document.body.querySelector('[data-model-list]');
    expect(list, '模型选择器必须走共享 ModelList（契约 455）').toBeTruthy();
    const groups = Array.from(list!.querySelectorAll('[data-model-group]'));
    expect(groups.map((g) => g.getAttribute('data-provider'))).toEqual(['deepseek', 'wb']);
    expect(groups[0]!.textContent).toContain('DeepSeek');
    expect(groups[1]!.textContent).toContain('WorkBuddy');
    // 行内只留短名（组头已表达 provider）
    const labels = Array.from(list!.querySelectorAll('[data-model-option]')).map((el) => (el.textContent ?? '').trim());
    expect(labels).toContain('GLM 5.3');
    expect(labels).not.toContain('wb / GLM 5.3');
    // 当前值恰一行且打勾（契约 102）
    const currentRows = Array.from(list!.querySelectorAll('[data-model-option][data-current]'));
    expect(currentRows).toHaveLength(1);
    expect(currentRows[0]!.getAttribute('data-value')).toBe('deepseek-r1');
    expect(list!.querySelectorAll('svg.lucide-check')).toHaveLength(1);
  });

  it('只读角色（如选手 A）可选 DSH 引擎，并渲染只读模式附翼（标准模式胶囊，无可点档位）', async () => {
    await act(async () => {
      root.render(<RaceFireSheet open onClose={() => undefined} sessionId="sess-1" />);
    });
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 80);
      await promise;
    });

    // 定位选手 A 行（data-race-role 锚点，不依赖卡片外观）
    const racerACard = host.querySelector('[data-race-role="racerA"]');
    expect(racerACard).not.toBeNull();

    // 点击选手 A 引擎按钮
    const racerAEngineBtn = Array.from(racerACard!.querySelectorAll('button'))[0];
    expect(racerAEngineBtn?.textContent?.trim()).toBe('Codex');
    click(racerAEngineBtn!);

    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 20);
      await promise;
    });

    // 弹出的选项中 DeepSeek Harness 可选（非 disabled，且不带「仅执行者」标签）
    const dshOption = Array.from(document.body.querySelectorAll('button')).find(
      (b) => !host.contains(b) && b.textContent?.trim() === 'DSH',
    );
    expect(dshOption).toBeDefined();
    expect(dshOption?.hasAttribute('disabled')).toBe(false);
    click(dshOption!);

    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 20);
      await promise;
    });

    // 选手 A 引擎已切换为 DSH（主行空间敏感位展示短名）
    expect(racerACard!.textContent).toContain('DSH');
    // 只读附翼：展示模式标签与静态「标准模式」胶囊（零点击即可知该角色固定标准模式）
    expect(racerACard!.textContent).toContain('模式');
    expect(racerACard!.textContent).toContain('标准模式');
    // 附属行无重复次级鲸鱼图标，带 w-3.5 占位避让首行图标
    expect(racerACard!.querySelector('.text-accent')).toBeNull();
    expect(racerACard!.querySelector('.w-3\\.5')).not.toBeNull();
    const racerAButtons = Array.from(racerACard!.querySelectorAll('button'));
    expect(racerAButtons.some((b) => b.textContent?.includes('极简模式'))).toBe(false);
    expect(racerACard!.textContent).not.toContain('只读角色');
    // 主行 3 个字段按钮（引擎/模型/思考深度）+ ⓘ 原因说明按钮 = 4
    expect(racerAButtons.length).toBe(4);

    // 点 ⓘ 就地展开原因说明，再点收起
    const whyBtn = racerAButtons[3]!;
    click(whyBtn);
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 20);
      await promise;
    });
    expect(racerACard!.textContent).toContain('只读角色');
    click(whyBtn);
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 20);
      await promise;
    });
    expect(racerACard!.textContent).not.toContain('只读角色');
  });

  it('从设置默认预填 Builder 的 DSH 极简模式（agentPreset: minimal），发令保真上送', async () => {
    useRemoteStore.setState({
      raceDefaults: {
        enableRacerC: false,
        defaultPreJudgeMode: 'off',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max', agentPreset: 'minimal' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
      },
    });

    await act(async () => {
      root.render(<RaceFireSheet open onClose={() => undefined} sessionId="sess-1" />);
    });
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 80);
      await promise;
    });

    const promptArea = host.querySelector('textarea');
    expect(promptArea).toBeDefined();
    type(promptArea!, '预填极简模式测试');

    const submitBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('发令'),
    );
    click(submitBtn!);
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 50);
      await promise;
    });

    const rolesPayload = (createPayload?.roles ?? {}) as Record<string, { engine?: string; agentPreset?: string }>;
    expect(rolesPayload.builder?.engine).toBe('dsh');
    expect(rolesPayload.builder?.agentPreset).toBe('minimal');
  });

  it('从设置预填 defaultMaxRepairRounds 并允许本场覆盖，AI 初审与桌面同序（含 preJudge 行）', async () => {
    useRemoteStore.setState({
      raceDefaults: {
        enableRacerC: false,
        defaultPreJudgeMode: 'off',
        defaultMaxRepairRounds: 3,
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
      },
    });

    await act(async () => {
      root.render(<RaceFireSheet open onClose={() => undefined} sessionId="sess-1" />);
    });
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 80);
      await promise;
    });

    const round3Btn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '3 轮');
    const round8Btn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '8 轮');
    expect(round3Btn?.getAttribute('aria-pressed')).toBe('true');
    expect(round8Btn?.getAttribute('aria-pressed')).toBe('false');
    click(round8Btn!);

    // AI 初审分段顺序与桌面同源：关闭 / 仅建议 / 指定选手 / 全自动
    const offBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '关闭')!;
    const segGroup = offBtn.parentElement!;
    expect([...segGroup.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual([
      '关闭',
      '仅建议',
      '指定选手',
      '全自动',
    ]);
    const suggestBtn = [...segGroup.querySelectorAll('button')].find((b) => b.textContent?.trim() === '仅建议')!;
    click(suggestBtn);
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 20);
      await promise;
    });
    expect(host.textContent).toContain('初审');

    type(host.querySelector('textarea')!, '续轮设置发令测试');
    const submitBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('发令'));
    click(submitBtn!);
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 50);
      await promise;
    });

    expect(createPayload?.maxRepairRounds).toBe(8);
    expect(createPayload?.preJudgeMode).toBe('suggest');
    expect((createPayload?.roles as Record<string, unknown>)?.preJudge).toBeTruthy();
  });

  it('P1-3：defaults.defaultDesignateStrategy 在未启用选手 C 时自动收敛到可用策略，不落入 adoptC/preferC', async () => {
    useRemoteStore.setState({
      raceDefaults: {
        enableRacerC: false,
        defaultPreJudgeMode: 'designate',
        defaultDesignateStrategy: 'adoptC',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
      },
    });
    const prevImpl = defaultImpl;
    const { client } = await import('../store/remoteStore');
    const spy = vi.spyOn(client, 'call').mockImplementation((method, params) => {
      if (method === 'race.defaults') {
        return Promise.resolve({
          enableRacerC: false,
          defaultPreJudgeMode: 'designate',
          defaultDesignateStrategy: 'adoptC',
          roles: {
            racerA: { engine: 'codex', modelId: 'gpt-5' },
            racerB: { engine: 'codex', modelId: 'gpt-5' },
            judge: { engine: 'codex', modelId: 'gpt-5' },
            builder: { engine: 'codex', modelId: 'gpt-5' },
            auditor: { engine: 'codex', modelId: 'gpt-5' },
          },
        });
      }
      return prevImpl(method, params);
    });

    await act(async () => {
      root.render(<RaceFireSheet open onClose={() => undefined} sessionId="sess-1" />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });

    expect(host.textContent).toContain('采纳 A');
    expect(host.textContent).not.toContain('采纳 C');
    type(host.querySelector('textarea')!, '测试默认值策略收敛');
    const submitBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('发令'))!;
    click(submitBtn);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(createPayload?.designateStrategy).toBe('adoptA');
    spy.mockRestore();
  });

  it('P1-3 & P2-4：克隆恢复 designateComment 且关闭选手 C 时自动收敛 preferC -> adoptA', async () => {
    useRemoteStore.setState({
      raceFireClone: {
        raceId: 'r-prev',
        prompt: '历史任务',
        parentSessionId: 'sess-1',
        includeC: true,
        preJudgeMode: 'designate',
        designateStrategy: 'preferC',
        designateComment: '保留异常边界测试',
        maxRepairRounds: 3,
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'codex', modelId: 'gpt-5' },
          racerC: { engine: 'codex', modelId: 'gpt-5' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
          builder: { engine: 'codex', modelId: 'gpt-5' },
          auditor: { engine: 'codex', modelId: 'gpt-5' },
        },
      },
    });

    await act(async () => {
      root.render(<RaceFireSheet open onClose={() => undefined} sessionId="sess-1" />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });

    // designateComment 被完整恢复进指定策略评语输入框
    const commentInput = Array.from(host.querySelectorAll('textarea'))[1] as HTMLTextAreaElement;
    expect(commentInput).toBeDefined();
    expect(commentInput.value).toBe('保留异常边界测试');
    expect(host.textContent).toContain('以 C 为准，结合其余');

    // 取消勾选选手 C -> 策略立即收敛为 adoptA
    const racerCCheckbox = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(racerCCheckbox.checked).toBe(true);
    click(racerCCheckbox);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(host.textContent).toContain('采纳 A');

    type(host.querySelector('textarea')!, '测试克隆关闭 C 策略收敛');
    const submitBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('发令'))!;
    click(submitBtn);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(createPayload?.designateStrategy).toBe('adoptA');
    expect(createPayload?.designateComment).toBe('保留异常边界测试');
    useRemoteStore.setState({ raceFireClone: null });
  });
});
