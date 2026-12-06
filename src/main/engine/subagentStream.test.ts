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
 *   ⑦ 正文**不计大小逐字全量**（2026-09-23 去截断；旧口径是 8KB「头 + … + 尾」）、
 *     且「条目存增量 + 段落收笔写回全文 + getter 物化」三者叠加后，读到的永远是全文；
 *   ⑧ `cancel` 只停表不发、`close` 先 flush 再停。
 */

import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { consumeSubagentFallbackText, SubagentStream, SUBAGENT_TRANSCRIPT_MAX, type SubagentProgressFrame } from './subagentStream';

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

  it('★ 正文越大下发越疏（自适应节流）：内容一个不丢，终态仍是全文', () => {
    vi.useFakeTimers();
    const { stream, frames, entries } = makeStream({ windowMs: 300 });
    /** 只数**转录帧**（进度行帧不参与节流 —— 它们不带正文，与旧行为一致）。 */
    const txFrames = (): number => frames.filter((f) => f.transcript !== undefined).length;
    stream.pushText('x'.repeat(200_000)); // 首段（新条目）→ 立即发
    stream.pushText('y'); // 续写：200KB ⇒ 窗口被抬到 300×4 = 1200ms
    const before = txFrames();
    vi.advanceTimersByTime(300); // 基础窗口到点，但自适应窗口未到 → 不放行
    expect(txFrames()).toBe(before);
    vi.advanceTimersByTime(900); // 累计 1200ms → 放行一帧
    expect(txFrames()).toBeGreaterThan(before);
    expect(entries().at(-1)!.text!.length).toBe(200_001); // 且那一帧是**全文**
    // 结构事件（收笔）仍**无条件直发**全文 —— 自适应只影响节拍，不影响内容。
    stream.pushToolCall({ toolCallId: 't1', toolKind: 'read', text: 'a.ts' });
    const textFrames = entries().filter((e) => e.text?.startsWith('xxx'));
    expect(textFrames.at(-1)!.text!.length).toBe(200_001);
  });

  it('对照：小正文（< 64KB）节拍与旧行为一致（300ms 到点即发全文）', () => {
    vi.useFakeTimers();
    const { stream, frames, entries } = makeStream({ windowMs: 300 });
    const txFrames = (): number => frames.filter((f) => f.transcript !== undefined).length;
    stream.pushText('第一段');
    stream.pushText('第二段');
    const before = txFrames();
    vi.advanceTimersByTime(300); // 小正文窗口 = 基础窗口 → 到点即发
    expect(txFrames()).toBeGreaterThan(before);
    expect(entries().at(-1)!.text).toBe('第一段第二段');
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

  it('★ 系统行是独立条目：notice 前后都是独立条目，且不被并入相邻正文', () => {
    vi.useFakeTimers();
    const { stream, entries } = makeStream({ windowMs: 300 });
    stream.pushText('第一段');
    vi.advanceTimersByTime(300);
    stream.pushNotice('压缩完成，已释放 12k tokens', 'info');
    stream.pushText('第二段');
    vi.advanceTimersByTime(300);
    // 帧里同一 seq 会多次下发（每次全文），按 seq 取最后一次才是渲染层合并视图。
    const flat = entries();
    const merged = new Map<number, (typeof flat)[number]>();
    for (const entry of flat) merged.set(entry.seq, entry);
    expect([...merged.values()].map((entry) => entry.kind)).toEqual(['text', 'notice', 'text']);
    expect([...merged.values()].find((entry) => entry.kind === 'notice')).toMatchObject({
      kind: 'notice',
      text: '压缩完成，已释放 12k tokens',
      noticeLevel: 'info',
    });
  });

  it('空白 notice 直接丢弃（不产生空系统行）', () => {
    vi.useFakeTimers();
    const { stream, entries } = makeStream({ windowMs: 300 });
    stream.pushNotice('   ');
    stream.pushNotice('');
    vi.advanceTimersByTime(300);
    expect(entries().filter((entry) => entry.kind === 'notice')).toEqual([]);
  });

  it('★ 环形窗口 = 2000 条：只**整条**淘汰最老的，正文永不切半', () => {
    // 这是 **live scrollback 滚动窗口**（防内存/落盘/单帧无界），不是内容刀口 ——
    // 窗口内条目一律逐字全文，绝不出现「某条正文被切成半句」。
    // 2026-09-23：400 → 2000（用户原则「能不截断则不截断」）。
    // 本用例**不当消费帧**（emit 空实现）：500 帧 × 每帧一份窗口快照纯属浪费，断言只
    // 关心窗口本身；帧体量的实测在交付报告里，不在这里。
    const stream = new SubagentStream({ emit: () => {} });
    const body = 'x'.repeat(120);
    for (let i = 0; i < 2500; i++) {
      stream.pushToolCall({ toolCallId: `tc-${i}`, toolName: 'Bash', input: `in-${i}-${body}` });
    }
    const kept = stream.transcript;
    expect(SUBAGENT_TRANSCRIPT_MAX).toBe(2000);
    expect(kept).toHaveLength(2000); // 旧上限 400 ⇒ 必红
    expect(kept[0]!.toolCallId).toBe('tc-500'); // 淘汰的是**最老**的 500 条，不是最新的
    expect(kept.at(-1)!.toolCallId).toBe('tc-2499');
    // 整条淘汰：保留条目的入参逐字完整（没有半截、没有 `…`）
    expect(kept[0]!.input).toBe(`in-500-${body}`);
    expect(kept.every((e) => e.input === `in-${e.toolCallId!.slice(3)}-${body}`)).toBe(true);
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

  it('★ patchTool 原地富化 tool_call 的 text/input/toolKind/toolName（保 seq、不新增重复条目、不误命中 tool_result）', () => {
    const { stream, entries } = makeStream();
    stream.pushToolResult({ toolCallId: 'tc-res-first', output: 'orphan', ok: true });
    expect(stream.patchTool('tc-res-first', { text: 'should-not-hit' })).toBe(false);

    stream.pushToolCall({ toolCallId: 'tc-1', toolName: 'Bash', text: 'Bash', input: '', toolKind: 'other' });
    const seqBefore = stream.transcript.find((e) => e.toolCallId === 'tc-1')!.seq;
    expect(
      stream.patchTool('tc-1', {
        text: 'git diff',
        input: '{"command":"git diff"}',
        toolKind: 'execute',
        toolName: 'Bash',
      }),
    ).toBe(true);
    const matches = stream.transcript.filter((e) => e.toolCallId === 'tc-1');
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      seq: seqBefore,
      kind: 'tool_call',
      text: 'git diff',
      input: '{"command":"git diff"}',
      toolKind: 'execute',
      toolName: 'Bash',
    });
    expect(entries().at(-1)).toMatchObject({ seq: seqBefore, text: 'git diff', toolKind: 'execute' });
  });
});

