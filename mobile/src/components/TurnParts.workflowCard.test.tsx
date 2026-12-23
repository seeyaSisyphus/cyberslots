/**
 * @vitest-environment jsdom
 *
 * 手机端动态工作流卡（WorkflowCard）接线 + 渲染回归锚点（契约 76 / 300）：
 *
 * 背景：移动端 `ToolStandalone` 原只分派 compact/task/edit/execute，`toolKind='workflow'`
 * 落到通用 `ToolLine`（一行明细、不可展开）；且主进程 `toRemoteMessages` 根本不投影
 * `workflow` 字段（数据层也缺，契约 76 范式）。本用例钉住两端接线。
 *
 * 「能红」自检：删掉 `ToolStandalone` 首行 `if (isWorkflowTool(msg)) return <WorkflowCard …/>;`
 * 后本用例必须失败（phase/agent 标记都不再出现）。
 *
 * 另钉「执行过程轮询停表」（与桌面 ExecTranscriptModalHost 同口径）：run 终态必须独立于
 * 成员状态停表 —— 成员状态依赖 agent-end 帧，丢帧时成员永久停在 running，只认成员状态
 * 会让轮询无上界。为此本文件引入 RPC 替身（契约 204 共享件）可控地应答
 * `session.workflowTranscript` 并计数。
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ToolStandalone } from './TurnParts';
import { useI18nStore } from '../i18n';
import type { RemoteMessage, RemoteWorkflowPhaseView } from '../rpc/protocol';
import { clearWorkflowCardState } from '@shared/workflowCardState';
import { haptics } from '../services/haptics';

/** 执行过程轮询计数（停表断言的号源）：仅「查看执行过程」打开后的 effect 会递增。
 *  `unavailable` 置真时应答恒为「拉不到内容」（子路径 B 的引擎侧形态）。 */
const wfPull = vi.hoisted(() => ({ calls: 0, unavailable: false }));

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), {
    call: (method: string): Promise<unknown> => {
      if (method !== 'session.workflowTranscript') return Promise.resolve({});
      wfPull.calls += 1;
      if (wfPull.unavailable) return Promise.resolve({ entries: [], unavailable: true });
      return Promise.resolve({
        entries: [
          { seq: 1, kind: 'text', text: 'WF_BODY_0', ts: 1 },
          { seq: 2, kind: 'text', text: 'WF_BODY_1', ts: 2 },
        ],
        taskPrompt: 'WF_TASK_PROMPT',
      });
    },
  }),
);

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

const WF: ToolCallMsg = {
  kind: 'tool_call',
  id: 'm-wf',
  turnId: 1,
  title: 'deep-research',
  toolKind: 'workflow',
  toolName: 'Workflow',
  status: 'in_progress',
  createdAt: 1,
  workflow: {
    name: 'deep-research',
    status: 'in_progress',
    phases: [
      {
        title: 'Scope-阶段标记',
        agents: [{ id: 'a1', label: 'agent-标签标记', state: 'running', model: 'MiniMax-M3', tokens: 1200, promptPreview: 'PROMPT_PREVIEW_TEXT', resultPreview: 'RESULT_PREVIEW_TEXT' }],
      },
    ],
    agentsTotal: 1,
    agentsDone: 0,
    usage: { totalTokens: 1200, toolUses: 3, durationMs: 8000 },
  },
};

// 共享挂载脚手架：host/root 与装卸钩子必须与 describe 同级 —— describe 内声明的
// 变量只在该块闭包内可见，其他 describe 引用会直接 ReferenceError，用例跑不到断言。
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  host = document.createElement('div');
  document.body.appendChild(host);
});
afterEach(() => {
  // 展开态现在活在组件之外的 `@shared/workflowCardState`（跨卸载保留，正是产品要的语义）——
  // 用例之间必须显式清账，否则前一条用例的折叠偏好会泄漏进后一条（按 (sessionId,msgId) 命中）。
  clearWorkflowCardState();
  // 显式卸载：走针/轮询定时器与 React 树不得泄漏进后续用例（契约 203）。
  act(() => {
    root?.unmount();
  });
  host.remove();
});

