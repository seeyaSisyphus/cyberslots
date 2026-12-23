/**
 * @vitest-environment jsdom
 *
 * 桌面端动态工作流卡（WorkflowCard）接线回归锚点（契约 81 / 300）：
 *
 * 背景：`ToolCallItem` 的分派链曾在 b12af9d7 中被误删 `if (isWorkflowTool(msg)) return
 * <WorkflowCard …/>;`，导致 toolKind='workflow' 落到 ToolLine（一行通用明细，且不可展开），
 * `WorkflowCard` 与 `isWorkflowTool` 成为死代码。本用例钉住该接线不被再次删掉。
 *
 * 判别方式：WorkflowCard 是唯一渲染 phase 标题与 agent label 的分支；ToolLine 只渲染
 * 动词+对象的一行。故断言「phase 标题 + agent label 同时出现在 DOM」即可区分——
 * 若分派被删（落回 ToolLine），二者都不会出现，用例转红。
 *
 * 「能红」自检：注释掉 ToolCallItem 首行 `if (isWorkflowTool(msg)) return <WorkflowCard …/>;`
 * 后本用例必须失败（实测已确认）。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MessageItem from './MessageItem';
import type { UnifiedMessage, WorkflowPhaseView } from '../../../../src/shared/types';
import { clearWorkflowCardState } from '@shared/workflowCardState';
import MessageList from './MessageList';
import { useChatStore } from '../store/chatStore';

const PERSIST_SESSION = 's-wf-persist';
afterEach(() => clearWorkflowCardState());

beforeEach(() => {
  useChatStore.setState({ settings: { language: 'zh' } } as never);
  window.cyberslots = new Proxy(
    { turnUsageCosts: vi.fn(async () => []) },
    { get: (target, key) => key in target ? target[key as keyof typeof target] : () => Promise.resolve(undefined) },
  ) as unknown as typeof window.cyberslots;
});
describe('桌面端动态工作流卡接线', () => {
  it('toolKind=workflow 渲染 WorkflowCard（phase + agent 可见），不落到 ToolLine', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const wfMsg: UnifiedMessage = {
      id: 'm-wf-desktop',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-1',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'deep-research',
      status: 'in_progress',
      content: {
        workflow: {
          name: 'deep-research',
          status: 'in_progress',
          phases: [
            {
              title: 'Scope-阶段标记',
              agents: [
                {
                  id: 'a1',
                  label: 'agent-标签标记',
                  state: 'running',
                  model: 'MiniMax-M3',
                  tokens: 1200,
                },
              ],
            },
          ],
          agentsTotal: 1,
          agentsDone: 0,
          usage: { totalTokens: 1200, toolUses: 3, durationMs: 8000 },
        },
      },
      createdAt: Date.now(),
    };

    await act(async () => {
      root.render(<MessageItem msg={wfMsg} sessionId="test-session" />);
    });

    const text = host.textContent ?? '';
    // phase 标题与 agent label 只有 WorkflowCard 会渲染
    expect(text).toContain('Scope-阶段标记');
    expect(text).toContain('agent-标签标记');

    // 运行态**不挂**状态文字（用户 2026-10-05 裁定，双端同构）：星轨 + 卡框金描边 + 底缘
    // 扫描线已是三重运行态信号，再叠文字是同义表达且挤占标题。
    // 判据取「状态词一律不得出现」而非只查「运行中」—— 后者在词条删除后恒真（假绿）。
    for (const word of ['运行中', '已完成', '失败', '已取消']) {
      expect(text, `运行态不得出现任何状态文字「${word}」（星轨即信号）`).not.toContain(word);
    }
    expect(host.querySelector('.engine-orbit-ring'), '运行态必须挂星轨（文字已去，信号不可再少）').toBeTruthy();

    // 对齐契约（契约 11 / 305）：agent 行左侧竖导轨必须走 `ml-[6px] border-l-2 pl-3.5` 配方，
    // 使 2px 边框中心落在 x=7px —— 与上方 phase 箭头所在的 14px RowIconSlot 中心同轴贯通；
    // phase 头与 agent 行的首项图标一律走 14px 定宽定高居中插槽（RowIconSlot）。
    // 判据用「元素存在」而非像素测量（jsdom 无布局），钉住配方不被改回 ad-hoc 写法。
    const rail = host.querySelector('div.ml-\\[6px\\].border-l-2');
    expect(rail, 'agent 行竖导轨必须走 ml-[6px] border-l-2 配方（契约 11）').toBeTruthy();
    const slots = host.querySelectorAll('span.h-3\\.5.w-3\\.5');
    // phase 箭头 1 个 + agent 状态图标 1 个 = 2 个 RowIconSlot
    expect(slots.length, 'phase 箭头与 agent 图标均须走 14px RowIconSlot').toBe(2);

    // 内容区滚动条必须走 .scroll-quiet（契约 9）：默认全透明、交互才淡显，
    // 与同卡预览块/摘要块口径一致；落全局规则会变成常驻 12%~14% 墨色滑块。
    const wfScroller = [...host.querySelectorAll('div')].find((d) =>
      (d.className ?? '').toString().includes('max-h-[440px]'),
    );
    expect(wfScroller, 'Workflow 内容区滚动容器必须存在').toBeTruthy();
    expect(
      wfScroller?.className.toString(),
      'Workflow 内容区滚动容器必须挂载 .scroll-quiet（契约 9）',
    ).toContain('scroll-quiet');

    // 双端同构：agent 行容器不得带 hover:bg-* 背景色（点击时不残留背景色）
    const agentBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      (b.textContent ?? '').includes('agent-标签标记'),
    );
    expect(agentBtn, 'agent 行按钮必须存在').toBeTruthy();
    const rowContainer = agentBtn!.parentElement;
    expect(rowContainer, 'agent 行容器必须存在').toBeTruthy();
    expect(rowContainer!.className, '桌面端 agent 行容器不得带 hover:bg-* 背景色').not.toMatch(/(^|\s)hover:bg-/);

    root.unmount();
    host.remove();
  });

  it('★ 卡头计数口径：运行态出进度、终态出结局分解（失败成员不得混进分子）', async () => {
    // 修复前卡头恒为 `{已落地}/{总数}`，而「已落地」= done|failed|cancelled ⇒ run 结束时
    // 失败成员照样进分子，`41/41` 与右侧「已完成」并排读出来就是「41 个全成功」（用户
    // 2026-10-07 报障）。「能红」自检：把 MessageItem 的 `workflowSummaryRender` 调用换回
    // 裸 `${agentsDone}/${agentsTotal}`，本用例第二个渲染的断言必红。
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const mk = (status: 'in_progress' | 'completed'): UnifiedMessage => ({
      id: 'm-wf-count',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-count',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'audit',
      status,
      createdAt: 1,
      content: {
        workflow: {
          name: 'audit',
          status,
          phases: [
            {
              title: 'Per-version',
              agents: [
                { id: 'a1', label: 'A', state: 'done' },
                { id: 'a2', label: 'B', state: 'failed' },
              ],
            },
          ],
          agentsTotal: 2,
          // 引擎口径：failed 也算「已落地」⇒ 分子为 2（正是修复前显示 2/2 的来源）。
          agentsDone: 2,
        },
      },
    });

    await act(async () => {
      root.render(<MessageItem msg={mk('in_progress')} sessionId="s" />);
    });
    // 运行态：进度语义成立，分子就是已落地数（2/2），分母已含子代理总数故不得再重复拼「2 个子代理」。
    expect(host.textContent, '运行态必须显示进度 2/2').toContain('2/2');
    expect(host.textContent, '运行态分母已含总数，不得重复显示「N 个子代理」').not.toContain('个子代理');
    expect(host.textContent, '运行态不得出终态结局词').not.toContain('成功');

    await act(async () => {
      root.render(<MessageItem msg={mk('completed')} sessionId="s" />);
    });
    const done = host.textContent ?? '';
    // 终态：换语义为结局分解 —— 成功 1 · 失败 1，且**不得**再出现 2/2。
    expect(done, '终态必须出「成功 1」').toContain('成功 1');
    expect(done, '终态必须出「失败 1」（失败成员必须可见）').toContain('失败 1');
    expect(done, '终态不得再显示恒等的 2/2 分数').not.toContain('2/2');

    root.unmount();
    host.remove();
  });

  it('★ 阶段行与卡头同口径：终态阶段行也出结局分解（不留 N/N 旧式）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const msg: UnifiedMessage = {
      id: 'm-wf-phase-count',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-phase-count',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'audit',
      status: 'completed',
      createdAt: 1,
      content: {
        workflow: {
          name: 'audit',
          status: 'completed',
          phases: [
            {
              title: 'P1',
              agents: [
                { id: 'a1', label: 'A', state: 'done' },
                { id: 'a2', label: 'B', state: 'done' },
                { id: 'a3', label: 'C', state: 'failed' },
              ],
            },
          ],
          agentsTotal: 3,
          agentsDone: 3,
        },
      },
    };
    await act(async () => {
      root.render(<MessageItem msg={msg} sessionId="s" />);
    });
    const text = host.textContent ?? '';
    // 卡头与阶段行两处都必须是分解（「成功 2 · 失败 1」出现两次）。
    const occurrences = text.split('成功 2 · 失败 1').length - 1;
    expect(occurrences, '卡头与阶段行都必须出结局分解').toBe(2);
    expect(text, '终态不得残留恒等的 3/3 分数').not.toContain('3/3');

    root.unmount();
    host.remove();
  });

  it('agent 耗时走 fmtDurationShort（>=60s 转 Nm Ns，契约 241），不出现四位裸秒', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const msg: UnifiedMessage = {
      id: 'm-wf-dur',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-dur',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'wf',
      status: 'completed',
      createdAt: 1,
      content: {
        workflow: {
          name: 'wf',
          status: 'completed',
          phases: [
            {
              title: 'P',
              agents: [{ id: 'a1', label: 'A', state: 'done', durationMs: 95_000 }],
            },
          ],
          agentsTotal: 1,
          agentsDone: 1,
        },
      },
    };
    await act(async () => {
      root.render(<MessageItem msg={msg} sessionId="s" />);
    });
    const text = host.textContent ?? '';
    expect(text, '95s 必须呈现为 1m 35s（契约 241）').toContain('1m 35s');
    expect(text, '不得输出四位裸秒 95.0s').not.toContain('95.0s');
    // 终态无星轨，状态文字是唯一出口 —— 必须保留（防止「运行态去文字」被顺手删光）。
    expect(host.querySelector('.engine-orbit-ring'), '终态不得挂星轨').toBeNull();
    expect(text, '终态必须出「已完成」文字（星轨已消失）').toContain('已完成');
    root.unmount();
    host.remove();
  });

  it('运行中时间每秒走针（非帧驱动），终态冻结（契约 273 / 203）', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      const mk = (status: 'in_progress' | 'completed'): UnifiedMessage => ({
        id: 'm-wf-timer',
        turnId: 1,
        kind: 'tool_call',
        toolCallId: 'tu-wf-timer',
        toolKind: 'workflow',
        toolName: 'Workflow',
        title: 'wf',
        status,
        createdAt: 1_000_000, // run 起点（走针基准）
        content: {
          workflow: {
            name: 'wf',
            status,
            phases: [
              {
                title: 'P',
                agents: [{ id: 'a1', label: 'A', state: 'running', startedAt: 1_000_000, lastProgressAt: 1_000_000 }],
              },
            ],
            agentsTotal: 1,
            agentsDone: 0,
            // 引擎累计值刻意停在 5s —— 若走针失效，读数会永远停在 5s。
            usage: { totalTokens: 1, toolUses: 1, durationMs: 5000 },
          },
        },
      });

      await act(async () => {
        root.render(<MessageItem msg={mk('in_progress')} sessionId="s" />);
      });
      const readDur = (): string => {
        const m = (host.textContent ?? '').match(/\d+m \d+s|\d+(?:\.\d+)?s/);
        return m?.[0] ?? '';
      };
      const before = readDur();
      // 推进 30s 墙钟（触发 30 次 1s tick）
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      const after = readDur();
      // 走针生效：读数必须随墙钟前进（帧驱动实现下 before === after，用例转红）
      expect(after, `运行态时间必须走针（before=${before} after=${after}）`).not.toBe(before);

      // 终态必须停表 —— 主判据用**挂起定时器数**（契约 203：靠 DOM 文案断言会退化成恒真
      // 空断言；React 18 已移除「卸载后 setState」告警，但 interval 泄漏本身可数）。
      // 运行态挂着 1s 走针，终态 effect 早退 + 上一轮 cleanup 必须把它清掉。
      const activeTimers = vi.getTimerCount();
      expect(activeTimers, '运行态必须挂着 1s 走针定时器').toBeGreaterThan(0);
      await act(async () => {
        root.render(<MessageItem msg={mk('completed')} sessionId="s" />);
      });
      expect(
        vi.getTimerCount(),
        '终态必须清理走针定时器（否则会持续空转、假「仍在运行」）',
      ).toBeLessThan(activeTimers);
      // 终态用量行**仍渲染**（不受 active 门禁），冻结读数必须非空 —— 这条可证伪：
      // 若行被隐藏（或读数清空），断言立即转红；随后推进 30s 墙钟确认读数不再变化。
      const frozen = readDur();
      expect(frozen, '终态用量行仍须渲染冻结的最终耗时').toMatch(/^\d+m \d+s$|^\d+(?:\.\d+)?s$/);
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      expect(readDur(), '终态不得再出现走针时长').toBe(frozen);

      root.unmount();
      host.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('成员「复用结果」微标：词面避开用量口径的「缓存命中」，且桌面端挂 Tip 解释（契约 203）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const wfMsg: UnifiedMessage = {
      id: 'm-wf-cached',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-cached',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'reuse-run',
      status: 'in_progress',
      content: {
        workflow: {
          name: 'reuse-run',
          status: 'in_progress',
          phases: [
            {
              title: 'Sweep',
              agents: [
                { id: 'c1', label: 'sweep:electron-shell', state: 'done', cached: true },
                { id: 'c2', label: 'sweep:desktop-ui', state: 'done' },
              ],
            },
          ],
          agentsTotal: 2,
          agentsDone: 2,
        },
      },
      createdAt: Date.now(),
    };

    try {
      await act(async () => {
        root.render(<MessageItem msg={wfMsg} sessionId="test-session" />);
      });

      // ① 词面：必须出现新微标，且**整卡**不得再出现「缓存命中」——那是用量口径
      //    （provider prompt/KV 前缀缓存：请求真发了、只是便宜），与「本成员根本没执行」
      //    是两件事。断言取「整卡一律不得出现」而非只查该 span，避免别处回抄。
      expect(host.textContent, 'cached 成员必须出「复用结果」微标').toContain('复用结果');
      expect(host.textContent, '「缓存命中」属用量口径，workflow 卡内不得复用该词').not.toContain('缓存命中');
      // ② 精确落在 cached 那一行：非 cached 成员不得带该微标（判据不是「卡片里出现过」）。
      const rows = [...host.querySelectorAll('button')].filter((b) => (b.textContent ?? '').includes('sweep:'));
      const cachedRow = rows.find((b) => (b.textContent ?? '').includes('sweep:electron-shell'));
      const plainRow = rows.find((b) => (b.textContent ?? '').includes('sweep:desktop-ui'));
      expect(cachedRow?.textContent, 'cached 成员行必须带微标').toContain('复用结果');
      expect(plainRow?.textContent, '未命中成员行不得带微标').not.toContain('复用结果');

      // ③ Tip 接线：悬停**微标本身**（Tip 的 cloneElement 注入落在它这个 span 上，
       //    不是整行 button）后 portal 出解释文案。删掉 <Tip> 包裹即转红。
      const badge = [...cachedRow!.querySelectorAll('span')].find((s) => s.textContent === '复用结果');
      expect(badge, '微标必须是 Tip 的触发元素').toBeTruthy();
      await act(async () => {
        badge!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
        badge!.dispatchEvent(new Event('pointerenter', { bubbles: true }));
      });
      await act(async () => {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 450);
        await promise;
      });
      expect(document.body.textContent, '必须 portal 出「复用结果」的解释 Tip').toContain('直接复用已保存的结果');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('卡头升维（24px 星轨星芒圆片）+ 刚性列对齐 + 结构化展开卡片（契约 29 / 43）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const wfMsg: UnifiedMessage = {
      id: 'm-wf-redesign',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-redesign',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'deep-research',
      status: 'in_progress',
      content: {
        workflow: {
          name: 'deep-research',
          status: 'in_progress',
          phases: [
            {
              title: 'Phase-1',
              agents: [
                {
                  id: 'a1',
                  label: 'agent-1',
                  state: 'running',
                  model: 'MiniMax-M3',
                  tokens: 1500,
                  durationMs: 4000,
                  promptPreview: 'PROMPT_PREVIEW_TEXT',
                  resultPreview: 'RESULT_PREVIEW_TEXT',
                },
              ],
            },
          ],
          agentsTotal: 1,
          agentsDone: 0,
          usage: { totalTokens: 1500, toolUses: 2, durationMs: 4000 },
        },
      },
      createdAt: Date.now(),
    };

    await act(async () => {
      root.render(<MessageItem msg={wfMsg} sessionId="test-session" />);
    });

    // 1. 卡头复合圆片 + 运行态金色引力星轨与公转星芒（契约 29）
    const orbit = host.querySelector('.engine-orbit-ring');
    const sparkles = orbit?.querySelectorAll('.brand-sparkle');
    expect(sparkles?.length, '星轨内必须包含 3 颗错峰脉冲星芒').toBe(3);

    // 2. 刚性列宽槽位（模型 96px、tokens 46px、耗时 44px）
    expect(host.querySelector('.w-\\[96px\\]'), '模型位必须定宽 96px 锁定对齐').toBeTruthy();
    expect(host.querySelector('.w-\\[46px\\]'), 'Tokens 列必须定宽 46px 锁定右对齐').toBeTruthy();
    expect(host.querySelector('.w-\\[44px\\]'), '耗时列必须定宽 44px 锁定右对齐').toBeTruthy();
    // 3. 点击展开子代理预览（行容器是 button —— a11y：键盘可达，非 div onClick）
    const agentRow = [...host.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('agent-1'),
    );
    expect(agentRow, 'agent 行必须是 button（键盘可达）').toBeTruthy();
    await act(async () => {
      agentRow?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 4. 结构化展开卡片与查看过程按钮（契约 43 / 150）
    expect(host.textContent).toContain('PROMPT_PREVIEW_TEXT');
    expect(host.textContent).toContain('RESULT_PREVIEW_TEXT');

    // 5. 交互元素不嵌套：快捷按钮不得位于行 button 内部（HTML 规范 / a11y）
    const viewBtn = host.querySelector('button[aria-label]');
    expect(viewBtn, '快捷「查看执行过程」按钮必须带 aria-label').toBeTruthy();
    expect(
      viewBtn?.closest('button') === viewBtn,
      '快捷按钮不得嵌套在另一个 button 内',
    ).toBe(true);
    // 不可见时必须同时关掉命中（opacity-0 ≠ 不可点），否则行右缘透明热区会误开大窗
    expect(viewBtn?.className, '隐藏态快捷按钮必须 pointer-events-none').toContain('pointer-events-none');
    // 图标同构：执行过程入口统一使用 Maximize2 展开放大双向箭头图标（对齐正文 TaskCard 与移动端）
    expect(viewBtn?.querySelector('svg.lucide-maximize2'), '快捷查看过程必须使用 Maximize2 图标').toBeTruthy();
    expect(viewBtn?.querySelector('svg.lucide-file-search'), '不得使用 FileSearch 文件图标').toBeNull();

    const detailViewBtn = [...host.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('查看执行过程'),
    );
    expect(detailViewBtn, '结构化卡片底部必须有查看执行过程按钮').toBeTruthy();
    expect(detailViewBtn?.querySelector('svg.lucide-maximize2'), '详情内查看过程按钮必须使用 Maximize2 图标').toBeTruthy();
    expect(detailViewBtn?.querySelector('svg.lucide-file-search'), '详情内不得使用 FileSearch 文件图标').toBeNull();
    // 6. 卡头与 agent 行按钮**各自**带 aria-expanded（屏幕阅读器可感知开合态）。
    //    判据按行定位：只断言「存在某个 aria-expanded」会在摘掉其中一处时仍然全绿（假绿）。
    const headerBtn = [...host.querySelectorAll('button[aria-expanded]')].find((b) =>
      (b.textContent ?? '').includes('deep-research'),
    );
    expect(headerBtn, '卡头按钮必须暴露 aria-expanded').toBeTruthy();
    const agentRowBtn = [...host.querySelectorAll('button[aria-expanded]')].find((b) =>
      (b.textContent ?? '').includes('agent-1'),
    );
    expect(agentRowBtn, 'agent 行按钮必须暴露 aria-expanded').toBeTruthy();

    root.unmount();
    host.remove();
  });

  it('Phase 阶段分类点击可展开与折叠（双端同构，aria-expanded 对账）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const wfMsg: UnifiedMessage = {
      id: 'm-wf-phase-test',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-p',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'deep-research',
      status: 'in_progress',
      content: {
        workflow: {
          name: 'deep-research',
          status: 'in_progress',
          phases: [
            {
              title: 'Scope-阶段标记',
              agents: [
                {
                  id: 'a1',
                  label: 'agent-1',
                  state: 'running',
                  model: 'MiniMax-M3',
                  tokens: 1200,
                },
              ],
            },
          ],
        },
      },
    } as UnifiedMessage;

    await act(async () => {
      root.render(<MessageItem msg={wfMsg} sessionId="s1" />);
    });

    // 阶段分类按钮存在且默认展开
    const phaseBtn = [...host.querySelectorAll('button[aria-expanded]')].find((b) =>
      (b.textContent ?? '').includes('Scope-阶段标记'),
    );
    expect(phaseBtn, '必须存在阶段分类按钮').toBeTruthy();
    expect(phaseBtn?.getAttribute('aria-expanded'), '阶段初始应为展开态').toBe('true');
    expect(host.textContent).toContain('agent-1');

    // 第一次点击：折叠阶段
    await act(async () => {
      phaseBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(phaseBtn?.getAttribute('aria-expanded'), '点击后应切换为折叠态').toBe('false');

    // 第二次点击：重新展开阶段
    await act(async () => {
      phaseBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(phaseBtn?.getAttribute('aria-expanded'), '再次点击应恢复展开态').toBe('true');
    expect(host.textContent).toContain('agent-1');

    root.unmount();
    host.remove();
  });
  it('卡级折叠仍保留阶段摘要；阶段开合跨折叠与重挂载保持；新增 phase 默认展开', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const workflow = (status: 'in_progress' | 'completed', phases: Array<{ title: string; agents: Array<{ id: string; label: string; state: 'running' }> }>): UnifiedMessage => ({
      id: 'm-wf-persist',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-persist',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'persist-test',
      status,
      createdAt: Date.now(),
      content: {
        workflow: {
          name: 'persist-test',
          status,
          phases,
          agentsTotal: phases.reduce((n, phase) => n + phase.agents.length, 0),
          agentsDone: 0,
        },
      },
    });
    const user: UnifiedMessage = { id: 'u-persist', turnId: 1, kind: 'user', text: 'request', createdAt: Date.now() };
    const end: UnifiedMessage = { id: 'end-persist', turnId: 1, kind: 'turn_end', createdAt: Date.now(), durationMs: 5000, stopReason: 'completed' };
    const phases = [
      { title: 'Phase A', agents: [{ id: 'agent-a', label: 'LABEL-A', state: 'running' as const }] },
      { title: 'Phase B', agents: [{ id: 'agent-b', label: 'LABEL-B', state: 'running' as const }] },
    ];
    /** 折叠是过渡动画（Collapsible 卸载前保留子树 ~240ms）：等动画收口再断内容。 */
    const settleCollapse = async (): Promise<void> => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 320));
      });
    };
    const phaseButton = (title: string): HTMLButtonElement =>
      [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((button) => button.textContent?.includes(title))!;
    const cardHead = (): HTMLButtonElement =>
      [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((button) => button.textContent?.includes('persist-test'))!;

    await act(async () => root.render(<MessageList sessionId={PERSIST_SESSION} messages={[user, workflow('in_progress', phases)]} />));
    // 折叠阶段 A：其 step 行随之收起，阶段 B 的 step 行不受影响。
    await act(async () => phaseButton('Phase A').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(phaseButton('Phase A').getAttribute('aria-expanded')).toBe('false');
    await settleCollapse();
    expect(host.textContent).not.toContain('LABEL-A');
    expect(host.textContent).toContain('LABEL-B');

    // 卡级折叠：阶段摘要行仍在，step 行全部收起。
    await act(async () => cardHead().dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(host.textContent).toContain('Phase A');
    await settleCollapse();
    expect(host.textContent).toContain('Phase B');
    expect(host.textContent).not.toContain('LABEL-B');

    // 回合封闭 → 卡折进 Worked for → 展开后开合偏好原样恢复。
    await act(async () => root.render(<MessageList sessionId={PERSIST_SESSION} messages={[user, workflow('completed', phases), end]} />));
    expect(host.textContent).toContain('Worked for');
    await act(async () => {
      [...host.querySelectorAll('button')].find((button) => button.textContent?.includes('Worked'))?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(phaseButton('Phase A').getAttribute('aria-expanded')).toBe('false');
    await settleCollapse();
    expect(host.textContent).not.toContain('LABEL-A');
    // 卡级开合同样跨折叠恢复（重挂载后仍是折叠态）——重开卡才能看到其余 step 行。
    expect(host.textContent).not.toContain('LABEL-B');
    await act(async () => cardHead().dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await settleCollapse();
    expect(host.textContent).toContain('LABEL-B');

    // 动态新增 phase：新分组默认展开，既有折叠偏好不受影响。
    const updated = workflow('completed', [
      ...phases,
      { title: 'Phase C', agents: [{ id: 'agent-c', label: 'LABEL-C', state: 'running' as const }] },
    ]);
    await act(async () => root.render(<MessageList sessionId={PERSIST_SESSION} messages={[user, updated, end]} />));
    expect(host.textContent).toContain('LABEL-C');
    expect(phaseButton('Phase A').getAttribute('aria-expanded')).toBe('false');
    expect(host.textContent).not.toContain('LABEL-A');
    await act(async () => root.unmount());
    host.remove();
  });

  it('★ 卡折叠时点阶段：一次点击即开卡并展开该阶段（根除「要点两下」）', async () => {
    // 用户 2026-10-09 报障：「如果 workflow 卡处于折叠态，点击展开一个 step 要点两下，
    // 第一次是 workflow 卡变展开态，step 仍是折叠态，再点 step 才展开」。
    // 根因：旧实现卡折叠时点阶段只开卡、不碰该阶段自己的偏好，于是「此前收起过的阶段」
    // 第一击之后仍是收起的（`可见 = open && isPhaseOpen`）。「能红」自检：把阶段行的
    // onClick 换回 `open ? 翻转 : 开卡`，本用例第一条断言必红。
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const phases = [
      { title: 'Implement', agents: [{ id: 'a-impl', label: 'LABEL-IMPL', state: 'running' as const }] },
      { title: 'Review', agents: [{ id: 'a-rev', label: 'LABEL-REV', state: 'running' as const }] },
    ];
    const wf = (status: 'in_progress' | 'completed'): UnifiedMessage => ({
      id: 'm-wf-oneclick',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-oneclick',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'one-click',
      status,
      createdAt: Date.now(),
      content: {
        workflow: {
          name: 'one-click',
          status,
          phases,
          agentsTotal: 2,
          agentsDone: 0,
        },
      },
    });
    const phaseButton = (title: string): HTMLButtonElement =>
      [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((b) => b.textContent?.includes(title))!;
    const cardHead = (): HTMLButtonElement =>
      [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((b) => b.textContent?.includes('one-click'))!;
    const settleCollapse = async (): Promise<void> => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 320));
      });
    };

    try {
      await act(async () => root.render(<MessageItem msg={wf('in_progress')} sessionId="s-oneclick" />));

      // 复现报障的确切组合：先把 Implement 收起，再把整卡折叠。
      await act(async () => phaseButton('Implement').dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(phaseButton('Implement').getAttribute('aria-expanded')).toBe('false');
      await act(async () => cardHead().dispatchEvent(new MouseEvent('click', { bubbles: true })));
      await settleCollapse();
      // 卡折叠：阶段摘要行恒在（这正是「折叠态下还能点阶段」的前提）。
      expect(host.textContent, '卡折叠后阶段标题仍须可见').toContain('Implement');
      expect(host.textContent, '卡折叠后阶段标题仍须可见').toContain('Review');
      expect(host.textContent, '卡折叠后 step 行应收起').not.toContain('LABEL-IMPL');

      // 一击：必须同时开卡 + 展开 Implement。
      await act(async () => phaseButton('Implement').dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(phaseButton('Implement').getAttribute('aria-expanded'), '第一击后该阶段必须已展开').toBe('true');
      await settleCollapse();
      expect(host.textContent, '第一击后 step 行必须直接可见（无需第二击）').toContain('LABEL-IMPL');

      // 卡折叠态下的箭头必须反映「此刻是否看得见」：Review 自身偏好是展开，但卡刚被折叠过，
      // 故它此刻不可见 ⇒ 必须是折叠态（否则下一击会发生什么不可预判）。
      await act(async () => cardHead().dispatchEvent(new MouseEvent('click', { bubbles: true })));
      await settleCollapse();
      expect(phaseButton('Review').getAttribute('aria-expanded'), '卡折叠时不可见阶段一律报折叠').toBe('false');
      expect(phaseButton('Implement').getAttribute('aria-expanded'), '卡折叠时不可见阶段一律报折叠').toBe('false');

      // 卡折叠时点一个「本就展开」的阶段：只开卡，绝不反向收起它。
      await act(async () => phaseButton('Review').dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(phaseButton('Review').getAttribute('aria-expanded'), '折叠卡上点阶段方向恒为「展开」').toBe('true');
      await settleCollapse();
      expect(host.textContent).toContain('LABEL-REV');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('卡级折叠只收 step 列表：阶段摘要行仍在，底缘扫描线不得漏挂（契约 300）', async () => {
    // 卡级折叠不再卸载整块内容区，故「卡头下方有没有分行」不再等价于「open」——
    // 底缘扫描线门禁必须与「下方是否真有分行内容」同源，否则折叠且无用量时会漏挂一条
    // 本该有的金线（卡头与阶段行紧贴会被误读成单行紧凑态）。
    // 「能红」自检：把 hasBottomContent 换回 `open || 用量`，本用例必红。
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const msg: UnifiedMessage = {
      id: 'm-wf-sweep',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-sweep',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'sweep-test',
      status: 'in_progress',
      createdAt: Date.now(),
      content: {
        workflow: {
          name: 'sweep-test',
          status: 'in_progress',
          // 刻意不给 usage：唯一的分行来源就是阶段摘要行本身。
          phases: [{ title: 'Phase-X', agents: [{ id: 'a1', label: 'LABEL-X', state: 'running' }] }],
          agentsTotal: 1,
          agentsDone: 0,
        },
      },
    };
    try {
      await act(async () => root.render(<MessageItem msg={msg} sessionId="s-sweep" />));
      const cardHead = (): HTMLButtonElement =>
        [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((b) =>
          (b.textContent ?? '').includes('sweep-test'),
        )!;

      await act(async () => cardHead().dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(cardHead().getAttribute('aria-expanded'), '卡头应已折叠').toBe('false');
      expect(host.textContent, '折叠后阶段摘要行仍须在屏上').toContain('Phase-X');
      expect(
        host.querySelector('.card-sweep'),
        '折叠态下阶段摘要行仍分行 ⇒ 扫描线不得漏挂（契约 300）',
      ).toBeTruthy();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('★ 工作流说明按需揭示：不常驻卡面，点按 ⓘ 就地展开（用户 2026-10-09 裁定）', async () => {
    // 用户裁定：description 不适合常驻显示，改为「点击后弹窗或 tip 出现」的形式 ——
    // 双端同构走点按就地展开（与回合统计行 answerInfo 的触屏形态同型）。
    // 本用例钉住四件事：① 正文绝不常驻（渲染成副标题即转红）；② ⓘ 触发器在场（无用量卡
    // 也须渲染触发行）；③ 点按就地展开全文、aria-expanded 同步；④ 再点收起。
    // 「能红」自检：摘掉 ⓘ 按钮 → ②③ 必红；把 description 改回卡面平铺 → ① 必红。
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const msg: UnifiedMessage = {
      id: 'm-wf-desc',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-desc',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'desc-test',
      status: 'completed',
      createdAt: 1,
      content: {
        workflow: {
          name: 'desc-test',
          description: 'WF_DESC_TEXT 一句话说明',
          status: 'completed',
          // 刻意不给 usage：验证「只有说明」的卡也渲染触发行（行内只出右端 ⓘ）。
          phases: [],
          agentsTotal: 0,
          agentsDone: 0,
        },
      },
    };
    try {
      await act(async () => root.render(<MessageItem msg={msg} sessionId="s-desc" />));
      // ① 说明正文不得常驻卡面。
      expect(host.textContent, '说明正文不得常驻渲染').not.toContain('WF_DESC_TEXT');
      // ② 触发器在场。
      const trigger = host.querySelector<HTMLButtonElement>('[aria-label="工作流说明"]');
      expect(trigger, 'ⓘ 触发器必须存在（按需揭示的唯一入口）').toBeTruthy();
      expect(trigger!.getAttribute('aria-expanded'), '初始必须为收起态').toBe('false');
      // ③ 点按 → 就地展开全文。
      await act(async () => trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(host.textContent, '点按后必须就地出现说明全文').toContain('WF_DESC_TEXT');
      expect(trigger!.getAttribute('aria-expanded'), '展开后 aria 必须同步').toBe('true');
      // ④ 再点收起（一次点击一个意图，不残留）。
      await act(async () => trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(host.textContent, '再点必须收起').not.toContain('WF_DESC_TEXT');
      expect(trigger!.getAttribute('aria-expanded')).toBe('false');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('★ 点 ⓘ 展开说明：原地下推展开说明条，滚动位置保持原位不强行跳底', async () => {
    // 钉住：点击 ⓘ 图标时原地下推展开说明行，滚动位置保持原位，绝不强行将视口拖到底部。
    const host = document.createElement('div');
    host.setAttribute('data-chat-scroll', '');
    document.body.appendChild(host);
    const root = createRoot(host);
    let scrollTop = 800;
    Object.defineProperty(host, 'clientHeight', { configurable: true, value: 600 });
    Object.defineProperty(host, 'scrollHeight', {
      configurable: true,
      get: () => ((host.textContent ?? '').includes('WF_DESC_SCROLL') ? 1500 : 1400),
    });
    Object.defineProperty(host, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, host.scrollHeight - host.clientHeight));
      },
    });
    const msg: UnifiedMessage = {
      id: 'm-wf-desc-scroll',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-desc-scroll',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'desc-scroll-test',
      status: 'completed',
      createdAt: 1,
      content: {
        workflow: {
          name: 'desc-scroll-test',
          description: 'WF_DESC_SCROLL 说明',
          status: 'completed',
          phases: [],
          agentsTotal: 0,
          agentsDone: 0,
        },
      },
    };
    try {
      await act(async () => root.render(<MessageItem msg={msg} sessionId="s-desc-scroll" />));
      expect(scrollTop, '初始位置').toBe(800);
      const trigger = host.querySelector<HTMLButtonElement>('[aria-label="工作流说明"]');
      await act(async () => trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(host.textContent).toContain('WF_DESC_SCROLL');
      expect(scrollTop, '说明展开后必须原地下推，滚动位置保持原位不强行跳底').toBe(800);
      // 再次点击收起，滚动位置同样保持原位
      await act(async () => trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(scrollTop, '说明收起后滚动位置保持原位').toBe(800);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('★ 只有说明、零读数：不产出那条「只剩一个 ⓘ」的空统计行（用户 2026-10-12 报障）', async () => {
    // 报障原文：「workflow 第二行信息行为何是空的，只有后面一个信息图标」。成因：DSH 的 run
    // 用量只在 run-end 补读（`workflowViewAddUsage` 全零不产 `usage`），故**运行中**的卡
    // 「有说明、零读数」是常态 —— 此时三格指标全被各自 `> 0` 门禁挡住，而统计行仍因
    // `hasMetaRow = hasUsageStats || !!descText` 被渲染，行里只剩右端 ⓘ，读出来就是一条
    // 坏掉的空白条。
    // 修法：说明触发器上提卡头（与展开箭头同侧的动作位），统计行回归**纯读数行**
    // （`hasMetaRow = hasUsageStats`）⇒ 零读数时整行不渲染，一行空条都不留。
    // 「能红」自检：把 `hasMetaRow` 换回 `hasUsageStats || !!descText`，第一条断言必红。
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const msg: UnifiedMessage = {
      id: 'm-wf-bare',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-bare',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'bare-test',
      status: 'completed',
      createdAt: 1,
      content: {
        workflow: {
          name: 'bare-test',
          description: 'WF_DESC_TEXT 一句话说明',
          status: 'completed',
          // 刻意不给 usage：复现「只有说明、零读数」这一常态。
          // 保留一个成员：0 成员且无摘要的卡头现在按「无可收放内容」禁用（无 aria-expanded），
          // 本用例钉的是 ⓘ 与折叠开关的兄弟关系，需要一个可折叠的卡头。
          phases: [{ title: 'P1', agents: [{ id: 'a1', label: 'A', state: 'done' }] }],
          agentsTotal: 1,
          agentsDone: 1,
        },
      },
    };
    try {
      await act(async () => root.render(<MessageItem msg={msg} sessionId="s-bare" />));
      expect(
        host.querySelector('[data-meta-row]'),
        '零读数 ⇒ 统计行整行不渲染（不能再留一条只有 ⓘ 的空条）',
      ).toBeNull();
      // 触发器仍在 —— 但挂卡头（契约 387 的「唯一入口」不因移挂载位而丢）。
      const trigger = host.querySelector<HTMLButtonElement>('[aria-label="工作流说明"]');
      expect(trigger, '说明触发器必须仍在（揭示的唯一入口）').toBeTruthy();
      expect(trigger!.closest('[data-meta-row]'), '触发器不得再挂统计行').toBeNull();
      const header = host.querySelector<HTMLElement>('button[aria-expanded]');
      expect(header, '卡头折叠开关必须在场').toBeTruthy();
      expect(
        header!.contains(trigger),
        '触发器必须是卡头的**兄弟**节点（不是嵌在折叠开关里 —— 嵌套按钮非法）',
      ).toBe(false);
      expect(header!.parentElement?.contains(trigger), '触发器与折叠开关同属卡头行容器').toBe(true);
      expect(
        host.querySelectorAll('[aria-label="工作流说明"]'),
        '触发器只许有一个（不得卡头 + 统计行各挂一份）',
      ).toHaveLength(1);
      // 卡头里是两个**兄弟**按钮：点 ⓘ 只该揭示说明，绝不顺带折叠/展开卡片。
      expect(header!.getAttribute('aria-expanded'), '初始：卡片展开').toBe('true');
      await act(async () => trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      expect(host.textContent, '点 ⓘ 必须就地揭示说明').toContain('WF_DESC_TEXT');
      expect(header!.getAttribute('aria-expanded'), '点 ⓘ 不得改卡片开合（非嵌套按钮）').toBe('true');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('★ 有读数时统计行单底色平铺（仅首个可见块挂头身细线），读数在左、触发器不在其中', async () => {
    // 与上一条对偶：读数行只在**有读数**时出现，且紧跟卡头下方与卡面共用同一底色
    // （去掉 bg-bg-canvas 暗底夹层与下方重复 border-t / bg-bg-panel 叠色）。
    // 「能红」自检：把 `hasMetaRow` 改恒 `false` 或恢复暗底夹层必红。
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const msg: UnifiedMessage = {
      id: 'm-wf-stats',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-stats',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'stats-test',
      status: 'completed',
      createdAt: 1,
      content: {
        workflow: {
          name: 'stats-test',
          description: 'WF_DESC_TEXT 一句话说明',
          status: 'completed',
          phases: [],
          agentsTotal: 0,
          agentsDone: 0,
          usage: { totalTokens: 1234, toolUses: 0, durationMs: 0 },
        },
      },
    };
    try {
      await act(async () => root.render(<MessageItem msg={msg} sessionId="s-stats" />));
      const row = host.querySelector<HTMLElement>('[data-meta-row]');
      expect(row, '有读数 ⇒ 统计行必须在场').toBeTruthy();
      expect(row!.className, '终态卡头下方首个可见块必须保留头身细线').toContain('border-t');
      expect(row!.className, '全卡单一底色：统计行不得再挂 bg-bg-canvas 暗底夹层').not.toContain('bg-bg-canvas');
      expect(row!.className, '统计行必须保留换行能力（窄屏读数折行）').toContain('flex-wrap');
      expect(row!.textContent, '读数必须在行内渲染').toContain('1.2k');
      const body = row!.nextElementSibling as HTMLElement | null;
      expect(body, '内容区紧随统计行').toBeTruthy();
      expect(body!.className, '内容区不得再叠第二条 border-t').not.toContain('border-t');
      expect(body!.className, '内容区不得再重复叠 bg-bg-panel').not.toContain('bg-bg-panel');
      expect(
        host.querySelector('[aria-label="工作流说明"]')?.closest('[data-meta-row]'),
        '说明触发器已上提卡头，不得再混进读数行',
      ).toBeNull();

      // 运行态（showSweep === true）：紧邻 .card-sweep 的统计行与下方内容区均不得挂 border-t 叠线（公理 D4）
      const runningMsg: UnifiedMessage = {
        ...msg,
        id: 'm-wf-stats-running',
        status: 'in_progress',
        content: {
          workflow: {
            ...msg.content!.workflow!,
            status: 'in_progress',
            phases: [{ title: 'P1', agents: [{ id: 'a1', label: 'A1', state: 'running', toolCalls: 0 }] }],
            agentsTotal: 1,
          },
        },
      };
      await act(async () => root.render(<MessageItem msg={runningMsg} sessionId="s-stats-run" />));
      const sweep = host.querySelector<HTMLElement>('.card-sweep');
      expect(sweep).toBeTruthy();
      const runningNext = sweep!.nextElementSibling as HTMLElement | null;
      expect(runningNext?.hasAttribute('data-meta-row')).toBe(true);
      expect(runningNext!.className).not.toContain('border-t');
      expect(runningNext!.nextElementSibling?.className).not.toContain('border-t');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('无 description 的卡不渲染 ⓘ 触发器（不空占位）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const msg: UnifiedMessage = {
      id: 'm-wf-nodec',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-nodec',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'nodec-test',
      status: 'completed',
      createdAt: 1,
      content: {
        workflow: {
          name: 'nodec-test',
          status: 'completed',
          phases: [],
          agentsTotal: 0,
          agentsDone: 0,
        },
      },
    };
    try {
      await act(async () => root.render(<MessageItem msg={msg} sessionId="s-nodec" />));
      expect(host.querySelector('[aria-label="工作流说明"]'), '无说明不得渲染触发器').toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('★ 纯空白 description 按缺席处理；非空白串判空与显示共用 trim（首尾空白不进揭示条）', async () => {
    // 两个易错点合钉：① 只判 `!== ''` 不 trim ⇒ `' \n '` 会被当成有效说明、渲染一个点开
    // 却空白的揭示条（假入口）；② 判空用 trim 但**显示取原串** ⇒ `'  hello\n'` 会把首尾
    // 空白/空行带进 `whitespace-pre-wrap` 揭示条（审核逮出）。修法：判空与显示共用一份
    // trim 结果。「能红」自检：把 `descText` 改回 `wf?.description && wf.description.trim()
    // ? wf.description : undefined`，本用例第二条断言必红。
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const mk = (id: string, description: string): UnifiedMessage => ({
      id,
      turnId: 1,
      kind: 'tool_call',
      toolCallId: `tu-${id}`,
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'trim-test',
      status: 'completed',
      createdAt: 1,
      content: {
        workflow: {
          name: 'trim-test',
          description,
          status: 'completed',
          // 保留一个成员：0 成员卡头现在禁用（无折叠箭头），而本用例要钉 ⓘ 位于箭头左侧。
          phases: [{ title: 'P1', agents: [{ id: 'a1', label: 'A', state: 'done' }] }],
          agentsTotal: 1,
          agentsDone: 1,
        },
      },
    });
    try {
      // ① 纯空白（含换行）＝ 缺席：不渲染触发器。
      await act(async () => root.render(<MessageItem msg={mk('m-wf-ws', ' \n\t ')} sessionId="s-ws" />));
      expect(host.querySelector('[aria-label="工作流说明"]'), '纯空白串不得渲染触发器').toBeNull();

      // ② 首尾空白被 trim 掉，揭示条只出正文。
      await act(async () => root.render(<MessageItem msg={mk('m-wf-trim', '  WF_TRIM_TEXT  ')} sessionId="s-trim" />));
      const trigger = host.querySelector<HTMLButtonElement>('[aria-label="工作流说明"]');
      expect(trigger, '非空白串必须渲染触发器').toBeTruthy();
      await act(async () => trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      const strip = host.querySelector('[id^="wf-desc-"]');
      expect(strip, '揭示条必须带 id（供 aria-controls 定位）').toBeTruthy();
      expect(strip!.textContent, '揭示条正文必须已 trim（首尾空白均不得残留）').toBe('WF_TRIM_TEXT');
      expect(trigger!.getAttribute('aria-controls'), '触发器必须 aria-controls 指向揭示条').toBe(strip!.id);
      // ③ info 按钮必须位于折叠箭头左侧（折叠箭头为最右端锚点，用户裁决：info 按钮不得位于折叠箭头右侧）
      const chevronHandle = host.querySelector('svg.lucide-chevron-right, svg.lucide-chevron-down');
      expect(chevronHandle, '折叠箭头必须在场').toBeTruthy();
      expect(
        trigger!.compareDocumentPosition(chevronHandle!) & Node.DOCUMENT_POSITION_FOLLOWING,
        'info 按钮必须位于折叠箭头左侧（DOM 顺序在折叠箭头之前）',
      ).toBeTruthy();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('★ 桌面端工作流阶段行：折叠态下在途 Step 显著标识（金边高亮 + BrandSpinner）且空/完成态区分明确', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const multiPhaseMsg: UnifiedMessage = {
      id: 'm-wf-desktop-multiphase',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-desktop-multiphase',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'omp-research',
      status: 'in_progress',
      createdAt: 1,
      content: {
        workflow: {
          name: 'omp-research',
          status: 'in_progress',
          phases: [
            {
              title: 'Recon',
              agents: [
                { id: 'p1-1', label: 'recon-agent', state: 'done' },
              ],
            },
            {
              title: 'Feature scan',
              agents: [
                { id: 'p2-1', label: 'scan-agent-1', state: 'done' },
                { id: 'p2-2', label: 'scan-agent-2', state: 'running' },
              ],
            },
            {
              title: 'Synthesis',
              agents: [],
            },
          ],
          agentsTotal: 3,
          agentsDone: 2,
        },
      },
    };

    try {
      await act(async () => {
        root.render(<MessageItem msg={multiPhaseMsg} sessionId="s-desktop-multiphase" />);
      });

      const phaseButtons = host.querySelectorAll<HTMLButtonElement>('button.group\\/phase');
      expect(phaseButtons.length, '应渲染 3 个阶段行按钮').toBe(3);

      // 1. 各阶段标题清晰呈现，去冗余「步骤 N」文字标签
      expect(phaseButtons[0]!.textContent).toContain('Recon');
      expect(phaseButtons[1]!.textContent).toContain('Feature scan');
      expect(phaseButtons[2]!.textContent).toContain('Synthesis');
      expect(host.textContent).not.toContain('步骤 1');

      // 2. 步骤 2 正在运行：左侧 14px 插槽内呈现 BrandSpinner（与 subagent 同列同侧！），折叠箭头置于右端
      const runningBtn = phaseButtons[1]!;
      expect(runningBtn.className, '在途步骤行不得带有整行大金框 border-accent').not.toContain('border-accent');
      expect(runningBtn.className, '在途步骤行不得带有整行大底色 bg-accent').not.toContain('bg-accent');
      const runningSpinner = runningBtn.firstElementChild?.querySelector('.brand-sparkle');
      expect(runningSpinner, '在途步骤行左侧首项插槽内必须呈现 BrandSpinner 指示器').toBeTruthy();

      // 3. 步骤 1 已完成：左侧 14px 插槽内带有 CircleCheck 图标且无 BrandSpinner
      const doneBtn = phaseButtons[0]!;
      expect(doneBtn.className, '已完成步骤行不得带有金边高亮').not.toContain('border-accent');
      expect(doneBtn.querySelector('.brand-sparkle'), '已完成步骤行不得带有 BrandSpinner').toBeNull();
      const doneCheck = doneBtn.firstElementChild?.querySelector('svg.text-ok\\/80');
      expect(doneCheck, '已完成步骤行左侧必须带有完成勾选图标 CircleCheck').toBeTruthy();
      // 4. 步骤 3 为空阶段（0/0）：文字弱化呈现淡色
      const emptyBtn = phaseButtons[2]!;
      expect(emptyBtn.textContent).toContain('0/0');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('★ 桌面端工作流阶段行：已取消阶段左侧不得出现绿色 CircleCheck，胶囊如实显示「已取消 N」', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const wfMsg: UnifiedMessage = {
      id: 'm-wf-desktop-cancel-phase',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-desktop-cancel-phase',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'cancel-test',
      status: 'canceled',
      createdAt: 1,
      content: {
        workflow: {
          name: 'cancel-test',
          status: 'canceled',
          phases: [
            {
              title: 'W2b Critique',
              agents: [
                { id: 'c1', label: 'critic-1', state: 'done' },
                { id: 'c2', label: 'critic-2', state: 'done' },
              ],
            },
            {
              title: 'W3 Synthesize',
              agents: [{ id: 's1', label: 'synth-1', state: 'cancelled' }],
            },
          ],
          agentsTotal: 3,
          agentsDone: 2,
        },
      },
    };

    try {
      await act(async () => {
        root.render(<MessageItem msg={wfMsg} sessionId="s" />);
      });

      const phaseButtons = host.querySelectorAll<HTMLButtonElement>('button.group\\/phase');
      expect(phaseButtons.length).toBe(2);

      // 阶段 1 全完成：左侧必须带有绿色 CircleCheck
      const doneBtn = phaseButtons[0]!;
      expect(doneBtn.textContent).toContain('W2b Critique');
      expect(doneBtn.textContent).toContain('成功 2');
      expect(doneBtn.firstElementChild?.querySelector('svg.text-ok\\/80'), '全成功阶段必须有绿色 CircleCheck').toBeTruthy();

      // 阶段 2 已取消：左侧绝不得带有绿色 CircleCheck，右侧胶囊显示「已取消 1」
      const cancelBtn = phaseButtons[1]!;
      expect(cancelBtn.textContent).toContain('W3 Synthesize');
      expect(cancelBtn.textContent).toContain('已取消 1');
      expect(cancelBtn.firstElementChild?.querySelector('svg.text-ok\\/80'), '已取消阶段绝不得出现绿色 CircleCheck 对号').toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('★ 桌面端展开态下 Step 行左缘与导轨列齐平（去嵌套框与多余缩进）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const wfMsg: UnifiedMessage = {
      id: 'm-wf-desktop-expand',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-desktop-expand',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'expand-test',
      status: 'in_progress',
      createdAt: 1,
      content: {
        workflow: {
          name: 'expand-test',
          status: 'in_progress',
          phases: [
            {
              title: 'Phase-1',
              agents: [
                { id: 'a1', label: 'Agent-1', state: 'done' },
              ],
            },
          ],
          agentsTotal: 1,
          agentsDone: 1,
        },
      },
    };

    try {
      await act(async () => {
        root.render(<MessageItem msg={wfMsg} sessionId="s-desktop-expand" />);
      });

      const phaseBtn = host.querySelector<HTMLButtonElement>('button.group\\/phase');
      expect(phaseBtn, 'Step 行必须存在').toBeTruthy();
      expect(phaseBtn!.className, 'Step 行不得声明 border 嵌套外框').not.toContain('border');
      expect(phaseBtn!.className, 'Step 行不得声明 rounded-lg 容器').not.toContain('rounded-lg');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

/**
 * 失败卡的 DOM 锚点：原因可达、空态按生命周期分流、卡头意图与复制。
 *
 * 每条用例都写了「能红点」：把对应实现还原成修复前形态（或改回本地判据）时，
 * 具体哪条断言会失败。只读渲染、不写全局状态；`clearWorkflowCardState` 由文件顶部的
 * afterEach 统一清账。
 */
describe('桌面端动态工作流失败卡', () => {
  interface WfFixture {
    id?: string;
    status: 'in_progress' | 'pending' | 'proposed' | 'completed' | 'failed' | 'canceled';
    error?: string;
    summary?: string;
    phases?: WorkflowPhaseView[];
    agentsTotal?: number;
    agentsDone?: number;
    usage?: { totalTokens: number; toolUses: number; durationMs: number };
  }

  function makeWorkflowMsg(f: WfFixture): Extract<UnifiedMessage, { kind: 'tool_call' }> {
    return {
      id: f.id ?? 'm-wf-failure',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: `tu-${f.id ?? 'wf-failure'}`,
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'deep-research',
      status: f.status,
      createdAt: 1,
      content: {
        workflow: {
          name: 'deep-research',
          status: f.status,
          phases: f.phases ?? [],
          agentsTotal: f.agentsTotal ?? 0,
          agentsDone: f.agentsDone ?? 0,
          ...(f.error !== undefined ? { error: f.error } : {}),
          ...(f.summary !== undefined ? { summary: f.summary } : {}),
          ...(f.usage !== undefined ? { usage: f.usage } : {}),
        },
      },
    };
  }

  async function renderCard(msg: UnifiedMessage, sessionId = 's-wf-failure'): Promise<{
    host: HTMLDivElement;
    root: ReturnType<typeof createRoot>;
    cleanup: () => Promise<void>;
  }> {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<MessageItem msg={msg} sessionId={sessionId} />);
    });
    return {
      host,
      root,
      cleanup: async () => {
        await act(async () => root.unmount());
        host.remove();
      },
    };
  }

  it('★ 0 成员失败卡：显示清洗后的失败原因，且不再出现「等待子代理…」', async () => {
    // 能红点：还原 `!hasPhases` 空态判据 + 不渲染失败原因块时，
    // 「失败原因」「派发被拒绝」「工作流未启动…」多条同时失败（预建空阶段让 hasPhases 为真）。
    const { host, cleanup } = await renderCard(makeWorkflowMsg({
      status: 'failed',
      error: '<tool_use_error>派发被拒绝\n第二行</tool_use_error>',
      // Claude 会预建 `agents: []` 的空阶段：阶段数 > 0 但成员数为 0。
      phases: [{ title: 'Phase 1', agents: [] }],
      agentsTotal: 0,
    }));

    try {
      const card = host.querySelector('[data-workflow-card]');
      expect(card, '工作流卡根必须可 scoped 定位').toBeTruthy();
      const header = host.querySelector('[data-workflow-header]');
      expect(header, '卡头必须存在').toBeTruthy();
      // 能红点：卡头阶段数仍取 `phases.length` 时，预建空阶段会让卡头出现「1 个阶段」，
      // 而内容区按 `memberCount > 0` 一个阶段行都不渲染 —— 卡头与内容区互相打脸。
      expect(
        header!.textContent,
        '0 成员时卡头不得出现「N 个阶段」（预建空阶段不渲染）',
      ).not.toContain('个阶段');
      const failure = host.querySelector<HTMLElement>('[data-workflow-failure]');
      expect(failure, '失败卡必须渲染失败原因块').toBeTruthy();
      expect(failure!.className, '无 metaRow/descRow 时 failure 作为首个可见块挂头身细线').toContain('border-t');
      expect(failure!.className, '失败原因块不得再挂 bg-bg-canvas 暗底夹层').not.toContain('bg-bg-canvas');
      expect(failure!.className, '外层无四边红框（契约 81）').not.toContain('border-err');
      expect(failure!.nextElementSibling?.className, '内容区紧随 failure，不得再叠 border-t').not.toContain('border-t');
      expect(failure!.querySelector('.border-l-2')?.className, '有真实错误正文时使用纯左细红线').toContain('border-err/50');
      expect(failure!.outerHTML, '纯左细红线不加淡红底衬').not.toContain('bg-err/');
      expect(
        [...card!.children].filter((el) => el.className.split(/\s+/).includes('border-t')),
        '终态卡片直属区块严格只有 1 条头身 border-t',
      ).toHaveLength(1);
      expect(failure!.textContent, '原因块要有小标题').toContain('失败原因');
      expect(failure!.textContent, '原因正文必须来自 error').toContain('派发被拒绝');
      expect(failure!.textContent, '清洗必须保留换行').toContain('第二行');
      expect(failure!.textContent, 'tool_use_error 标签不得漏到用户面前').not.toContain('tool_use_error');
      expect(failure!.textContent, '原因块中不得出现引擎内部兜底串').not.toContain('workflow failed');

      const text = card!.textContent ?? '';
      expect(text, '失败终态空态句必须陈述「未启动任何子代理」').toContain('工作流未启动任何子代理');
      expect(text, '空态句不得再指路「上方」：缺原因时与「引擎未提供失败原因」自相矛盾').not.toContain('上方');
      expect(text, '空态句不得再说「下方」').not.toContain('下方');
      expect(text, '失败终态不得再显示「等待子代理…」').not.toContain('等待子代理');
      expect(text, '0 成员时预建空阶段不得单独渲染').not.toContain('Phase 1');
    } finally {
      await cleanup();
    }
  });

  it('★ 有成员失败卡：原因块在阶段列表之前且不在内容滚动容器内', async () => {
    // 能红点：把原因块塞进 `{open && …}` 或内容滚动区（`max-h-[440px]`）时，
    // `closest` 与文档顺序断言会失败。
    const { host, cleanup } = await renderCard(makeWorkflowMsg({
      status: 'failed',
      error: '子代理 B 在 write 阶段失败：磁盘配额不足',
      phases: [{
        title: 'Scope 阶段标记',
        agents: [
          { id: 'a1', label: 'agent-A', state: 'done' },
          { id: 'a2', label: 'agent-B', state: 'failed' },
        ],
      }],
      agentsTotal: 2,
      agentsDone: 1,
    }));

    try {
      const failure = host.querySelector('[data-workflow-failure]');
      expect(failure, '有成员失败卡同样必须显示原因').toBeTruthy();
      expect(failure!.textContent).toContain('子代理 B 在 write 阶段失败');
      expect(failure!.textContent).not.toContain('引擎未提供失败原因');

      const phaseBtn = host.querySelector('button.group\\/phase');
      expect(phaseBtn, '阶段行必须存在').toBeTruthy();
      expect(
        failure!.compareDocumentPosition(phaseBtn!) & Node.DOCUMENT_POSITION_FOLLOWING,
        '原因块必须在阶段列表之前',
      ).toBeTruthy();
      expect(
        failure!.closest('.max-h-\\[440px\\]'),
        '原因块不得放进内容滚动容器（折叠/滚动都不得把它裁掉）',
      ).toBeNull();

      const header = host.querySelector<HTMLButtonElement>('[data-workflow-header]');
      await act(async () => {
        header?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(host.querySelector('[data-workflow-failure]'), '折叠卡头只收 step 列表，原因块不消失').not.toBeNull();
    } finally {
      await cleanup();
    }
  });

  it('★ 缺原因：单行安静兜底无冗余标题与按钮，读数行在失败提示之前，卡头禁用', async () => {
    // 能红点：`headerIntent` 仍为 'reason'（或按 hasPhases 判）时，卡头可点、箭头在、
    // 空 text 仍渲染复制/展开按钮；不接共享兜底键时也不会有「引擎未提供失败原因」。
    const { host, cleanup } = await renderCard(makeWorkflowMsg({
      status: 'failed',
      phases: [{ title: 'Phase 1', agents: [] }],
      agentsTotal: 0,
      usage: { totalTokens: 0, toolUses: 0, durationMs: 700 },
    }));

    try {
      const metaRow = host.querySelector('[data-meta-row]');
      const failure = host.querySelector<HTMLElement>('[data-workflow-failure]');
      expect(metaRow, '有耗时读数时仍保留单行统计行').toBeTruthy();
      expect(metaRow!.textContent).toContain('0.7s');
      expect(metaRow!.className).toContain('border-t');
      expect(metaRow!.className).not.toContain('bg-bg-canvas');
      expect(failure).toBeTruthy();
      expect(failure!.className, '失败提示不得再挂 bg-bg-canvas 暗底夹层').not.toContain('bg-bg-canvas');
      expect(failure!.outerHTML, '无红底衬').not.toContain('bg-err/');
      expect(failure!.querySelector('.border-l-2'), '无错误正文不画左细红线').toBeNull();
      expect(
        metaRow!.compareDocumentPosition(failure!) & Node.DOCUMENT_POSITION_FOLLOWING,
        '读数行必须排在失败提示之前，不夹在失败原因与空态之间',
      ).toBeTruthy();
      expect(failure!.className, '读数行已在上方，失败提示不再叠 border-t').not.toContain('border-t');
      expect(failure!.nextElementSibling?.className, '内容区不再叠 border-t').not.toContain('border-t');
      expect(failure!.textContent).toContain('引擎未提供失败原因');
      expect(failure!.querySelector('.uppercase'), '无错误原文时不渲染冗余大写标题栏').toBeNull();
      expect(failure!.querySelector('button'), '没有可复制/可展开的内容时不得渲染按钮').toBeNull();

      const header = host.querySelector<HTMLButtonElement>('[data-workflow-header]');
      expect(header, '卡头必须存在').toBeTruthy();
      expect(header!.disabled, '没有可兑现意图时卡头必须禁用（消灭死操作）').toBe(true);
      expect(header!.hasAttribute('aria-expanded'), '禁用卡头不挂 aria-expanded').toBe(false);
      expect(host.querySelector('[data-workflow-header-arrow]'), '禁用卡头不渲染行尾箭头').toBeNull();
    } finally {
      await cleanup();
    }
  });

  it('★ 缺原因且无读数：failure 作为首个可见块挂唯一 border-t，内容区不叠线', async () => {
    const { host, cleanup } = await renderCard(makeWorkflowMsg({
      id: 'm-wf-missing-bare',
      status: 'failed',
      phases: [{ title: 'Phase 1', agents: [] }],
      agentsTotal: 0,
    }));

    try {
      const card = host.querySelector<HTMLElement>('[data-workflow-card]')!;
      expect(host.querySelector('[data-meta-row]')).toBeNull();
      const failure = host.querySelector<HTMLElement>('[data-workflow-failure]');
      expect(failure).toBeTruthy();
      expect(failure!.className, '首个可见块挂头身细线').toContain('border-t');
      expect(failure!.className).not.toContain('bg-bg-canvas');
      expect(failure!.outerHTML).not.toContain('bg-err/');
      expect(failure!.nextElementSibling?.className, '内容区不得再叠 border-t').not.toContain('border-t');
      expect(
        [...card.children].filter((el) => el.className.split(/\s+/).includes('border-t')),
      ).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });

  it('★ 单底色边界矩阵：三读数同排、仅说明展开（终态/运行态）、说明+失败共存', async () => {
    // 1. 完整三读数同排留在 [data-meta-row]
    const allStats = await renderCard(makeWorkflowMsg({
      id: 'm-wf-all-stats',
      status: 'completed',
      usage: { totalTokens: 2_270_000, toolUses: 42, durationMs: 1_190_000 },
    }));
    try {
      const row = allStats.host.querySelector<HTMLElement>('[data-meta-row]');
      expect(row).toBeTruthy();
      expect(row!.textContent).toContain('2.27M');
      expect(row!.textContent).toContain('42');
      expect(row!.textContent).toContain('19m 50s');
      expect(row!.className).not.toContain('bg-bg-canvas');
    } finally {
      await allStats.cleanup();
    }

    // 2. 无 metaRow 仅说明展开：终态只有 descRow 挂 border-t；运行态 showSweep 下全卡 0 条 border-t
    const descMsg = (id: string, status: WfFixture['status']): UnifiedMessage => {
      const base = makeWorkflowMsg({ id, status, error: status === 'failed' ? '出错了' : undefined });
      return {
        ...base,
        content: {
          workflow: {
            ...base.content!.workflow!,
            description: 'DESC_ONLY',
            ...(status === 'in_progress'
              ? { phases: [{ title: 'P1', agents: [{ id: 'a1', label: 'A1', state: 'running', toolCalls: 0 }] }], agentsTotal: 1 }
              : {}),
          },
        },
      };
    };
    const descFailed = await renderCard(descMsg('m-wf-desc-failed', 'failed'));
    try {
      const trigger = descFailed.host.querySelector<HTMLButtonElement>('[aria-label="工作流说明"]')!;
      await act(async () => trigger.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      const card = descFailed.host.querySelector<HTMLElement>('[data-workflow-card]')!;
      const desc = descFailed.host.querySelector<HTMLElement>('#wf-desc-m-wf-desc-failed')!;
      const failure = descFailed.host.querySelector<HTMLElement>('[data-workflow-failure]')!;
      expect(desc.className).toContain('border-t');
      expect(desc.className).not.toContain('bg-bg-canvas');
      expect(desc.compareDocumentPosition(failure) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(failure.className).not.toContain('border-t');
      expect(failure.nextElementSibling?.className).not.toContain('border-t');
      expect([...card.children].filter((el) => el.className.split(/\s+/).includes('border-t'))).toHaveLength(1);
    } finally {
      await descFailed.cleanup();
    }

    const descRunning = await renderCard(descMsg('m-wf-desc-run', 'in_progress'));
    try {
      const trigger = descRunning.host.querySelector<HTMLButtonElement>('[aria-label="工作流说明"]')!;
      await act(async () => trigger.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      const card = descRunning.host.querySelector<HTMLElement>('[data-workflow-card]')!;
      expect(card.querySelector('.card-sweep')).toBeTruthy();
      expect([...card.children].filter((el) => el.className.split(/\s+/).includes('border-t'))).toHaveLength(0);
    } finally {
      await descRunning.cleanup();
    }
  });

  it('★ 复制原因：按钮 aria-label 正确，写入的是清洗后的完整全文', async () => {
    // 能红点：复制预览（两行）/原始串（含标签）时 writeText 入参断言失败；
    // 未接 `useCopyFeedback` 时不会出现 lucide-check 反馈图标。
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const { host, cleanup } = await renderCard(makeWorkflowMsg({
      status: 'failed',
      error: '<tool_use_error>派发被拒绝\n第二行</tool_use_error>',
      phases: [{ title: 'Phase 1', agents: [] }],
      agentsTotal: 0,
    }));

    try {
      const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="复制原因"]');
      expect(copyBtn, '复制按钮必须存在且 aria-label 正确').toBeTruthy();

      await act(async () => {
        copyBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0]?.[0], '复制的是完整清洗文本（不含标签、保留换行）')
        .toBe('派发被拒绝\n第二行');
      expect(
        host.querySelector('button[aria-label="复制原因"] svg.lucide-check'),
        '复制成功后按钮应变对勾',
      ).toBeTruthy();
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
      await cleanup();
    }
  });

  it('★ 运行态 0 成员（预建空阶段）：不渲染空阶段，卡头无死操作，扫描线只因空态行在场', async () => {
    // 「能红」点：阶段门禁回退成 `phases.length` → 预建空阶段会渲染出「Phase 1」；
    // 卡头意图恒 'card' → 0 成员卡仍可点，而 `open` 只控制一个空的 step 列表（点了没变化）。
    const { host, cleanup } = await renderCard(makeWorkflowMsg({
      status: 'in_progress',
      phases: [{ title: 'Phase 1', agents: [] }],
      agentsTotal: 0,
    }));

    try {
      expect(host.textContent, '运行态零成员显示等待态').toContain('等待子代理');
      expect(host.textContent, '0 成员不渲染预建空阶段头').not.toContain('Phase 1');
      const header = host.querySelector<HTMLButtonElement>('[data-workflow-header]');
      expect(header!.disabled, '0 成员且无摘要：卡头无可兑现内容 → 禁用').toBe(true);
      expect(host.querySelector('[data-workflow-header-arrow]'), '无意图不渲染折叠箭头').toBeNull();
      // 空态句仍在卡头下方 ⇒ 底缘扫描线有真实内容可指示。
      expect(host.querySelector('.card-sweep'), '空态句是卡头下方唯一内容').not.toBeNull();
    } finally {
      await cleanup();
    }
  });

  it('有成员时卡头仍按实际渲染的阶段数报数（回归守卫）', async () => {
    // 回归守卫：旧实现（phases.length）本来就绿。锁定「0 成员不报阶段」的收口不得把
    // 有成员卡的阶段计数一并抹掉，也锁住 phaseCount 与实际渲染的阶段行同源。
    const { host, cleanup } = await renderCard(makeWorkflowMsg({
      status: 'failed',
      error: '子代理 B 失败',
      phases: [{
        title: 'Scope',
        agents: [
          { id: 'a1', label: 'agent-A', state: 'done' },
          { id: 'a2', label: 'agent-B', state: 'failed' },
        ],
      }],
      agentsTotal: 2,
    }));

    try {
      expect(host.querySelector('[data-workflow-header]')!.textContent).toContain('1 个阶段');
      expect(host.querySelectorAll('button.group\\/phase')).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });

  it('★ proposed 状态词为「排队中」，不再是「已完成」', async () => {
    // 「能红」点：卡头状态词还原成本地三元（非 failed / canceled 一律 workflowDone）时，
    // proposed 会显示「已完成」——「含排队中 / 不含已完成」两条同时红。
    const { host, cleanup } = await renderCard(makeWorkflowMsg({ status: 'proposed' }));

    try {
      const text = host.querySelector('[data-workflow-card]')!.textContent ?? '';
      expect(text).toContain('排队中');
      expect(text).not.toContain('已完成');
      expect(host.querySelector('[data-workflow-failure]')).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it('★ 完成态摘要：纯空白不渲染空块，真实摘要照常渲染', async () => {
    // 「能红」点：摘要不清洗（旧实现原样返回 '   \n  '）→ `{open && summaryText}` 判真，
    // 只剩「结果」标题的空块出现；清洗后为空则整块不渲染。
    const blank = await renderCard(makeWorkflowMsg({ status: 'completed', summary: '   \n  ' }));
    try {
      expect(blank.host.querySelector('[data-workflow-summary]')).toBeNull();
    } finally {
      await blank.cleanup();
    }

    // 回归守卫：清洗不得把真实摘要一并抹掉。
    const real = await renderCard(makeWorkflowMsg({ id: 'm-wf-summary', status: 'completed', summary: '  结论  ' }));
    try {
      expect(real.host.querySelector('[data-workflow-summary]')?.textContent).toContain('结论');
    } finally {
      await real.cleanup();
    }
  });
});

describe('桌面端旧版批量卡（legacy）成员名单', () => {
  it('卡头显示成员名，展开显示成员名单，不泄漏 last-writer 单成员字段', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const msg: UnifiedMessage = {
      id: 'm-legacy-batch',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-legacy',
      toolKind: 'task',
      toolName: 'task',
      title: 'Running agent A...',
      status: 'in_progress',
      createdAt: 1,
      content: {
        taskPrompt: 'PROMPT_A',
        text: 'SUMMARY_A',
        subagent: { agentType: 'scout', model: 'm1', ids: ['B'], transcriptIds: ['A', 'B'] },
        progress: { line: 'LINE_A', transcript: [{ seq: 1, kind: 'text', text: 'MERGED', ts: 1 }] },
      },
    };
    await act(async () => {
      root.render(<MessageItem msg={msg} sessionId="s" />);
    });
    const text = host.textContent ?? '';
    expect(text).toContain('A · B');
    expect(text).not.toContain('PROMPT_A');
    expect(text).not.toContain('SUMMARY_A');
    expect(text).not.toContain('MERGED');
    const header = host.querySelector('button');
    await act(async () => {
      header?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const expanded = host.textContent ?? '';
    expect(expanded).toContain('A');
    expect(expanded).toContain('B');
    expect(expanded).toMatch(/Running|运行中/);
    expect(expanded).not.toContain('PROMPT_A');
    expect(expanded).not.toContain('SUMMARY_A');
    expect(expanded).not.toContain('MERGED');
    act(() => root.unmount());
    host.remove();
  });
});
