/**
 * @vitest-environment jsdom
 *
 * 桌面端子代理卡「结果摘要」段契约（与手机端同口径）：
 *  ① 标签为「结果摘要」（旧值「结果」）；
 *  ② 正文走 markdown 渲染（不再是带 `**` 标记的等宽纯文本）；
 *  ③ 与过程流做视觉分层：左缘强调条。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import { SubagentTranscriptModal } from './SubagentTranscript';
import { SUBAGENT_LONG_BODY_CHARS } from '@shared/subagentTranscript';
import type { UnifiedMessage } from '../../../shared/types';

/** 终态子代理卡：既有转录（过程流）又有收卡摘要。 */
function taskMsg(summary: string): UnifiedMessage {
  return {
    kind: 'tool_call',
    id: 'm-sum-1',
    turnId: 1,
    toolCallId: 'tc-sum',
    title: '审计代码',
    toolName: 'task',
    toolKind: 'task',
    status: 'completed',
    createdAt: 1,
    content: {
      text: summary,
      progress: { line: '', transcript: [{ seq: 1, kind: 'text', text: '过程正文', ts: 1 }] },
    },
  } as unknown as UnifiedMessage;
}

/** 同 taskMsg，但带三维性能指标（用于「有转录时 stats 仍在」契约）。 */
function taskMsgWithStats(summary: string): UnifiedMessage {
  const msg = taskMsg(summary);
  const c = (msg as unknown as { content: Record<string, unknown> }).content;
  c.subagent = { stats: { totalTokens: 123, totalDurationMs: 2300, totalToolUseCount: 7 } };
  return msg;
}

let host: HTMLDivElement;
let root: Root;

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="test-session" />);
  });
  return host;
}