describe('手机端动态工作流卡接线', () => {
  it('toolKind=workflow 渲染 WorkflowCard（phase + agent 可见），不落到通用工具行', async () => {
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={WF} />);
    });
    const text = host.textContent ?? '';
    expect(text).toContain('Scope-阶段标记');
    expect(text).toContain('agent-标签标记');

    // 1. 卡头复合圆片 + 运行态金色引力星轨与公转星芒（契约 29）
    const orbit = host.querySelector('.engine-orbit-ring');
    expect(orbit, '移动端运行态卡头必须挂载公转星芒群（契约 29）').toBeTruthy();
    const sparkles = orbit?.querySelectorAll('.brand-sparkle');
    expect(sparkles?.length, '星轨内必须包含 3 颗错峰脉冲星芒').toBe(3);

    // 1b. 运行态**不挂**状态文字（用户 2026-10-05 裁定）：星轨 + 卡框金描边 + 底缘扫描线
    //     已是三重运行态信号，再叠文字是同义表达且挤占窄屏标题。
    //     判据取「状态词一律不得出现」而非只查「运行中」—— 后者在词条删除后恒真（假绿）。
    for (const word of ['运行中', '已完成', '失败', '已取消']) {
      expect(host.textContent, `运行态不得出现任何状态文字「${word}」（星轨即信号）`).not.toContain(word);
    }

    // 2. 双行自适应排版：次行对齐于文字首列（pl-[22px]，契约 11 / 236）
    const metaRow = host.querySelector('.pl-\\[22px\\]');
    expect(metaRow, '次行必须带有 pl-[22px] 缩进对齐首字').toBeTruthy();
    // 模型名作为等宽纯文字首列呈现，严禁带 px-1/py-0.5 等内边距导致文字向右凹陷偏移（与首行任务标题左边缘 100% 垂直对齐）
    const modelSpan = metaRow?.querySelector('span.text-ink-soft');
    expect(modelSpan, '次行首项必须存在模型名').not.toBeNull();
    expect(modelSpan?.className, '模型名严禁挂载 px-1 破坏左缘对齐').not.toContain('px-1');
    // 2b. 内容区滚动条必须走 .scroll-quiet（契约 9）：触屏无 hover，落全局规则会
    //     变成 12% 墨色滑块常驻显形（用户实拍「滚动条太粗/太显眼」的根因）。
    const wfScroller = [...host.querySelectorAll('div')].find((d) =>
      (d.className ?? '').toString().includes('max-h-[380px]'),
    );
    expect(wfScroller, 'Workflow 内容区滚动容器必须存在').toBeTruthy();
    expect(
      wfScroller?.className.toString(),
      'Workflow 内容区滚动容器必须挂载 .scroll-quiet（契约 9）',
    ).toContain('scroll-quiet');
    expect(
      wfScroller?.className.toString(),
      'Workflow 内容区滚动容器必须挂载 scrollbar-stable 常驻预留槽位（契约 96）',
    ).toContain('scrollbar-stable');
    // 3. 未展开时：行头有快捷 aria-label="查看执行过程" 幽灵按钮，且外部绝不裸露平铺「查看执行过程」文字横条
    expect(host.textContent, '折叠态严禁向列表流平铺裸露「查看执行过程」文字横条').not.toContain('查看执行过程');
    const ghostViewBtn = host.querySelector('div.group button[aria-label="查看执行过程"]');
    expect(ghostViewBtn, '行尾必须存在 aria-label="查看执行过程" 的幽灵快捷入口').toBeTruthy();

    // 4. 点击展开子代理预览
    const agentBtn = host.querySelector('div.group button[aria-expanded]');
    await act(async () => {
      agentBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 5. 结构化展开卡片与查看过程按钮（契约 43 / 150）
    expect(host.textContent).toContain('任务预览');
    expect(host.textContent).toContain('结果预览');

    // 6. 「查看执行过程」按钮存在且与行按钮**平级**（非嵌套交互元素）
    const viewBtns = [...host.querySelectorAll('button')].filter((b) =>
      (b.textContent ?? '').includes('查看执行过程') || b.getAttribute('aria-label') === '查看执行过程',
    );
    expect(viewBtns.length, '必须存在「查看执行过程」入口按钮').toBeGreaterThan(0);
    expect(
      viewBtns.every((b) => b.closest('button') === b),
      '查看过程按钮不得嵌套在行 button 内',
    ).toBe(true);
    // 6. 卡头与 agent 行**各自**暴露 aria-expanded（屏幕阅读器可感知开合态）。
    const headerBtn = [...host.querySelectorAll('button[aria-expanded]')].find((b) =>
      (b.textContent ?? '').includes('deep-research'),
    );
    expect(headerBtn, '卡头按钮必须暴露 aria-expanded').toBeTruthy();
    const agentRowBtn = [...host.querySelectorAll('button[aria-expanded]')].find((b) =>
      (b.textContent ?? '').includes('agent-标签标记'),
    );
    expect(agentRowBtn, 'agent 行按钮必须暴露 aria-expanded').toBeTruthy();
  });
  it('子代理类别（agentType）先于模型名呈现，且挂载 -ml-1 光学对齐首字轴线', async () => {
    const wfWithType: ToolCallMsg = {
      ...WF,
      workflow: {
        ...WF.workflow!,
        phases: [
          {
            title: 'Scope',
            agents: [
              {
                id: 'a1',
                label: 'impl:feature',
                agentType: 'Explore',
                model: 'deepseek-flash',
                state: 'done',
              },
            ],
          },
        ],
      },
    };

    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={wfWithType} />);
    });

    const metaRow = host.querySelector('.pl-\\[22px\\]');
    expect(metaRow, '次行必须带有 pl-[22px]').not.toBeNull();

    // 1. 类别徽标存在且先于模型名出现
    const typeBadge = metaRow?.querySelector('span.-ml-1');
    expect(typeBadge, '类别徽标必须带有 -ml-1 负外边距以光学对齐首行文字 (X=22px)').not.toBeNull();
    expect(typeBadge?.textContent).toBe('Explore');

    // 2. 顺序校验：Explore 在 deepseek-flash 前面
    const text = metaRow?.textContent ?? '';
    const typeIndex = text.indexOf('Explore');
    const modelIndex = text.indexOf('deepseek-flash');
    expect(typeIndex).toBeGreaterThanOrEqual(0);
    expect(modelIndex).toBeGreaterThan(typeIndex);
  });

  it('子代理行左缘与阶段行箭头同列（零缩进）且行尾不挂展开箭头（用户 2026-10-07 裁决）', async () => {
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={WF} />);
    });

    const agentBtn = [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((b) =>
      (b.textContent ?? '').includes('agent-标签标记'),
    );
    expect(agentBtn, 'agent 行按钮必须存在').toBeTruthy();

    // 1. 行尾展开箭头已移除：整行点击即展开/收起（与 TaskCard 卡头「动作去重」同款，契约 236）。
    //    判据必须**限定在 agent 行按钮内部** —— 阶段行与卡头仍各有自己的箭头，查全卡会恒真
    //    （假绿）。「能红」自检：把 `{expandable ? <Ic name={...} /> : null}` 加回 agent 行首行，
    //    本两条断言必红。
    expect(agentBtn!.querySelector('path[d="m9 6 6 6-6 6"]'), 'agent 行尾不得再挂 chevR').toBeNull();
    expect(agentBtn!.querySelector('path[d="m6 9 6 6 6-6"]'), 'agent 行尾不得再挂 chevD').toBeNull();
    // 去箭头 ≠ 去语义：开合态照旧对屏幕阅读器暴露。
    expect(agentBtn!.getAttribute('aria-expanded'), 'agent 行必须仍暴露 aria-expanded').toBe('false');
    // 阶段行箭头必须保留（层级开合的唯一可见出口，不得被「顺手一起删」）。
    const phaseBtn = [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((b) =>
      (b.textContent ?? '').includes('Scope-阶段标记'),
    );
    expect(phaseBtn, '阶段行按钮必须存在').toBeTruthy();
    expect(
      phaseBtn!.querySelector('path[d="m9 6 6 6-6 6"], path[d="m6 9 6 6 6-6"]'),
      '阶段行箭头必须保留（按开合态出 chevR / chevD）',
    ).toBeTruthy();

    // 2. 列表不得再用 margin / border / padding 制造布局缩进；真实左右坐标由 Electron 探针钉住。
    expect(agentBtn!.className, 'agent 行不得声明多余左内边距').not.toMatch(/(^|\s)(pl-[1-9]|px-[1-9])/);
    const listWrap = agentBtn!.closest('.space-y-1');
    expect(listWrap, 'agent 列表容器必须存在').toBeTruthy();
    expect(listWrap!.className, '列表不得保留占布局的导轨或左缩进').not.toContain('border-l');
    expect(listWrap!.className, '列表不得保留 margin / padding 左缩进（含负 margin）').not.toMatch(/(^|\s)(-?ml-|pl-|px-)/);
    // 3. 图标槽仍是首行首元素（与阶段行箭头同在容器内容左缘起排的结构前提）。
    const firstRow = agentBtn!.firstElementChild;
    expect(firstRow?.className).toContain('flex');
    expect(
      firstRow!.firstElementChild?.className,
      'agent 首行首元素必须是 14px 状态图标槽',
    ).toContain('h-3.5 w-3.5');
  });
  it('★ workflow 子代理行与按钮无 hover/active 背景色（点击与触屏不残留高亮背景色）', async () => {
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={WF} />);
    });

    const agentBtn = [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((b) =>
      (b.textContent ?? '').includes('agent-标签标记'),
    );
    expect(agentBtn, 'agent 行按钮必须存在').toBeTruthy();
    const rowContainer = agentBtn!.parentElement;
    expect(rowContainer, 'agent 行容器必须存在').toBeTruthy();

    // 1. 初始与静态类名检查：行容器不得带 hover:bg-*，按钮不得带 active:bg-*，彻底避免触屏 tap 后
    //    webkit/chromium 伪类 hover 粘滞导致「点击后留下高亮背景色」视觉故障。
    expect(rowContainer!.className, '行容器不得带 hover:bg-* 背景色').not.toMatch(/(^|\s)hover:bg-/);
    expect(agentBtn!.className, '按钮不得带 active:bg-* 背景色').not.toMatch(/(^|\s)active:bg-/);

    // 2. 点击后开合切换：点击后行容器与按钮依然不得生成任何 bg-bg-hover 背景类名。
    await act(async () => {
      agentBtn!.click();
    });
    expect(agentBtn!.getAttribute('aria-expanded')).toBe('true');
    expect(rowContainer!.className, '展开后行容器依然不得带 hover:bg-*').not.toMatch(/(^|\s)hover:bg-/);
    expect(agentBtn!.className, '展开后按钮依然不得带 active:bg-*').not.toMatch(/(^|\s)active:bg-/);
  });


  it('★ 契约 381：⤢ 上提首行（绝对定位 · 首行 min-h-5 + pr-5 · 次行零右让位）', async () => {
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={WF} />);
    });

    const agentBtn = [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((b) =>
      (b.textContent ?? '').includes('agent-标签标记'),
    );
    expect(agentBtn, 'agent 行按钮必须存在').toBeTruthy();

    // 1. ⤢ 幽灵入口：绝对定位于首行右端，命中盒在「不越次行顶缘」约束内取满（h-[30px] + pt-0.5
    //    ⇒ 28×30）。「能红」自检：把 absolute/right-0 摘掉或改回 alignSelf: stretch 的弹性子项，
    //    本组断言必红（后者是修复前的纵向贯穿形态）。
    const zoom = host.querySelector<HTMLButtonElement>('div.group button[aria-label="查看执行过程"]');
    expect(zoom, '⤢ 幽灵入口必须存在').toBeTruthy();
    const zc = zoom!.className;
    for (const cls of ['absolute', 'right-0', 'top-0', 'h-[30px]', 'w-7', 'pt-0.5']) {
      expect(zc, `⤢ 必须带 ${cls}（契约 381 的几何配方）`).toContain(cls);
    }
    expect(zoom!.getAttribute('style') ?? '', '⤢ 不得再用内联 alignSelf: stretch').not.toContain('stretch');

    // 2. 定位上下文：行容器必须 relative，否则 absolute 会挂到更外层（几何整体错位）。
    expect(zoom!.parentElement?.className, '行容器必须是定位上下文（relative）').toContain('relative');

    // 3. 首行定高带 + 让位；次行**零**右让位 —— 省下的那截正是次行多出来的宽度。
    const firstRow = agentBtn!.firstElementChild as HTMLElement;
    expect(firstRow.className, '首行必须是 min-h-5 定高带（不是定高 h-5）').toContain('min-h-5');
    expect(firstRow.className, '首行必须为 ⤢ 让位 pr-5').toContain('pr-5');
    const metaRow = agentBtn!.children[1] as HTMLElement;
    expect(metaRow, '次行必须存在').toBeTruthy();
    expect(metaRow.className, '次行严禁再挂右让位（否则 ⤢ 让位落到第二行）').not.toMatch(/(^|\s)pr-/);
  });

  it('★ 卡头计数口径：运行态出进度、终态出结局分解（与桌面同源）', async () => {
    // 修复前卡头恒为 `{已落地}/{总数}`，而「已落地」= done|failed|cancelled ⇒ run 结束时
    // 失败成员照样进分子（用户 2026-10-07 报障）。「能红」自检：把 TurnParts 的
    // `workflowSummaryRender` 调用换回裸 `${agentsDone}/${agentsTotal}`，终态断言必红。
    root = createRoot(host);
    const mk = (status: 'in_progress' | 'completed'): ToolCallMsg => ({
      ...WF,
      id: 'm-wf-count',
      status,
      workflow: {
        ...WF.workflow!,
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
    });

    await act(async () => root.render(<ToolStandalone msg={mk('in_progress')} />));
    expect(host.textContent, '运行态必须显示进度 2/2').toContain('2/2');
    expect(host.textContent, '运行态分母已含总数，不得重复显示「N 个子代理」').not.toContain('个子代理');
    expect(host.textContent, '运行态不得出终态结局词').not.toContain('成功');

    await act(async () => root.render(<ToolStandalone msg={mk('completed')} />));
    const done = host.textContent ?? '';
    expect(done, '终态必须出「成功 1」').toContain('成功 1');
    expect(done, '终态必须出「失败 1」（失败成员必须可见）').toContain('失败 1');
    expect(done, '终态不得再显示恒等的 2/2 分数').not.toContain('2/2');
  });

  it('★ 阶段行与卡头同口径：终态阶段行也出结局分解（不留 N/N 旧式）', async () => {
    root = createRoot(host);
    const msg: ToolCallMsg = {
      ...WF,
      id: 'm-wf-phase-count',
      status: 'completed',
      workflow: {
        ...WF.workflow!,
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
    };
    await act(async () => root.render(<ToolStandalone msg={msg} />));
    const text = host.textContent ?? '';
    // 手机端卡头**不带**阶段数、阶段行独立成行 ⇒ 同一分解串出现两次（卡头 + 阶段行）。
    const occurrences = text.split('成功 2 · 失败 1').length - 1;
    expect(occurrences, '卡头与阶段行都必须出结局分解').toBe(2);
    expect(text, '终态不得残留恒等的 3/3 分数').not.toContain('3/3');
  });

  it('成员「复用结果」微标：与桌面同词面，且非 cached 成员不得带（契约 206 / 375）', async () => {
    root = createRoot(host);
    const twoAgents: ToolCallMsg = {
      ...WF,
      status: 'completed',
      workflow: {
        ...WF.workflow!,
        status: 'completed',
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
    };
    await act(async () => {
      root.render(<ToolStandalone msg={twoAgents} />);
    });

    // ① 词面：手机端与桌面**同词面**（词典各自持有，措辞可分叉但此键刻意不分叉 ——
    //    「没跑、复用结果」在两端是同一件事，分叉只会让同一状态有两种说法）。
    //    整卡一律不得出现「缓存命中」——那是用量口径（请求真发了、只是便宜）。
    const text = host.textContent ?? '';
    expect(text, 'cached 成员必须出「复用结果」微标').toContain('复用结果');
    expect(text, '「缓存命中」属用量口径，workflow 卡内不得复用该词').not.toContain('缓存命中');

    // ② 精确落在 cached 那一行：非 cached 成员不得带（判据不是「卡片里出现过」）。
    //    定位方式：先取**该成员自己的行按钮**（label 在首行），再在其子树内取次行
    //    元数据行（`pl-[22px]`）。不能直接 `querySelectorAll('div.pl-[22px]')` 后按
    //    文本找 —— 元数据行不含 label，找不到；也不能取任意 div（会命中整卡祖先，
    //    断言恒假，评审：首版就是这么假绿的）。
    const rowOf = (label: string): HTMLElement | undefined =>
      [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(label));
    const metaRowOf = (label: string): Element | null =>
      rowOf(label)?.querySelector('div.pl-\\[22px\\]') ?? null;
    const cachedRow = metaRowOf('sweep:electron-shell');
    const plainRow = metaRowOf('sweep:desktop-ui');
    expect(cachedRow, 'cached 成员的次行元数据行必须存在').toBeTruthy();
    expect(plainRow, '未命中成员的次行元数据行必须存在').toBeTruthy();
    expect(cachedRow?.textContent, 'cached 成员行必须带微标').toContain('复用结果');
    expect(plainRow?.textContent, '未命中成员行不得带微标').not.toContain('复用结果');

    // ③ 手机端**刻意不挂 Tip**（触屏无 hover；Tip 是桌面专属组件，ui-guard 扫描范围
    //    也只含桌面渲染层）—— 钉住不出现 role=tooltip，防止有人照抄桌面写法。
    expect(document.querySelector('[role="tooltip"]'), '手机端不得出现 Tip 浮层').toBeNull();
  });

  it('agent 耗时走 fmtDurationShort（>=60s 转 Nm Ns，契约 241），且运行中显示当前工具', async () => {
    root = createRoot(host);
    const done: ToolCallMsg = {
      ...WF,
      status: 'completed',
      workflow: {
        ...WF.workflow!,
        status: 'completed',
        phases: [
          {
            title: 'P',
            agents: [
              {
                id: 'a1',
                label: 'A',
                state: 'done',
                durationMs: 95_000,
                lastToolSummary: 'WebSearch 3 次调用',
              },
            ],
          },
        ],
        agentsDone: 1,
      },
    };
    await act(async () => {
      root.render(<ToolStandalone msg={done} />);
    });
    const text = host.textContent ?? '';
    expect(text, '95s 必须呈现为 1m 35s（契约 241）').toContain('1m 35s');
    expect(text, '不得输出四位裸秒 95.0s').not.toContain('95.0s');
    expect(text, '已完成成员不得再把旧工具摘要当「此刻在跑」渲染').not.toContain('WebSearch 3 次调用');
    // 终态无星轨，状态文字是唯一出口 —— 必须保留（防止「运行态去文字」被顺手删光）。
    expect(host.querySelector('.engine-orbit-ring'), '终态不得挂星轨').toBeNull();
    expect(text, '终态必须出「已完成」文字（星轨已消失）').toContain('已完成');
  });

  it('Phase 阶段分类点击可展开与折叠（aria-expanded 对账 + 内容收折）', async () => {
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={WF} />);
    });
    // 初始状态：阶段默认展开
    const phaseBtn = [...host.querySelectorAll('button[aria-expanded]')].find((b) =>
      (b.textContent ?? '').includes('Scope-阶段标记'),
    );
    expect(phaseBtn, '必须存在阶段分类按钮').toBeTruthy();
    expect(phaseBtn?.getAttribute('aria-expanded'), '阶段初始应为展开态').toBe('true');
    expect(host.textContent).toContain('agent-标签标记');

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
    expect(host.textContent).toContain('agent-标签标记');
  });

  it('★ 卡折叠时点阶段：一次点击即开卡并展开该阶段（根除「要点两下」）', async () => {
    // 用户 2026-10-09 报障（手机端实拍）：「如果 workflow 卡处于折叠态，点击展开一个 step
    // 要点两下，第一次是 workflow 卡变展开态，step 仍是折叠态，再点 step 才展开」。
    // 根因：旧实现卡折叠时点阶段只开卡、不碰该阶段自己的偏好，于是「此前收起过的阶段」
    // 第一击之后仍是收起的（`可见 = open && isPhaseOpen`）。
    // 「能红」自检：把阶段行 onClick 换回 `open ? 翻转 : 开卡`，第一条断言必红。
    const phases = [
      { title: 'Implement', agents: [{ id: 'a-impl', label: 'LABEL-IMPL', state: 'running' as const }] },
      { title: 'Review', agents: [{ id: 'a-rev', label: 'LABEL-REV', state: 'running' as const }] },
    ];
    const twoPhase: ToolCallMsg = {
      ...WF,
      id: 'm-wf-oneclick',
      workflow: { ...WF.workflow!, phases, agentsTotal: 2, agentsDone: 0 },
    };
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={twoPhase} />);
    });

    const phaseBtn = (title: string): HTMLButtonElement =>
      [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((b) =>
        (b.textContent ?? '').includes(title),
      )!;
    const cardHead = (): HTMLButtonElement =>
      [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((b) =>
        (b.textContent ?? '').includes('deep-research'),
      )!;
    /** 折叠是过渡动画（Collapsible 卸载前保留子树 ~240ms）：等动画收口再断内容。 */
    const settle = async (): Promise<void> => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 320));
      });
    };

    // 复现报障的确切组合：先把 Implement 收起，再把整卡折叠。
    await act(async () => phaseBtn('Implement').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(phaseBtn('Implement').getAttribute('aria-expanded')).toBe('false');
    await act(async () => cardHead().dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await settle();
    // 卡折叠：阶段摘要行恒在（这正是「折叠态下还能点阶段」的前提）。
    expect(host.textContent, '卡折叠后阶段标题仍须可见').toContain('Implement');
    expect(host.textContent, '卡折叠后阶段标题仍须可见').toContain('Review');
    expect(host.textContent, '卡折叠后 step 行应收起').not.toContain('LABEL-IMPL');

    // 一击：必须同时开卡 + 展开 Implement。
    await act(async () => phaseBtn('Implement').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(phaseBtn('Implement').getAttribute('aria-expanded'), '第一击后该阶段必须已展开').toBe('true');
    await settle();
    expect(host.textContent, '第一击后 step 行必须直接可见（无需第二击）').toContain('LABEL-IMPL');

    // 卡折叠态下的箭头必须反映「此刻是否看得见」：Review 自身偏好是展开，但卡刚被折叠过，
    // 故它此刻不可见 ⇒ 必须是折叠态（否则下一击会发生什么不可预判）。
    await act(async () => cardHead().dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await settle();
    expect(phaseBtn('Review').getAttribute('aria-expanded'), '卡折叠时不可见阶段一律报折叠').toBe('false');
    expect(phaseBtn('Implement').getAttribute('aria-expanded'), '卡折叠时不可见阶段一律报折叠').toBe('false');

    // 卡折叠时点一个「本就展开」的阶段：只开卡，绝不反向收起它。
    await act(async () => phaseBtn('Review').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(phaseBtn('Review').getAttribute('aria-expanded'), '折叠卡上点阶段方向恒为「展开」').toBe('true');
    await settle();
    expect(host.textContent).toContain('LABEL-REV');
  });

  it('★ 工作流说明按需揭示：不常驻卡面，点按 ⓘ 就地展开（用户 2026-10-09 裁定）', async () => {
    // 用户裁定：description 不适合常驻显示，改为交互揭示。触屏无 hover（契约 346），
    // 故手机端走**点按就地展开**（与回合统计行 answerInfo 的触屏形态同型；桌面走悬停 Tip）。
    // 本用例钉住三件事：① 正文绝不常驻；② ⓘ 触发器在场（无用量卡也须渲染触发行）；
    // ③ 点按后全文出现在卡内、再点收起。
    // 「能红」自检：摘掉 ⓘ 按钮 → ②③ 必红；把 description 改回卡面平铺 → ① 必红。
    root = createRoot(host);
    const msg: ToolCallMsg = {
      ...WF,
      id: 'm-wf-desc',
      workflow: {
        ...WF.workflow!,
        description: 'WF_DESC_TEXT 一句话说明',
        // 刻意不给 usage：验证「只有说明」的卡也渲染触发行（行内只出右端 ⓘ）。
        usage: undefined,
      },
    };
    await act(async () => {
      root.render(<ToolStandalone msg={msg} />);
    });
    // ① 说明正文不得常驻卡面。
    expect(host.textContent, '说明正文不得常驻渲染').not.toContain('WF_DESC_TEXT');
    // ② 触发器在场。
    const trigger = host.querySelector('[aria-label="工作流说明"]');
    expect(trigger, 'ⓘ 触发器必须存在（点按揭示的唯一入口）').toBeTruthy();
    // ③ 点按 → 就地展开全文。
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(host.textContent, '点按后必须就地出现说明全文').toContain('WF_DESC_TEXT');
    // 再点收起（一次点击一个意图，不残留）。
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(host.textContent, '再点必须收起').not.toContain('WF_DESC_TEXT');
  });

  it('★ 只有说明、零读数：不产出那条「只剩一个 ⓘ」的空统计行（用户 2026-10-12 报障 · 桌面同构）', async () => {
    // 与桌面 `MessageItem.workflowCard.test.tsx` 的对偶锚点：DSH 的 run 用量只在 run-end
    // 补读，运行中的卡「有说明、零读数」是常态 —— 旧式统计行仍被 `|| !!descText` 拉起，
    // 行内三格全被 `> 0` 门禁挡住、只剩右端 ⓘ，读成一条坏掉的空白条。
    // 修法：说明触发器上提卡头（触屏热区 28px 不变），统计行回归纯读数行。
    // 「能红」自检：`hasMetaRow` 换回 `hasUsageStats || !!descText`，第一条断言必红。
    root = createRoot(host);
    const msg: ToolCallMsg = {
      ...WF,
      id: 'm-wf-bare',
      workflow: {
        ...WF.workflow!,
        description: 'WF_DESC_TEXT 一句话说明',
        usage: undefined,
      },
    };
    await act(async () => {
      root.render(<ToolStandalone msg={msg} />);
    });
    expect(
      host.querySelector('[data-meta-row]'),
      '零读数 ⇒ 统计行整行不渲染（不能再留一条只有 ⓘ 的空条）',
    ).toBeNull();
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="工作流说明"]');
    expect(trigger, '说明触发器必须仍在（点按揭示的唯一入口，触屏无 hover）').toBeTruthy();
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
  });

  it('★ 有读数时统计行单底色平铺（仅首个可见块挂头身细线），读数在左、触发器不在其中（与桌面对偶）', async () => {
    // 与桌面同一条对偶（已终态卡保留分隔线；运行态 card-sweep 下方首层不叠 border-t，公理 D4）。
    root = createRoot(host);
    const settledMsg: ToolCallMsg = {
      ...WF,
      id: 'm-wf-stats',
      status: 'completed',
      workflow: {
        ...WF.workflow!,
        status: 'completed',
        description: 'WF_DESC_TEXT 一句话说明',
        usage: { totalTokens: 1234, toolUses: 0, durationMs: 0 },
      },
    };
    await act(async () => {
      root.render(<ToolStandalone msg={settledMsg} />);
    });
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

    // 运行态（showSweep === true）：card-sweep 下方紧邻行（统计行）不得再挂 border-t 叠线
    const runningMsg: ToolCallMsg = {
      ...WF,
      id: 'm-wf-stats-running',
      workflow: {
        ...WF.workflow!,
        usage: { totalTokens: 1234, toolUses: 0, durationMs: 0 },
      },
    };
    await act(async () => {
      root.render(<ToolStandalone msg={runningMsg} />);
    });
    const sweep = host.querySelector<HTMLElement>('.card-sweep');
    expect(sweep).toBeTruthy();
    const runningNext = sweep!.nextElementSibling as HTMLElement | null;
    expect(runningNext?.hasAttribute('data-meta-row')).toBe(true);
    expect(runningNext!.className, '运行态紧邻 card-sweep 的首块不得叠 border-t').not.toContain('border-t');
    expect(runningNext!.nextElementSibling?.className, '内容区亦不得叠 border-t').not.toContain('border-t');
  });

  it('无 description 的卡不渲染 ⓘ 触发器（不空占位）', async () => {
    root = createRoot(host);
    const msg: ToolCallMsg = {
      ...WF,
      id: 'm-wf-nodec',
      workflow: { ...WF.workflow!, description: undefined, usage: undefined },
    };
    await act(async () => {
      root.render(<ToolStandalone msg={msg} />);
    });
    expect(host.querySelector('[aria-label="工作流说明"]'), '无说明不得渲染触发器').toBeNull();
  });

  it('★ 纯空白 description 按缺席处理；非空白串判空与显示共用 trim（与桌面同源）', async () => {
    // 与桌面同两条易错点：① 只判 `!== ''` 不 trim ⇒ `' \n '` 渲染一个点开却空白的假入口；
    // ② 判空用 trim 但显示取原串 ⇒ `'  hello\n'` 把首尾空白带进 `whitespace-pre-wrap`。
    // 「能红」自检：把 `descText` 改回 `wf?.description && wf.description.trim() ? wf.description
    // : undefined`，本用例第二条断言必红。
    root = createRoot(host);
    const mk = (id: string, description: string): ToolCallMsg => ({
      ...WF,
      id,
      workflow: { ...WF.workflow!, description, usage: undefined },
    });
    // ① 纯空白（含换行）＝ 缺席：不渲染触发器。
    await act(async () => root.render(<ToolStandalone msg={mk('m-wf-ws', ' \n\t ')} />));
    expect(host.querySelector('[aria-label="工作流说明"]'), '纯空白串不得渲染触发器').toBeNull();

    // ② 首尾空白被 trim 掉，揭示条只出正文。
    await act(async () => root.render(<ToolStandalone msg={mk('m-wf-trim', '  WF_TRIM_TEXT  ')} />));
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="工作流说明"]');
    expect(trigger, '非空白串必须渲染触发器').toBeTruthy();
    await act(async () => trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const strip = host.querySelector('[id^="wf-desc-"]');
    expect(strip, '揭示条必须带 id（供 aria-controls 定位）').toBeTruthy();
    expect(strip!.textContent, '揭示条正文必须已 trim（首尾空白均不得残留）').toBe('WF_TRIM_TEXT');
    expect(trigger!.getAttribute('aria-controls'), '触发器必须 aria-controls 指向揭示条').toBe(strip!.id);
    // ③ info 按钮必须位于折叠箭头左侧（折叠箭头为最右端锚点，用户裁决：info 按钮不得位于折叠箭头右侧）
    const chevronHandle = host.querySelector('button svg path[d="m9 6 6 6-6 6"], button svg path[d="m6 9 6 6 6-6"]');
    expect(chevronHandle, '折叠箭头必须在场').toBeTruthy();
    expect(
      trigger!.compareDocumentPosition(chevronHandle!) & Node.DOCUMENT_POSITION_FOLLOWING,
      'info 按钮必须位于折叠箭头左侧（DOM 顺序在折叠箭头之前）',
    ).toBeTruthy();
  });

  it('★ 工作流阶段行：折叠态下在途 Step 显著标识（金边高亮 + BrandSpinner）且空/完成态区分明确', async () => {
    root = createRoot(host);
    const multiPhaseMsg: ToolCallMsg = {
      ...WF,
      id: 'm-wf-multiphase',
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
    };

    await act(async () => {
      root.render(<ToolStandalone msg={multiPhaseMsg} />);
    });

    const phaseButtons = host.querySelectorAll<HTMLButtonElement>('button.group\\/phase');
    expect(phaseButtons.length, '应渲染 3 个阶段行按钮').toBe(3);

    // 1. 各阶段标题清晰呈现，去冗余「步骤 N」文字标签（用户裁决：去 boilerplate 标签）
    expect(phaseButtons[0]!.textContent).toContain('Recon');
    expect(phaseButtons[1]!.textContent).toContain('Feature scan');
    expect(phaseButtons[2]!.textContent).toContain('Synthesis');
    expect(host.textContent).not.toContain('步骤 1');

    // 2. 步骤 2 正在运行：左侧为 Chevron 折叠箭头并呈现 text-accent 高亮，右侧计数胶囊呈现 BrandSpinner
    const runningBtn = phaseButtons[1]!;
    expect(runningBtn.className, '在途步骤行不得带有整行大金框 border-accent').not.toContain('border-accent');
    expect(runningBtn.className, '在途步骤行不得带有整行大底色 bg-accent').not.toContain('bg-accent');
    const runningChev = runningBtn.firstElementChild?.querySelector('svg');
    expect(runningChev, '在途步骤行左侧首项必须是折叠箭头').toBeTruthy();
    expect(runningBtn.firstElementChild?.className).toContain('text-accent');
    const runningSpinner = runningBtn.querySelector('.brand-sparkle');
    expect(runningSpinner, '在途步骤行右侧计数胶囊内必须呈现 BrandSpinner 指示器').toBeTruthy();

    // 3. 步骤 1 已完成：右侧计数胶囊带有 CircleCheck 图标且无 BrandSpinner
    const doneBtn = phaseButtons[0]!;
    expect(doneBtn.querySelector('.brand-sparkle'), '已完成步骤行不得带有 BrandSpinner').toBeNull();
    const doneCheck = doneBtn.querySelector('svg.text-ok\\/80');
    expect(doneCheck, '已完成步骤行右侧计数胶囊内必须带有完成勾选图标 CircleCheck').toBeTruthy();

    // 4. 步骤 3 为空阶段（0/0）：文字弱化呈淡色
    const emptyBtn = phaseButtons[2]!;
    expect(emptyBtn.textContent).toContain('0/0');
    expect(emptyBtn.querySelector('span.text-ink-faint\\/70'), '未启动空阶段标题文字应弱化显示').toBeTruthy();
  });

  it('★ 阶段行左侧独占 Chevron，成员列表不再用布局导轨挤偏同轴图标', async () => {
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={WF} />);
    });

    const phaseBtn = host.querySelector<HTMLButtonElement>('button.group\\/phase');
    expect(phaseBtn, 'Step 行必须存在').toBeTruthy();
    expect(phaseBtn!.className, 'Step 行左侧不得附加任何缩进 padding（防层级倒挂）').not.toMatch(/(^|\s)px-[1-9]|(^|\s)pl-[1-9]/);
    expect(phaseBtn!.className, 'Step 行不得挂载多层边框容器样式（契约 2 去嵌套框）').not.toContain('border');
    expect(phaseBtn!.className, 'Step 行不得挂载圆角底框样式').not.toContain('rounded-lg');

    const phaseIconSlot = phaseBtn!.firstElementChild;
    expect(phaseIconSlot?.className, '阶段行首元素必须为 14px 插槽').toContain('h-3.5 w-3.5');
    expect(phaseIconSlot?.querySelector('svg'), '阶段行左侧必须独占折叠箭头').toBeTruthy();

    const agentRow = host.querySelector<HTMLElement>('div.group button[aria-expanded]');
    const listContainer = agentRow!.closest('.space-y-1');
    expect(listContainer, '成员列表必须存在').toBeTruthy();
    expect(listContainer!.className, '旧 ml/border-l/pl 导轨必须整体退场').not.toMatch(/(^|\s)(-?ml-|pl-|px-|border-l)/);
    expect(phaseBtn!.closest('.max-h-\\[380px\\]'), '阶段与成员必须留在同一内容坐标系').toBe(agentRow!.closest('.max-h-\\[380px\\]'));
  });

  it('★ 次行元数据两段分流：用量 Tokens 与耗时恒定右对齐，在途与终态时间列永不左跳', async () => {
    root = createRoot(host);
    const splitMsg: ToolCallMsg = {
      ...WF,
      id: 'm-wf-split',
      workflow: {
        name: 'omp-align',
        status: 'in_progress',
        phases: [
          {
            title: 'Align Phase',
            agents: [
              {
                id: 'done-agent',
                label: '06j interactive',
                state: 'done',
                model: 'deepseek-flash',
                tokens: 514_000,
                durationMs: 2_747_000,
              },
              {
                id: 'running-agent',
                label: '06l workspace',
                state: 'running',
                model: 'deepseek-flash',
                lastToolSummary: 'cd /home/user/ai-agent',
                startedAt: Date.now() - 2_779_000,
                lastProgressAt: Date.now(),
              },
            ],
          },
        ],
        agentsTotal: 2,
        agentsDone: 1,
      },
    };

    await act(async () => {
      root.render(<ToolStandalone msg={splitMsg} />);
    });

    const metaRows = host.querySelectorAll<HTMLElement>('div.pl-\\[22px\\]');
    expect(metaRows.length, '应渲染 2 行子代理次行元数据').toBe(2);

    // 1. 次行必须采用两段式布局：justify-between
    for (const row of metaRows) {
      expect(row.className, '次行必须声明 justify-between 以实现左右两段分流').toContain('justify-between');
    }

    // 2. 已完成项（06j）：左侧首项必须是模型名（垂直对齐真源），右侧是 tokens + duration
    const doneMeta = metaRows[0]!;
    const doneLeft = doneMeta.children[0] as HTMLElement;
    const doneRight = doneMeta.children[1] as HTMLElement;
    expect(doneLeft.firstElementChild?.textContent, '已完成项左侧首元素必须是模型名').toContain('deepseek-flash');
    expect(doneLeft.firstElementChild?.className, '模型名享有充裕弹性空间 flex-1 truncate').toContain('flex-1');
    expect(doneRight.textContent).toContain('514k');
    expect(doneRight.textContent).toContain('45m 47s');
    expect(doneRight.className).toContain('shrink-0');
    expect(doneRight.className).toContain('tabular-nums');

    // 3. 运行中项（06l）：模型名同样享有充裕空间（与已完成项垂直对齐！），手机端严禁塞入截断残片在途命令（由 ⤢ 抽屉承载）
    const runningMeta = metaRows[1]!;
    const runningLeft = runningMeta.children[0] as HTMLElement;
    const runningRight = runningMeta.children[1] as HTMLElement;
    expect(runningLeft.firstElementChild?.textContent, '运行中项左侧首元素同样必须是模型名（消除跨行错位）').toContain('deepseek-flash');
    expect(runningLeft.firstElementChild?.className, '运行中模型名同样享有充裕空间 flex-1 truncate（不被残片在途命令挤占）').toContain('flex-1');
    expect(runningLeft.textContent, '手机端次行严禁塞入破碎截断的在途工具命令（空间归还模型，过程由 ⤢ 抽屉承载）').not.toContain('cd /home/user/ai-agent');
    expect(runningRight.textContent).toMatch(/46m \d+s/);
    expect(runningRight.className).toContain('shrink-0');
    expect(runningRight.className).toContain('tabular-nums');
  });
});

