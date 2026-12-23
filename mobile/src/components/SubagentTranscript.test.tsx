/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, beforeAll } from 'vitest';
import { useI18nStore } from '../i18n';
import { SubagentTranscript, SubagentTranscriptSheet } from './SubagentTranscript';
import { MessageBubble } from './MessageBubble';
import { TAIL_WINDOW_STEP } from './TailWindow';
import { SUBAGENT_TRANSCRIPT_WINDOW } from '@shared/subagentTranscript';
import type { RemoteMessage, RemoteTranscriptEntry } from '../rpc/protocol';

let host: HTMLDivElement;
let root: Root;
let height: number;
let top: number;

const TEST_ENTRIES: RemoteTranscriptEntry[] = [
  { seq: 1, kind: 'think', text: 'thinking...', ts: 1 },
  { seq: 2, kind: 'text', text: 'doing work...', ts: 2 },
  { seq: 3, kind: 'text', text: 'more content to scroll...', ts: 3 },
];

beforeEach(() => {
  height = 1000;
  top = 0;
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(() => top);
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation((value) => { top = Math.max(0, Math.min(value, height - 200)); });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

/** 相邻同类 text/think 会被 @shared/subagentTranscript 合并成同一条气泡，故交错
 *  生成；并一律 closed=false —— closed 会合成 turn_end，进而把过程项折进
 *  `Worked for` 行，渲染项数就不再等于条目数（本组断言按渲染项数计窗口）。
 *  「已折叠成一条 Worked for」的形状另有 manyToolEntries（见下）。 */
function manyEntries(n: number): RemoteTranscriptEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    seq: i + 1,
    kind: i % 2 === 0 ? 'text' : 'think',
    text: i % 2 === 0 ? `entry-${i}` : `think-${i}`,
    ts: i + 1,
  })) as RemoteTranscriptEntry[];
}

/** 已结束（closed）子代理的过程条目：**全是独立工具调用**。
 *  刻意不用 text/think —— 相邻同类会被 @shared/subagentTranscript 合并成一条，
 *  而 text 段在无 trailing 时是 pinned（不折叠）：那样折出来的 Worked for 只装
 *  think、text 全留在顶层，顶层窗口照样触发，恰好绕开本波要锁的路径
 *  （「1 条渲染项里装着上千条过程」）。这里的形状让整段过程折成**一条** Worked for。 */
function manyToolEntries(n: number): RemoteTranscriptEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    seq: i + 1,
    kind: 'tool_call',
    text: `tool-${i}`,
    toolKind: 'other',
    output: 'ok',
    ts: i + 1,
  })) as RemoteTranscriptEntry[];
}

/** 连续 read 工具会被 buildStream 并成**一个** explore 组：1 条流项承载 N 条条目，
 *  组摘要（ToolSummary）展开是「折叠段里的第二处一次性全挂」。 */
function manyReadEntries(n: number): RemoteTranscriptEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    seq: i + 1,
    kind: 'tool_call',
    text: `read-${i}`,
    toolKind: 'read',
    output: 'ok',
    ts: i + 1,
  })) as RemoteTranscriptEntry[];
}

/** 已挂载的渲染项数（StreamPane 每个 item 一个 [data-msg-id] 容器）。 */
const renderedItems = (scope: ParentNode): number => scope.querySelectorAll('[data-msg-id]').length;
const showEarlierButton = (scope: ParentNode): HTMLButtonElement | null =>
  scope.querySelector('button[data-testid="subagent-show-earlier"]');
const innerShowEarlier = (scope: ParentNode, id: string): HTMLButtonElement | null =>
  scope.querySelector(`button[data-testid="${id}"]`);
/** 活动组摘要行（统一入组后，连续 line 工具先出一个摘要，展开才逐条）。 */
const groupSummaryButton = (scope: ParentNode, text: string): HTMLButtonElement | undefined =>
  [...scope.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text));
/** 已挂载的过程行数：ToolLine 的动词 span 带 data-text（与窗口实现方式无关 ——
 *  旧实现「一次性全挂」时这里同样是全量，故它是「旧行为必红」的独立证据）。 */
const renderedProcessRows = (scope: ParentNode): number => scope.querySelectorAll('[data-text]').length;
/** `Worked for` 行按钮（过程总折叠行的展开入口）。 */
const workedRowButton = (scope: ParentNode): HTMLButtonElement => {
  const btn = Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.startsWith('Worked'));
  if (!btn) throw new Error('Worked for 行未找到');
  return btn as HTMLButtonElement;
};
const clickEl = async (el: Element): Promise<void> => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
};

// 组件/服务文案已接入 i18n：jsdom 的 navigator.language 是 en-US，先把词典钉在中文再断言中文文案。
beforeAll(() => {
  useI18nStore.setState({ locale: 'zh' });
});

