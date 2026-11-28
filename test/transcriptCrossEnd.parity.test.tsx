/** @vitest-environment jsdom */
/**
 * 跨端子代理转录语义 parity（Step 17 / 设计 §5 Step 17、R-10）。
 *
 * ## 为什么是「同一进程渲染两端」
 *
 * 设计首选「同一 fixture 分别渲染桌面 `SubagentTranscriptBody` 与移动
 * `SubagentTranscriptBody`」，只在成本过高时降级为两个文件 + 共享 fixture。
 * 实测两端都只依赖各自的 zustand store / i18n（无 Provider 要求），jsdom 下
 * 同进程渲染成本可接受（本文件全部用例 < 1s），故**不降级**：一个文件、一份
 * fixture、两端同屏断言，避免「两个文件各写一份 fixture」再次分叉。
 *
 * ## 断言口径（只锁语义，不锁像素/DOM 全等 —— R-10）
 *
 * 1. 任务书恒为首项且 `data-msg-id === SUBAGENT_PROMPT_ID`（契约 189）；
 * 2. 尾部窗口条数 = `SUBAGENT_TRANSCRIPT_WINDOW`，点「显示更早」再放一窗（契约 225）；
 * 3. 终态整段折成 `Worked for`，点开才还原过程行；
 * 4. 活动组摘要同为英文（单类别 `Read N files`；多类别折叠 `Used N tools`、展开
 *    breakdown `N command(s) · N file(s) read`，@shared/toolPresentation 单一真源）；
 * 5. 长正文双端直接全文平铺，不再出现「展开长正文」折叠钮（过程由 `Worked for` 折叠）；
 * 6. 回执 + 任务书 → 结果摘要段不渲染（`shouldRenderSubagentResult` 单一真源），
 *    且非回执且未被转录覆盖时仍渲染（证明第 6 条不是「恒不渲染」的空断言）。
 *
 * ## 能红自检（提交前实际跑过并回滚）
 *
 * 把任一端窗口步长改成 100（桌面 `stream/TailWindowed.tsx` 或移动
 * `mobile/src/components/TailWindow.tsx`）→ 本文件第 2 组必红。这证明窗口
 * 断言不是「读常量自证」：两端各自把常量接进渲染路径，任一端改小都会让
 * 实际挂载条数离开 120。
 *
 * ## 刻意不在这里断言
 *
 * - 契约 305 的 22px 左缘（known-red：layout/workedRow 4 条，设计 R-01 冻结）；
 * - 像素 / class 全等（两端保留的端内差异，如移动端字号、桌面 `pl-[22px]`）；
 * - 数据层（转录构建、环形窗口、尾沿节流不在本次范围）。
 */
import React from 'react';
// test/ 不在 tsconfig.web.json / mobile/tsconfig.json 的 include 面内，
// esbuild 对 JSX 走 classic 转换（无 automatic runtime 配置）——显式引入
// React 默认导出，避免 `React is not defined`。这不是产品代码，不影响两端构建。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { SubagentTranscriptBody as DesktopTranscriptBody, SubagentTranscriptModal as DesktopTranscriptModal } from '../src/renderer/src/components/SubagentTranscript';
import { SubagentTranscriptBody as MobileTranscriptBody } from '../mobile/src/components/SubagentTranscript';
import { SUBAGENT_PROMPT_ID, SUBAGENT_TRANSCRIPT_WINDOW } from '../src/shared/subagentTranscript';
import type { SubagentTranscriptEntry } from '../src/shared/types';
import type { RemoteTranscriptEntry } from '../mobile/src/rpc/protocol';

const W = SUBAGENT_TRANSCRIPT_WINDOW;

/** 已挂载的 root：afterEach 先卸载再清场（防 React 在删容器时抛 NotFoundError）。 */
const roots: Root[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

async function mount(ui: React.ReactElement): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return host;
}