describe('手机端工作流卡：执行过程轮询停表（run 终态兜底）', () => {
  // 「能红」自检：把续排判据里的 `runActiveRef.current &&` 摘掉（退回只认成员状态），
  // 用例一必红（calls 会随推进继续上涨）。
  afterEach(() => {
    // 外层 afterEach 不复位定时器：本组用 fake timers，必须就地还原防泄漏进后续用例。
    vi.useRealTimers();
    wfPull.unavailable = false;
  });

  /** 冲掉首轮拉取的微任务链（`await act` 只保证本轮队列，续体可能落在其后）。 */
  async function flush(): Promise<void> {
    await act(async () => {
      for (let i = 0; i < 4; i++) await Promise.resolve();
    });
  }

  /** agent 行尾的 ⤢ 幽灵入口（aria-label 与卡头按钮同词条）。 */
  function ghostViewButton(): HTMLButtonElement {
    const btn = host.querySelector('div.group button[aria-label="查看执行过程"]');
    if (!btn) throw new Error('找不到 agent 行尾「查看执行过程」幽灵按钮');
    return btn as HTMLButtonElement;
  }

  it('重启兜底 Workflow：卡面未知、无星轨，执行过程首拉后停表', async () => {
    vi.useFakeTimers();
    wfPull.calls = 0;
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={{ ...WF, bgFallbackSettled: true }} />);
    });
    expect(host.textContent).toContain('状态未知');
    expect(host.querySelector('.engine-orbit-ring')).toBeNull();
    expect(host.querySelector('svg[aria-label="loading"]')).toBeNull();
    await act(async () => {
      ghostViewButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(wfPull.calls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_000);
    });
    await flush();
    expect(wfPull.calls, '兜底 Workflow 不得继续轮询').toBe(1);
  });

  it('成员卡在 running 但卡（run）已终态 → 首拉后不续排', async () => {
    vi.useFakeTimers();
    wfPull.calls = 0;
    const stuck: ToolCallMsg = {
      ...WF,
      status: 'completed',
      workflow: { ...WF.workflow!, status: 'completed', agentsDone: 0 },
    };
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={stuck} />);
    });
    await act(async () => {
      ghostViewButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    // 首拉照常发生且数据落地（Sheet portal 到 body）：停表 ≠ 不拉，终态冷开也要能读到
    // 已落盘的转录。
    expect(wfPull.calls).toBe(1);
    expect(document.body.textContent).toContain('WF_BODY_0');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000 * 3);
    });
    await flush();
    expect(wfPull.calls, 'run 已终态必须停表（成员状态卡 running 也不续排）').toBe(1);
  });

  it('子路径 A：前台 turn 崩溃收口 → 卡 canceled + 成员卡 running → 首拉后不续排', async () => {
    // 生产可达组合：server 在 turn 在飞时死亡 → turn.ended(aborted) 把卡收敛 canceled，
    // 但成员状态无 run-end sweep、保持 running（completed+running 在 DSH 生产不可达，
    // run-end 一到成员必被收口）—— 卡终态判据必须能独立停表。
    vi.useFakeTimers();
    wfPull.calls = 0;
    const stuck: ToolCallMsg = {
      ...WF,
      status: 'canceled',
      workflow: { ...WF.workflow!, status: 'canceled', agentsDone: 0 },
    };
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={stuck} />);
    });
    await act(async () => {
      ghostViewButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(wfPull.calls).toBe(1);
    expect(document.body.textContent).toContain('WF_BODY_0');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000 * 3);
    });
    await flush();
    expect(wfPull.calls, '卡 canceled（终态）必须停表').toBe(1);
  });

  it('子路径 B：卡与成员都卡运行态 + 恒 unavailable（零推进）→ 阶梯退避后停表', async () => {
    // 生产可达组合：后台 run 期间 server 死亡 → 无 turn.ended（卡恒 in_progress）也无
    // run-end（成员恒 running），拉取恒 unavailable —— 终态判据永不满足，唯一的有界性
    // 兜底是零推进停表（阶梯 10s + 30s×8 = 250s，共 10 次零推进后停）。
    // 「能红」自检：把 pull 里的 stall 退避摘掉（退回恒 3s 续排），本例必红。
    vi.useFakeTimers();
    wfPull.calls = 0;
    wfPull.unavailable = true;
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={WF} />);
    });
    await act(async () => {
      ghostViewButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(wfPull.calls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250_000);
    });
    await flush();
    expect(wfPull.calls).toBe(10);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_000);
    });
    await flush();
    expect(wfPull.calls, '连续零推进必须停表，不得无上界续排').toBe(10);
  });

  it('对照：run 与成员都在跑 → 3s 照常续排（停表判据不得误伤正常轮询）', async () => {
    vi.useFakeTimers();
    wfPull.calls = 0;
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={WF} />);
    });
    await act(async () => {
      ghostViewButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(wfPull.calls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    await flush();
    expect(wfPull.calls, '运行中必须照常续排').toBe(2);
  });
});