describe('子代理转录懒渲染窗口', () => {
  it('默认只挂载最后 120 条，顶部「显示更早」每次再放 120 条，反复展开可回到最早一条', async () => {
    await act(async () => {
      root.render(<SubagentTranscript entries={manyEntries(300)} closed={false} taskId="win-embed" />);
    });
    expect(renderedItems(host)).toBe(120);
    const first = showEarlierButton(host);
    expect(first).not.toBeNull();
    expect(first!.textContent).toContain('120'); // 本次能再放出多少条

    await act(async () => {
      first!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(renderedItems(host)).toBe(240);
    const second = showEarlierButton(host);
    expect(second).not.toBeNull();
    expect(second!.textContent).toContain('60');

    await act(async () => {
      second!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // 全部可达：最早一条也上了屏，按钮随之消失
    expect(renderedItems(host)).toBe(300);
    expect(host.textContent).toContain('entry-0');
    expect(showEarlierButton(host)).toBeNull();
  });

  it('条目数不足一窗时不挂按钮、条目全渲染', async () => {
    await act(async () => {
      root.render(<SubagentTranscript entries={manyEntries(40)} closed={false} taskId="win-small" />);
    });
    expect(renderedItems(host)).toBe(40);
    expect(showEarlierButton(host)).toBeNull();
  });

  it('展开进度是本地 state：无关重渲染（条目引用变化之外的 props）不重置', async () => {
    await act(async () => {
      root.render(<SubagentTranscript entries={manyEntries(300)} closed={false} taskId="win-keep" />);
    });
    await act(async () => {
      showEarlierButton(host)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(renderedItems(host)).toBe(240);
    await act(async () => {
      root.render(<SubagentTranscript entries={manyEntries(300)} closed={false} taskId="win-keep" />);
    });
    expect(renderedItems(host)).toBe(240);
  });

  it('子代理仍在跑（新条目不断追加）时窗口不右移：放出来的历史原地不动', async () => {
    await act(async () => {
      root.render(<SubagentTranscript entries={manyEntries(300)} closed={false} taskId="win-live" />);
    });
    await act(async () => {
      showEarlierButton(host)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(renderedItems(host)).toBe(240);
    expect(host.textContent).toContain('entry-60'); // 刚放出来的最早一条
    // 流式追加 50 条：窗口起点若按「条数」记，会整体右移 50 → entry-60 又被挤出不可见
    await act(async () => {
      root.render(<SubagentTranscript entries={manyEntries(350)} closed={false} taskId="win-live" />);
    });
    expect(host.textContent).toContain('entry-60');
    expect(renderedItems(host)).toBe(290);
  });

  it('全屏抽屉（SubagentTranscriptSheet）同样窗口化 —— 内联与抽屉两处都生效', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscriptSheet
          open={true}
          title="审计子代理"
          onClose={() => {}}
          entries={manyEntries(300)}
          closed={false}
          taskId="win-sheet"
        />,
      );
    });
    // 抽屉是 portal 到 document.body
    expect(renderedItems(document.body)).toBe(120);
    await act(async () => {
      showEarlierButton(document.body)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(renderedItems(document.body)).toBe(240);
  });

  it('任务书恒定置顶、不参与窗口：条目远超一窗时首屏即见任务书原文，窗口仍只挂最后 120 条', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscript entries={manyEntries(300)} closed={false} taskId="win-prompt" taskPrompt="请分析代码风险" />,
      );
    });
    // 首屏（未点任何「显示更早」）就能读到任务书原文 —— 这正是抽屉 initialPosition='top'
    // 的落点；任务书若跟着窗口一起被切掉，用户得连点「显示更早」才看得到派发任务书。
    expect(host.textContent).toContain('请分析代码风险');
    expect(host.querySelector('[data-msg-id="st-prompt"]')).not.toBeNull();
    // 窗口只覆盖转录条目：任务书不占窗口名额（300 - 120 = 180 条被收起 → 1 + 120）
    expect(renderedItems(host)).toBe(121);
    expect(showEarlierButton(host)!.textContent).toContain('120');
    // 任务书恒在窗口序列之前（DOM 顺序 = 视觉顺序）
    expect(Array.from(host.querySelectorAll('[data-msg-id]'))[0]!.getAttribute('data-msg-id')).toBe('st-prompt');

    await clickEl(showEarlierButton(host)!);
    expect(renderedItems(host)).toBe(241);
    // 展开历史也不把任务书挤走
    expect(host.textContent).toContain('请分析代码风险');
  });

  it('已结束子代理：整段过程折成一条 Worked for，展开后内层同样窗口化（只挂最后 120 条）', async () => {
    await act(async () => {
      root.render(<SubagentTranscript entries={manyToolEntries(2000)} closed={true} taskId="win-closed" />);
    });
    // 折叠后顶层只有 1 条渲染项 —— 顶层窗口对它完全无效，这正是内层必须自己窗口化的原因
    expect(renderedItems(host)).toBe(1);
    expect(showEarlierButton(host)).toBeNull();
    expect(renderedProcessRows(host)).toBe(0); // 折叠态不挂任何过程行

    await clickEl(workedRowButton(host));
    // 统一入组后，2000 条 line 工具先并成**一个** tools 组：Worked for 内层先出组摘要，
    // 组摘要展开才是被窗口化的 120 条过程行（旧断言直接数 120 会红，正是分组语义变更）。
    expect(renderedProcessRows(host)).toBe(0);
    expect(host.textContent).toContain('Used 2000 tools'); // other 单类别：Used N tools
    await clickEl(groupSummaryButton(host, 'Used 2000 tools')!);
    expect(renderedProcessRows(host)).toBe(120);

    await clickEl(innerShowEarlier(host, 'subagent-show-earlier-tools')!);
    expect(renderedProcessRows(host)).toBe(240);
    expect(innerShowEarlier(host, 'subagent-show-earlier-tools')!.textContent).toContain('120');
  });

  it('已结束子代理：内层窗口逐次放到底（最早一条可达、按钮随之消失）', async () => {
    await act(async () => {
      root.render(<SubagentTranscript entries={manyToolEntries(300)} closed={true} taskId="win-closed-all" />);
    });
    await clickEl(workedRowButton(host));
    await clickEl(groupSummaryButton(host, 'Used 300 tools')!);
    expect(renderedProcessRows(host)).toBe(120);
    for (let i = 0; i < 5 && innerShowEarlier(host, 'subagent-show-earlier-tools'); i++) {
      await clickEl(innerShowEarlier(host, 'subagent-show-earlier-tools')!);
    }
    expect(renderedProcessRows(host)).toBe(300);
    expect(host.textContent).toContain('tool-0');
    expect(innerShowEarlier(host, 'subagent-show-earlier-tools')).toBeNull();
  });

  it('已结束子代理：Worked for 里的工具组摘要展开时同样窗口化（组内 300 条只挂 120）', async () => {
    await act(async () => {
      root.render(<SubagentTranscript entries={manyReadEntries(300)} closed={true} taskId="win-group" />);
    });
    expect(renderedItems(host)).toBe(1); // 300 条 read 并成一个 explore 组，整体折进 Worked for
    await clickEl(workedRowButton(host));
    expect(renderedProcessRows(host)).toBe(0); // 组摘要是折叠态
    const summary = Array.from(host.querySelectorAll('button')).find((b) => /Read 300 files/.test(b.textContent ?? ''));
    expect(summary).toBeTruthy();

    await clickEl(summary!);
    expect(renderedProcessRows(host)).toBe(120);
    expect(innerShowEarlier(host, 'subagent-show-earlier-tools')).not.toBeNull();
    await clickEl(innerShowEarlier(host, 'subagent-show-earlier-tools')!);
    expect(renderedProcessRows(host)).toBe(240);
  });

  it('已结束子代理 + 任务书：折成一条 Worked for 后任务书仍首屏置顶，内层同样窗口化', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscript entries={manyToolEntries(400)} closed={true} taskId="win-closed-prompt" taskPrompt="PROMPT_MARKER" />,
      );
    });
    // 终态折叠（Worked for）绝不吞噬任务书：首屏即见原文，且恒定排在窗口序列之前
    expect(host.textContent).toContain('PROMPT_MARKER');
    expect(Array.from(host.querySelectorAll('[data-msg-id]'))[0]!.getAttribute('data-msg-id')).toBe('st-prompt');
    expect(renderedItems(host)).toBe(2); // 任务书 + 一条 Worked for（顶层窗口对 1 项无效）
    expect(renderedProcessRows(host)).toBe(0);

    await clickEl(workedRowButton(host));
    await clickEl(groupSummaryButton(host, 'Used 400 tools')!);
    expect(renderedProcessRows(host)).toBe(120);
    expect(host.textContent).toContain('PROMPT_MARKER'); // 展开过程流也不把任务书挤走
  });
});