async function expand(el: HTMLElement): Promise<void> {
  const btn = el.querySelector('button');
  await act(async () => {
    btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('桌面端子代理卡结果摘要段', () => {
  it('标签为「结果摘要」，正文按 markdown 渲染', async () => {
    const el = await render(taskMsg('**加粗结论**\n\n- 逐条核查通过'));
    await expand(el);
    expect(el.textContent).toContain('结果摘要'); // 默认语言 zh；旧值为「结果」
    expect(el.querySelector('strong')?.textContent).toBe('加粗结论');
    expect(el.textContent).not.toContain('**加粗结论**');
    expect(el.querySelector('li')?.textContent).toBe('逐条核查通过');
  });

  it('左缘强调条：摘要段与过程流视觉分层', async () => {
    const el = await render(taskMsg('结论'));
    await expand(el);
    const box = [...el.querySelectorAll('div')].find((d) => d.textContent === '结论');
    expect(box?.className).toContain('border-l-2');
  });

  it('超大结果摘要默认收起、点开才逐字进 DOM（旧实现一上来就平铺全文 → 红）', async () => {
    // 结果正文没有尺寸上限（数据层已整体去截断）：MB 级摘要必须默认收起 —— 旧的
    // `max-h-60 overflow-auto` 只裁视觉，DOM 与 markdown 解析照样全量。
    const big = `SUM_HEAD_${'x'.repeat(SUBAGENT_LONG_BODY_CHARS + 50)}_SUM_TAIL`;
    const el = await render(taskMsg(big));
    await expand(el);
    expect(el.textContent).toContain('结果摘要'); // 段标签仍在
    expect(el.textContent).not.toContain('SUM_HEAD_'); // 收起：正文一个字都没进 DOM
    expect(el.textContent).toContain(String(big.length)); // 按钮上给出体量

    const btn = [...el.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('展开长正文'));
    expect(btn, '找不到展开钮').toBeTruthy();
    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const shown = el.textContent ?? '';
    expect(shown).toContain('SUM_HEAD_');
    expect(shown).toContain('_SUM_TAIL');
    expect(shown).toContain('x'.repeat(SUBAGENT_LONG_BODY_CHARS + 50)); // 全文逐字可见（无省略）
  });

  it('卡内文本 == 派发任务书（KAP）：只呈现一次，末尾不出「结果摘要」段', async () => {
    const msg = taskMsg('PROMPT_MARKER');
    (msg as unknown as { content: Record<string, unknown> }).content.taskPrompt = 'PROMPT_MARKER';
    const el = await render(msg);
    await expand(el);
    expect((el.textContent?.match(/PROMPT_MARKER/g) ?? []).length).toBe(1); // 不重复
    expect(el.textContent).not.toContain('结果摘要');
  });

  it('无任务书的运行中卡：文本即任务书 → 「任务」段排在过程事件之前', async () => {
    const msg: UnifiedMessage = {
      kind: 'tool_call',
      id: 'm-brief',
      turnId: 1,
      toolCallId: 'tc-brief',
      title: '子代理',
      toolName: 'task',
      toolKind: 'task',
      status: 'in_progress',
      createdAt: 1,
      content: { text: 'BRIEF_MARKER', progress: { line: '', events: [{ kind: 'tool_call', title: 'EVENT_MARKER' }] } },
    } as unknown as UnifiedMessage;
    const el = await render(msg);
    await expand(el);
    const text = el.textContent ?? '';
    expect(text).toContain('任务');
    expect(text.indexOf('BRIEF_MARKER')).toBeLessThan(text.indexOf('EVENT_MARKER'));
  });

  it('放大模态：任务书以 st-prompt 气泡呈现 + 结果摘要段都在（与卡片同款）', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscriptModal
          open
          title="子代理"
          entries={[{ seq: 1, kind: 'text', text: '过程正文', ts: 1 }]}
          closed
          taskPrompt="BRIEF_MARKER"
          summary="**结论**"
          sessionId="test-session"
          onClose={() => {}}
        />,
      );
    });
    const text = host.textContent ?? '';
    expect(text).toContain('BRIEF_MARKER');
    expect(text).toContain('结果摘要');
    expect(host.querySelector('strong')?.textContent).toBe('结论');
    // 任务书走 user 气泡（不再走 markdown 段）：`data-msg-id` 锚点 + 纯文本，无 `.file-chip`。
    const bubble = host.querySelector<HTMLElement>('[data-msg-id="st-prompt"]');
    expect(bubble, '任务书气泡不在模态里').toBeTruthy();
    expect(bubble!.textContent).toContain('BRIEF_MARKER');
    expect(bubble!.querySelector('.file-chip')).toBeNull();
  });

  it('★ 放大模态：回执 + 任务书在场 → 回执行不呈现（此前该接线无锚点，摘掉门控全绿 → 红）', async () => {
    // 覆盖缺口（2026-10-07 对抗审核点名）：卡面两处有锚点，但**放大视图**那两处接线
    // 摘掉门控后相关套件全绿 —— 等于没被门禁钉住。此条与手机端同款锚点补上。
    await act(async () => {
      root.render(
        <SubagentTranscriptModal
          open
          title="子代理"
          entries={[{ seq: 1, kind: 'text', text: '过程正文', ts: 1 }]}
          closed
          receipt
          taskPrompt="调研 opencode 目录残缺的根因"
          summary="started subagent ac368442-b1f1-4505-8341-acea1e3595fe"
          sessionId="test-session"
          onClose={() => {}}
        />,
      );
    });
    const text = host.textContent ?? '';
    expect(text).not.toContain('started subagent'); // 回执文案不在模态里
    expect(text).toContain('调研 opencode 目录残缺的根因'); // 任务书气泡照旧
  });

  it('★ 放大模态：回执但无任务书 → 回执行照旧呈现（保留档不得被误伤）', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscriptModal
          open
          title="子代理"
          entries={[{ seq: 1, kind: 'text', text: '过程正文', ts: 1 }]}
          closed
          receipt
          summary="已在后台运行，完成后自动汇报…"
          sessionId="test-session"
          onClose={() => {}}
        />,
      );
    });
    expect(host.textContent).toContain('已在后台运行');
  });

  it('放大模态：结果摘要段的行内路径走 FileChip（sessionId 已透传；任务书气泡不产 file-chip）', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscriptModal
          open
          title="子代理"
          entries={[{ seq: 1, kind: 'text', text: '过程正文', ts: 1 }]}
          closed
          taskPrompt="看 `src/renderer/src/components/MessageItem.tsx` 这个文件"
          summary="结论见 `mobile/src/components/TurnParts.tsx`"
          sessionId="test-session"
          onClose={() => {}}
        />,
      );
    });
    // 结果摘要段含文件胶囊（缺 sessionId 时退化为普通 code，拿不到 .file-chip）。
    expect(host.querySelectorAll('.file-chip').length).toBeGreaterThanOrEqual(1);
    // 任务书气泡是纯文本用户气泡：行内路径不渲染 file-chip（与主对话用户气泡同款）。
    const bubble = host.querySelector<HTMLElement>('[data-msg-id="st-prompt"]')!;
    expect(bubble.querySelectorAll('.file-chip').length).toBe(0);
  });

  it('无转录（旧数据）分支同款：markdown + 强调条，不留两套样式', async () => {
    const msg = taskMsg('**旧卡结论**');
    (msg as unknown as { content: { progress: unknown } }).content.progress = { line: '', events: [{ kind: 'text', title: 'EVENT' }] };
    const el = await render(msg);
    await expand(el);
    expect(el.querySelector('strong')?.textContent).toBe('旧卡结论');
    const box = [...el.querySelectorAll('div')].find((d) => d.textContent === '旧卡结论');
    expect(box?.className).toContain('border-l-2');
  });

  it('★ 回执 + 任务书在场 → 回执行不再呈现（跨引擎按数据分流；旧实现照渲染 → 红）', async () => {
    const msg = taskMsg('started subagent ac368442-b1f1-4505-8341-acea1e3595fe');
    const c = (msg as unknown as { content: Record<string, unknown> }).content;
    c.receipt = true;
    c.taskPrompt = '调研 opencode 目录残缺的根因';
    const el = await render(msg);
    await expand(el);
    const text = el.textContent ?? '';
    // 回执文案（裸 childId）与「派发回执」标签都不再出现。
    expect(text).not.toContain('started subagent');
    expect(text).not.toContain('派发回执');
    // 任务书照旧可见（它是这张卡的输入，不因回执行隐藏而受影响）。
    expect(text).toContain('调研 opencode 目录残缺的根因');
  });

  it('★ 回执但无任务书 → 回执行照旧呈现（claude 后台 Bash / antigravity：回执是唯一交代去向处）', async () => {
    const msg = taskMsg('已在后台运行，完成后自动汇报…');
    (msg as unknown as { content: Record<string, unknown> }).content.receipt = true;
    const el = await render(msg);
    await expand(el);
    expect(el.textContent).toContain('派发回执');
    expect(el.textContent).toContain('已在后台运行');
  });

  it('★ 回执 + 任务书 + 陈旧 taskPromptMissing → 仍隐藏回执行（双端同构：判据不读 missing）', async () => {
    // 该组合是自相矛盾的陈旧旗标（codex 收卡形态）。旧实现让 missing 压过正文 ⇒ 桌面保留、
    // 手机隐藏（投影层抹 missing）—— 同一张卡两端相反。现判据只认正文，两端必然同判。
    const msg = taskMsg('started subagent ac368442-b1f1-4505-8341-acea1e3595fe');
    const c = (msg as unknown as { content: Record<string, unknown> }).content;
    c.receipt = true;
    c.taskPrompt = '调研 opencode 目录残缺的根因';
    c.taskPromptMissing = true;
    const el = await render(msg);
    await expand(el);
    expect(el.textContent).not.toContain('started subagent');
    expect(el.textContent).toContain('调研 opencode 目录残缺的根因');
  });

  it('有转录时三维性能指标仍在（旧实现只挂在无转录分支 → 用量整块消失）', async () => {
    // 跨端对齐：手机端自始恒渲染 stats，AGENTS.md 契约 29「展开首位呈现性能指标」
    // 也无「有转录时不显示」条件；桌面此前是 b4e19d1 引入转录流时被连带关进回退分支。
    const el = await render(taskMsgWithStats('结论'));
    await expand(el);
    for (const text of ['123 tok', '2.3s', '7 tools']) expect(el.textContent).toContain(text);
  });

  it('过程区只有一条入口分隔线：stats 与转录不再各画一条（旧实现三根连排横线 → 红）', async () => {
    const el = await render(taskMsgWithStats('结论'));
    await expand(el);
    // 卡内所有 border-t 元素：过程区容器一条 + 结果摘要段一条（结果段走 SubagentSection
    // 非 bare 档，自带 chrome）。stats 与转录容器都不再挂 border-t。
    const tops = [...el.querySelectorAll<HTMLElement>('div')].filter((d) => /(^|\s)border-t(\s|$)/.test(d.className));
    // 断言「stats 容器」与「转录容器」本身不带 border-t（分隔线由外层过程区容器唯一承担）。
    const statsEl = [...el.querySelectorAll<HTMLElement>('div')].find((d) => d.textContent === '123 tok2.3s7 tools');
    expect(statsEl, '找不到 stats 数值行').toBeTruthy();
    expect(statsEl!.className).not.toContain('border-b'); // 旧实现数值行有 border-b，纯冗余
    // stats 与转录的共同祖先（过程区容器）恰好带一条 border-t。
    const container = statsEl!.parentElement?.closest('div.border-t');
    expect(container, '过程区容器应带唯一入口线').toBeTruthy();
    expect(tops.length).toBeLessThanOrEqual(2); // 过程区 1 条 + 结果摘要段 1 条
  });
});

