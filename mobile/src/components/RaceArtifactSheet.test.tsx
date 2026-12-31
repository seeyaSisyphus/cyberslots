// @vitest-environment jsdom
/**
 * RaceArtifactSheet 测试：
 * - 产物抽屉顶栏展示产物标题与对应的引擎图标与模型名称；
 * - 关闭与离场状态守卫。
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RaceArtifactSheet from './RaceArtifactSheet';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';



const globalTarget = globalThis as typeof globalThis & { ResizeObserver: unknown };

describe('RaceArtifactSheet · 产物引擎与模型标识测试', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      raceArtifacts: {
        'race-1:planA': '# 实施方案 A\n\n测试方案正文',
      },
      loadRaceArtifact: vi.fn().mockResolvedValue(true),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('正文滚动区带顶部内边距：首元素是标题时不会贴住顶栏分隔线', async () => {
    // 回归锁：.md-body > :first-child 会把首元素（如 "## 审计结论"）的 margin-top
    // 清零，若滚动容器自身没有上内边距，标题就会紧贴分隔线（实测事故）。
    await act(async () => {
      root.render(
        <RaceArtifactSheet
          raceId="race-1"
          kind="audit"
          title="审计报告"
          fallbackText={'## 审计结论\n\n正文'}
          onClose={vi.fn()}
        />,
      );
    });

    const scroll = container.querySelector('[data-testid="race-artifact-scroll"]');
    expect(scroll).not.toBeNull();
    expect(scroll!.className).toMatch(/pt-[345]/);
    // 标题确实是滚动区的首元素（证明上边距只能由容器提供，而非标题自身）
    const first = scroll!.firstElementChild;
    expect(first).not.toBeNull();
  });

  it('产物抽屉顶部正确标识产出该产物的引擎与模型', async () => {
    const roleConfig = {
      engine: 'codex' as const,
      modelId: 'deepseek-flash',
      effort: 'high',
    };

    await act(async () => {
      root.render(
        <RaceArtifactSheet
          raceId="race-1"
          kind="planA"
          title="方案 A"
          roleConfig={roleConfig}
          onClose={vi.fn()}
        />,
      );
    });

    // 1. 标题为“方案 A”
    expect(container.textContent).toContain('方案 A');

    // 2. 标识了对应的模型 deepseek-flash
    expect(container.textContent).toContain('deepseek-flash');

    // 3. 包含了对应的引擎图标 (svg)
    const engineSvg = container.querySelector('svg');
    expect(engineSvg).not.toBeNull();
  });

  it('claude 角色被网关转接时顶栏显示真实模型名，而不是裸槽位名', async () => {
    // 用户配了 ANTHROPIC_DEFAULT_SONNET_MODEL=deepseek-v4-pro：审计报告芯片必须
    // 显示 deepseek-v4-pro（race.modelLabels 投影）。显示裸 sonnet 会被读成
    // 「跑的就是 Sonnet」——与真实下发的网关模型不符（本用例锁的就是这条）。
    await act(async () => {
      root.render(
        <RaceArtifactSheet
          raceId="race-1"
          kind="audit"
          title="审计报告"
          roleConfig={{ engine: 'claude', modelId: 'sonnet' }}
          modelLabels={{ sonnet: 'deepseek-v4-pro' }}
          onClose={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain('deepseek-v4-pro');
    expect(container.textContent).not.toContain('sonnet');
  });

  it('claude 角色未配映射时回落内置友好名', async () => {
    await act(async () => {
      root.render(
        <RaceArtifactSheet
          raceId="race-1"
          kind="audit"
          title="审计报告"
          roleConfig={{ engine: 'claude', modelId: 'sonnet' }}
          onClose={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain('Claude Sonnet');
  });

  it('模型标签芯片 truncate 必须保持安全行高 leading-[1.2]，严禁使用 leading-none 削平 g/j/p/q/y 下伸部', async () => {
    await act(async () => {
      root.render(
        <RaceArtifactSheet
          raceId="race-1"
          kind="audit"
          title="审计报告"
          roleConfig={{ engine: 'trae', modelId: 'glm-5.3' }}
          onClose={vi.fn()}
        />,
      );
    });

    const labelSpan = container.querySelector('span.truncate');
    expect(labelSpan).not.toBeNull();
    expect(labelSpan?.textContent).toBe('glm-5.3');
    // 必须有安全行高，绝不能有 leading-none
    expect(labelSpan?.className).toContain('leading-[1.2]');
    expect(labelSpan?.className).not.toContain('leading-none');
    const outerChip = labelSpan?.parentElement;
    expect(outerChip?.className).not.toContain('leading-none');
    expect(outerChip?.className).toContain('h-5');
    expect(outerChip?.className).toContain('items-center');

    const titleSpan = container.querySelector('span.font-semibold.text-ink');
    expect(titleSpan?.className).toContain('leading-none');
  });

  it('从 kind=null 打开 kind=audit 时，异步拉取正文并正确呈现，而不是显示暂无内容', async () => {
    const loadMock = vi.fn().mockImplementation(async (raceId, kind) => {
      useRemoteStore.setState({
        raceArtifacts: {
          [`${raceId}:${kind}`]: '# 审计报告\n\n测试测试审计内容',
        },
      });
      return true;
    });
    useRemoteStore.setState({
      raceArtifacts: {},
      loadRaceArtifact: loadMock,
    });

    // 1. 初次挂载（kind=null）
    await act(async () => {
      root.render(
        <RaceArtifactSheet
          raceId="race-1"
          kind={null}
          title=""
          onClose={vi.fn()}
        />,
      );
    });

    // 2. 打开 audit 产物
    await act(async () => {
      root.render(
        <RaceArtifactSheet
          raceId="race-1"
          kind="audit"
          title="审计报告"
          onClose={vi.fn()}
        />,
      );
    });

    expect(loadMock).toHaveBeenCalledWith('race-1', 'audit');
    expect(container.textContent).toContain('审计报告');
    expect(container.textContent).toContain('测试测试审计内容');
    expect(container.textContent).not.toContain('暂无内容');
  });

  it('拉取成功但正文为空串：展示空态而不是无限转圈', async () => {
    useRemoteStore.setState({
      raceArtifacts: {},
      loadRaceArtifact: vi.fn().mockImplementation(async (raceId, kind) => {
        useRemoteStore.setState({ raceArtifacts: { [`${raceId}:${kind}`]: '' } });
        return true;
      }),
    });

    await act(async () => {
      root.render(
        <RaceArtifactSheet
          raceId="race-1"
          kind="preJudgeDetail"
          title="初审详情"
          onClose={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('暂无内容');
  });

  it('拉取失败：展示错误与重试；点击重试重新拉取并在成功后渲染正文', async () => {
    const loadMock = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(async (raceId, kind) => {
        useRemoteStore.setState({ raceArtifacts: { [`${raceId}:${kind}`]: '# 方案正文' } });
        return true;
      });
    useRemoteStore.setState({ raceArtifacts: {}, loadRaceArtifact: loadMock });

    await act(async () => {
      root.render(
        <RaceArtifactSheet
          raceId="race-1"
          kind="planA"
          title="方案 A"
          onClose={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('正文加载失败');
    const retry = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '重试');
    expect(retry).toBeTruthy();

    await act(async () => {
      retry?.click();
    });

    expect(loadMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('方案正文');
    expect(container.textContent).not.toContain('执行过程加载失败');
  });

  it('有本地摘要时失败：保留摘要 + 提示可重试；重试成功后切换为服务端正文', async () => {
    const loadMock = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(async (raceId, kind) => {
        useRemoteStore.setState({ raceArtifacts: { [`${raceId}:${kind}`]: '## 服务端审计正文' } });
        return true;
      });
    useRemoteStore.setState({ raceArtifacts: {}, loadRaceArtifact: loadMock });

    await act(async () => {
      root.render(
        <RaceArtifactSheet
          raceId="race-1"
          kind="audit"
          title="审计报告"
          fallbackText="## 审计结论：通过"
          onClose={vi.fn()}
        />,
      );
    });

    // 失败后仍能看到摘要，同时明确告知正文没拉到、并给出重试入口
    expect(container.textContent).toContain('审计结论：通过');
    expect(container.textContent).toContain('正文加载失败');
    const retry = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '重试');
    expect(retry).toBeTruthy();

    await act(async () => {
      retry?.click();
    });

    expect(container.textContent).toContain('服务端审计正文');
    expect(container.textContent).not.toContain('正文加载失败，当前显示摘要');
  });

  it('拉取在途：首帧即展示本地摘要，不空等 spinner', async () => {
    let resolveLoad: (ok: boolean) => void = () => undefined;
    const pending = new Promise<boolean>((resolve) => {
      resolveLoad = resolve;
    });
    useRemoteStore.setState({ raceArtifacts: {}, loadRaceArtifact: vi.fn(() => pending) });

    await act(async () => {
      root.render(
        <RaceArtifactSheet
          raceId="race-1"
          kind="audit"
          title="审计报告"
          fallbackText="## 审计结论：未通过"
          onClose={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('审计结论：未通过');

    await act(async () => {
      resolveLoad(true);
    });
  });

  it('拉取在途且无本地摘要：显示加载态，不误判为空态/失败态', async () => {
    let resolveLoad: (ok: boolean) => void = () => undefined;
    const pending = new Promise<boolean>((resolve) => {
      resolveLoad = resolve;
    });
    useRemoteStore.setState({ raceArtifacts: {}, loadRaceArtifact: vi.fn(() => pending) });

    await act(async () => {
      root.render(
        <RaceArtifactSheet
          raceId="race-1"
          kind="planA"
          title="方案 A"
          onClose={vi.fn()}
        />,
      );
    });

    expect(container.textContent).not.toContain('暂无内容');
    expect(container.textContent).not.toContain('正文加载失败');

    await act(async () => {
      resolveLoad(true);
    });
  });

  it('服务端返回空正文但有本地摘要：展示摘要且不提示加载失败', async () => {
    useRemoteStore.setState({
      raceArtifacts: {},
      loadRaceArtifact: vi.fn().mockImplementation(async (raceId, kind) => {
        useRemoteStore.setState({ raceArtifacts: { [`${raceId}:${kind}`]: '' } });
        return true;
      }),
    });

    await act(async () => {
      root.render(
        <RaceArtifactSheet
          raceId="race-1"
          kind="audit"
          title="审计报告"
          fallbackText="## 审计结论：未通过"
          onClose={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('审计结论：未通过');
    expect(container.textContent).not.toContain('正文加载失败');
  });

  it('onQuote 传回正文、当前 Tab 标题与 effectiveKind（含切换 Tab 后）', async () => {
    const onQuote = vi.fn();
    const onClose = vi.fn();
    useRemoteStore.setState({
      raceArtifacts: {
        'race-1:finalPlan': '# 最终方案',
        'race-1:audit': '# 审计正文',
      },
      loadRaceArtifact: vi.fn().mockResolvedValue(true),
    });

    await act(async () => {
      root.render(
        <RaceArtifactSheet
          race={{
            id: 'race-1',
            prompt: 'p',
            stage: 'done',
            hasFinalPlan: true,
            finalPlanVersion: 2,
            audit: { passed: false, issues: ['缺测试'], hasBody: true },
            roles: {
              racerA: { engine: 'codex', modelId: 'gpt-5' },
              racerB: { engine: 'kimi', modelId: 'k3' },
              judge: { engine: 'codex', modelId: 'gpt-5' },
            },
            artifacts: {},
            sessions: {},
            repairRound: 0,
            awaitingDecision: false,
            awaitingFinalize: false,
            interrupted: false,
            createdAt: 1,
            updatedAt: 1,
          } as never}
          raceId="race-1"
          kind="finalPlan"
          title="最终方案"
          onQuote={onQuote}
          onClose={onClose}
        />,
      );
    });

    const auditTab = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('独立审计'),
    );
    expect(auditTab).toBeTruthy();
    await act(async () => {
      auditTab!.click();
    });

    const quoteBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('引用到对话'),
    );
    expect(quoteBtn).toBeTruthy();
    await act(async () => {
      quoteBtn!.click();
    });

    expect(onQuote).toHaveBeenCalledWith('# 审计正文', '独立审计', 'audit');
    expect(onClose).toHaveBeenCalled();
  });

  it('hasContextSeed 为 true 时渲染上下文摘录 Tab 并按需拉取 race.artifact contextSeed', async () => {
    const loadRaceArtifact = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({
      raceArtifacts: {
        'race-1:contextSeed': '1. 保留现有接口签名',
        'race-1:finalPlan': '# 最终方案',
      },
      loadRaceArtifact,
    });

    await act(async () => {
      root.render(
        <RaceArtifactSheet
          race={{
            id: 'race-1',
            prompt: 'p',
            stage: 'done',
            hasFinalPlan: true,
            finalPlanVersion: 1,
            hasContextSeed: true,
            contextSeedCount: 2,
            roles: {
              racerA: { engine: 'codex', modelId: 'gpt-5' },
              racerB: { engine: 'kimi', modelId: 'k3' },
            },
            artifacts: {},
            sessions: {},
            repairRound: 0,
            awaitingDecision: false,
            awaitingFinalize: false,
            interrupted: false,
            createdAt: 1,
            updatedAt: 1,
          } as never}
          raceId="race-1"
          kind="finalPlan"
          title="最终方案"
          onClose={vi.fn()}
        />,
      );
    });

    const seedTab = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('带入 2 条上下文'),
    );
    expect(seedTab).toBeTruthy();
    await act(async () => {
      seedTab!.click();
    });
    expect(loadRaceArtifact).toHaveBeenCalledWith('race-1', 'contextSeed');
    expect(container.textContent).toContain('保留现有接口签名');
  });

  it('标签行与头尾声明 shrink-0，正文接管 min-h-0 flex-1，防止长正文挤压裁切标签底边距', async () => {
    useRemoteStore.setState({
      raceArtifacts: {
        'race-1:finalPlan': '# 最终方案',
        'race-1:audit': '# 审计正文',
      },
      loadRaceArtifact: vi.fn().mockResolvedValue(true),
    });

    await act(async () => {
      root.render(
        <RaceArtifactSheet
          race={{
            id: 'race-1',
            prompt: 'p',
            stage: 'done',
            hasFinalPlan: true,
            finalPlanVersion: 1,
            audit: { passed: false, issues: ['问题 1'], hasBody: true },
            roles: {
              racerA: { engine: 'codex', modelId: 'gpt-5' },
              racerB: { engine: 'kimi', modelId: 'k3' },
              auditor: { engine: 'antigravity', modelId: 'gemini-4-neon' },
            },
            artifacts: { planA: true, planB: true },
            sessions: {},
            repairRound: 0,
            awaitingDecision: false,
            awaitingFinalize: false,
            interrupted: false,
            createdAt: 1,
            updatedAt: 1,
          } as never}
          raceId="race-1"
          kind="audit"
          title="审计报告"
          onQuote={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    const tabs = container.querySelector('[data-testid="race-artifact-tabs"]');
    const scroll = container.querySelector('[data-testid="race-artifact-scroll"]');
    expect(tabs).not.toBeNull();
    expect(scroll).not.toBeNull();

    // 回归锁：tabs 带 overflow-x-auto（CSS 规范使 min-height 退化为 0），若缺少 shrink-0 且
    // 正文仍用 max-h-[72vh] 而非 min-h-0 flex-1，在 max-h-[82vh] 的 Sheet 中就会压缩标签行高度并裁切底边
    const tabTokens = tabs!.className.split(/\s+/);
    expect(tabTokens).toContain('shrink-0');
    expect(tabTokens).toContain('pb-3');
    const scrollTokens = scroll!.className.split(/\s+/);
    expect(scrollTokens).toContain('min-h-0');
    expect(scrollTokens).toContain('flex-1');
    expect(scrollTokens).not.toContain('max-h-[72vh]');

    const card = scroll!.parentElement;
    expect(card).not.toBeNull();
    const header = card!.firstElementChild;
    const footer = scroll!.nextElementSibling;
    expect(header?.className.split(/\s+/)).toContain('shrink-0');
    expect(footer?.className.split(/\s+/)).toContain('shrink-0');
  });

  it('正文滚动后挂载顶部羽化遮罩消除标签底边硬切，滚回顶部与切换标签时自动复位', async () => {
    const getMask = (el: HTMLElement | null): string => {
      if (!el) return '';
      const key = Object.keys(el).find((k) => k.startsWith('__reactProps'));
      const style = (key ? (el as unknown as Record<string, { style?: Record<string, string> }>)[key]?.style : {}) ?? {};
      return style.maskImage || style.WebkitMaskImage || el.style.maskImage || el.style.webkitMaskImage || '';
    };

    useRemoteStore.setState({
      raceArtifacts: {
        'race-1:finalPlan': '# 最终方案\n\n第 1 段\n\n第 2 段',
        'race-1:planA': '# 方案 A\n\n正文 A',
      },
      loadRaceArtifact: vi.fn().mockResolvedValue(true),
    });

    const raceProp = {
      id: 'race-1',
      prompt: 'p',
      stage: 'done',
      hasFinalPlan: true,
      finalPlanVersion: 1,
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
      },
      artifacts: { planA: true },
      sessions: {},
      repairRound: 0,
      awaitingDecision: false,
      awaitingFinalize: false,
      interrupted: false,
      createdAt: 1,
      updatedAt: 1,
    } as never;

    await act(async () => {
      root.render(
        <RaceArtifactSheet
          race={raceProp}
          raceId="race-1"
          kind="finalPlan"
          title="最终方案"
          onClose={vi.fn()}
        />,
      );
    });

    const scroll = container.querySelector('[data-testid="race-artifact-scroll"]') as HTMLDivElement | null;
    expect(scroll).not.toBeNull();
    expect(getMask(scroll)).toBe('');

    // 向下滚动超过 2px：激活顶部羽化遮罩
    Object.defineProperty(scroll, 'scrollTop', { value: 40, writable: true, configurable: true });
    await act(async () => {
      scroll!.dispatchEvent(new Event('scroll'));
    });
    expect(getMask(scroll)).toContain('transparent 0px');
    expect(getMask(scroll)).toContain('24px');

    // 滚回顶部（scrollTop <= 2）：撤销顶部羽化遮罩
    Object.defineProperty(scroll, 'scrollTop', { value: 0, writable: true, configurable: true });
    await act(async () => {
      scroll!.dispatchEvent(new Event('scroll'));
    });
    expect(getMask(scroll)).toBe('');

    // 再次滚动后切换产物标签：scrollTop 归零且撤除顶部遮罩
    Object.defineProperty(scroll, 'scrollTop', { value: 40, writable: true, configurable: true });
    await act(async () => {
      scroll!.dispatchEvent(new Event('scroll'));
    });
    expect(getMask(scroll)).toContain('transparent 0px');

    // 切换产物标签：scrollTop 归零且撤除顶部遮罩
    const planATab = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('方案 A'),
    );
    expect(planATab).toBeTruthy();
    await act(async () => {
      planATab!.click();
    });
    expect(scroll!.scrollTop).toBe(0);
    expect(getMask(scroll)).toBe('');

    // 再次滚动后关闭抽屉（kind=null）：离场动画期间不强行跳顶清零 scrollTop
    Object.defineProperty(scroll, 'scrollTop', { value: 52, writable: true, configurable: true });
    await act(async () => {
      scroll!.dispatchEvent(new Event('scroll'));
    });
    await act(async () => {
      root.render(
        <RaceArtifactSheet
          race={raceProp}
          raceId="race-1"
          kind={null}
          title="最终方案"
          onClose={vi.fn()}
        />,
      );
    });
    expect(scroll!.scrollTop).toBe(52);
  });

  it('多路审计子标签条预留顶部内边距且选中态使用 ring-inset，防止 overflow-x-auto 裁切顶边', async () => {
    useRemoteStore.setState({
      raceArtifacts: {
        'race-1:audit': '# 汇总报告',
        'race-1:audit:sub:auditor': '# 综合审计报告',
      },
      loadRaceArtifact: vi.fn().mockResolvedValue(true),
    });

    await act(async () => {
      root.render(
        <RaceArtifactSheet
          race={{
            id: 'race-1',
            prompt: 'p',
            stage: 'done',
            hasFinalPlan: true,
            finalPlanVersion: 1,
            audit: {
              passed: true,
              issues: [],
              hasBody: true,
              subAudits: [
                { role: 'auditor', label: '综合审计', passed: true, issues: [], hasBody: true },
                { role: 'auditor2', label: '逻辑与方案', passed: true, issues: [], hasBody: true },
              ],
            },
            roles: {
              auditor: { engine: 'codex', modelId: 'gpt-5' },
              auditor2: { engine: 'kimi', modelId: 'k3' },
            },
            artifacts: {},
            sessions: {},
            repairRound: 0,
            awaitingDecision: false,
            awaitingFinalize: false,
            interrupted: false,
            createdAt: 1,
            updatedAt: 1,
          } as never}
          raceId="race-1"
          kind="audit"
          initialSubRole="auditor"
          title="独立审计"
          onClose={vi.fn()}
        />,
      );
    });

    const subtabs = container.querySelector('[data-testid="race-artifact-audit-subtabs"]');
    expect(subtabs).not.toBeNull();
    const subtabTokens = subtabs!.className.split(/\s+/);
    expect(subtabTokens).toContain('shrink-0');
    expect(subtabTokens).toContain('pt-1');
    expect(subtabTokens).toContain('pb-2.5');

    const activePill = subtabs!.querySelector('[data-audit-subtab="auditor"]');
    expect(activePill).not.toBeNull();
    const pillTokens = activePill!.className.split(/\s+/);
    expect(pillTokens).toContain('ring-1');
    expect(pillTokens).toContain('ring-inset');
  });

  it('hasSourcePlan 为 true 时展示「原方案」Tab 并支持与其他方案自由切换', async () => {
    const loadRaceArtifact = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({
      raceArtifacts: {
        'race-1:planA': '# 方案 A 正文',
        'race-1:sourcePlan': '# 原方案正文',
      },
      loadRaceArtifact,
    });

    await act(async () => {
      root.render(
        <RaceArtifactSheet
          race={{
            id: 'race-1',
            prompt: 'p',
            stage: 'judging',
            hasFinalPlan: false,
            hasSourcePlan: true,
            finalPlanVersion: 0,
            roles: {
              racerA: { engine: 'codex', modelId: 'gpt-5' },
              racerB: { engine: 'kimi', modelId: 'k3' },
            },
            artifacts: { planA: true },
            sessions: {},
            repairRound: 0,
            awaitingDecision: true,
            awaitingFinalize: false,
            interrupted: false,
            createdAt: 1,
            updatedAt: 1,
          } as never}
          raceId="race-1"
          kind="planA"
          title="方案 A"
          onClose={vi.fn()}
        />,
      );
    });

    const sourceTab = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('原方案'),
    );
    expect(sourceTab).toBeTruthy();
    await act(async () => {
      sourceTab!.click();
    });
    expect(loadRaceArtifact).toHaveBeenCalledWith('race-1', 'sourcePlan');
    expect(container.textContent).toContain('原方案正文');
  });
});