describe('手机端子代理长正文直接平铺与窗口步长同源', () => {
  const longToggle = (scope: ParentNode, chars: number): HTMLButtonElement | undefined =>
    [...scope.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(String(chars)));

  it('窗口步长就是 @shared/subagentTranscript 的常量（端内不留同值第二份）', () => {
    expect(TAIL_WINDOW_STEP).toBe(SUBAGENT_TRANSCRIPT_WINDOW);
  });

  it('过程流长正文直接全文渲染，不再出现「展开长正文」折叠钮', async () => {
    const big = `BODY_HEAD_${'x'.repeat(10_000)}_BODY_TAIL`;
    await act(async () => {
      root.render(<SubagentTranscript entries={[{ seq: 1, kind: 'text', text: big, ts: 1 } as RemoteTranscriptEntry]} closed={false} taskId="long-body" />);
    });
    const shown = host.textContent ?? '';
    expect(shown).toContain('BODY_HEAD_');
    expect(shown).toContain('_BODY_TAIL');
    expect(shown).toContain('x'.repeat(10_000));
    expect(longToggle(host, big.length)).toBeUndefined();
  });

  it('长结果摘要直接全文渲染，不再出现「展开长正文」折叠钮', async () => {
    const big = `SUM_HEAD_${'y'.repeat(10_000)}_SUM_TAIL`;
    await act(async () => {
      root.render(
        <SubagentTranscript entries={[{ seq: 1, kind: 'text', text: '过程正文', ts: 1 } as RemoteTranscriptEntry]} closed={false} taskId="sum" summary={big} />,
      );
    });
    const shown = host.textContent ?? '';
    expect(shown).toContain('SUM_HEAD_');
    expect(shown).toContain('_SUM_TAIL');
    expect(shown).toContain('y'.repeat(10_000));
    expect(longToggle(host, big.length)).toBeUndefined();
  });

  it('主对话气泡长回答照旧全文平铺', async () => {
    const big = `ANSWER_HEAD_${'z'.repeat(10_000)}_ANSWER_TAIL`;
    const msg = { kind: 'text', id: 'a1', turnId: 1, text: big, streaming: false, createdAt: 1 } as RemoteMessage;
    await act(async () => {
      root.render(<MessageBubble msg={msg} />);
    });
    expect(host.textContent).toContain('ANSWER_HEAD_');
    expect(host.textContent).toContain('z'.repeat(10_000));
  });

  it('★ 回执 + 任务书在场 → 回执行不呈现（此前该接线无锚点，摘掉门控全绿 → 红）', async () => {
    // 覆盖缺口（2026-10-07 对抗审核点名）：卡面两处有锚点，但手机端**抽屉**这处接线
    // 摘掉门控后相关套件全绿。此条与桌面模态同款补上。
    await act(async () => {
      root.render(
        <SubagentTranscript
          entries={[{ seq: 1, kind: 'text', text: '过程正文', ts: 1 } as RemoteTranscriptEntry]}
          closed
          receipt
          taskPrompt="调研 opencode 目录残缺的根因"
          summary="started subagent ac368442-b1f1-4505-8341-acea1e3595fe"
          taskId="receipt-hide"
        />,
      );
    });
    const text = host.textContent ?? '';
    expect(text).not.toContain('started subagent');
    expect(text).toContain('调研 opencode 目录残缺的根因');
  });

  it('★ 回执但无任务书 → 回执行照旧呈现（保留档不得被误伤）', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscript
          entries={[{ seq: 1, kind: 'text', text: '过程正文', ts: 1 } as RemoteTranscriptEntry]}
          closed
          receipt
          summary="已在后台运行，完成后自动汇报…"
          taskId="receipt-keep"
        />,
      );
    });
    expect(host.textContent).toContain('已在后台运行');
  });
});