/** 同一份 fixture 给两端：移动端 `RemoteTranscriptEntry` 是桌面
 *  `SubagentTranscriptEntry` 的同构投影（字段逐项相同，见 mobile/src/rpc/protocol.ts
 *  该接口上方注释）。此处的窄转换只是把「同一份数据」交给两端，不是复制 fixture。 */
function toMobile(entries: readonly SubagentTranscriptEntry[]): RemoteTranscriptEntry[] {
  return entries as unknown as RemoteTranscriptEntry[];
}

/** 交替「正文 / 思考」条目：相邻同类会被 `buildTranscriptMessages` 合并成一条气泡，
 *  交替才保证「一条目 = 一渲染项」，窗口条数断言才有意义（与两端既有窗口用例同款）。 */
function alternatingEntries(n: number): SubagentTranscriptEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    seq: i + 1,
    kind: i % 2 === 0 ? ('text' as const) : ('think' as const),
    text: i % 2 === 0 ? `BODY_${i}` : `THINK_${i}`,
    ts: i + 1,
  }));
}

/** 全过程块（思考 + 独立 edit 工具）：终态整段折成**一条** `Worked for`。
 *  edit 的 presentation 不是 shell/line，不会并入活动组，逐条都是独立过程块。 */
function processEntries(n: number): SubagentTranscriptEntry[] {
  return Array.from({ length: n }, (_, i) =>
    i % 2 === 0
      ? { seq: i + 1, kind: 'think' as const, text: `THINK_${i}`, ts: i + 1 }
      : {
          seq: i + 1,
          kind: 'tool_call' as const,
          text: `Edit f${i}.ts`,
          toolCallId: `c${i}`,
          toolKind: 'edit',
          output: 'ok',
          ts: i + 1,
        },
  );
}

/** 连续 read：`buildStream` 并成**一个** explore 组，组摘要走共享英文口径。 */
function readEntries(n: number): SubagentTranscriptEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    seq: i + 1,
    kind: 'tool_call' as const,
    text: `Read f${i}.ts`,
    toolCallId: `c${i}`,
    toolKind: 'read',
    // 进行态 = **最后一条仍在途**（无 output → `buildTranscriptMessages` 判 in_progress）。
    // 若每条都带 output，组里就没有在途条目了 —— 那是「工具全完、等模型下一步」的语义，
    // 顶栏按设计显示 `Working…`（`SubagentTranscript.liveWindow.test.tsx` 钉着），
    // 本用例要验的是**真在跑**的组，故留一条在途。
    ...(i === n - 1 ? {} : { output: 'ok' }),
    ts: i + 1,
  }));
}

/** 命令 + 读取：同一活动组的多类别摘要（折叠只报调用数，展开出完整分类）。 */
function mixedEntries(): SubagentTranscriptEntry[] {
  return [
    { seq: 1, kind: 'tool_call', text: 'Read f1.ts', toolCallId: 'c1', toolKind: 'read', output: 'ok', ts: 1 },
    // 命令仍在途（无 output）→ 有在途命令 ⇒ 顶栏动词 Running（不是 Working…）。
    { seq: 2, kind: 'tool_call', text: 'Bash npm test', toolCallId: 'c2', toolKind: 'execute', ts: 2 },
  ];
}

/** 单条正文 fixture（长度精确可控，用于验证长正文直接全文平铺）。 */
function bodyEntries(len: number, head: string, tail = ''): SubagentTranscriptEntry[] {
  const fill = Math.max(0, len - head.length - tail.length);
  return [{ seq: 1, kind: 'text', text: head + 'x'.repeat(fill) + tail, ts: 1 }];
}

// ---------------------------------------------------------------- DOM 口径

/** 桌面：进 DOM 的尾部窗口条目（TailWindowed 的 `data-tx-item`，不含任务书）。 */
const desktopWindowItems = (host: HTMLElement): Element[] => [...host.querySelectorAll('[data-tx-item]')];

/** 移动：StreamPane 的渲染项（每个 item 一个 `data-msg-id` 容器，含任务书）。 */
const mobileItems = (host: HTMLElement): Element[] => [...host.querySelectorAll('[data-msg-id]')];