describe('桌面端子代理卡展开底部留白（消除紧挨底边）', () => {
  it('单行提示行（detached 等）带有 py-2 留白，避免贴死底边', async () => {
    const el = await render({
      kind: 'tool_call',
      id: 'm-detach-1',
      turnId: 1,
      toolCallId: 'tc-detach',
      title: '后台任务',
      toolName: 'task',
      toolKind: 'task',
      status: 'completed',
      createdAt: 1,
      content: {
        bgTracking: 'detached',
      },
    } as unknown as UnifiedMessage);
    await expand(el);
    const p = el.querySelector('p');
    expect(p, '找不到单行说明段').toBeTruthy();
    expect(p!.className).toContain('py-2');
  });

  it('任务简要段（briefOnly）带有 py-2 留白，避免贴死底边', async () => {
    const el = await render({
      kind: 'tool_call',
      id: 'm-brief-1',
      turnId: 1,
      toolCallId: 'tc-brief',
      title: '派发任务',
      toolName: 'task',
      toolKind: 'task',
      status: 'in_progress',
      createdAt: 1,
      content: {
        text: '任务书正文内容',
      },
    } as unknown as UnifiedMessage);
    await expand(el);
    const briefWrapper = el.querySelector('.px-3');
    expect(briefWrapper, '找不到 briefWrapper').toBeTruthy();
    expect(briefWrapper!.className).toContain('py-2');
  });

  it('桌面卡内与大窗：Kimi 信封与带 stats 的 <usage> 同文摘要自动去重抑制', async () => {
    const body = '阶段 1 已完成，以下为桌面端核查结论与交付清单。'.repeat(5);
    const kimiWrapped =
      `agent_id: agent-0\nactual_subagent_type: coder\nstatus: completed\nstop_reason: completed\n\n[summary]\n${body}\n\n` +
      'resume_hint: Continue with Agent(resume="agent-0", prompt="...").';

    const cardMsg = {
      kind: 'tool_call',
      id: 'm-kimi-desk',
      turnId: 1,
      toolCallId: 'tc-kimi-desk',
      title: 'Kimi 子代理',
      toolName: 'task',
      toolKind: 'task',
      status: 'completed',
      createdAt: 1,
      content: {
        text: kimiWrapped,
        progress: { line: '', transcript: [{ seq: 1, kind: 'text', text: body, ts: 1 }] },
      },
    } as unknown as UnifiedMessage;
    const cardEl = await render(cardMsg);
    await expand(cardEl);
    expect(cardEl.textContent).toContain('阶段 1 已完成');
    expect(cardEl.textContent).not.toContain('结果摘要');
    expect(cardEl.textContent).not.toContain('resume_hint:');

    const usageWrapped = `${body}\n<usage>total_tokens: 66</usage>`;
    await act(async () => {
      root.render(
        <SubagentTranscriptModal
          open
          title="Claude 大窗"
          entries={[{ seq: 1, kind: 'text', text: body, ts: 1 }]}
          closed
          summary={usageWrapped}
          statsPresent={true}
          sessionId="test-session"
          onClose={() => {}}
        />,
      );
    });
    expect(host.textContent).toContain('阶段 1 已完成');
    expect(host.textContent).not.toContain('结果摘要');
  });
});