describe('子代理转录回到底部按钮分层', () => {
  it('卡内内嵌速览（SubagentTranscript）即使离底也绝不渲染回到底部按钮', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscript
          entries={TEST_ENTRIES}
          closed={false}
          taskPrompt="请分析代码风险"
          taskId="task-embed"
        />
      );
    });

    // 初始 taskPrompt 导致 top = 0（离底 800px）
    expect(top).toBe(0);
    // 卡内不应出现回到底部悬浮 FAB
    const button = host.querySelector('button[aria-label="回到底部"]');
    expect(button).toBeNull();
  });

  it('大抽屉沉浸视图（SubagentTranscriptSheet）离底时正常渲染回到底部按钮', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscriptSheet
          open={true}
          title="审计子代理"
          onClose={() => {}}
          entries={TEST_ENTRIES}
          closed={false}
          taskPrompt="请分析代码风险"
          taskId="task-sheet"
        />
      );
    });

    // 初始 taskPrompt 导致 top = 0（离底 800px）
    expect(top).toBe(0);
    // 抽屉是 portal 到 document.body，因此在 document.body 中查找
    const button = document.body.querySelector('button[aria-label="回到底部"]');
    expect(button).not.toBeNull();
  });
});

/**
 * 旧 omp 转录的**显示层自愈**（2026-10-19）：历史条目只有工具名 + 入参 JSON。
 * 手机端必须与桌面同源地还原成主对话卡面，且原始入参不得出现在正文里。
 */
