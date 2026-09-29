/**
 * opencodeCodec 回归锚点 —— 协议级交接的**两半**：
 *   ① 纯函数（`encodeOpencodeEvents`）：IR → `/sync/replay` 事件数组的形状、seq 连续、
 *      id 前缀/长度、工具 part 的 state 五件套、跳过计数、图片内联（file part）与夹取；
 *   ② 传输层（`injectOpencodeHistory` + **假的协议服务端**）：seq 冲突自愈、回读校验
 *      （200 ≠ 生效，**含图片 part 的 url 指纹**）、重发一次后仍失败则抛错。
 *
 * 全部用例**不碰网络、不 spawn CLI、不碰用户 opencode 数据**：服务端是下面
 * `fakeServer()`（逐条复刻探针实测的契约：seq 必须紧邻、错误文案、读模型按 id 物化）；
 * 图片用例只读**临时目录里自建的**小文件（真读盘走 `codec/inlineImages`）。
 * 真机端到端另见 `.dev/probe-opencode-codec.ts` / `.dev/probe-opencode-codec-images.ts`
 *（那是唯一会连真 server 的地方）。
 *
 * 格式断言对齐探针 `.dev/probe-opencode-synth.mjs` 与 `.dev/probe-opencode-image.mjs`
 *（opencode-ai 1.18.31）。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import {
  encodeOpencodeEvents,
  expectedSeqFromError,
  injectOpencodeHistory,
  ocCallId,
  ocEventId,
  ocIdentifier,
  ocMsgId,
  ocPartId,
  opencodeModelRef,
  opencodeNativeCodec,
  opencodeToolCall,
  type OpencodeEncodeContext,
  type OpencodeInjectTransport,
  type OpencodeModelRef,
  type OpencodeReplayEvent,
  type OpencodeReplayResult,
} from './opencodeCodec';

const NOW = 1_700_000_000_000;
const SID = 'ses_abc123def456ghi789jkl';
const CWD = 'D:\\ai-agent\\cyberslots';

const ctx = (over: Partial<OpencodeEncodeContext> = {}): OpencodeEncodeContext =>
  ({ sessionId: SID, cwd: CWD, model: 'opencode/nemotron-3.5-lightning-free', now: NOW, ...over });

const userMsg = (n: number, over: Partial<Extract<UnifiedMessage, { kind: 'user' }>> = {}): UnifiedMessage => ({
  kind: 'user',
  id: `u${n}`,
  turnId: n,
  text: `提问 ${n}`,
  createdAt: n,
  ...over,
});

const textMsg = (n: number, text = `回答 ${n} 的内容`): UnifiedMessage => ({
  kind: 'text',
  id: `a${n}`,
  turnId: n,
  text,
  streaming: false,
  createdAt: n,
});

const toolMsg = (over: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>> = {}): UnifiedMessage => ({
  kind: 'tool_call',
  id: 't1',
  turnId: 1,
  toolCallId: 'toolu_x',
  title: 'D:/repo/a.ts',
  toolKind: 'read',
  status: 'completed',
  locations: ['D:/repo/a.ts'],
  content: { text: '文件内容' },
  createdAt: 1,
  ...over,
});

/** 从事件数组里取消息 info（按出现顺序）。 */
const infos = (events: OpencodeReplayEvent[]): Record<string, any>[] =>
  events.filter((e) => e.type === 'message.updated.1').map((e) => e.data.info as Record<string, any>);

const parts = (events: OpencodeReplayEvent[]): Record<string, any>[] =>
  events.filter((e) => e.type === 'message.part.updated.1').map((e) => e.data.part as Record<string, any>);

// ── 图片用例的真实文件（临时目录）：走真读盘（codec/inlineImages），不 mock fs ──────
// 为什么用真文件而不是 mock：内联策略与读盘是**共享件**（claude/codex 同款），
// mock 掉它等于把「我们到底读到了什么字节」这个断言换成「我们以为读了什么」。
const IMG_DIR = mkdtempSync(join(tmpdir(), 'oc-codec-img-'));
afterAll(() => {
  rmSync(IMG_DIR, { recursive: true, force: true });
});
/** 真 PNG 魔数起头的最小字节（`readInlineImage` 不嗅探内容、只按扩展名映射 mime，
 *  但用真魔数比随便几个字节更诚实）。 */
const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
const makeImage = (name: string, bytes: Buffer = PNG_BYTES): string => {
  const p = join(IMG_DIR, name);
  writeFileSync(p, bytes);
  return p;
};

// ─────────────────────────── ① 纯函数：事件编码 ───────────────────────────