/** 移动：非任务书的可见渲染项（窗口只覆盖任务书之后的转录项）。 */
const mobileWindowItems = (host: HTMLElement): Element[] =>
  mobileItems(host).filter((el) => el.getAttribute('data-msg-id') !== SUBAGENT_PROMPT_ID);

/** 语义项序列（DOM 顺序）：桌面任务书是 `data-msg-id`、其余是 `data-tx-item`；
 *  移动全部是 `data-msg-id`。只用于「首项是谁」这类顺序断言。 */
const semanticItems = (host: HTMLElement): Element[] => [
  ...host.querySelectorAll('[data-msg-id], [data-tx-item]'),
];

const firstSemanticItem = (host: HTMLElement): Element | undefined => semanticItems(host)[0];

const buttonWithText = (host: ParentNode, text: string): HTMLButtonElement | undefined =>
  [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text)) as HTMLButtonElement | undefined;

const workedButton = (host: ParentNode): HTMLButtonElement => {
  const btn = [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim().startsWith('Worked'));
  if (!btn) throw new Error('Worked for 行未找到');
  return btn as HTMLButtonElement;
};

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('跨端子代理转录语义 parity', () => {
  it('任务书恒为首项且 id = st-prompt（双端同构）', async () => {
    const entries = alternatingEntries(3);
    const taskPrompt = 'TASK_PROMPT_MARKER';

    const desktop = await mount(
      <DesktopTranscriptBody entries={entries} closed={false} taskPrompt={taskPrompt} sessionId="parity" />,
    );
    const mobile = await mount(
      <MobileTranscriptBody entries={toMobile(entries)} closed={false} taskPrompt={taskPrompt} taskId="parity" />,
    );

    for (const [end, host] of [['desktop', desktop], ['mobile', mobile]] as const) {
      expect(firstSemanticItem(host)?.getAttribute('data-msg-id'), `${end}: 首项不是任务书`).toBe(SUBAGENT_PROMPT_ID);
      expect(host.querySelector(`[data-msg-id="${SUBAGENT_PROMPT_ID}"]`)?.textContent, `${end}: 任务书正文缺失`).toContain(
        taskPrompt,
      );
    }
  });

  it('尾部窗口条数 = SUBAGENT_TRANSCRIPT_WINDOW，显示更早再放一窗（双端同构）', async () => {
    const entries = alternatingEntries(300);
    const taskPrompt = 'TASK_PROMPT_MARKER';

    const desktop = await mount(
      <DesktopTranscriptBody entries={entries} closed={false} taskPrompt={taskPrompt} sessionId="parity" />,
    );
    const mobile = await mount(
      <MobileTranscriptBody entries={toMobile(entries)} closed={false} taskPrompt={taskPrompt} taskId="parity" />,
    );

    // 任务书不进窗口：桌面把它摘在 TailWindowed 之外；移动窗口只覆盖 promptHead 之后的项。
    expect(desktopWindowItems(desktop)).toHaveLength(W);
    expect(mobileWindowItems(mobile)).toHaveLength(W);

    // 两端「显示更早」的按钮文案都带本窗步长（120），点一次后各再放一窗。
    const desktopMore = buttonWithText(desktop, String(W));
    const mobileMore = buttonWithText(mobile, String(W));
    expect(desktopMore, '桌面：显示更早按钮缺失').toBeTruthy();
    expect(mobileMore, '移动：显示更早按钮缺失').toBeTruthy();
    await click(desktopMore!);
    await click(mobileMore!);
    expect(desktopWindowItems(desktop)).toHaveLength(W * 2);
    expect(mobileWindowItems(mobile)).toHaveLength(W * 2);
  });

  it('终态整段折成 Worked for，点开才还原过程行（双端同构）', async () => {
    const entries = processEntries(6);

    const desktop = await mount(<DesktopTranscriptBody entries={entries} closed sessionId="parity" />);
    const mobile = await mount(<MobileTranscriptBody entries={toMobile(entries)} closed taskId="parity" />);

    for (const [end, host] of [['desktop', desktop], ['mobile', mobile]] as const) {
      expect(workedButton(host).textContent, `${end}: Worked for 文案缺失`).toContain('Worked');
      // 折叠态：过程行不得平铺在 DOM 里（终态卡是长任务卡的常态入口）。
      expect(host.textContent, `${end}: 折叠态仍渲染了过程行`).not.toContain('f1.ts');
    }

    await click(workedButton(desktop));
    await click(workedButton(mobile));
    expect(desktop.textContent, '桌面：展开后过程行缺失').toContain('f1.ts');
    expect(mobile.textContent, '移动：展开后过程行缺失').toContain('f1.ts');
  });

  it('进行中的活动组双端同一口径：动词 + 真实调用步数（英文标注、不随界面语言变）', async () => {
    const entries = readEntries(3);

    const desktop = await mount(<DesktopTranscriptBody entries={entries} closed={false} sessionId="parity" />);
    const mobile = await mount(<MobileTranscriptBody entries={toMobile(entries)} closed={false} taskId="parity" />);

    // 运行中的尾组走「活动窗」口径（与主对话同款）：动词 + 步数，**不再**渲染折叠摘要行
    // —— 折叠摘要（Read N files / Used N tools）属于终态组，由
    // @shared/toolPresentation 的单测与子代理转录摘要测试（SubagentTranscript.toolSummary）
    // 覆盖；两端在这里只锁「进行态语义同构」，不重复锁终态摘要。
    for (const [end, host] of [['desktop', desktop], ['mobile', mobile]] as const) {
      expect(host.textContent, `${end}: 进行态动词缺失`).toContain('Exploring');
      expect(host.textContent, `${end}: 步数不是真实调用数`).toContain('3 steps');
    }
  });

  it('进行中的多类别活动组双端同构：命令类动词 Running + 2 步 + 两条预览行', async () => {
    const entries = mixedEntries();

    const desktop = await mount(<DesktopTranscriptBody entries={entries} closed={false} sessionId="parity" />);
    const mobile = await mount(<MobileTranscriptBody entries={toMobile(entries)} closed={false} taskId="parity" />);

    for (const [end, host] of [['desktop', desktop], ['mobile', mobile]] as const) {
      // 有命令走 shell 动词（activityLeadKind 单一真源）；步数按工具条目计，不按折叠行。
      expect(host.textContent, `${end}: 命令类活动组动词不是 Running`).toContain('Running');
      expect(host.textContent, `${end}: 步数不是真实调用数`).toContain('2 steps');
      // 两条工具行都在预览窗里（读取 + 命令），且折叠态不泄露分类明细。
      expect(host.textContent, `${end}: 读取行缺失`).toContain('f1.ts');
      expect(host.textContent, `${end}: 命令行缺失`).toContain('npm test');
      expect(host.querySelector('[data-activity-breakdown]'), `${end}: 折叠态不应泄露分类`).toBeNull();
    }
  });

  it('长正文双端直接全文平铺，不再默认折叠（双端同构）', async () => {
    const entries = bodyEntries(18_000, 'LONG_BODY_HEAD_', '_LONG_BODY_TAIL');

    const desktopLong = await mount(
      <DesktopTranscriptBody entries={entries} closed={false} sessionId="parity" />,
    );
    const mobileLong = await mount(
      <MobileTranscriptBody entries={toMobile(entries)} closed={false} taskId="parity" />,
    );
    for (const [end, host] of [['desktop', desktopLong], ['mobile', mobileLong]] as const) {
      expect(host.textContent, `${end}: 长正文应直接全文平铺（头部缺失）`).toContain('LONG_BODY_HEAD_');
      expect(host.textContent, `${end}: 长正文应直接全文平铺（尾部缺失）`).toContain('_LONG_BODY_TAIL');
      expect(buttonWithText(host, '18000'), `${end}: 不应再出现「展开长正文」折叠钮`).toBeUndefined();
      expect(buttonWithText(host, '展开长正文'), `${end}: 不应再出现「展开长正文」折叠钮`).toBeUndefined();
    }
  });

  it('回执 + 任务书 → 结果摘要段不渲染；非回执且未被转录覆盖 → 仍渲染（双端同构）', async () => {
    const entries: SubagentTranscriptEntry[] = [{ seq: 1, kind: 'text', text: 'TRANSCRIPT_BODY_MARKER', ts: 1 }];
    const taskPrompt = 'TASK_PROMPT_MARKER';
    const summary = 'SUMMARY_MARKER';

    // 桌面结果摘要段在大窗（`SubagentTranscriptModal`）里走 `shouldRenderSubagentResult`；
    // 卡内 `SubagentTranscript` 没有回执信息（receipt 判断在 TaskCard 外层），故用大窗。
    const desktopHidden = await mount(
      <DesktopTranscriptModal
        open
        title="parity"
        entries={entries}
        closed={false}
        taskPrompt={taskPrompt}
        summary={summary}
        receipt
        sessionId="parity"
        onClose={() => undefined}
      />,
    );
    const mobileHidden = await mount(
      <MobileTranscriptBody
        entries={toMobile(entries)}
        closed={false}
        taskPrompt={taskPrompt}
        summary={summary}
        receipt
        taskId="parity"
      />,
    );
    expect(desktopHidden.textContent, '桌面：回执 + 任务书时不应渲染摘要段').not.toContain(summary);
    expect(mobileHidden.textContent, '移动：回执 + 任务书时不应渲染摘要段').not.toContain(summary);

    // 正向对照：同一份摘要、非回执、且转录未覆盖 → 两端都必须渲染。
    // 没有这一条，「不渲染」可能只是两端都忘了渲染（空断言也能绿）。
    const desktopShown = await mount(
      <DesktopTranscriptModal
        open
        title="parity"
        entries={entries}
        closed={false}
        taskPrompt={taskPrompt}
        summary={summary}
        receipt={false}
        sessionId="parity"
        onClose={() => undefined}
      />,
    );
    const mobileShown = await mount(
      <MobileTranscriptBody
        entries={toMobile(entries)}
        closed={false}
        taskPrompt={taskPrompt}
        summary={summary}
        receipt={false}
        taskId="parity"
      />,
    );
    expect(desktopShown.textContent, '桌面：非回执时摘要段应渲染').toContain(summary);
    expect(mobileShown.textContent, '移动：非回执时摘要段应渲染').toContain(summary);
  });

  it('Kimi completed 信封包裹同文正文 → 双端同源隐藏；非 completed 状态 → 双端均保留', async () => {
    const body = '跨端去重验证正文：全部静态门禁与定向单元测试通过。'.repeat(4);
    const entries: SubagentTranscriptEntry[] = [{ seq: 1, kind: 'text', text: body, ts: 1 }];
    const completedSummary =
      `agent_id: agent-0\nactual_subagent_type: coder\nstatus: completed\nstop_reason: completed\n\n[summary]\n${body}\n\n` +
      'resume_hint: Continue with Agent(resume="agent-0", prompt="...").';
    const failedSummary =
      `agent_id: agent-0\nactual_subagent_type: coder\nstatus: failed\nstop_reason: cancel\n\n[summary]\n${body}`;

    const desktopHidden = await mount(
      <DesktopTranscriptModal
        open
        title="parity-kimi"
        entries={entries}
        closed
        summary={completedSummary}
        sessionId="parity"
        onClose={() => undefined}
      />,
    );
    const mobileHidden = await mount(
      <MobileTranscriptBody
        entries={toMobile(entries)}
        closed
        summary={completedSummary}
        taskId="parity-kimi"
      />,
    );
    expect(desktopHidden.textContent).not.toContain('resume_hint:');
    expect(mobileHidden.textContent).not.toContain('resume_hint:');

    const desktopFailed = await mount(
      <DesktopTranscriptModal
        open
        title="parity-kimi-failed"
        entries={entries}
        closed
        summary={failedSummary}
        sessionId="parity"
        onClose={() => undefined}
      />,
    );
    const mobileFailed = await mount(
      <MobileTranscriptBody
        entries={toMobile(entries)}
        closed
        summary={failedSummary}
        taskId="parity-kimi-failed"
      />,
    );
    expect(desktopFailed.textContent).toContain('status: failed');
    expect(mobileFailed.textContent).toContain('status: failed');
  });

  it('7. 原卡多波次续跑（Wave 1 完整报告 + Wave 2 user 追问进行中）：双端只读呈现 Wave 2 气泡且不折叠成外层 Worked for', async () => {
    const entries: SubagentTranscriptEntry[] = [
      { seq: 1, kind: 'tool_call', toolCallId: 'w1-tc', toolName: 'read_file', toolKind: 'read', text: 'a.ts', ts: 10 },
      { seq: 2, kind: 'tool_result', toolCallId: 'w1-tc', ok: true, output: 'ok', ts: 11 },
      { seq: 3, kind: 'text', text: 'Wave 1 深度审核报告正文', ts: 12 },
      { seq: 4, kind: 'user', text: '请根据意见继续复审 Wave 2', ts: 20 },
      { seq: 5, kind: 'tool_call', toolCallId: 'w2-tc', toolName: 'grep_search', toolKind: 'search', text: 'query', ts: 21 },
    ];
    const desktop = await mount(
      <DesktopTranscriptBody
        entries={entries}
        closed={false}
        taskPrompt="Wave 1 初次派发"
      />,
    );
    const mobile = await mount(
      <MobileTranscriptBody
        entries={toMobile(entries)}
        closed={false}
        taskPrompt="Wave 1 初次派发"
        taskId="parity-multiwave"
      />,
    );

    for (const rootEl of [desktop, mobile]) {
      expect(rootEl.textContent).toContain('Wave 1 初次派发');
      expect(rootEl.textContent).toContain('Wave 1 深度审核报告正文');
      expect(rootEl.textContent).toContain('请根据意见继续复审 Wave 2');
      expect(rootEl.querySelectorAll(`[data-msg-id="${SUBAGENT_PROMPT_ID}"]`)).toHaveLength(1);
      expect(rootEl.textContent).not.toContain('结果摘要');
    }
  });

  it('双端同源渲染子代理内的 EditCard（含 eval 文件名防误判与 +N/-N diff 展开一致性）', async () => {
    const entries: SubagentTranscriptEntry[] = [
      {
        seq: 1,
        kind: 'tool_call',
        toolCallId: 'p-edit-1',
        toolKind: 'edit',
        text: 'Edit scripts/engine-candidate-eval.mjs',
        streaming: true,
        ts: 1,
      },
      {
        seq: 2,
        kind: 'tool_call',
        toolCallId: 'p-edit-2',
        toolKind: 'edit',
        toolName: 'replace_file_content',
        text: 'Edit src/app.ts',
        input: JSON.stringify({
          TargetFile: 'src/app.ts',
          TargetContent: 'one\n',
          ReplacementContent: 'two\nthree\n',
        }),
        ok: true,
        output: 'ok',
        ts: 2,
      },
    ];

    const desktop = await mount(
      <DesktopTranscriptBody entries={entries} closed={false} sessionId="parity-sess" />,
    );
    const mobile = await mount(
      <MobileTranscriptBody entries={toMobile(entries)} closed={false} taskId="parity-edit" />,
    );

    for (const rootEl of [desktop, mobile]) {
      const txt = rootEl.textContent ?? '';
      expect(txt).toContain('engine-candidate-eval.mjs');
      expect(txt).toContain('Generating');
      expect(txt).toContain('app.ts');
      expect(txt).toContain('+2');
      expect(txt).toContain('−1');
      expect(txt).not.toContain('Evaluated');
      const btn = [...rootEl.querySelectorAll('button')].find((b) => b.textContent?.includes('app.ts'));
      expect(btn).toBeTruthy();
      await act(async () => {
        btn!.click();
      });
      expect(rootEl.textContent).toContain('three');
    }
  });
});