describe('子代理转录 · 旧 omp 污染自愈', () => {
  it('text=工具名 + input=入参 → 渲染命令卡 / Read 行，不铺原始 JSON', async () => {
    const entries: RemoteTranscriptEntry[] = [
      {
        seq: 1,
        kind: 'tool_call',
        text: 'bash',
        input: JSON.stringify({ command: 'ls -la', cwd: '/repo', timeout: 30, pty: false, async: false, name: 'ls' }),
        toolCallId: 'b1',
        output: 'a b c',
        ok: true,
        ts: 1,
      },
      {
        seq: 2,
        kind: 'tool_call',
        text: 'read',
        input: JSON.stringify({ path: 'src/main/engine/historySeed.ts' }),
        toolCallId: 'r1',
        output: 'file body',
        ok: true,
        ts: 2,
      },
      // 正文首字封口：活动组退回单行摘要，才能断言摘要文本与展开明细
      //（流尾驻留期间组保持活动窗是预期行为）。
      { seq: 3, kind: 'text', text: '工具跑完', ts: 3 },
    ];
    await act(async () => {
      root.render(<SubagentTranscript entries={entries} closed={false} taskId="legacy-tools" />);
    });
    // 与主对话同一条管线：连续 execute + read 归入**同一个**活动组，折叠态只报
    // 真实调用数，展开态由共享 formatActivitySummary 给出完整分类；还原端内旧
    // 「execute/read 各成一组」的本地摘要 → 这里会红。
    expect(host.textContent).toContain('Used 2 tools');
    expect(host.querySelector('[data-activity-breakdown]')).toBeNull(); // 折叠态不提前泄露分类
    expect(host.textContent).not.toContain('"cwd"'); // 原始入参绝不上卡面
    const groupBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Used 2 tools'));
    expect(groupBtn).toBeTruthy();
    await clickEl(groupBtn!);
    const breakdown = host.querySelector<HTMLElement>('[data-activity-breakdown]');
    expect(breakdown, '展开后缺少分类明细行').toBeTruthy();
    expect(breakdown!.textContent).toBe('1 command · 1 file read');
    // 窄容器自然换行、不截断（旧实现单行 truncate → 断言红）。
    expect(breakdown!.className).toContain('pl-[22px]');
    expect(breakdown!.className).toContain('whitespace-normal');
    expect(breakdown!.className).not.toContain('truncate');
    expect(host.textContent).toContain('ls -la');
    expect(host.textContent).toContain('historySeed.ts');
    expect(host.textContent).toContain('Read');
  });

  it('旧正文里混入的工具入参 JSON 被剥除，正文保留', async () => {
    const dirty =
      'I will inspect the files.{"command":"ls && cat AGENTS.md","cwd":"/repo","timeout":30,"pty":false,"async":false,"name":"ls"}';
    await act(async () => {
      root.render(
        <SubagentTranscript
          entries={[{ seq: 1, kind: 'text', text: dirty, ts: 1 } as RemoteTranscriptEntry]}
          closed={false}
          taskId="legacy-text"
        />,
      );
    });
    expect(host.textContent).toContain('I will inspect the files.');
    expect(host.textContent).not.toContain('"command"');
    expect(host.textContent).not.toContain('"cwd"');
  });
});

describe('SubagentTranscriptSheet 顶栏两层排版', () => {
  it('元信息与停止/关闭按钮同处第一行，长标题与实例名独占下方全宽不与右侧按钮同列挤压', async () => {
    const longTitle = '请以资深架构师身份审核工作区中的远程控制多通道可扩展传输架构实现细节';
    await act(async () => {
      root.render(
        <SubagentTranscriptSheet
          open={true}
          title={longTitle}
          name="Architecture & Code Reviewer"
          canCancel
          onCancel={() => {}}
          onClose={() => {}}
          entries={TEST_ENTRIES}
          closed={false}
          taskId="header-layout"
        />,
      );
    });

    const closeBtn = document.body.querySelector('button[aria-label="关闭"]') as HTMLButtonElement | null;
    const stopBtn = document.body.querySelector('button[aria-label="停止"]') as HTMLButtonElement | null;
    expect(closeBtn).not.toBeNull();
    expect(stopBtn).not.toBeNull();

    // 顶栏第一行包含「子代理任务 · 执行过程」与右侧操作按钮，不含 title / name
    const topBar = closeBtn!.closest('.flex.items-center.justify-between') as HTMLElement | null;
    expect(topBar).not.toBeNull();
    expect(topBar!.textContent).toContain('子代理任务 · 执行过程');
    expect(topBar!.contains(stopBtn!)).toBe(true);
    expect(topBar!.textContent).not.toContain(longTitle);
    expect(topBar!.textContent).not.toContain('Architecture & Code Reviewer');

    // 标题与实例名位于顶栏外壳内的独立全宽行（紧随 topBar 之后）
    const header = topBar!.parentElement!;
    expect(header.textContent).toContain(longTitle);
    expect(header.textContent).toContain('Architecture & Code Reviewer');
    const titleEl = Array.from(header.children).find((el) => el.textContent === longTitle) as HTMLElement | undefined;
    expect(titleEl).toBeDefined();
    expect(titleEl!.className).toContain('break-words');
  });
});