describe('encodeOpencodeEvents：事件信封与 seq', () => {
  it('★ 信封形状：evt_ id、aggregateID=会话、seq 从起始值**紧邻递增**、只有两种 type', () => {
    const { events, stats } = encodeOpencodeEvents(
      [userMsg(1), textMsg(1), userMsg(2), textMsg(2)],
      ctx({ startSeq: 41 }),
    );
    expect(events).toHaveLength(8); // 2 轮 × (user + text) × (message + part)
    expect(events.map((e) => e.type).filter((t) => t !== 'message.updated.1' && t !== 'message.part.updated.1')).toEqual([]);
    events.forEach((e, i) => {
      expect(e.id.startsWith('evt_')).toBe(true);
      expect(e.id).toHaveLength(4 + 26);
      expect(e.aggregateID).toBe(SID);
      // 紧邻递增（跳号服务端直接 "Sequence mismatch"）
      expect(e.seq).toBe(41 + i);
    });
    expect(stats.extra).toMatchObject({ events: 8, startSeq: 41, model: 'opencode/nemotron-3.5-lightning-free' });
    expect(stats.turns).toBe(2);
  });

  it('缺省 startSeq = 1（调用方没给定起点时的契约）', () => {
    const { events } = encodeOpencodeEvents([userMsg(1), textMsg(1)], ctx());
    expect(events[0]!.seq).toBe(1);
  });

  it('id 前缀与长度：msg_ / prt_ / evt_ 都是 26 字符体，且同一段内不重复', () => {
    const { events } = encodeOpencodeEvents([userMsg(1), textMsg(1), toolMsg(), textMsg(2)], ctx());
    const msgs = infos(events).map((i) => i.id as string);
    const prts = parts(events).map((p) => p.id as string);
    for (const id of msgs) expect(id).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    for (const id of prts) expect(id).toMatch(/^prt_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(new Set(msgs).size).toBe(msgs.length);
    expect(new Set(prts).size).toBe(prts.length);
    // 生成器本身（导出供单测）：12 hex（ms*4096+n）+ 14 base62
    expect(ocIdentifier(NOW)).toHaveLength(26);
    expect(ocMsgId(NOW)).toHaveLength(4 + 26);
    expect(ocPartId(NOW)).toHaveLength(4 + 26);
    expect(ocEventId(NOW)).toHaveLength(4 + 26);
    expect(ocCallId()).toMatch(/^call_[0-9a-f]{24}$/);
  });
});

describe('encodeOpencodeEvents：user / assistant / tool 三种事件形状', () => {
  it('★ user：info 有 sessionID/role/time.created/agent/model，text part 的 **data.time 必填**', () => {
    const { events } = encodeOpencodeEvents([userMsg(1)], ctx());
    const [msgEvt, partEvt] = events;
    expect(msgEvt!.type).toBe('message.updated.1');
    const info = msgEvt!.data.info as Record<string, any>;
    expect(msgEvt!.data.sessionID).toBe(SID);
    expect(info).toMatchObject({
      sessionID: SID,
      role: 'user',
      agent: 'build',
      model: { providerID: 'opencode', modelID: 'nemotron-3.5-lightning-free' },
    });
    expect(typeof info.time.created).toBe('number');
    expect(info.id).toMatch(/^msg_/);

    expect(partEvt!.type).toBe('message.part.updated.1');
    expect(partEvt!.data.sessionID).toBe(SID);
    // ★ time 在 data 层（不在 part 内）：缺它服务端直接 500 SchemaError
    expect(typeof partEvt!.data.time).toBe('number');
    const part = partEvt!.data.part as Record<string, any>;
    expect(part).toMatchObject({ sessionID: SID, messageID: info.id, type: 'text', text: '提问 1' });
  });

  it('★ assistant：parentID 指向上一条 user 消息，providerID/modelID/mode/agent/path/cost/tokens 齐备', () => {
    const { events } = encodeOpencodeEvents([userMsg(1), textMsg(1), userMsg(2), textMsg(2)], ctx());
    const all = infos(events);
    const userId1 = all[0]!.id as string;
    const userId2 = all[2]!.id as string;
    const a1 = all[1]!;
    const a2 = all[3]!;
    expect(a1.role).toBe('assistant');
    expect(a1.parentID).toBe(userId1); // 第一条 assistant 的父 = 第一条 user
    expect(a2.parentID).toBe(userId2); // 第二条跟着换父
    expect(a1).toMatchObject({
      sessionID: SID,
      modelID: 'nemotron-3.5-lightning-free',
      providerID: 'opencode',
      mode: 'build',
      agent: 'build',
      cost: 0,
      path: { cwd: CWD, root: CWD },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    expect(typeof a1.time.created).toBe('number');
    expect(a1.time.completed).toBeGreaterThan(a1.time.created);
  });

  it('无前置 user 的助手正文不写 parentID（IR 从助手起头时）', () => {
    const { events } = encodeOpencodeEvents([textMsg(1)], ctx());
    expect(infos(events)[0]!.parentID).toBeUndefined();
  });

  it('★ tool part：state 五件套齐备（completed 的必备字段），callID 前缀正确', () => {
    const { events, stats } = encodeOpencodeEvents([userMsg(1), toolMsg()], ctx());
    const tool = parts(events).find((p) => p.type === 'tool')!;
    expect(tool.tool).toBe('read');
    expect(String(tool.callID).startsWith('call_')).toBe(true);
    expect(tool.state).toMatchObject({
      status: 'completed',
      input: { filePath: 'D:/repo/a.ts' },
      output: '文件内容',
      title: 'D:/repo/a.ts',
      metadata: {},
    });
    expect(typeof tool.state.time.start).toBe('number');
    expect(tool.state.time.end).toBeGreaterThanOrEqual(tool.state.time.start);
    expect(stats.toolCalls).toBe(1);
    // 工具调用必须挂在 assistant 消息上（不是 user）
    const owner = infos(events).find((i) => i.id === tool.messageID)!;
    expect(owner.role).toBe('assistant');
  });

  it('工具输出**全文不截断**（本档相对文本种子的核心增益）', () => {
    const body = `HEAD${'x'.repeat(50_000)}TAIL`;
    const { events } = encodeOpencodeEvents([userMsg(1), toolMsg({ content: { text: body } })], ctx());
    const tool = parts(events).find((p) => p.type === 'tool')!;
    expect(tool.state.output).toBe(body);
    expect(tool.state.output).toContain('TAIL');
  });

  it('未完成工具：正文带未完成标记，且如实记进 extra.toolErrorsAsCompleted', () => {
    const { events, stats } = encodeOpencodeEvents(
      [userMsg(1), toolMsg({ status: 'in_progress', content: { text: '半截输出' } })],
      ctx(),
    );
    const tool = parts(events).find((p) => p.type === 'tool')!;
    // 状态仍写 completed（error 分支形状未实证），信息在正文里
    expect(tool.state.status).toBe('completed');
    expect(tool.state.output).toContain('（未完成/被中断）');
    expect(tool.state.output).toContain('半截输出');
    expect(stats.extra!.toolErrorsAsCompleted).toBe(1);
  });

  it('IR 的 patch 残余随工具输出一起进上下文（edit 改动内容不丢）', () => {
    const { events } = encodeOpencodeEvents(
      [userMsg(1), toolMsg({ toolKind: 'edit', content: { text: 'ok', patch: '--- a\n+++ b\n@@\n-x\n+y' } })],
      ctx(),
    );
    const tool = parts(events).find((p) => p.type === 'tool')!;
    expect(tool.tool).toBe('edit');
    expect(tool.state.output).toContain('+++ b');
  });
});

describe('encodeOpencodeEvents：跳过计数与图片退化', () => {
  it('★ thinking / turn_end / system 一律跳过并如实计数', () => {
    const { events, stats } = encodeOpencodeEvents(
      [
        userMsg(1),
        { kind: 'thinking', id: 'k1', turnId: 1, text: '想…', streaming: false, createdAt: 1 },
        textMsg(1),
        { kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'end', createdAt: 1 },
        { kind: 'system', id: 's1', turnId: -1, text: '⇄ 交接', createdAt: 1 },
      ],
      ctx(),
    );
    expect(stats.skipped).toEqual({ thinking: 1, turnEnd: 1, system: 1 });
    // 跳过的东西**不产生事件**：1 轮 = 4 条（user+part / assistant+part）
    expect(events).toHaveLength(4);
    expect(JSON.stringify(events)).not.toContain('想…');
  });

  it('★ 读盘失败的图片退化为路径文本并计入 imagesSkipped（不静默蒸发）', () => {
    // 这两个路径**在盘上不存在**（读盘兜底那道闸）：图片该内联却读不到 → 路径文本 + 计数，
    // 且**不产生 file part**（编一个空 url 的 part 才是真丢信息）。
    const { events, stats } = encodeOpencodeEvents(
      [userMsg(1, { text: '看图', attachments: ['D:/a.png', 'D:/b.pdf'] })],
      ctx(),
    );
    expect(stats.images).toBe(0);
    expect(stats.imagesSkipped).toBe(1); // 只有真图片（.png）算「该内联却没内联」
    expect(parts(events).filter((p) => p.type === 'file')).toHaveLength(0);
    const text = parts(events)[0]!.text as string;
    expect(text).toContain('D:/a.png');
    expect(text).toContain('D:/b.pdf');
  });

  it('计划/权限/提问/错误 → user 侧注记（不伪装成助手发言），中间态计划被取代', () => {
    const { events, stats } = encodeOpencodeEvents(
      [
        userMsg(1),
        { kind: 'plan', id: 'p1', turnId: 1, entries: [{ content: '旧的一步', status: 'pending' }], createdAt: 1 },
        { kind: 'plan', id: 'p2', turnId: 1, entries: [{ content: '新的一步', status: 'in_progress' }], createdAt: 2 },
        { kind: 'permission', id: 'r1', turnId: 1, requestId: 'rq', title: '跑 bash', options: [], answeredOptionId: undefined, createdAt: 3 },
        { kind: 'ask_user', id: 'q1', turnId: 1, requestId: 'rq2', question: '选哪个', options: [], createdAt: 4 },
        { kind: 'error', id: 'er1', turnId: 1, message: '引擎报错', createdAt: 5 },
      ],
      ctx(),
    );
    const texts = parts(events).map((p) => p.text as string);
    expect(texts.some((t) => t.includes('【计划】') && t.includes('新的一步'))).toBe(true);
    expect(texts.some((t) => t.includes('旧的一步'))).toBe(false); // 中间态被取代
    expect(texts.some((t) => t.includes('【权限】跑 bash'))).toBe(true);
    expect(texts.some((t) => t.includes('【AI 提问】选哪个'))).toBe(true);
    expect(texts.some((t) => t.includes('【错误】引擎报错'))).toBe(true);
    // 注记不计入 turns（turns = 真用户回合数）
    expect(stats.turns).toBe(1);
  });

  it('空正文/空文本不产生幽灵消息', () => {
    const { events } = encodeOpencodeEvents([userMsg(1, { text: '   ' }), textMsg(1, '')], ctx());
    expect(events).toHaveLength(0);
  });
});

describe('encodeOpencodeEvents：图片内联为 file part（探针 probe-opencode-image 实证形状）', () => {
  it('★ 字段级：键集**不含 source**、mime 按扩展名映射、url 是 data: URL、text part 在前', () => {
    const png = makeImage('single.png');
    const { events, stats } = encodeOpencodeEvents([userMsg(1, { text: '看图', attachments: [png] })], ctx());
    const ps = parts(events);
    // 布局：同一 user 消息里 text part 在前、file part 紧随其后（真实样本 time 差 2–4ms）
    expect(ps.map((p) => p.type)).toEqual(['text', 'file']);
    const file = ps[1]!;
    // 键集精确断言：**没有 source**（schema additionalProperties:false，真实数据从不写），
    // 也没有 filename（探针臂 F 实证最小字段集足够；写错 filename 比省略更糟）。
    expect(Object.keys(file).sort()).toEqual(['id', 'messageID', 'mime', 'sessionID', 'type', 'url']);
    expect(file.type).toBe('file');
    expect(file.mime).toBe('image/png');
    // url 必须是内联 data URL（base64）—— **不能是 file://**（replay 原样落库 → 模型侧
    // AI_DownloadError，且回读形状看不出问题，见文件头）。
    expect(file.url).toBe(`data:image/png;base64,${PNG_BYTES.toString('base64')}`);
    // 同一条 message id、各自的 part id（part id 才是内容的身份）
    expect(file.messageID).toBe(ps[0]!.messageID);
    expect(file.messageID).toMatch(/^msg_/);
    expect(file.id).toMatch(/^prt_/);
    expect(file.id).not.toBe(ps[0]!.id);
    expect(file.sessionID).toBe(SID);
    // 整批只有一条 user 消息（text 与图挂在同一条上，不是两条）
    expect(infos(events).filter((i) => i.role === 'user')).toHaveLength(1);
    // data.time（服务端必填）单调递增：text 先、图后
    const times = events.filter((e) => e.type === 'message.part.updated.1').map((e) => e.data.time as number);
    expect(times).toHaveLength(2);
    expect(times[1]!).toBeGreaterThan(times[0]!);
    expect(stats.images).toBe(1);
    expect(stats.imagesSkipped).toBe(0);
  });

  it('★ 多图：同一消息挂多个 file part，顺序与入参一致；jpeg/gif/webp 各自映射', () => {
    const a = makeImage('multi-a.png');
    const b = makeImage('multi-b.jpeg');
    const c = makeImage('multi-c.webp');
    const { events, stats } = encodeOpencodeEvents(
      [userMsg(1, { text: '三张图', attachments: [a, b, c] })],
      ctx(),
    );
    const files = parts(events).filter((p) => p.type === 'file');
    expect(files.map((p) => p.mime)).toEqual(['image/png', 'image/jpeg', 'image/webp']);
    expect(files.every((p) => p.url.startsWith('data:') && p.messageID === files[0]!.messageID)).toBe(true);
    // **顺序保留**（真实样本的多图顺序就是消息里的顺序）：url 的 base64 各不同
    expect(new Set(files.map((p) => p.url)).size).toBe(3);
    expect(stats.images).toBe(3);
  });

  it('★ 纯图消息（无正文）照样发：一条 user 消息 + 一个 file part（旧实现整条蒸发）', () => {
    const png = makeImage('pure.png');
    const { events, stats } = encodeOpencodeEvents([userMsg(1, { text: '  ', attachments: [png] })], ctx());
    expect(parts(events).map((p) => p.type)).toEqual(['file']); // 没有空 text part（不产生幽灵行）
    expect(infos(events)).toHaveLength(1);
    expect(stats.turns).toBe(1);
    expect(stats.images).toBe(1);
  });

  it('★ 反例锚点：**绝不产出 file:// url**（有人「优化」成沿用适配器形状就会挂在这）', () => {
    // 适配器 prompt 侧（OpencodeAdapter.buildAttachmentParts）用的是 file:// —— 那是
    // **受理时**由服务端归一化的形状，replay 是原样落库，照抄必炸（模型什么都看不到）。
    const png = makeImage('scheme.png');
    const { events } = encodeOpencodeEvents([userMsg(1, { text: '看图', attachments: [png] })], ctx());
    const urls = parts(events).filter((p) => p.type === 'file').map((p) => p.url as string);
    expect(urls).toHaveLength(1);
    for (const u of urls) {
      expect(u.startsWith('data:')).toBe(true);
      expect(u).not.toContain('file:');
    }
    const flat = JSON.stringify(events);
    expect(flat).not.toContain('file://');
    // 内联成功时**连本地路径都不出现在事件里**（只有未内联的附件才以路径文本随行）
    expect(flat).not.toContain(png.replace(/\\/g, '/'));
    expect(flat).not.toContain('scheme.png');
  });

  it('★ 夹取：超张数上限 / 超单张字节上限 → 不内联，退化为路径文本并计 imagesSkipped', () => {
    const a = makeImage('cap-a.png');
    const b = makeImage('cap-b.png');
    const c = makeImage('cap-c.png');
    // 张数上限 = 1：只有第一张内联，另两张退化（计数「该内联却没内联」= 2）
    const one = encodeOpencodeEvents([userMsg(1, { text: '看图', attachments: [a, b, c] })], ctx({ maxImages: 1 }));
    expect(one.stats.images).toBe(1);
    expect(one.stats.imagesSkipped).toBe(2);
    const text1 = parts(one.events).find((p) => p.type === 'text')!.text as string;
    expect(text1).toContain(b);
    expect(text1).toContain(c);
    // 单张字节上限 = 16B：这张 40B 的图不内联
    const big = makeImage('cap-big.png', Buffer.alloc(40, 7));
    const two = encodeOpencodeEvents([userMsg(1, { text: '看图', attachments: [big] })], ctx({ maxImageBytes: 16 }));
    expect(two.stats.images).toBe(0);
    expect(two.stats.imagesSkipped).toBe(1);
    expect(parts(two.events).some((p) => p.type === 'file')).toBe(false);
  });

  it('★ 预算跨消息累计（整份历史的全局预算，不是每条消息各一份）', () => {
    const a = makeImage('budget-a.png');
    const b = makeImage('budget-b.png');
    const { events, stats } = encodeOpencodeEvents(
      [userMsg(1, { text: '第一张', attachments: [a] }), userMsg(2, { text: '第二张', attachments: [b] })],
      ctx({ maxImages: 1 }),
    );
    expect(stats.images).toBe(1);
    expect(stats.imagesSkipped).toBe(1); // 第二张超出全局额度
    expect(parts(events).filter((p) => p.type === 'file')).toHaveLength(1);
  });

  it('未内联附件仍是路径文本、非图片格式不计入 skip（口径不变）', () => {
    const png = makeImage('mixed.png');
    const { events, stats } = encodeOpencodeEvents(
      [userMsg(1, { text: '图文', attachments: [png, 'D:/doc.pdf'] })],
      ctx(),
    );
    expect(stats.images).toBe(1);
    expect(stats.imagesSkipped).toBe(0); // pdf 本来就不该内联 → 不算「跳过」
    const text = parts(events).find((p) => p.type === 'text')!.text as string;
    expect(text).toContain('D:/doc.pdf');
    expect(text).toContain('图文');
  });
});

describe('工具映射与模型标签解析', () => {
  it('IR toolKind → opencode 原生工具名', () => {
    const kind = (toolKind: string, over: Record<string, unknown> = {}) =>
      opencodeToolCall(toolMsg({ toolKind, ...over }) as Extract<UnifiedMessage, { kind: 'tool_call' }>);
    expect(kind('read')).toEqual({ name: 'read', args: { filePath: 'D:/repo/a.ts' } });
    expect(kind('edit')).toEqual({ name: 'edit', args: { filePath: 'D:/repo/a.ts' } });
    expect(kind('search', { title: 'TODO' })).toEqual({ name: 'grep', args: { pattern: 'TODO', path: 'D:/repo/a.ts' } });
    expect(kind('execute', { content: { command: 'ls -la' } })).toEqual({ name: 'bash', args: { command: 'ls -la' } });
    expect(kind('fetch')).toEqual({ name: 'webfetch', args: { url: 'D:/repo/a.ts' } });
    expect(kind('think')).toBeUndefined(); // 整条跳过
    expect(kind('other')).toEqual({ name: 'bash', args: { command: 'D:/repo/a.ts' } });
  });

  it('模型 slug 解析与适配器 parseModel 同规则（首个 / 切分）', () => {
    expect(opencodeModelRef('opencode/big-pickle')).toEqual({ providerID: 'opencode', modelID: 'big-pickle' });
    expect(opencodeModelRef('acme/org/model-x')).toEqual({ providerID: 'acme', modelID: 'org/model-x' });
    expect(opencodeModelRef('minimax-m3')).toBeUndefined(); // 跨引擎继承的无斜杠别名
    expect(opencodeModelRef('')).toBeUndefined();
  });

  it('expectedSeqFromError：只认服务端那句原文（抠不到就是**不是** seq 冲突）', () => {
    expect(expectedSeqFromError('Sequence mismatch for aggregate: expected 7, got 1')).toBe(7);
    expect(expectedSeqFromError('something else entirely')).toBeUndefined();
    expect(expectedSeqFromError(undefined)).toBeUndefined();
  });
});

// ─────────────────────────── ② 传输层：注入流程 ───────────────────────────

/**
 * 假协议服务端 —— **逐条复刻真 server 的契约**（探针实证），故用例跑的是真协议：
 *   · seq 必须紧邻：`seq` ≠ 已知末号 + 1 → 500 + `expected N, got M`（自愈的依据）；
 *   · `POST /sync/replay` 写 event log **并**更新读模型（`GET /session/{id}/message`）；
 *   · 能模拟「200 但未物化」（读模型没跟上）与「部分物化」。
 */
function fakeServer(over: {
  /** 服务端已知的**末号**（下一条期望 startSeq+1）。缺省 0 → 期望从 1 起。 */
  knownSeq?: number;
  /** 不提供 nextSeq 端点（老 server）。 */
  noNextSeq?: boolean;
  nextSeqThrows?: boolean;
  sessionModel?: OpencodeModelRef | null;
  sessionModelThrows?: boolean;
  /** 前 N 次 replay **收下但不物化**（模拟 200 ≠ 生效）。 */
  swallow?: number;
  /** 前 N 次**回读**看不到我们的行（事件其实已入库：seq 已消费、读模型里也有，
   *  只是这一段时间的读还没跟上）—— 模拟读模型的**正常滞后**。 */
  hideReadbackFor?: number;
  /** 前 N 次 replay 直接失败（真失败，非 seq 冲突）。 */
  fatal?: number;
  /** 物化时丢掉每条 replay 里的第 N 条消息（0 基；模拟部分物化）。 */
  dropMessageIndex?: number;
  /** 物化后抹掉正文（行在但正文空）。 */
  blankText?: boolean;
  /** 物化消息行、但**丢掉 file part**（模拟「200 且行在，图没进读模型」）。
   *  这是纯图消息唯一的破绽：没有正文可供内容核对，只有 file part 的存在性/url 指纹。 */
  dropFileParts?: boolean;
  /** 物化时把 file part 的 url **改写**（模拟某版本把 data URL 归一化成 file:// ——
   *  真机上这条路径会让模型什么都看不到，回读**形状**却像是成功了）。 */
  rewriteFileUrl?: boolean;
  readbackThrows?: boolean;
}) {
  let stored = over.knownSeq ?? 0;
  let swallow = over.swallow ?? 0;
  let fatal = over.fatal ?? 0;
  let readbackCalls = 0;
  const batches: OpencodeReplayEvent[][] = [];
  const rows: Record<string, { info: Record<string, any>; parts: Record<string, any>[] }> = {};

  const server = {
    /** 已收到的批次数（断言自愈/重发次数用）。 */
    get replayCalls(): number {
      return batches.length;
    },
    get batches(): OpencodeReplayEvent[][] {
      return batches;
    },
    get readbackCalls(): number {
      return readbackCalls;
    },
    /** 读模型里**已入库**的全部 message id（含被 `hideReadbackFor` 暂时隐藏的那些
     *  —— 隐藏只影响「读得到读不到」，不影响「在不在」）。翻倍判据用它。 */
    get messageIds(): string[] {
      return Object.keys(rows);
    },
    /** 读模型里已物化的行（`{info, parts}`）—— part 级事实（图片挂了几份）断言用。 */
    get rows(): Array<{ info: Record<string, any>; parts: Record<string, any>[] }> {
      return Object.values(rows);
    },
    transport: {
      async sessionModel(): Promise<OpencodeModelRef | undefined> {
        if (over.sessionModelThrows) throw new Error('GET /session/{id} 炸了');
        return over.sessionModel === null ? undefined : over.sessionModel;
      },
      ...(over.noNextSeq
        ? {}
        : {
            async nextSeq(): Promise<number> {
              if (over.nextSeqThrows) throw new Error('老 server 没有 /sync/history');
              return stored + 1;
            },
          }),
      async replay(_sid: string, _dir: string, events: OpencodeReplayEvent[]): Promise<OpencodeReplayResult> {
        // **快照**（深拷贝）：真 server 收到的是字节，不会跟着客户端的对象一起变。
        // codec 现在会原地平移 seq（reseqBatch），存引用会让「本批」把「上批」也改了。
        batches.push(structuredClone(events));
        if (fatal > 0) {
          fatal--;
          return { ok: false, status: 500, error: 'Internal Server Error' };
        }
        const first = events[0]!.seq;
        if (first !== stored + 1) {
          // 真 server 的原话（自愈就是照这里的 N 重发）
          return { ok: false, status: 500, error: `Sequence mismatch for aggregate: expected ${stored + 1}, got ${first}` };
        }
        stored = events[events.length - 1]!.seq;
        if (swallow > 0) {
          swallow--;
          return { ok: true, status: 200 }; // 收下但不物化（200 ≠ 生效）
        }
        // 读模型：按 message id 物化（part 挂到它的消息上）
        let msgIndex = -1;
        for (const e of events) {
          if (e.type === 'message.updated.1') {
            msgIndex++;
            if (msgIndex === over.dropMessageIndex) continue; // 部分物化：这条丢掉
            const info = e.data.info as Record<string, any>;
            rows[info.id] = { info, parts: [] };
          } else {
            const part = e.data.part as Record<string, any>;
            const row = rows[part.messageID];
            if (!row) continue;
            if (part.type === 'file' && over.dropFileParts) continue; // 行在、图没物化
            if (part.type === 'file' && over.rewriteFileUrl) {
              row.parts.push({ ...part, url: 'file:///D:/rewritten.png' });
              continue;
            }
            if (over.blankText && part.type === 'text') row.parts.push({ ...part, text: '' });
            else row.parts.push(part);
          }
        }
        return { ok: true, status: 200 };
      },
      async readMessages(): Promise<unknown[]> {
        readbackCalls++;
        if (over.readbackThrows) throw new Error('GET /session/{id}/message 炸了');
        // 滞后窗口内读不到我们的行（但它们**已经**在 rows 里 = 已入库）
        if (readbackCalls <= (over.hideReadbackFor ?? 0)) return [];
        return Object.values(rows).map((r) => ({ info: r.info, parts: r.parts }));
      },
    } satisfies OpencodeInjectTransport,
  };
  return server;
}

/** 一轮历史 + 一次工具调用（工具输出暗号可验证不截断）。 */
function history(): UnifiedMessage[] {
  return [userMsg(1, { text: '请记住暗号 PINEAPPLE-7742' }), toolMsg(), textMsg(1, '记住了')];
}

/** 含图历史：正文 + 一张真图（内联走真读盘）+ 助手应答。 */
function imgHistory(img: string): UnifiedMessage[] {
  return [userMsg(1, { text: '这张图里写的是什么？', attachments: [img] }), textMsg(1, '我看到了')];
}

/** 纯图历史：**没有正文** —— 回读校验只剩 file part 的存在性与 url 指纹可核对。 */
function pureImgHistory(img: string): UnifiedMessage[] {
  return [userMsg(1, { text: '', attachments: [img] })];
}

const MODEL: OpencodeModelRef = { providerID: 'opencode', modelID: 'nemotron-3.5-lightning-free' };

describe('injectOpencodeHistory：正常路径', () => {
  it('★ 一次 replay 到位：回读校验通过，返回如实统计与 extra 证据', async () => {
    const srv = fakeServer({ sessionModel: MODEL });
    const stats = await injectOpencodeHistory(srv.transport, history(), ctx());
    expect(srv.replayCalls).toBe(1);
    expect(stats.turns).toBe(1);
    expect(stats.toolCalls).toBe(1);
    expect(stats.extra).toMatchObject({ replayCalls: 1, seqHeals: 0, seqSource: 'engine', modelSource: 'engine-session' });
    // 起始 seq 来自 nextSeq（knownSeq=0 → 1）
    expect(srv.batches[0]![0]!.seq).toBe(1);
  });

  it('注进**非空**会话：起始 seq 取引擎给的下一号，不与历史事件冲突', async () => {
    const srv = fakeServer({ knownSeq: 17, sessionModel: MODEL });
    await injectOpencodeHistory(srv.transport, history(), ctx());
    expect(srv.batches[0]![0]!.seq).toBe(18);
    expect(srv.replayCalls).toBe(1);
  });

  it('历史里没有可编码内容（只有被跳过的消息）→ 不发请求，如实返回 0 轮', async () => {
    const srv = fakeServer({ sessionModel: MODEL });
    const onlySkipped: UnifiedMessage[] = [
      { kind: 'thinking', id: 'k1', turnId: 1, text: '想', streaming: false, createdAt: 1 },
      { kind: 'system', id: 's1', turnId: -1, text: '⇄ 交接', createdAt: 2 },
      { kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'end', createdAt: 3 },
    ];
    const stats = await injectOpencodeHistory(srv.transport, onlySkipped, ctx());
    expect(srv.replayCalls).toBe(0); // 一次网络都不发
    expect(srv.readbackCalls).toBe(0);
    expect(stats.turns).toBe(0);
    expect(stats.extra).toMatchObject({ events: 0, replayCalls: 0 });
  });
});

describe('injectOpencodeHistory：seq 冲突自愈', () => {
  it('★ 起点猜错 → 照服务端 "expected N" 重发自愈（不猜、不放弃）', async () => {
    // 服务端实际末号 = 6（期望 7），但客户端从 1 起头（模拟 nextSeq 不可信/漂移）
    const srv = fakeServer({ knownSeq: 6, noNextSeq: true, sessionModel: MODEL });
    const stats = await injectOpencodeHistory(srv.transport, history(), ctx());
    expect(srv.replayCalls).toBe(2); // 第一次撞 seq、第二次自愈后成功
    expect(srv.batches[0]![0]!.seq).toBe(1);
    expect(srv.batches[1]![0]!.seq).toBe(7); // ← 服务端说的 expected N
    expect(stats.extra).toMatchObject({ replayCalls: 2, seqHeals: 1, seqSource: 'default' });
  });

  it('nextSeq 缺席（老 server）也能成：从 1 起头 + 自愈', async () => {
    const srv = fakeServer({ knownSeq: 3, noNextSeq: true, sessionModel: MODEL });
    const stats = await injectOpencodeHistory(srv.transport, history(), ctx());
    expect(stats.extra!.seqSource).toBe('default');
    expect(stats.extra!.seqHeals).toBe(1);
  });

  it('nextSec 抛错（端点漂移）同样退回自愈，不判死', async () => {
    const srv = fakeServer({ knownSeq: 4, nextSeqThrows: true, sessionModel: MODEL });
    const stats = await injectOpencodeHistory(srv.transport, history(), ctx());
    expect(stats.extra).toMatchObject({ seqSource: 'default', seqHeals: 1 });
  });

  it('★ 自愈**保 id**（只平移 seq）：重新编码会换掉 message/part id → 历史翻倍', async () => {
    // 起点猜错（服务端末号 6 ⇒ 期望 7）→ 自愈重发。重发**必须复用同一批事件**：
    // 引擎按 message id 物化读模型，换 id 就等于「同一段历史落两份」。
    const srv = fakeServer({ knownSeq: 6, noNextSeq: true, sessionModel: MODEL });
    await injectOpencodeHistory(srv.transport, history(), ctx());
    const evts0 = srv.batches[0]!;
    const evts1 = srv.batches[1]!;
    // event / message / part id 三者全不变（旧实现每批重新生成 → 这里必挂）
    expect(evts1.map((e) => e.id)).toEqual(evts0.map((e) => e.id));
    expect(infos(evts1).map((i) => i.id)).toEqual(infos(evts0).map((i) => i.id));
    expect(parts(evts1).map((p) => p.id)).toEqual(parts(evts0).map((p) => p.id));
    // 变的只有 seq：整批平移到服务端说的 expected N（1 → 7）
    expect(evts1.map((e) => e.seq)).toEqual(evts0.map((e) => e.seq + 6));
    // 读模型里每条消息只出现一次（没有旧 id 残留）
    expect(srv.messageIds).toHaveLength(3);
  });
});

describe('injectOpencodeHistory：回读校验（200 ≠ 生效）', () => {
  it('★ 滞后服务端：事件已入库、前 4 次回读看不到 → 靠**延长回读**收敛（1 次 replay、id 不翻倍）', async () => {
    // 「200 但读模型没跟上」是**正常滞后**。前 4 次回读隐藏我们的 id：
    //   · 旧实现：4 次采样全落在隐藏窗口内（1.2s）→ 立刻重发 → 撞 seq → 自愈
    //     **重新编码**（新 id）→ 同一段历史在引擎里落两份（message id 6 个）；
    //   · 现在：5 次采样（5.0s 窗口）等到第 5 次就可见 —— 一次 replay 都不用重发。
    const srv = fakeServer({ sessionModel: MODEL, hideReadbackFor: 4 });
    const stats = await injectOpencodeHistory(srv.transport, history(), ctx());
    // 优先靠「再等等」解决
    expect(srv.replayCalls).toBe(1);
    expect(stats.extra).toMatchObject({ replayCalls: 1, seqHeals: 0 });
    expect(srv.readbackCalls).toBeGreaterThanOrEqual(5); // 等满了窗口才判成功
    // ★ 翻倍判据：3 条消息就是 3 条（旧实现这里必然 6 个 id）
    expect(srv.messageIds).toHaveLength(3);
    expect(new Set(srv.messageIds).size).toBe(3);
  });

  it('★ 200 但未物化 → 重发一次（seq 自愈对齐）后成功', async () => {
    const srv = fakeServer({ swallow: 1, sessionModel: MODEL });
    const stats = await injectOpencodeHistory(srv.transport, history(), ctx());
    // 第一次收下不物化 → 回读不过 → 重发（撞 seq → 自愈 → 第三次成功）
    expect(srv.replayCalls).toBe(3);
    expect(stats.extra).toMatchObject({ replayCalls: 3, seqHeals: 1 });
  });

  it('★ 重发一次仍不物化 → **抛错**（上层回落文本种子，不静默）', async () => {
    const srv = fakeServer({ swallow: 2, sessionModel: MODEL });
    await expect(injectOpencodeHistory(srv.transport, history(), ctx())).rejects.toThrow(/回读校验不通过/);
    // 两次「收下不物化」各引来一次 replay：第 1 次 + 重发 + 重发的自愈 = 3 次
    expect(srv.replayCalls).toBe(3);
  });

  it('★ 部分物化（丢了消息 id）同样判失败', async () => {
    // 第 3 条消息（助手正文）物化不出来 —— 只查「有条数」是查不出这种残缺的。
    const srv = fakeServer({ dropMessageIndex: 2, sessionModel: MODEL });
    await expect(injectOpencodeHistory(srv.transport, history(), ctx())).rejects.toThrow(/缺 1 条/);
  });

  it('★ 行在但正文空（内容核对）也判失败', async () => {
    const srv = fakeServer({ blankText: true, sessionModel: MODEL });
    await expect(injectOpencodeHistory(srv.transport, history(), ctx())).rejects.toThrow(/回读校验不通过/);
  });

  it('回读请求本身失败（网络抖动持续）→ 判失败并保留原文', async () => {
    const srv = fakeServer({ readbackThrows: true, sessionModel: MODEL });
    await expect(injectOpencodeHistory(srv.transport, history(), ctx())).rejects.toThrow(/回读请求失败/);
  });

  it('replay 真失败（非 seq 冲突）→ 立刻抛，不做无谓自愈', async () => {
    const srv = fakeServer({ fatal: 1, sessionModel: MODEL });
    await expect(injectOpencodeHistory(srv.transport, history(), ctx())).rejects.toThrow(/HTTP 500 Internal Server Error/);
    expect(srv.replayCalls).toBe(1);
  });
});

describe('injectOpencodeHistory：图片 part 的回读校验（200 ≠ 生效）', () => {
  it('★ 含图历史正常注入：一次 replay 到位，stats.images 如实', async () => {
    const srv = fakeServer({ sessionModel: MODEL });
    const stats = await injectOpencodeHistory(srv.transport, imgHistory(makeImage('ok.png')), ctx());
    expect(srv.replayCalls).toBe(1);
    expect(stats.images).toBe(1);
    expect(stats.imagesSkipped).toBe(0);
  });

  it('★ 行在、图片 part 没物化 → 判失败（只查 message id 的旧实现会假绿）', async () => {
    const srv = fakeServer({ sessionModel: MODEL, dropFileParts: true });
    await expect(injectOpencodeHistory(srv.transport, imgHistory(makeImage('drop.png')), ctx())).rejects.toThrow(
      /图片 part/,
    );
  });

  it('★ 纯图消息（无正文）同样能判失败 —— 旧实现在这条上必然假绿', async () => {
    const srv = fakeServer({ sessionModel: MODEL, dropFileParts: true });
    await expect(
      injectOpencodeHistory(srv.transport, pureImgHistory(makeImage('pure-drop.png')), ctx()),
    ).rejects.toThrow(/回读校验不通过/);
    // 反向锚点：同一批历史、图片正常物化时必须**通过**（否则上面那条可能只是「永远失败」）
    const ok = fakeServer({ sessionModel: MODEL });
    const stats = await injectOpencodeHistory(ok.transport, pureImgHistory(makeImage('pure-ok.png')), ctx());
    expect(ok.replayCalls).toBe(1);
    expect(stats.images).toBe(1);
  });

  it('★ url 被改写（如归一化成 file://）→ 指纹不符即失败（形状对、模型却看不到的隐形失败）', async () => {
    const srv = fakeServer({ sessionModel: MODEL, rewriteFileUrl: true });
    await expect(injectOpencodeHistory(srv.transport, imgHistory(makeImage('rewrite.png')), ctx())).rejects.toThrow(
      /图片 part/,
    );
  });

  it('★ 含图批自愈重发：file part 的 id 与 url 一个都不变（part id 是内容的身份）', async () => {
    const srv = fakeServer({ knownSeq: 6, noNextSeq: true, sessionModel: MODEL });
    await injectOpencodeHistory(srv.transport, imgHistory(makeImage('resend.png')), ctx());
    expect(srv.replayCalls).toBe(2); // 一次撞 seq + 一次自愈
    const filePartsOf = (batch: OpencodeReplayEvent[]): Record<string, any>[] =>
      batch
        .filter((e) => e.type === 'message.part.updated.1')
        .map((e) => e.data.part as Record<string, any>)
        .filter((p) => p.type === 'file');
    const f0 = filePartsOf(srv.batches[0]!);
    const f1 = filePartsOf(srv.batches[1]!);
    expect(f0).toHaveLength(1);
    expect(f1.map((p) => p.id)).toEqual(f0.map((p) => p.id));
    expect(f1.map((p) => p.url)).toEqual(f0.map((p) => p.url));
    // 读模型里那条 user 消息只挂 2 个 part（text + file），没有第二份图
    const userRow = srv.rows.find((r) => r.info.role === 'user');
    expect(userRow?.parts.filter((p) => p.type === 'file')).toHaveLength(1);
  });
});

describe('injectOpencodeHistory：模型标签来源如实披露', () => {
  it('引擎会话模型优先于 ctx.model（适配器可能已换兜底模型）', async () => {
    const srv = fakeServer({ sessionModel: { providerID: 'opencode', modelID: 'big-pickle', variant: 'max' } });
    await injectOpencodeHistory(srv.transport, history(), ctx({ model: 'opencode/stale-model' }));
    const info = infos(srv.batches[0]!)[1]!; // assistant
    expect(info.modelID).toBe('big-pickle');
    expect(info.variant).toBe('max');
  });

  it('引擎取不到模型 → 回落 ctx.model 拆解，并如实标注 modelSource', async () => {
    const srv = fakeServer({ sessionModelThrows: true });
    const stats = await injectOpencodeHistory(srv.transport, history(), ctx({ model: 'opencode/from-ctx' }));
    expect(stats.extra!.modelSource).toBe('ctx');
    expect(infos(srv.batches[0]!)[1]!.modelID).toBe('from-ctx');
  });

  it('两边都拿不到 → 占位标签（不编造真实型号），modelSource=placeholder', async () => {
    const srv = fakeServer({ sessionModel: null });
    const stats = await injectOpencodeHistory(srv.transport, history(), ctx({ model: 'minimax-m3' }));
    expect(stats.extra!.modelSource).toBe('placeholder');
    expect(stats.extra!.model).toBe('opencode/unknown');
  });
});

describe('opencodeNativeCodec：注册面与闸门', () => {
  it('协议级：只有 inject，没有 encode/materialize；能力声明如实', () => {
    expect(opencodeNativeCodec.engine).toBe('opencode');
    expect(typeof opencodeNativeCodec.inject).toBe('function');
    expect(opencodeNativeCodec.encode).toBeUndefined();
    expect(opencodeNativeCodec.materialize).toBeUndefined();
    // 图片能力 2026-09-23 起为 true（`.dev/probe-opencode-image.mjs` 实证 file part 可注入）
    expect(opencodeNativeCodec.capability.images).toBe(true);
    expect(opencodeNativeCodec.capability.toolTurns).toBe(true);
    expect(opencodeNativeCodec.capability.note).toContain('/sync/replay');
  });

  it('★ transport 缺失/形状不符 → 抛可读错误（上层按失败回落，不静默）', async () => {
    await expect(opencodeNativeCodec.inject!(history(), ctx() as never)).rejects.toThrow(/注入通道缺失/);
    await expect(
      opencodeNativeCodec.inject!(history(), ctx({ transport: { replay: () => undefined } } as never) as never),
    ).rejects.toThrow(/注入通道缺失/);
    await expect(
      opencodeNativeCodec.inject!(history(), ctx({ transport: { replay: () => undefined, readMessages: () => [] } } as never) as never),
    ).rejects.toThrow(/缺少 sessionModel/);
  });

  it('★ 端到端（codec 入口 + 假服务端）：注入成功并回传统计', async () => {
    const srv = fakeServer({ sessionModel: MODEL });
    const stats = await opencodeNativeCodec.inject!(
      history(),
      ctx({ transport: srv.transport } as never) as never,
    );
    expect(stats.turns).toBe(1);
    expect(stats.toolCalls).toBe(1);
    expect(srv.replayCalls).toBe(1);
  });
});

// ───────── 子代理卡 → opencode **原生 `task` tool part**（目标 + 结果**全文**随行） ─────────
//
// 用户硬要求：**目标与结果不计大小、全文过境**（下游 AI 要据此执行），**内部过程不需要**。
// opencode 有**原生子代理工具**（`task`），故本档**不降级、不塞 bash** —— 直接写
// `type:'tool'` / `tool:'task'` 的 tool part，入参形状取真实事件流实证的
// `{description, prompt, subagent_type}`（opencode 1.18.31；适配器侧同一形状的独立实证
// 见 `OpencodeAdapter.ts:1617-1626`）。判据与三处标注来自共享件 `codec/subagentCard`。

describe('encodeOpencodeEvents：子代理卡（原生 task tool part；目标 + 结果全文随行）', () => {
  const GOAL = '把 opencode codec 的 seq 规则复述一遍，逐条给行号依据';
  const RESULT = 'HEAD-结果\nseq 必须紧邻递增……\nTAIL-结果';

  type ToolCallMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

  /** 子代理卡：形状取 IR 真实字段（`toolKind:'task'` + `taskPrompt` + `subagent`）。 */
  const subagentMsg = (content: ToolCallMsg['content'], over: Partial<ToolCallMsg> = {}): UnifiedMessage =>
    toolMsg({ toolKind: 'task', title: '查一下 opencode codec', toolCallId: 'toolu_sub_1', content, ...over });

  /** 编码 → 取 tool part（`type:'tool'`）。 */
  const toolPartOf = (messages: UnifiedMessage[]): { part: Record<string, any>; stats: any } => {
    const { events, stats } = encodeOpencodeEvents(messages, ctx());
    return { part: parts(events).filter((p) => p.type === 'tool')[0]!, stats };
  };

  it('★ 目标 + 结果全文落位：tool=task，state.input 三键、state.output 全文、五件套齐备', () => {
    const { part } = toolPartOf([
      subagentMsg({ taskPrompt: GOAL, text: RESULT, subagent: { agentType: 'Explore' } }),
    ]);
    expect(part).toMatchObject({ type: 'tool', tool: 'task', state: { status: 'completed' } });
    // 入参形状 = 真实事件流实测（1.18.31），非推断。
    expect(part.state.input).toEqual({ description: '查一下 opencode codec', prompt: GOAL, subagent_type: 'Explore' });
    // 结果全文：state.output 零截断。
    expect(part.state.output).toBe(RESULT);
    // completed 的必备字段（探针实证）：title / metadata / time + 上面的 status/input/output。
    expect(part.state.title).toBe('查一下 opencode codec');
    expect(part.state.metadata).toEqual({});
    expect(part.state.time).toEqual({ start: expect.any(Number), end: expect.any(Number) });
    expect(typeof part.callID).toBe('string');
    expect(part.callID.length).toBeGreaterThan(0);
  });

  it('IR 没给角色 → 省掉 subagent_type（不编一个角色名冒充引擎事实）', () => {
    const { part } = toolPartOf([subagentMsg({ taskPrompt: GOAL, text: RESULT })]);
    expect(Object.keys(part.state.input).sort()).toEqual(['description', 'prompt']);
  });

  it('★ 结果 >200KB 仍全文过境（头/中/尾哨兵全在，零截断）', () => {
    const HEAD = 'SENTINEL-HEAD-4d8a';
    const MID = 'SENTINEL-MID-4d8a';
    const TAIL = 'SENTINEL-TAIL-4d8a';
    const big = `${HEAD}\n${'甲'.repeat(120_000)}\n${MID}\n${'乙'.repeat(120_000)}\n${TAIL}`;
    expect(Buffer.byteLength(big, 'utf8')).toBeGreaterThan(200 * 1024);
    const { part } = toolPartOf([subagentMsg({ taskPrompt: GOAL, text: big })]);
    expect(part.state.output).toBe(big);
    expect(part.state.output).toContain(HEAD);
    expect(part.state.output).toContain(MID);
    expect(part.state.output).toContain(TAIL);
  });

  it('任务书缺失 / 已截断 → prompt 里如实标注（绝不伪造任务书）', () => {
    const { part: missing } = toolPartOf([subagentMsg({ taskPromptMissing: true, text: RESULT })]);
    expect(missing.state.input.prompt).toBe('（任务书缺失）');
    const { part: cut } = toolPartOf([
      subagentMsg({ taskPrompt: GOAL, taskPromptTruncated: true, text: RESULT }),
    ]);
    expect(cut.state.input.prompt).toBe(`${GOAL}\n\n（任务书已截断）`);
  });

  it('派发回执（receipt 且无结果正文）→ state.output 如实标注「结果未回传」', () => {
    const { part } = toolPartOf([subagentMsg({ taskPrompt: GOAL, receipt: true })]);
    expect(part.state.output).toBe('（派发回执：结果未回传）');
    // 形态上仍写 completed：`state.status:'error'` 那条分支的形状未实证，猜错就是整次注入 500。
    expect(part.state.status).toBe('completed');
  });

  it('★ 回执**带正文**（receipt + text）→ state.output 仍是标注 + 回执原文，不得把回执文案本身当结果（旧实现「正文判在前」在本条上必然假绿）', () => {
    // opencode 后台派发侧的卡面文案就是这句：它**总是**带正文，所以只防
    // 「回执且无正文」等于没防 —— 下游模型会把它读成子代理的产出。
    const receiptText = '已在后台运行，完成后自动汇报 — 调研方案';
    const { part } = toolPartOf([subagentMsg({ taskPrompt: GOAL, receipt: true, text: receiptText })]);
    expect(part.state.output).toBe(`（派发回执：结果未回传）\n\n${receiptText}`);
    expect(part.state.output).not.toBe(receiptText); // ← 旧实现的返回值
    expect(part.state.status).toBe('completed');
  });

  it('★ 内部过程（progress.transcript / line / tail）一律不写', () => {
    const { part } = toolPartOf([
      subagentMsg({
        taskPrompt: GOAL,
        text: RESULT,
        progress: {
          line: 'PROGRESS-LINE-SENTINEL',
          tail: ['PROGRESS-TAIL-SENTINEL'],
          transcript: [{ seq: 1, kind: 'text', text: 'TRANSCRIPT-SENTINEL', ts: 1 }],
        },
      }),
    ]);
    const wire = JSON.stringify(part);
    expect(wire).not.toContain('TRANSCRIPT-SENTINEL');
    expect(wire).not.toContain('PROGRESS-LINE-SENTINEL');
    expect(wire).not.toContain('PROGRESS-TAIL-SENTINEL');
    // 反向锚点：目标与结果**在**（否则上面的 not.toContain 可能是空转）。
    expect(part.state.input.prompt).toBe(GOAL);
    expect(part.state.output).toBe(RESULT);
  });

  it('非子代理卡行为不变（回归锚点）+ extra 键名与 claude/codex 同名同口径', () => {
    // 普通 read 卡：判据不能把普通卡吞进子代理分支。
    const { part } = toolPartOf([toolMsg()]);
    expect(part).toMatchObject({ type: 'tool', tool: 'read' });
    expect(part.state.output).toBe('文件内容');
    // 没有子代理卡 → 那三个键**不建**。
    expect(encodeOpencodeEvents([toolMsg()], ctx()).stats.extra!.subagentCards).toBeUndefined();

    // 有子代理卡 → 三个键齐备且口径正确。
    const { stats } = encodeOpencodeEvents(
      [
        subagentMsg({ taskPrompt: GOAL, text: 'r' }),
        subagentMsg({ taskPromptMissing: true, text: 'r' }, { id: 't2', toolCallId: 'toolu_sub_2' }),
        subagentMsg({ taskPrompt: GOAL, taskPromptTruncated: true, text: 'r' }, {
          id: 't3',
          toolCallId: 'toolu_sub_3',
        }),
      ],
      ctx(),
    );
    expect(stats.extra).toMatchObject({ subagentCards: 3, subagentPromptMissing: 1, subagentPromptTruncated: 1 });
  });

  it('capability.note 声明「子代理目标+结果全文随行、内部过程不带」', () => {
    expect(opencodeNativeCodec.capability.note).toContain('子代理目标+结果全文随行、内部过程不带');
  });
});
