/**
 * subagentStream 单测 —— 子代理过程流口径的唯一真源回归锚点。
 *
 * 这里的每条断言都对应「四家各自重犯过一遍」的那个坑
 * （`.agents/skills/engine-onboard/references/06-current-status-semantics.md` §④.1），
 * 故每条都是**不变量**而非某家的实现细节：
 *   ① 尾沿必发最新全文（不是闭包快照）；
 *   ② 结构事件先 flush 旧尾条再落新条目（精确事件序列）；
 *   ③ 终态尾条早于终态帧；
 *   ④ 进度行不被冲空；
 *   ⑤ 环形窗口移位后 `patchTool` 仍命中正确条目（toolAt 平移的替代）；
 *   ⑥ 同 kind 相邻段续写同一条目、切 kind / 遇工具另开；
 *   ⑦ 单条正文超限头尾兼留；
 *   ⑧ `cancel` 只停表不发、`close` 先 flush 再停。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SubagentStream, type SubagentProgressFrame } from './subagentStream';

function makeStream(opts?: ConstructorParameters<typeof SubagentStream>[1]) {
  const frames: SubagentProgressFrame[] = [];
  // **深拷贝快照**：生产里帧要过 IPC（结构化克隆）与消息落盘（JSON），消费者
  // 拿到的是当刻的快照。共享件本身也写时复制（见下条用例），两重保证叠加后
  // 「历史帧不会被后续增量追溯改写」这条才在进程内也成立。
  const stream = new SubagentStream({ emit: (f) => frames.push(JSON.parse(JSON.stringify(f)) as SubagentProgressFrame) }, opts);
  /** 已下发的转录条目（按 seq 拉平，模拟渲染层的合并视图）。 */
  const entries = () => frames.flatMap((f) => f.transcript ?? []);
  const lines = () => frames.filter((f) => f.transcript === undefined).map((f) => f.line);
  return { stream, frames, entries, lines };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('subagentStream 结构与时序', () => {
  it('正文增量续写同一条目，每次下发都是全文（渲染层按 seq 整体替换）', () => {
    vi.useFakeTimers();
    const { stream, entries } = makeStream({ windowMs: 300 });
    stream.pushText('第一段'); // 新条目 → 立发
    vi.advanceTimersByTime(300); // 尾沿到点
    stream.pushText('第二段'); // 续写同一 seq → 挂起
    vi.advanceTimersByTime(300);
    const texts = entries().map((e) => e.text);
    expect(texts).toEqual(['第一段', '第一段第二段']); // 第二次是全文，不是增量
    expect(new Set(entries().map((e) => e.seq)).size).toBe(1); // seq 不变
  });

  it('★ 写时复制：续写不得追溯改写已下发的帧（KAP:732-753 钉的就是这条）', () => {
    const frames: SubagentProgressFrame[] = [];
    // **不拷贝**：直接持引用，模拟进程内消费者
    const stream = new SubagentStream({ emit: (f) => frames.push(f) });
    stream.pushText('前半');
    const emitted = frames.flatMap((f) => f.transcript ?? [])[0]!;
    stream.pushText('尾段'); // 续写同一条目
    expect(emitted.text).toBe('前半'); // 已下发的帧原样不变
    expect(stream.transcript[0]!.text).toBe('前半尾段'); // 活窗口里是最新全文
  });

  it('★ 转录帧带当刻的进度行（先推行再落条目的次序不可倒）', () => {
    const frames: SubagentProgressFrame[] = [];
    const stream = new SubagentStream({ emit: (f) => frames.push(f) });
    stream.pushText('审计结论：无重大问题');
    // 带转录的那一帧必须已经带着这一行的进度行，而不是空串或上一帧的旧行
    const withTranscript = frames.filter((f) => f.transcript !== undefined);
    expect(withTranscript.at(-1)!.line).toBe('审计结论：无重大问题');
  });

  it('flushIfDirty：无未下发续写时不补刀；有则补', () => {
    vi.useFakeTimers();
    const { stream, entries } = makeStream({ windowMs: 300 });
    stream.pushText('A');
    vi.advanceTimersByTime(300); // 尾沿已发 → 不脏
    let n = entries().length;
    stream.flushIfDirty();
    expect(entries()).toHaveLength(n);
    stream.pushText('B'); // 挂起 → 脏
    stream.flushIfDirty();
    expect(entries().at(-1)!.text).toBe('AB');
  });

  it('切 kind 另开条目（text → think 不续写）', () => {
    const { stream, entries } = makeStream();
    stream.pushText('正文');
    stream.pushThink('思考');
    const seqs = [...new Set(entries().map((e) => e.seq))];
    expect(seqs).toHaveLength(2);
    expect(entries().at(-1)!.kind).toBe('think');
  });

  it('★ 结构事件先 flush 在途尾条再落新条目（精确事件序列）', () => {
    vi.useFakeTimers();
    const { stream, frames, entries } = makeStream();
    stream.pushText('半句'); // 1 条：新条目
    vi.advanceTimersByTime(100); // 仍在节流窗口内
    stream.pushText('，下半句'); // 续写 → 挂起，不立发
    const before = frames.length;
    stream.pushToolCall({ toolCallId: 'tc-1', toolName: 'Bash' });
    // 顺序：先冲刷正文尾条（含最新「，下半句」），再落工具条目
    const after = frames.slice(before).flatMap((f) => f.transcript ?? []);
    expect(after.map((e) => e.kind)).toEqual(['text', 'tool_call']);
    expect(after[0]!.text).toBe('半句，下半句'); // 尾条是最新全文，不是窗口前的快照
    expect(entries().at(-1)!.kind).toBe('tool_call');
  });

  it('工具调用打断正文续写：其后的 text 另起一条', () => {
    const { stream, entries } = makeStream();
    stream.pushText('前');
    stream.pushToolCall({ toolCallId: 'tc-1', toolName: 'Bash' });
    stream.pushText('后');
    const kinds = [...new Set(entries().map((e) => `${e.seq}:${e.kind}`))];
    expect(kinds).toEqual(['1:text', '2:tool_call', '3:text']);
  });

  it('工具结果按 toolCallId 与原调用配对', () => {
    const { stream, entries } = makeStream();
    stream.pushToolCall({ toolCallId: 'tc-1', toolName: 'Bash' });
    stream.pushToolResult({ toolCallId: 'tc-1', toolName: 'Bash', output: '输出', ok: true });
    const r = entries().find((e) => e.kind === 'tool_result')!;
    expect(r.toolCallId).toBe('tc-1');
    expect(r.output).toBe('输出');
    expect(r.ok).toBe(true);
  });
});