describe('手机端子代理转录活动组收拢（与桌面 TranscriptPane 同口径）', () => {
  it('★ 同 toolCallId 重复条目 + 多段历史工具组：历史组折为摘要且步数不翻倍，仅尾组保持活动窗', async () => {
    const entries: RemoteTranscriptEntry[] = [
      // 第一组（模拟 KAP 裸名 + enriched 重复落盘）
      { seq: 1, kind: 'tool_call', toolCallId: 'tc-1', text: 'Read', input: '', toolKind: 'other', ts: 100 },
      { seq: 2, kind: 'tool_call', toolCallId: 'tc-1', text: 'read design.md', input: '{"path":"design.md"}', toolKind: 'read', ts: 101 },
      { seq: 3, kind: 'tool_result', toolCallId: 'tc-1', output: 'plan content', ok: true, ts: 102 },
      { seq: 4, kind: 'text', text: 'Found the plan. Now checking git diff.', ts: 103 },
      // 第二组（同样重复）
      { seq: 5, kind: 'tool_call', toolCallId: 'tc-2', text: 'Bash', input: '', toolKind: 'other', ts: 104 },
      { seq: 6, kind: 'tool_call', toolCallId: 'tc-2', text: 'git diff', input: '{"command":"git diff"}', toolKind: 'execute', ts: 105 },
      { seq: 7, kind: 'tool_result', toolCallId: 'tc-2', output: 'diff ok', ok: true, ts: 106 },
      { seq: 8, kind: 'text', text: 'Now running tests.', ts: 107 },
      // 尾组：仍在运行
      { seq: 9, kind: 'tool_call', toolCallId: 'tc-3', text: 'Bash', input: '', toolKind: 'other', ts: 108 },
      { seq: 10, kind: 'tool_call', toolCallId: 'tc-3', text: 'npm test', input: '{"command":"npm test"}', toolKind: 'execute', ts: 109 },
    ];
    await act(async () => {
      root.render(<SubagentTranscript entries={entries} closed={false} taskId="kap-multi-group" />);
    });
    // 只有尾组是活动窗，且识别为 Running（execute）而非 Exploring；前两组全部收拢为单行摘要且步数不翻倍。
    const activeWindows = host.querySelectorAll('[data-activity-mode]');
    expect(activeWindows).toHaveLength(1);
    expect(activeWindows[0]!.getAttribute('data-activity-mode')).toBe('running');
    expect(host.textContent).toContain('Read 1 file');
    expect(host.textContent).toContain('Ran 1 command');
    expect(host.textContent).not.toContain('Exploring');
  });

  it('★ 非流尾历史组内即使有未收口 tool_call（如丢帧/空结果），仍强制收拢为摘要，仅流尾组展活动窗', async () => {
    const entries: RemoteTranscriptEntry[] = [
      // 历史组 1：c-dangling 没有 tool_result，旧实现会让该组永远停在 Exploring 活动窗
      { seq: 1, kind: 'tool_call', toolCallId: 'c-dangling', text: 'read a.ts', toolKind: 'read', toolName: 'Read', ts: 100 },
      { seq: 2, kind: 'tool_call', toolCallId: 'c-done', text: 'read b.ts', toolKind: 'read', toolName: 'Read', output: 'ok', ok: true, ts: 101 },
      { seq: 3, kind: 'text', text: 'Moving to next step.', ts: 102 },
      // 尾组：运行中
      { seq: 4, kind: 'tool_call', toolCallId: 'c-live', text: 'read c.ts', toolKind: 'read', toolName: 'Read', ts: 103 },
    ];
    await act(async () => {
      root.render(<SubagentTranscript entries={entries} closed={false} taskId="tail-only-window" />);
    });
    const activeWindows = host.querySelectorAll('[data-activity-mode]');
    expect(activeWindows).toHaveLength(1);
    expect(activeWindows[0]!.getAttribute('data-activity-mode')).toBe('exploring');
    expect(host.textContent).toContain('Read 2 files');
  });

  it('流尾已是正文时，即使前序工具组有未收口 tool_call，也不应残留 Exploring 活动窗', async () => {
    const entries: RemoteTranscriptEntry[] = [
      { seq: 1, kind: 'tool_call', toolCallId: 'c-dangling', text: 'read a.ts', toolKind: 'read', toolName: 'Read', ts: 100 },
      { seq: 2, kind: 'tool_call', toolCallId: 'c-done', text: 'read b.ts', toolKind: 'read', toolName: 'Read', output: 'ok', ok: true, ts: 101 },
      { seq: 3, kind: 'text', text: 'Final observation.', ts: 102 },
    ];
    await act(async () => {
      root.render(<SubagentTranscript entries={entries} closed={false} taskId="no-tail-window" />);
    });
    expect(host.querySelectorAll('[data-activity-mode]')).toHaveLength(0);
    expect(host.textContent).toContain('Read 2 files');
    expect(host.textContent).not.toContain('Exploring');
  });
});