// ---------------------------------------------------------------- 失败态（P0/P1）

type WfStatus = ToolCallMsg['status'];

/** 失败态夹具：同时写 `msg.status` 与 `content.workflow.status`（卡片取前者，Rail 取后者）。 */
function makeWf(opts: {
  id: string;
  status: WfStatus;
  error?: string;
  summary?: string;
  phases?: RemoteWorkflowPhaseView[];
  agentsTotal?: number;
  usage?: { totalTokens: number; toolUses: number; durationMs: number };
}): ToolCallMsg {
  return {
    kind: 'tool_call',
    id: opts.id,
    turnId: 1,
    title: 'deploy',
    toolKind: 'workflow',
    toolName: 'Workflow',
    status: opts.status,
    createdAt: 1,
    workflow: {
      name: 'deploy',
      status: opts.status,
      phases: opts.phases ?? [],
      agentsTotal: opts.agentsTotal ?? 0,
      agentsDone: 0,
      error: opts.error,
      summary: opts.summary,
      ...(opts.usage !== undefined ? { usage: opts.usage } : {}),
    },
  };
}

describe('手机端工作流失败态：原因块 / 空态分流 / 卡头意图', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  it('★ 0 成员失败（Claude 预建空阶段）：显示清洗后原因与中性空态句，不再「等待子代理…」', async () => {
    // 「能红」点：把空态判据还原成 `!hasPhases`（预建空阶段 ⇒ 不显示空态）或删掉失败原因块，
    // 「失败原因 / 派发被拒绝 / 未启动任何子代理 / 不含等待子代理 / 不含 Phase 1」多条同时红。
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={makeWf({
        id: 'm-wf-zero',
        status: 'failed',
        phases: [{ title: 'Phase 1', agents: [] }],
        agentsTotal: 0,
        error: '<tool_use_error>派发被拒绝\n第二行</tool_use_error>',
      })} />);
    });

    const text = host.textContent ?? '';
    expect(text).toContain('失败原因');
    expect(text).toContain('派发被拒绝');
    expect(text).toContain('第二行');
    expect(text, '清洗后不得把 XML 标签漏给用户').not.toContain('tool_use_error');
    expect(text).toContain('工作流未启动任何子代理');
    expect(text, '空态句不得再指路「上方」：缺原因时与「引擎未提供失败原因」自相矛盾').not.toContain('上方');
    expect(text, '失败终态不得再显示运行态空态句').not.toContain('等待子代理');
    expect(text, '0 成员时不渲染预建的空阶段头').not.toContain('Phase 1');
    const card = host.querySelector<HTMLElement>('[data-workflow-card]')!;
    const failure = host.querySelector<HTMLElement>('[data-workflow-failure]');
    expect(failure).not.toBeNull();
    expect(failure!.className, '无 metaRow/descRow 时 failure 作为首个可见块挂头身细线').toContain('border-t');
    expect(failure!.className, '失败原因块不得再挂 bg-bg-canvas 暗底夹层').not.toContain('bg-bg-canvas');
    expect(failure!.className, '外层无四边红框（契约 81）').not.toContain('border-err');
    expect(failure!.nextElementSibling?.className, '内容区紧随 failure，不得再叠 border-t').not.toContain('border-t');
    expect(failure!.querySelector('.border-l-2')?.className, '有真实错误正文时使用纯左细红线').toContain('border-err/50');
    expect(failure!.outerHTML, '纯左细红线不加淡红底衬').not.toContain('bg-err/');
    expect(
      [...card.children].filter((el) => el.className.split(/\s+/).includes('border-t')),
      '终态卡片直属区块严格只有 1 条头身 border-t',
    ).toHaveLength(1);
  });

  it('★ 有成员失败：原因块在阶段列表之前、内容滚动容器之外，折叠卡头后仍在', async () => {
    // 「能红」点：把原因块塞进 `{open && …}`（折叠后消失）或塞进 `max-h-[380px]` 内容区，
    // closest / 折叠后仍存在两条断言直接红。
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={makeWf({
        id: 'm-wf-members',
        status: 'failed',
        phases: [{
          title: 'Scope',
          agents: [
            { id: 'a1', label: '子代理 A', state: 'done' },
            { id: 'a2', label: '子代理 B', state: 'failed' },
          ],
        }],
        agentsTotal: 2,
        error: '子代理 B 失败',
      })} />);
    });

    const failure = host.querySelector<HTMLElement>('[data-workflow-failure]');
    expect(failure).not.toBeNull();
    expect(failure!.className, '失败原因块不得再挂 bg-bg-canvas 暗底夹层').not.toContain('bg-bg-canvas');
    expect(failure!.className, '外层无四边红框（契约 81）').not.toContain('border-err');
    expect(failure!.querySelector('.border-l-2')?.className, '有真实错误正文时使用纯左细红线').toContain('border-err/50');
    expect(failure!.outerHTML, '纯左细红线不加淡红底衬').not.toContain('bg-err/');
    expect(failure?.textContent).toContain('子代理 B 失败');

    const phaseBtn = [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Scope'));
    expect(phaseBtn).toBeTruthy();
    expect(
      (failure!.compareDocumentPosition(phaseBtn!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      '原因块必须排在阶段列表之前',
    ).toBe(true);
    expect(failure!.closest('.max-h-\\[380px\\]'), '原因块不得被内容滚动容器裁走').toBeNull();

    const header = host.querySelector<HTMLButtonElement>('[data-workflow-header]');
    await act(async () => {
      header?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(host.querySelector('[data-workflow-failure]'), '折叠卡头只收 step 列表，原因块不消失').not.toBeNull();
  });

  it('★ 缺原因：单行安静兜底无冗余标题与按钮，读数行在失败提示之前，卡头禁用', async () => {
    // 「能红」点：把 headerIntent 恒判成 'reason' 或在无原文时仍渲染标题/按钮 ——
    // disabled / 无箭头 / 无按钮 / 无大写标题等断言红；直接渲染 `wf.error` 则兜底句断言红。
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={makeWf({
        id: 'm-wf-missing',
        status: 'failed',
        error: '',
        summary: '',
        usage: { totalTokens: 0, toolUses: 0, durationMs: 700 },
      })} />);
    });

    const metaRow = host.querySelector<HTMLElement>('[data-meta-row]');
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
      (metaRow!.compareDocumentPosition(failure!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      '读数行必须排在失败提示之前，不夹在失败原因与空态之间',
    ).toBe(true);
    expect(failure!.className, '读数行已在上方，失败提示不再叠 border-t').not.toContain('border-t');
    expect(failure!.nextElementSibling?.className, '内容区不再叠 border-t').not.toContain('border-t');
    expect(host.textContent).toContain('引擎未提供失败原因');
    expect(failure!.querySelector('.uppercase'), '无错误原文时不渲染冗余大写标题栏').toBeNull();
    expect(host.querySelector('[aria-label="复制原因"]')).toBeNull();
    expect([...host.querySelectorAll('[data-workflow-failure] button')]).toHaveLength(0);
    const header = host.querySelector<HTMLButtonElement>('[data-workflow-header]');
    expect(header?.disabled, '没有可兑现意图时卡头必须禁用').toBe(true);
    expect(host.querySelector('[data-workflow-header-arrow]')).toBeNull();
  });

  it('★ 缺原因且无读数：failure 作为首个可见块挂唯一 border-t，内容区不叠线', async () => {
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={makeWf({
        id: 'm-wf-missing-bare',
        status: 'failed',
        error: '',
        summary: '',
        phases: [{ title: 'Phase 1', agents: [] }],
        agentsTotal: 0,
      })} />);
    });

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
  });

  it('★ 单底色边界矩阵：三读数同排、仅说明展开（终态/运行态）、说明+失败共存', async () => {
    // 1. 完整三读数同排留在 [data-meta-row]
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={makeWf({
        id: 'm-wf-all-stats',
        status: 'completed',
        usage: { totalTokens: 2_270_000, toolUses: 42, durationMs: 1_190_000 },
      })} />);
    });
    const row = host.querySelector<HTMLElement>('[data-meta-row]');
    expect(row).toBeTruthy();
    expect(row!.textContent).toContain('2.27M');
    expect(row!.textContent).toContain('42');
    expect(row!.textContent).toContain('19m 50s');
    expect(row!.className).not.toContain('bg-bg-canvas');

    // 2. 无 metaRow 仅说明展开：终态只有 descRow 挂 border-t，且排在 failure 前
    const failedBase = makeWf({ id: 'm-wf-desc-failed', status: 'failed', error: '出错了' });
    await act(async () => {
      root.render(<ToolStandalone msg={{ ...failedBase, workflow: { ...failedBase.workflow!, description: 'DESC_ONLY' } }} />);
    });
    const trigger1 = host.querySelector<HTMLButtonElement>('[aria-label="工作流说明"]')!;
    await act(async () => trigger1.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const card1 = host.querySelector<HTMLElement>('[data-workflow-card]')!;
    const desc1 = host.querySelector<HTMLElement>('#wf-desc-m-wf-desc-failed')!;
    const failure1 = host.querySelector<HTMLElement>('[data-workflow-failure]')!;
    expect(desc1.className).toContain('border-t');
    expect(desc1.className).not.toContain('bg-bg-canvas');
    expect(desc1.compareDocumentPosition(failure1) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(failure1.className).not.toContain('border-t');
    expect(failure1.nextElementSibling?.className).not.toContain('border-t');
    expect([...card1.children].filter((el) => el.className.split(/\s+/).includes('border-t'))).toHaveLength(1);

    // 3. 运行态 showSweep 下展开说明：重新挂载避免复用上一张卡的 local descOpen，全卡 0 条 border-t
    await act(async () => root.unmount());
    root = createRoot(host);
    const runningBase = makeWf({
      id: 'm-wf-desc-run',
      status: 'in_progress',
      phases: [{ title: 'P1', agents: [{ id: 'a1', label: 'A1', state: 'running', toolCalls: 0 }] }],
      agentsTotal: 1,
    });
    await act(async () => {
      root.render(<ToolStandalone msg={{ ...runningBase, workflow: { ...runningBase.workflow!, description: 'DESC_ONLY' } }} />);
    });
    const trigger2 = host.querySelector<HTMLButtonElement>('[aria-label="工作流说明"]')!;
    expect(trigger2.getAttribute('aria-expanded')).toBe('false');
    await act(async () => trigger2.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const card2 = host.querySelector<HTMLElement>('[data-workflow-card]')!;
    expect(host.querySelector('#wf-desc-m-wf-desc-run')).toBeTruthy();
    expect(card2.querySelector('.card-sweep')).toBeTruthy();
    expect([...card2.children].filter((el) => el.className.split(/\s+/).includes('border-t'))).toHaveLength(0);
  });

  it('★ 卡头展开原因全文 + 复制完整清洗文本（28px 热区）', async () => {
    // 「能红」点：卡头/箭头仍绑卡级 `open`（默认 true）⇒ 首点后正文仍 line-clamp、
    // aria-expanded 翻错、箭头路径不变；复制预览而非完整清洗文本 ⇒ writeText 入参红。
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true, writable: true });
    const impact = vi.spyOn(haptics, 'impact').mockReturnValue(true);

    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={makeWf({
        id: 'm-wf-expand',
        status: 'failed',
        error: '<tool_use_error>派发被拒绝\n第二行</tool_use_error>',
      })} />);
    });

    const header = host.querySelector<HTMLButtonElement>('[data-workflow-header]');
    const arrow = host.querySelector<HTMLElement>('[data-workflow-header-arrow]');
    const body = host.querySelector<HTMLElement>('[data-workflow-failure-body]');
    expect(header?.getAttribute('aria-expanded')).toBe('false');
    expect(body?.className).toContain('line-clamp-2');
    expect(arrow?.dataset.expanded).toBe('false');
    expect(arrow?.querySelector('path[d="m9 6 6 6-6 6"]'), '收起态箭头朝右').toBeTruthy();

    await act(async () => {
      header?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(header?.getAttribute('aria-expanded')).toBe('true');
    expect(body?.className).not.toContain('line-clamp-2');
    expect(body?.className).toContain('max-h-[200px]');
    expect(arrow?.dataset.expanded).toBe('true');
    expect(arrow?.querySelector('path[d="m6 9 6 6 6-6"]'), '展开态箭头朝下').toBeTruthy();
    expect(impact).toHaveBeenCalledWith('light');

    const copyBtn = host.querySelector<HTMLButtonElement>('[aria-label="复制原因"]');
    expect(copyBtn?.className, '复制热区 28px（契约 296/346）').toContain('h-7');
    expect(host.querySelector('[data-workflow-failure] button')?.className).toContain('h-7');
    await act(async () => {
      copyBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(writeText).toHaveBeenCalledWith('派发被拒绝\n第二行');
    expect(copyBtn?.querySelector('path[d="M20 6 9 17l-5-5"]'), '复制成功后图标变对勾').toBeTruthy();
  });

  it('★ proposed 状态词为「排队中」，不再是「已完成」', async () => {
    // 「能红」点：还原旧 statusText 三元（非 failed/canceled 一律 workflowDone）⇒
    // 「含排队中 / 不含已完成」两条同时红。
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={makeWf({ id: 'm-wf-proposed', status: 'proposed' })} />);
    });
    expect(host.textContent).toContain('排队中');
    expect(host.textContent).not.toContain('已完成');
    expect(host.querySelector('[data-workflow-failure]')).toBeNull();
  });

  it('取消终态零成员：中性空态句，不出现失败原因块', async () => {
    // 「能红」点：空态不分流（恒 workflowNoAgents）⇒ 「本次未产生任何子代理 / 不含等待子代理」红。
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={makeWf({
        id: 'm-wf-canceled',
        status: 'canceled',
        phases: [{ title: 'Phase 1', agents: [] }],
        agentsTotal: 0,
      })} />);
    });
    expect(host.textContent).toContain('本次未产生任何子代理');
    expect(host.textContent).not.toContain('等待子代理');
    expect(host.querySelector('[data-workflow-failure]')).toBeNull();
  });

  it('★ 运行态 0 成员（预建空阶段）：不渲染空阶段，卡头无死操作，扫描线只因空态行在场', async () => {
    // 「能红」点：阶段门禁回退成 `phases.length` → 预建空阶段会渲染出「Phase 1」；
    // 卡头意图恒 'card' → 0 成员卡仍可点，而 `open` 只控制一个空的 step 列表（点了没变化）。
    root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={makeWf({
        id: 'm-wf-running-empty',
        status: 'in_progress',
        phases: [{ title: 'Phase 1', agents: [] }],
        agentsTotal: 0,
      })} />);
    });

    expect(host.textContent, '运行态零成员显示等待态').toContain('等待子代理');
    expect(host.textContent, '0 成员不渲染预建空阶段头').not.toContain('Phase 1');
    const header = host.querySelector<HTMLButtonElement>('[data-workflow-header]');
    expect(header!.disabled, '0 成员且无摘要：卡头无可兑现内容 → 禁用').toBe(true);
    expect(host.querySelector('[data-workflow-header-arrow]'), '无意图不渲染折叠箭头').toBeNull();
    // 空态句仍在卡头下方 ⇒ 底缘扫描线有真实内容可指示。
    expect(host.querySelector('.card-sweep'), '空态句是卡头下方唯一内容').not.toBeNull();
  });

  it('★ 已取消阶段不得显示绿色对号 CircleCheck，且胶囊文本如实显示「已取消 N」', async () => {
    // 事故场景：W3 Synthesize 阶段包含 1 个已取消的子代理，此前因误将 cancelledAgents
    // 计入 isPhaseDone，导致已取消的阶段胶囊误渲染绿色的 CircleCheck 对勾。
    root = createRoot(host);
    await act(async () => {
      root.render(
        <ToolStandalone
          msg={makeWf({
            id: 'm-wf-cancelled-phase',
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
          })}
        />,
      );
    });

    const phaseButtons = host.querySelectorAll<HTMLButtonElement>('button.group\\/phase');
    expect(phaseButtons.length).toBe(2);

    // 阶段 1 全完成：必须带有 CircleCheck
    const doneBtn = phaseButtons[0]!;
    expect(doneBtn.textContent).toContain('W2b Critique');
    expect(doneBtn.textContent).toContain('成功 2');
    expect(doneBtn.querySelector('svg.text-ok\\/80'), '全成功阶段必须有绿色 CircleCheck').toBeTruthy();

    // 阶段 2 已取消：绝不得带有 CircleCheck 绿色对号
    const cancelBtn = phaseButtons[1]!;
    expect(cancelBtn.textContent).toContain('W3 Synthesize');
    expect(cancelBtn.textContent).toContain('已取消 1');
    expect(cancelBtn.querySelector('svg.text-ok\\/80'), '已取消阶段绝不得出现绿色 CircleCheck 对号').toBeNull();
  });
});