describe('subagentStream 尾沿与终态', () => {
  it('★ 尾沿到点下发窗口内最新全文（现场读条目，不是闭包快照）', () => {
    vi.useFakeTimers();
    const { stream, entries } = makeStream({ windowMs: 300 });
    stream.pushText('A'); // 立发
    stream.pushText('B'); // 挂起
    stream.pushText('C'); // 覆盖挂起内容
    vi.advanceTimersByTime(300);
    expect(entries().at(-1)!.text).toBe('ABC');
  });

  it('★ close 先冲刷尾条再停表（绝不丢最后一截）', () => {
    vi.useFakeTimers();
    const { stream, entries } = makeStream({ windowMs: 300 });
    stream.pushText('A');
    stream.pushText('尾巴');
    stream.close();
    expect(entries().at(-1)!.text).toBe('A尾巴');
    const n = entries().length;
    vi.advanceTimersByTime(1000);
    expect(entries()).toHaveLength(n); // 停表后不再补发
  });

  it('★ cancel 只停表、不发尾条（KAP 回合尾口径：条目在转录里、卡跨回合不销毁）', () => {
    vi.useFakeTimers();
    const { stream, entries } = makeStream({ windowMs: 300 });
    stream.pushText('A');
    stream.pushText('尾巴');
    const n = entries().length;
    stream.cancel();
    expect(entries()).toHaveLength(n);
    vi.advanceTimersByTime(1000);
    expect(entries()).toHaveLength(n);
  });

  it('cancel 后仍可继续推送（后台子代理跨回合）', () => {
    vi.useFakeTimers();
    const { stream, entries } = makeStream({ windowMs: 300 });
    stream.pushText('A');
    stream.cancel();
    stream.pushText('B'); // 续写同一 seq，照常挂尾沿
    vi.advanceTimersByTime(300);
    expect(entries().at(-1)!.text).toBe('AB');
  });
});

describe('subagentStream 进度行', () => {
  it('★ 进度行不被冲空：转录帧恒带当前行，行源缺失时保持原值', () => {
    const { stream, frames } = makeStream();
    stream.pushText('第一行\n第二行');
    const withLine = frames.at(-1)!;
    expect(withLine.line).toBe('第二行');
    // 后续一个「无行源」的帧（工具结果）不得把行冲成空串
    stream.pushToolResult({ toolCallId: 'tc-1', output: 'x' });
    expect(frames.at(-1)!.line).toBe('第二行');
  });

  it('setLine 窗口内只留最新一条，尾沿必发', () => {
    vi.useFakeTimers();
    const { stream, lines } = makeStream({ windowMs: 300 });
    stream.setLine('l1'); // 立发（距上次 0 且首次）
    stream.setLine('l2');
    stream.setLine('l3');
    vi.advanceTimersByTime(300);
    expect(lines()).toEqual(['l1', 'l3']);
  });

  it('行上限 160 字', () => {
    const { stream, frames } = makeStream();
    stream.setLine('x'.repeat(300), { force: true });
    expect(frames.at(-1)!.line).toHaveLength(160);
  });

  it('line: false 关掉自动行推导，行源交给调用方（opencode 口径）', () => {
    const { stream, frames } = makeStream();
    stream.pushText('正文末行', { line: false });
    expect(frames.at(-1)!.line).toBe('');
    stream.setLine('自算行', { force: true });
    expect(frames.at(-1)!.line).toBe('自算行');
  });
});