describe('手机端结果摘要对齐与全引擎信封去重', () => {
  it('大抽屉（SubagentTranscriptSheet）内结果摘要走 bare：无多余 px-3 / bg-bg-canvas/40 嵌套盒，长正文直接平铺且带左缘强调条', async () => {
    const long = `SUM_ALIGN_HEAD_${'a'.repeat(10_000)}_SUM_ALIGN_TAIL`;
    await act(async () => {
      root.render(
        <SubagentTranscriptSheet
          open={true}
          title="对齐验证"
          onClose={() => {}}
          entries={[{ seq: 1, kind: 'text', text: '过程正文', ts: 1 } as RemoteTranscriptEntry]}
          closed={true}
          summary={long}
          taskId="sheet-align"
        />,
      );
    });
    const scrollPane = document.body.querySelector('[data-stream-pane]') as HTMLElement | null;
    expect(scrollPane, '找不到 StreamPane 滚动容器').toBeTruthy();
    // bare 下不再叠一层 px-3 / bg-bg-canvas/40 导致缩进错位
    expect(scrollPane!.querySelector('.bg-bg-canvas\\/40.px-3')).toBeNull();

    // 不再出现「展开长正文」折叠钮，正文直接落入左缘强调条与 scroll-quiet 容器
    const summaryExpandBtn = [...scrollPane!.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes(String(long.length)),
    );
    expect(summaryExpandBtn, '不应再出现结果摘要的展开长正文按钮').toBeUndefined();
    const bodyRail = scrollPane!.querySelector('.ml-\\[6px\\].border-l-2.pl-3\\.5') as HTMLElement | null;
    expect(bodyRail, '正文容器应直接带左缘强调条').toBeTruthy();
    expect(bodyRail!.className).toContain('scroll-quiet');
    expect(bodyRail!.textContent).toContain('SUM_ALIGN_HEAD_');
    expect(bodyRail!.textContent).toContain('_SUM_ALIGN_TAIL');
  });

  it('大抽屉内 Kimi 信封包裹的同文长摘要自动去重隐藏；Claude <usage> 随 statsPresent 分流', async () => {
    const body = '阶段 1 已完成，以下为全部核查结论与详细清单。'.repeat(6);
    const kimiWrapped =
      `agent_id: agent-0\nactual_subagent_type: coder\nstatus: completed\nstop_reason: completed\n\n[summary]\n${body}\n\n` +
      'resume_hint: Continue with Agent(resume="agent-0", prompt="...").';
    await act(async () => {
      root.render(
        <SubagentTranscriptSheet
          open={true}
          title="Kimi 去重"
          onClose={() => {}}
          entries={[{ seq: 1, kind: 'text', text: body, ts: 1 } as RemoteTranscriptEntry]}
          closed={true}
          summary={kimiWrapped}
          taskId="sheet-kimi-dedup"
        />,
      );
    });
    expect(document.body.textContent).toContain('阶段 1 已完成');
    expect(document.body.textContent).not.toContain('结果摘要');
    expect(document.body.textContent).not.toContain('resume_hint:');

    // Claude <usage> 尾注：无 statsPresent 时保留，有 statsPresent 时抑制
    const usageWrapped = `${body}\n<usage>total_tokens: 77</usage>`;
    await act(async () => {
      root.render(
        <SubagentTranscriptSheet
          open={true}
          title="Claude 用量保留"
          onClose={() => {}}
          entries={[{ seq: 1, kind: 'text', text: body, ts: 1 } as RemoteTranscriptEntry]}
          closed={true}
          summary={usageWrapped}
          statsPresent={false}
          taskId="sheet-usage-keep"
        />,
      );
    });
    expect(document.body.textContent).toContain('结果摘要');
    expect(document.body.textContent).toContain('total_tokens: 77');

    await act(async () => {
      root.render(
        <SubagentTranscriptSheet
          open={true}
          title="Claude 用量抑制"
          onClose={() => {}}
          entries={[{ seq: 1, kind: 'text', text: body, ts: 1 } as RemoteTranscriptEntry]}
          closed={true}
          summary={usageWrapped}
          statsPresent={true}
          taskId="sheet-usage-hide"
        />,
      );
    });
    expect(document.body.textContent).not.toContain('结果摘要');
  });

  it('原卡多波次续跑（大抽屉）：正确渲染 Wave 1 汇报与 Wave 2 user 追问气泡且进行中不显结果摘要', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscriptSheet
          open={true}
          title="Backend & Concurrency Auditor"
          onClose={() => {}}
          taskPrompt="Wave 1 任务"
          entries={[
            { seq: 1, kind: 'tool_call', toolCallId: 'c1', toolName: 'read_file', toolKind: 'read', text: 'a.ts', ts: 1 } as RemoteTranscriptEntry,
            { seq: 2, kind: 'tool_result', toolCallId: 'c1', ok: true, output: 'ok', ts: 2 } as RemoteTranscriptEntry,
            { seq: 3, kind: 'text', text: 'Wave 1 完整报告内容', ts: 3 } as RemoteTranscriptEntry,
            { seq: 4, kind: 'user', text: 'Wave 2 追问内容', ts: 4 } as RemoteTranscriptEntry,
            { seq: 5, kind: 'tool_call', toolCallId: 'c2', toolName: 'grep_search', toolKind: 'search', text: 'needle', ts: 5 } as RemoteTranscriptEntry,
          ]}
          closed={false}
          summary={undefined}
          taskId="sheet-multiwave"
        />,
      );
    });
    expect(document.body.textContent).toContain('Wave 1 任务');
    expect(document.body.textContent).toContain('Wave 1 完整报告内容');
    expect(document.body.textContent).toContain('Wave 2 追问内容');
    expect(document.body.textContent).not.toContain('结果摘要');
  });

  it('子代理过程流里的编辑调用透传为手机端 EditCard（含 +N/-N、可展开 diff、不伪造 M 且不误判 Evaluated）', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscript
          entries={[
            {
              seq: 1,
              kind: 'tool_call',
              toolCallId: 'm-edit-1',
              toolKind: 'edit',
              toolName: 'Edit',
              text: 'Edit scripts/engine-candidate-eval.mjs',
              locations: ['scripts/engine-candidate-eval.mjs'],
              diff: {
                path: 'scripts/engine-candidate-eval.mjs',
                oldText: 'oldCheck()\n',
                newText: 'newCheck()\naddedLine()\n',
              },
              ok: true,
              output: 'ok',
              ts: 1,
            } as RemoteTranscriptEntry,
          ]}
          closed={false}
          taskId="sheet-edit"
        />,
      );
    });
    const txt = document.body.textContent ?? '';
    expect(txt).toContain('engine-candidate-eval.mjs');
    expect(txt).toContain('+2');
    expect(txt).toContain('−1');
    expect(txt).not.toContain('Evaluated');
    const visibleM = [...document.body.querySelectorAll('span')].filter(
      (el) => el.textContent?.trim() === 'M' && !el.className.includes('invisible'),
    );
    expect(visibleM).toHaveLength(0);

    const btn = [...document.body.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('engine-candidate-eval.mjs'),
    );
    expect(btn).toBeTruthy();
    await act(async () => {
      btn!.click();
    });
    expect(document.body.textContent).toContain('addedLine()');
  });

  it('无结构化 diff 时剥除过去式前缀（Edited Makefile），MultiEdit 多块 patch 亦渲染 EditCard', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscript
          entries={[
            {
              seq: 1,
              kind: 'tool_call',
              toolCallId: 'm-past',
              toolKind: 'edit',
              text: 'Edited Makefile',
              ok: true,
              output: 'ok',
              ts: 1,
            } as RemoteTranscriptEntry,
            {
              seq: 2,
              kind: 'tool_call',
              toolCallId: 'm-patch',
              toolKind: 'other',
              toolName: 'MultiEdit',
              text: 'MultiEdit src/multi.ts',
              input: JSON.stringify({
                file_path: 'src/multi.ts',
                edits: [
                  { old_string: 'old1', new_string: 'new1' },
                  { old_string: 'old2', new_string: 'new2' },
                ],
              }),
              ok: true,
              output: 'ok',
              ts: 2,
            } as RemoteTranscriptEntry,
          ]}
          closed={false}
          taskId="sheet-edit-past-patch"
        />,
      );
    });
    const txt = document.body.textContent ?? '';
    expect(txt).toContain('Makefile');
    expect(txt).not.toContain('Edited Makefile');
    expect(txt).toContain('multi.ts');
    expect(txt).toContain('+2');
    expect(txt).toContain('−2');
  });

  it('无显式 summary 时，大抽屉底部结果段复用最后一次成功的 structured_output JSON；内嵌版默认不回落防双份', async () => {
    const entries: RemoteTranscriptEntry[] = [
      { seq: 1, kind: 'text', text: '我先读上下文。', ts: 1 },
      {
        seq: 2,
        kind: 'tool_call',
        toolCallId: 'so-bad',
        toolName: 'structured_output',
        text: 'structured_output',
        input: JSON.stringify({ verdict: 'bad' }),
        ts: 2,
      },
      { seq: 3, kind: 'tool_result', toolCallId: 'so-bad', ok: false, output: 'schema error', ts: 3 },
      {
        seq: 4,
        kind: 'tool_call',
        toolCallId: 'so-ok',
        toolName: 'structured_output',
        text: 'structured_output',
        input: JSON.stringify({ verdict: 'approve', summary: 'MOBILE_STRUCTURED_OK' }),
        ts: 4,
      },
      { seq: 5, kind: 'tool_result', toolCallId: 'so-ok', ok: true, output: 'Structured output recorded.', ts: 5 },
    ];
    await act(async () => {
      root.render(<SubagentTranscript entries={entries} closed={true} taskId="so-inline" />);
    });
    expect(document.body.textContent ?? '').not.toContain('MOBILE_STRUCTURED_OK');

    await act(async () => {
      root.render(<SubagentTranscriptSheet open title="a6c7dca/compat" entries={entries} closed={true} taskId="so-sheet" onClose={() => undefined} />);
    });
    const pres = [...document.body.querySelectorAll('pre')].map((el) => el.textContent ?? '');
    expect(pres.some((p) => p.includes('"verdict": "approve"') && p.includes('MOBILE_STRUCTURED_OK'))).toBe(true);
    expect(document.body.textContent ?? '').not.toContain('"bad"');

    // 显式 summary 优先于 structured_output。
    await act(async () => {
      root.render(<SubagentTranscriptSheet open title="a6c7dca/compat" entries={entries} summary="MOBILE_EXPLICIT_WINS" closed={true} taskId="so-sheet-explicit" onClose={() => undefined} />);
    });
    expect(document.body.textContent ?? '').toContain('MOBILE_EXPLICIT_WINS');
    expect(document.body.textContent ?? '').not.toContain('MOBILE_STRUCTURED_OK');
  });
});