describe('subagentStream 去截断（2026-09-23）', () => {
  it('单条正文不计大小、逐字全量（旧口径 8KB「头 + … + 尾」截断已删）', () => {
    const { stream, entries } = makeStream();
    const body = '头'.repeat(6000) + '尾'.repeat(6000);
    stream.pushText(body);
    const t = entries().at(-1)!.text!;
    expect(t).toBe(body); // 逐字全量（旧实现在此截成 8KB 并插省略号）
    expect(t).not.toContain('…');
    expect(t.length).toBe(6000 + 6000);
    expect(t.startsWith('头')).toBe(true);
    expect(t.endsWith('尾')).toBe(true);
  });

  it('★ 段落收笔把累积全文写回条目：切 kind 后旧条目仍是完整正文（不是末段增量）', () => {
    const { stream } = makeStream();
    stream.pushText('A'.repeat(5000));
    stream.pushText('B'.repeat(5000)); // 续写同一段：条目只存本次增量，全文在 openText
    stream.pushThink('思考'); // 切 kind → 上一段收笔
    expect(stream.transcript[0]!.text).toBe('A'.repeat(5000) + 'B'.repeat(5000));
    expect(stream.transcript[1]!.text).toBe('思考');
  });

  it('工具入参 / 输出**不由本模块截断**（旧口径由各适配器先截到 2000 / 4000，已删）', () => {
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

  it('resetLineState：重置进度行与行源并取消挂起的节流进度帧', () => {
    vi.useFakeTimers();
    try {
      const { stream, frames } = makeStream({ windowMs: 300 });
      stream.setLine('OLD_A');
      stream.setLine('OLD_B');
      expect(frames).toHaveLength(1);
      stream.resetLineState();
      expect(stream.line).toBe('');
      vi.advanceTimersByTime(500);
      expect(frames).toHaveLength(1);
      stream.setLine('NEW_AFTER_RESET');
      expect(frames.filter((f) => f.transcript === undefined).map((f) => f.line)).toEqual([
        'OLD_A',
        'NEW_AFTER_RESET',
      ]);
      stream.pushText('旧末尾');
      stream.resetLineState();
      expect(stream.line).toBe('');
      stream.pushText('新末尾');
      expect(stream.line).toBe('新末尾');
    } finally {
      vi.useRealTimers();
    }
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

  it('pushToolCall / patchTool / pushToolResult 完整保留与就地修补结构化编辑字段', () => {
    const { stream, frames } = makeStream();
    stream.pushToolCall({
      toolCallId: 'edit-1',
      toolName: 'edit_file',
      toolKind: 'edit',
      text: 'Edit src/a.ts',
      locations: ['src/a.ts'],
    });
    expect(stream.transcript[0]).toMatchObject({
      kind: 'tool_call',
      locations: ['src/a.ts'],
    });

    const patched = stream.patchTool('edit-1', {
      diff: { path: 'src/a.ts', oldText: 'old', newText: 'new' },
      changeKind: 'modify',
      additions: 1,
      deletions: 1,
    });
    expect(patched).toBe(true);
    expect(stream.transcript[0]).toMatchObject({
      diff: { path: 'src/a.ts', oldText: 'old', newText: 'new' },
      changeKind: 'modify',
      additions: 1,
      deletions: 1,
    });
    expect(frames.at(-1)?.transcript?.[0]).toMatchObject({
      diff: { path: 'src/a.ts', oldText: 'old', newText: 'new' },
      changeKind: 'modify',
    });

    stream.pushToolResult({
      toolCallId: 'edit-2',
      output: 'ok',
      ok: true,
      locations: ['src/b.ts'],
      patch: '@@ -1 +1 @@\n-x\n+y',
    });
    expect(stream.transcript[1]).toMatchObject({
      kind: 'tool_result',
      locations: ['src/b.ts'],
      patch: '@@ -1 +1 @@\n-x\n+y',
    });
  });
});

describe('subagentStream 内存与回退安全', () => {
  it('setLine 在 160 码元处代理对安全截断', () => {
    const { stream, frames } = makeStream();
    stream.setLine(`${'x'.repeat(159)}😀tail`, { force: true });
    const line = frames.at(-1)!.line;
    expect(line).toBe('x'.repeat(159));
    expect(line.includes('\ud83d')).toBe(false);
  });

  it('consumeSubagentFallbackText 按需物化并在调用后彻底清空缓冲', () => {
    const cardSkipped = { fallbackChunks: ['a', 'b'], progressLineBuf: 'tail', thinkBuf: 'th' };
    expect(consumeSubagentFallbackText(cardSkipped, false)).toBeUndefined();
    expect(cardSkipped).toEqual({ fallbackChunks: [], progressLineBuf: '', thinkBuf: '' });

    const cardNeeded = { fallbackChunks: [' hello ', 'world '], progressLineBuf: 'tail', thinkBuf: 'th' };
    expect(consumeSubagentFallbackText(cardNeeded, true)).toBe('hello world');
    expect(cardNeeded).toEqual({ fallbackChunks: [], progressLineBuf: '', thinkBuf: '' });
  });

  it('detachDisplayText 在真实 --expose-gc V8 堆下释放 SlicedString 父串引用（退化为恒等返回必红）', () => {
    const textUrl = pathToFileURL(join(process.cwd(), 'src/shared/text.ts')).href;
    const probe = `
      const { detachDisplayText } = await import(${JSON.stringify(textUrl)});
      const kept = [];
      for (let i = 0; i < 120; i++) {
        const big = (String(i % 10) + 'X').repeat(500_000);
        kept.push(detachDisplayText(big.slice(200, 400)));
      }
      global.gc();
      global.gc();
      process.stdout.write(JSON.stringify({ mb: process.memoryUsage().heapUsed / 1048576, n: kept.length }));
    `;
    const raw = execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', probe], {
      encoding: 'utf8',
    });
    const res = JSON.parse(raw) as { mb: number; n: number };
    expect(res.n).toBe(120);
    expect(res.mb).toBeLessThan(35);
  });
});