describe('subagentStream 环形窗口与修补', () => {
  it('环形上限：超限丢最旧，seq 仍单调', () => {
    const { stream } = makeStream({ max: 3 });
    for (let i = 1; i <= 5; i += 1) stream.pushToolCall({ toolCallId: `tc-${i}`, toolName: `T${i}` });
    // 看**活窗口**（不是下发帧历史 —— 帧是增量，历史帧仍含被淘汰的条目）
    expect(stream.transcript.map((e) => e.seq)).toEqual([3, 4, 5]);
  });

  it('★ 窗口移位后 patchTool 仍命中正确条目（替代 codex/opencode 的 toolAt 下标平移）', () => {
    const { stream, entries } = makeStream({ max: 3 });
    stream.pushToolCall({ toolCallId: 'tc-1', toolName: 'Bash' });
    for (let i = 2; i <= 5; i += 1) stream.pushToolCall({ toolCallId: `tc-${i}`, toolName: `T${i}` });
    // tc-1 已被挤出窗口 → 命中失败而非改错条目
    expect(stream.patchTool('tc-1', { ok: false })).toBe(false);
    // 窗口内的条目按 id 命中
    expect(stream.patchTool('tc-4', { ok: false, output: '翻终态' })).toBe(true);
    const patched = entries().filter((e) => e.toolCallId === 'tc-4').at(-1)!;
    expect(patched.ok).toBe(false);
    expect(patched.output).toBe('翻终态');
  });

  it('patchTool 未命中返回 false 且不下发任何帧', () => {
    const { stream, frames } = makeStream();
    stream.pushText('x');
    const n = frames.length;
    expect(stream.patchTool('nope', { ok: true })).toBe(false);
    expect(frames).toHaveLength(n);
  });
});

describe('subagentStream 截断', () => {
  it('单条正文超限头尾兼留', () => {
    const { stream, entries } = makeStream();
    stream.pushText('头'.repeat(6000) + '尾'.repeat(6000));
    const t = entries().at(-1)!.text!;
    expect(t.length).toBeLessThan(6000 + 6000);
    expect(t).toContain('…');
    expect(t.startsWith('头')).toBe(true);
    expect(t.endsWith('尾')).toBe(true);
  });

  it('工具入参 / 输出**不由本模块截断**：各引擎上限互不相同（4000 / 2000 / …）', () => {
    const { stream, entries } = makeStream();
    const raw = 'o'.repeat(20000);
    stream.pushToolResult({ toolCallId: 'tc', output: raw });
    expect(entries().at(-1)!.output).toBe(raw); // 原样透传，由调用方按本引擎上限截断
    stream.pushToolCall({ toolCallId: 'tc2', toolName: 'Bash', input: 'i'.repeat(9000) });
    expect(entries().at(-1)!.input).toHaveLength(9000);
  });

  it('clearLineSource：工具调用打断正文后，行不再从上一段末尾推导', () => {
    const { stream } = makeStream();
    stream.pushText('上一段的末行');
    stream.clearLineSource();
    stream.setLine('', { force: true });
    stream.pushText('新段', { line: false });
    expect(stream.line).toBe('');
  });
});

/**
 * 对抗评审补的两条（2026-09-20）：
 *  ① `close()` 此前只冲刷转录尾条，把窗口内**挂起的进度行**连同定时器一起丢掉
 *     （`lineText` 已更新却永不出站，与「绝不丢最后一截」矛盾）；
 *  ② `transcript` getter 注释称「只读快照」但返回活数组 —— 调用方早前拿到的引用
 *     会随后续推送变长。
 */
describe('subagentStream 对抗评审补充', () => {
  it('★ close 补发挂起的进度行（不得静默丢最后一次 setLine）', () => {
    vi.useFakeTimers();
    const { stream, frames } = makeStream({ windowMs: 300 });
    stream.pushToolCall({ toolCallId: 'tc1', toolName: 'Bash' });
    stream.setLine('a'); // 立发
    stream.setLine('b'); // 窗口内 → 挂起
    stream.close();
    expect(stream.line).toBe('b');
    const sent = frames.filter((f) => f.transcript === undefined).map((f) => f.line);
    expect(sent).toEqual(['a', 'b']); // 旧实现只到 'a'
  });

  it('close 不重复发没变过的行', () => {
    vi.useFakeTimers();
    const { stream, frames } = makeStream({ windowMs: 300 });
    stream.setLine('only');
    vi.advanceTimersByTime(300); // 尾沿已发，无挂起
    const n = frames.length;
    stream.close();
    expect(frames).toHaveLength(n);
  });

  it('transcript 返回快照：已取出的引用不被后续推送改变', () => {
    const { stream } = makeStream();
    stream.pushToolCall({ toolCallId: 'a', toolName: 'A' });
    const snap = stream.transcript;
    stream.pushToolCall({ toolCallId: 'b', toolName: 'B' });
    expect(snap).toHaveLength(1);
    expect(stream.transcript).toHaveLength(2);
  });
});
