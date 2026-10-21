/**
 * dshCodec 回归锚点 —— IR → dsh 会话日志（一串独立 zstd 帧）的帧切分、header 字段集、
 * slug/路径段规则、事件 seq 与身份字段、工具回合配对、跳过计数、原子写与可用性闸门。
 *
 * 全部纯函数测试：**绝不碰真实 `~/.dsh`**（`writeDshSessionLog` 的 `dshHome` 由每个
 * 用例指到临时目录；用例结束即删），不启动 Electron、不 spawn CLI、不连任何服务。
 *
 * 断言口径对齐：探针 `.dev/probe-dsh-synth.mjs`（文件级合成 + 暗号回忆 PASS）、
 * 真实 `~/.dsh/sessions/**` 的只读采样（slug 目录名 + 工具事件形状）、以及 dsh 源码
 * （`format.ts` 的 projectKey/encodeSegment/isHeaderLine、`payload.ts` 的 SURFACE_TYPES
 * 与内容块白名单、`invariant.ts` 的 turn/step 关系）—— 逐条引用见 dshCodec.ts 文件头。
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import { dshInstalledStatic, dshNativeHandoverAvailable, dshNativeHandoverRefusal, isDshProtocolCompatible } from '../dsh/resolveDsh';
import { makePng } from './fixtures/png';
import {
  DSH_IMAGE_MEDIA_TYPES,
  DSH_MAX_IMAGE_BYTES,
  DSH_MAX_IMAGE_PIXELS,
  DSH_SESSION_FORMAT_VERSION,
  DSH_ZSTD_MAGIC,
  decodeDshFrame,
  decodeDshFrames,
  dshAttachmentObjectPath,
  dshAttachmentRoot,
  dshEncodeSegment,
  dshNativeCodec,
  dshProjectKey,
  dshSessionDir,
  dshShellTool,
  dshToolCommand,
  dshZstdReady,
  encodeDshSessionLog,
  freshDshSessionId,
  scanDshFrames,
  splitDshFrames,
  writeDshSessionLog,
  type DshCodecContext,
} from './dshCodec';

const NOW = 1_700_000_000_000; // 2023-11-14T22:13:20Z
const SID = 'f83660c8-4fd6-46ae-b0b9-16b86b629e76'; // 形状取自真实样本（UUIDv4）
const CWD = 'D:\\ai-agent\\cyberslots';

const dirs: string[] = [];
let tmp = '';
let home = '';
let prevDshHome: string | undefined;
beforeEach(async () => {
  // wasm 就绪是异步的：模块导入即开始装载，测试必须等它（生产路径由启动时序覆盖）。
  await dshZstdReady;
  tmp = mkdtempSync(join(tmpdir(), 'dsh-codec-'));
  dirs.push(tmp);
  home = join(tmp, 'dsh-home');
  // 隔离 home **必须同时**指到进程 env：codec 的 `assertDshHomeConsistent` 以
  // `dshHome()`（env `DSH_HOME` > `~/.dsh`）为「引擎那一边会读哪」的真值 ——
  // 只改 ctx 不改 env 会被判「两边分家」而**拒绝走原生档**（那正是砖化的成因）。
  // 真机验收同理：spawn 引擎时也要把 DSH_HOME 指到同一处。
  prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
});
afterEach(() => {
  if (prevDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = prevDshHome;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ctx = (over: Partial<DshCodecContext> = {}): DshCodecContext =>
  ({ sessionId: SID, cwd: CWD, model: 'deepseek-official/deepseek-flash', now: NOW, dshHome: home, ...over });

const userMsg = (text: string, over: Record<string, unknown> = {}): UnifiedMessage =>
  ({ kind: 'user', id: `u-${text.slice(0, 6)}`, turnId: 1, text, createdAt: 1, ...over }) as never;
const textMsg = (text: string): UnifiedMessage =>
  ({ kind: 'text', id: `a-${text.slice(0, 6)}`, turnId: 1, text, streaming: false, createdAt: 1 }) as never;
const toolMsg = (over: Record<string, unknown> = {}): UnifiedMessage =>
  ({
    kind: 'tool_call',
    id: 't1',
    turnId: 1,
    toolCallId: 'toolu_src_engine_id',
    title: 'Read src/a.ts',
    toolKind: 'read',
    status: 'completed',
    locations: ['src/a.ts'],
    content: { text: 'TOOL-OUTPUT-Secret-42' },
    createdAt: 1,
    ...over,
  }) as never;

/** 编码 + 切帧解码 → 帧列表（每帧一个 UTF-8 文本）。 */
async function framesOf(messages: UnifiedMessage[], over: Partial<DshCodecContext> = {}) {
  const { frames, stats } = encodeDshSessionLog(messages, ctx(over));
  expect(frames).not.toBe('');
  const packed = Buffer.from(frames, 'base64');
  const split = splitDshFrames(packed);
  const lines = decodeDshFrames(packed);
  return { packed, split, lines, stats, frames };
}

/** 帧列表 → 事件对象（丢掉 header 帧）。 */
async function eventsOf(messages: UnifiedMessage[], over: Partial<DshCodecContext> = {}) {
  const r = await framesOf(messages, over);
  return { ...r, header: JSON.parse(r.lines[0]!) as Record<string, unknown>, events: r.lines.slice(1).map((l) => JSON.parse(l) as any) };
}

describe('dshProjectKey：cwd → 会话子目录名（与 dsh 源码 projectKey 逐字同款）', () => {
  it('★ 真实 ~/.dsh/sessions 目录名逐条比对（本机只读采样的 ground truth）', () => {
    // 这些是本机真实存在过的目录名（采样自 ~/.dsh/sessions 与探针隔离 home），
    // 逐条断言 —— 算错任何一条都意味着 resume 找不到文件（历史凭空丢）。
    expect(dshProjectKey('C:\\Users\\user\\.codex')).toBe('--C-Users-user-.codex--');
    expect(dshProjectKey('D:\\ai-agent\\cyberslots')).toBe('--D-ai-agent-cyberslots--');
    expect(dshProjectKey('D:\\ai-agent\\cyberslots\\.dev\\_dsh-lab\\ws')).toBe(
      '--D-ai-agent-cyberslots-.dev-_dsh-lab-ws--',
    );
    expect(dshProjectKey('D:\\work\\demo-dsh')).toBe('--D-work-demo-dsh--');
    expect(dshProjectKey('C:\\Users\\user\\AppData\\Roaming\\CyberSlots\\worktrees\\4dba74da-cs-0909-uqaz')).toBe(
      '--C-Users-user-AppData-Roaming-CyberSlots-worktrees-4dba74da-cs-0909-uqaz--',
    );
  });

  it('★ 与 dsh 源码自带用例同结果（format.ts 的 tests/jsonl.spec.ts）', () => {
    expect(dshProjectKey('/Users/user/work/deepseek-harness')).toBe('--Users-user-work-deepseek-harness--');
    expect(dshProjectKey('/a/b-c')).toBe(dshProjectKey('/a-b/c'));
    expect(dshProjectKey('C:\\work\\agent')).toBe('--C-work-agent--');
    // 非 ASCII 逐码元转义成 ~XXXX（大写 4 位）；`~` 自身也转义成 ~007E。
    expect(dshProjectKey('/开发/~agent')).toBe('--~5F00~53D1-~007Eagent--');
    expect(dshProjectKey('/')).toBe('--root--');
    expect(dshProjectKey(`/${'x'.repeat(1_000)}`)).toHaveLength(255);
    expect(() => dshProjectKey('')).toThrow(/empty project path/);
  });

  it('分隔符**连续串**折叠成单个 -（与 claude 的「非字母数字一律换 -」不同）', () => {
    // `D:\` = 两个分隔符 → 一个 `-`；点与横线原样保留。
    expect(dshProjectKey('D:\\a\\.dev\\x-y')).toBe('--D-a-.dev-x-y--');
  });
});

describe('dshEncodeSegment：会话 id → 单个安全路径段', () => {
  it('UUID 恒为恒等映射；`.`/`..` 与不安全码元被转义（源码的穿越防护）', () => {
    expect(dshEncodeSegment(SID)).toBe(SID);
    expect(dshEncodeSegment('.')).toBe('~002E');
    expect(dshEncodeSegment('..')).toBe('~002E~002E');
    expect(dshEncodeSegment('a/b')).toBe('a~002Fb');
    expect(dshEncodeSegment('中')).toBe('~4E2D');
    expect(() => dshEncodeSegment('')).toThrow(/empty path segment/);
  });
});

describe('encodeDshSessionLog：header / 帧 / 事件', () => {
  it('★ 物理层 = 一串独立 zstd 帧（每帧带 magic；帧数 = 1 header + N 事件）', async () => {
    const { split, lines, events } = await eventsOf([userMsg('hi'), textMsg('hello')]);
    expect(split.length).toBe(events.length + 1);
    for (const f of split) {
      expect(f.subarray(0, 4).equals(DSH_ZSTD_MAGIC)).toBe(true);
    }
    // 回读全文里含原始正文（帧内容确实是我们写的那些行）。
    expect(lines.join('')).toContain('hello');
  });

  it('★ header 的字段集恰好是 isHeaderLine 允许的 8 个键（多一个即判 corrupt）', async () => {
    const { header } = await eventsOf([userMsg('hi'), textMsg('hello')]);
    expect(Object.keys(header).sort()).toEqual(
      ['agentPreset', 'createdAt', 'cwd', 'delegationDepth', 'id', 'isSeeded', 'type', 'version'].sort(),
    );
    expect(header.type).toBe('session');
    expect(header.version).toBe(3);
    expect(header.id).toBe(SID);
    expect(header.createdAt).toBe(NOW);
    expect(header.cwd).toBe(CWD);
    expect(header.isSeeded).toBe(false);
    expect(header.delegationDepth).toBe(0);
    expect(header.agentPreset).toBe('minimal');
    // 真实的「多余字段被拒」反例：把 sandboxMode 塞进 header 会被 assertNoRetiredHeaderFields 拒。
    expect(Object.keys(header)).not.toContain('sandboxMode');
    expect(Object.keys(header)).not.toContain('approvalPolicy');
  });

  it('★ cwd 非绝对路径 → 编码即失败（写下去会让整个分片目录非法）', () => {
    expect(() => encodeDshSessionLog([userMsg('hi')], ctx({ cwd: 'relative/dir' }))).toThrow(/absolute/);
  });

  it('★ 事件 seq 从 0 连续；time 单调不减', async () => {
    const { events } = await eventsOf([userMsg('q1'), textMsg('a1'), toolMsg(), textMsg('a2'), userMsg('q2'), textMsg('a3')]);
    events.forEach((e, i) => {
      expect(e.seq).toBe(i);
      expect(typeof e.time).toBe('number');
      if (i > 0) expect(e.time).toBeGreaterThanOrEqual(events[i - 1]!.time);
    });
  });

  it('★ 面事件（system/user/assistant/tool-result message）必须带 surfaceOp:append；其余必须不带', async () => {
    const { events } = await eventsOf([userMsg('q'), textMsg('a'), toolMsg(), userMsg('q2'), textMsg('a2')]);
    const SURFACE = new Set(['system/message', 'user/message', 'assistant/message', 'tool/result']);
    for (const e of events) {
      if (SURFACE.has(e.type)) expect(e.surfaceOp).toBe('append');
      else expect(e).not.toHaveProperty('surfaceOp');
      // 信封只允许 assertV3Event 白名单里的键（多一个即 corrupt）。
      for (const k of Object.keys(e)) expect(['type', 'seq', 'time', 'data', 'surfaceOp']).toContain(k);
    }
  });

  it('★ user/message：data 本身即消息，须有非空 id / role=user / source.kind / content 数组', async () => {
    const { events } = await eventsOf([userMsg('记住暗号 芒果-42')]);
    const ev = events.find((e) => e.type === 'user/message');
    expect(ev.data.role).toBe('user');
    expect(typeof ev.data.id).toBe('string');
    expect(ev.data.id.length).toBeGreaterThan(0);
    expect(ev.data.source.kind).toBe('user');
    expect(Array.isArray(ev.data.content)).toBe(true);
    expect(ev.data.content[0]).toEqual({ type: 'text', text: '记住暗号 芒果-42' });
    // 字段清单与 dispositions.ts 的 user/message（required: role,id,content,source）一致。
    expect(Object.keys(ev.data).sort()).toEqual(['content', 'id', 'role', 'source']);
  });

  it('★ assistant/message：message 须有 id/source(kind=model+provider+model)/content，且 turn/step/stream 齐备', async () => {
    const { events } = await eventsOf([userMsg('q'), textMsg('答案')]);
    const ev = events.find((e) => e.type === 'assistant/message');
    expect(ev.data.turn).toBe(1);
    expect(ev.data.step).toBe(1);
    expect(Array.isArray(ev.data.stream)).toBe(true);
    const msg = ev.data.message;
    expect(typeof msg.id).toBe('string');
    expect(msg.id.length).toBeGreaterThan(0);
    expect(msg.role).toBe('assistant');
    expect(msg.source.kind).toBe('model');
    // provider/model 都要非空（源码 hasProviderModel）—— 缺了判 lacks an identified message。
    expect(msg.source.provider).toBe('deepseek-official');
    expect(msg.source.model).toBe('deepseek-flash');
    expect(msg.content).toEqual([{ type: 'text', text: '答案' }]);
    // 历史回合的 usage 恒 0（请求从未真实发生）——键集取真实日志实测的那五个。
    expect(ev.data.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      reasoningTokens: 0,
    });
  });

  it('★ 无 / 的模型标签：provider 与 model 同写该值；空串写 unknown（不编造真 provider）', async () => {
    const { events } = await eventsOf([userMsg('q'), textMsg('a')], { model: 'deepseek-flash' });
    const msg = events.find((e) => e.type === 'assistant/message').data.message;
    expect(msg.source).toMatchObject({ provider: 'deepseek-flash', model: 'deepseek-flash' });

    const { events: e2 } = await eventsOf([userMsg('q'), textMsg('a')], { model: '' });
    const msg2 = e2.find((e) => e.type === 'assistant/message').data.message;
    expect(msg2.source).toMatchObject({ provider: 'unknown', model: 'unknown' });
  });
});

describe('M1：恰好一条空 system/message 头（注记仍搭 user/message）', () => {
  /** 四种面事件（与源码 `payload.ts#SURFACE_TYPES` 同集）。 */
  const SURFACE = new Set(['system/message', 'user/message', 'assistant/message', 'tool/result']);

  /**
   * **本地等价判据（两层，逐事件重放引擎的两道闸）**：
   *
   * ① **形态**（released 校验器 `session-format-v2-to-v3/src/validation.ts:37-45`）：
   *    `hasSurface && head === undefined` 时任何 `system/message` 都被拒
   *    （`system/message requires a protected first surface head`）—— 故日志**必须**以
   *    恰好一条 `system/message` 头打头；没有头时引擎恢复后的首个 live step 会追加它
   *    自己的系统提示，那条 append 非法 → 日志永久 corrupt（2026-10-21 实机事故）。
   * ② **投递**（DeepSeek 序列化 `llm/llm-deepseek/src/protocols/messages/serialize.ts:74-80`）：
   *    历史里的 system 消息按 system update 缓冲、**遇到 assistant 时**才冲刷，且要求
   *    此时前一条 wire 消息是 user / tool-result —— 即「assistant 之后的 system/message」
   *    必被判死（真机实测复现：`DeepSeek Messages cannot represent system update without
   *    a preceding user or tool-result turn`）。空头投影为 null（不进 wire），故只有
   *    注记仍不得使用 system/message。
   *
   * 下面的断言就是这两条不变量的闸门：头恰好一条且形态/位置固定，其余事件里不许再出现
   * system/message（谁把注记改回 system/message，这里立刻红）。
   */
  function assertSystemHead(events: any[]): void {
    const heads = events.filter((e) => e.type === 'system/message');
    expect(heads).toHaveLength(1);
    const head = heads[0];
    // 头必须是**首个面事件**，紧跟首个 step/start（turn1 / step1）。
    expect(events.find((e) => SURFACE.has(e.type))).toBe(head);
    const headIdx = events.indexOf(head);
    const firstStep = events.findIndex((e) => e.type === 'step/start');
    expect(firstStep).toBeGreaterThanOrEqual(0);
    expect(headIdx).toBe(firstStep + 1);
    expect(head.surfaceOp).toBe('append');
    expect(head.data.turn).toBe(1);
    expect(head.data.step).toBe(1);
    expect(Object.keys(head.data.message).sort()).toEqual(['content', 'id', 'role', 'source']);
    expect(head.data.message.role).toBe('system');
    expect(head.data.message.content).toEqual([]);
    expect(head.data.message.source).toEqual({
      kind: 'plugin',
      plugin: '@deepseek-ai/dsh-system-prompt',
    });
    expect(head.data.message.id.length).toBeGreaterThan(0);
    // ② 的等价判据（除头之外不得再有 system/message）。
    expect(events.filter((e) => e.type === 'system/message')).toHaveLength(1);
  }

  it('★ 各种历史形状下都恰好一条空 system 头；注记一律是带 【…】 前缀的 user/message', async () => {
    const cases: UnifiedMessage[][] = [
      [userMsg('q'), textMsg('a')],
      [userMsg('q'), textMsg('a'), userMsg('q2'), textMsg('a2')],
      [userMsg('q'), toolMsg(), textMsg('a')],
      // 注记场景（计划/权限/提问/错误全上）—— 旧实现把它们写成 system/message，
      // 既是非法形态（无面 head），更是**投递不出去**的历史（见上面的机制说明）。
      [
        userMsg('q'),
        { kind: 'plan', id: 'pl', turnId: 1, entries: [{ id: 'e', content: '做 A', status: 'in_progress' }], createdAt: 1 } as never,
        { kind: 'permission', id: 'p1', turnId: 1, requestId: 'r1', title: 'Bash: rm -rf x', options: [], answeredOptionId: 'o1', createdAt: 1 } as never,
        { kind: 'ask_user', id: 'q1', turnId: 1, requestId: 'r1', question: '选哪个？', options: [], answeredNote: 'A', createdAt: 1 } as never,
        { kind: 'error', id: 'e1', turnId: 1, message: 'boom', createdAt: 1 } as never,
        textMsg('a'),
      ],
      // 历史以助手内容 / 工具回合打头（无用户消息）
      [textMsg('只有助手内容')],
      [toolMsg()],
    ];
    for (const msgs of cases) {
      const { events } = await eventsOf(msgs);
      assertSystemHead(events);
      // 头之后才轮到 user/assistant 面事件（历史以助手内容打头时也一样）。
      const first = events.find((e) => SURFACE.has(e.type));
      expect(first.type).toBe('system/message');
      expect(first.surfaceOp).toBe('append');
    }
  });

  it('★ 注记的 user/message 形状与真实用户消息同款（role/content/source/非空 id）', async () => {
    const { events } = await eventsOf([
      userMsg('q'),
      { kind: 'plan', id: 'pl', turnId: 1, entries: [{ id: 'e', content: '做 A', status: 'in_progress' }], createdAt: 1 } as never,
      textMsg('a'),
    ]);
    const notes = events.filter((e) => e.type === 'user/message' && e.data.content[0].text.startsWith('【计划】'));
    expect(notes).toHaveLength(1);
    expect(Object.keys(notes[0]!.data).sort()).toEqual(['content', 'id', 'role', 'source']);
    expect(notes[0]!.data.role).toBe('user');
    expect(notes[0]!.data.source).toMatchObject({ kind: 'user' });
    expect(notes[0]!.data.source.rpcId.length).toBeGreaterThan(0);
    expect(notes[0]!.data.id.length).toBeGreaterThan(0);
    expect(notes[0]!.surfaceOp).toBe('append');
    expect(notes[0]!.data.content[0].text).toContain('做 A');
  });

  it('★ 注记落在已开的 step 内（user/message 也要有回合骨架可依）', async () => {
    const { events } = await eventsOf([
      userMsg('q'),
      { kind: 'error', id: 'e1', turnId: 1, message: 'boom', createdAt: 1 } as never,
      textMsg('a'),
    ]);
    // 事件次序：turn/start → step/start → system/message(头) → user/message → user/message(注记) → …
    expect(events.slice(0, 5).map((e) => e.type)).toEqual(['turn/start', 'step/start', 'system/message', 'user/message', 'user/message']);
    const noteIdx = 4;
    expect(events.slice(0, noteIdx).filter((e) => e.type === 'step/start')).toHaveLength(1);
    expect(events.slice(noteIdx).some((e) => e.type === 'step/end')).toBe(true);
  });

  it('★ 空历史不产帧（没有可交接的内容 = 空产物，调用方据此回落）', () => {
    expect(encodeDshSessionLog([], ctx()).frames).toBe('');
  });
});

describe('工具回合（形状取自真实会话日志，非推断）', () => {
  it('★ tool/call（非面事件）+ tool/result（面事件）成对，且 message 形状与真实样本一致', async () => {
    const { events } = await eventsOf([userMsg('q'), toolMsg()]);
    const call = events.find((e) => e.type === 'tool/call');
    const result = events.find((e) => e.type === 'tool/result');

    // tool/call：非面事件、arguments 是 **JSON 字符串**。
    expect(call).not.toHaveProperty('surfaceOp');
    expect(Object.keys(call.data).sort()).toEqual(['arguments', 'callId', 'name', 'step', 'turn']);
    expect(typeof call.data.arguments).toBe('string');
    expect(JSON.parse(call.data.arguments)).toEqual({ command: expect.stringContaining('src/a.ts') });
    expect(call.data.name).toBe(dshShellTool());
    // 形状取自真实样本：call_00_ + 24 位 base62（**不是** IR 里源引擎的 toolu_… id）。
    expect(call.data.callId).toMatch(/^call_00_[A-Za-z0-9]{24}$/);
    expect(call.data.callId).not.toBe('toolu_src_engine_id');

    // tool/result：面事件；message.role 必须是 user；source.kind=tool + callId 配对；
    // content 恰好一个 tool-result 块，其 toolCallId === source.callId。
    expect(result.surfaceOp).toBe('append');
    expect(Object.keys(result.data).sort()).toEqual(['message', 'step', 'turn']);
    const msg = result.data.message;
    expect(msg.role).toBe('user');
    expect(typeof msg.id).toBe('string');
    expect(msg.id.length).toBeGreaterThan(0);
    expect(msg.source).toEqual({ kind: 'tool', callId: call.data.callId });
    expect(msg.content).toHaveLength(1);
    expect(msg.content[0].type).toBe('tool-result');
    expect(msg.content[0].toolCallId).toBe(call.data.callId);
    expect(msg.content[0].isError).toBe(false);
    // 工具输出**全文不截断**（本档相对文本种子的核心增益）。
    expect(msg.content[0].content).toEqual([{ type: 'text', text: 'TOOL-OUTPUT-Secret-42' }]);

    // assistant/message 里同步承载 tool-call 内容块（真实日志同形）。
    const asst = events.filter((e) => e.type === 'assistant/message').find((e) => e.data.message.content[0].type === 'tool-call');
    expect(asst.data.message.content[0]).toEqual({
      type: 'tool-call',
      id: call.data.callId,
      name: dshShellTool(),
      arguments: call.data.arguments,
    });
  });

  it('★ 关系不变量：tool/call 与 tool/result 在同一个 step；assistant/message 也有已开的 step', async () => {
    const { events } = await eventsOf([userMsg('q'), toolMsg(), toolMsg({ id: 't2', title: '第二读' })]);
    let openTurn: number | null = null;
    let openStep: number | null = null;
    let nextTurn = 1;
    let nextStep = 1;
    const pending = new Set<string>();
    for (const e of events) {
      switch (e.type) {
        case 'turn/start':
          expect(openTurn).toBeNull();
          expect(e.data.turn).toBe(nextTurn);
          openTurn = e.data.turn;
          nextStep = 1;
          break;
        case 'turn/end':
          expect(e.data.turn).toBe(openTurn);
          expect(openStep).toBeNull();
          openTurn = null;
          nextTurn += 1;
          break;
        case 'step/start':
          expect(e.data.turn).toBe(openTurn);
          expect(openStep).toBeNull();
          expect(e.data.step).toBe(nextStep);
          openStep = e.data.step;
          break;
        case 'step/end':
          expect(e.data.turn).toBe(openTurn);
          expect(e.data.step).toBe(openStep);
          openStep = null;
          nextStep += 1;
          pending.clear();
          break;
        case 'tool/call':
          expect(e.data.turn).toBe(openTurn);
          expect(e.data.step).toBe(openStep);
          pending.add(e.data.callId);
          break;
        case 'tool/result':
          expect(e.data.turn).toBe(openTurn);
          expect(e.data.step).toBe(openStep);
          // 「同 step 内必须有同 callId 的 tool/call」（invariant.ts 的 fail 条件）。
          expect(pending.has(e.data.message.source.callId)).toBe(true);
          pending.delete(e.data.message.source.callId);
          break;
        case 'assistant/message':
        case 'system/message':
          expect(e.data.turn).toBe(openTurn);
          expect(e.data.step).toBe(openStep);
          break;
        case 'user/message':
          break;
        default:
          throw new Error(`未预期的事件类型: ${e.type}`);
      }
    }
    expect(openTurn).toBeNull();
    expect(openStep).toBeNull();
  });

  it('★ 每个用户回合开一个新 turn（turn 从 1 连续）；工具回合计入 toolCalls', async () => {
    const { events, stats } = await eventsOf([userMsg('q1'), textMsg('a1'), userMsg('q2'), toolMsg(), textMsg('a2')]);
    expect(events.filter((e) => e.type === 'turn/start').map((e) => e.data.turn)).toEqual([1, 2]);
    expect(events.filter((e) => e.type === 'turn/end')).toHaveLength(2);
    expect(stats.turns).toBe(2);
    expect(stats.toolCalls).toBe(1);
  });

  it('toolKind:think 的调用整条跳过（跨引擎重放内部推理无意义）', async () => {
    const { events, stats } = await eventsOf([userMsg('q'), toolMsg({ toolKind: 'think' }), textMsg('a')]);
    expect(events.some((e) => e.type === 'tool/call')).toBe(false);
    expect(stats.toolCalls).toBe(0);
  });

  it('未完成的工具：结果正文带 UNFINISHED_MARK（与另三个 codec 同口径）', async () => {
    const { events } = await eventsOf([userMsg('q'), toolMsg({ status: 'running', content: undefined })]);
    const block = events.find((e) => e.type === 'tool/result').data.message.content[0];
    expect(block.content[0].text).toBe('（未完成/被中断）');
    expect(block.isError).toBe(false);

    const { events: failed } = await eventsOf([userMsg('q'), toolMsg({ status: 'failed' })]);
    expect(failed.find((e) => e.type === 'tool/result').data.message.content[0].isError).toBe(true);
  });
});

describe('dshToolCommand：IR 工具类别 → minimal preset 的持久 shell 命令', () => {
  it('read/search/execute/fetch 映射到平台原生命令；edit 保留补丁正文全文', () => {
    expect(dshToolCommand(toolMsg() as never, 'pwsh')).toContain('Get-Content -Raw "src/a.ts"');
    expect(dshToolCommand(toolMsg() as never, 'bash')).toBe('cat "src/a.ts"');
    expect(dshToolCommand(toolMsg({ toolKind: 'execute', content: { command: 'npm test' } }) as never, 'bash')).toBe('npm test');
    expect(dshToolCommand(toolMsg({ toolKind: 'search', title: 'needle' }) as never, 'bash')).toBe('grep -rn "needle" .');
    expect(dshToolCommand(toolMsg({ toolKind: 'fetch', locations: ['http://x/y'] }) as never, 'bash')).toBe('curl -sL "http://x/y"');
    const edit = dshToolCommand(toolMsg({ toolKind: 'edit', content: { patch: '@@ -1 +1 @@\n-a\n+b' } }) as never, 'bash');
    expect(edit).toContain("cat > \"src/a.ts\" <<'DSH_PATCH'");
    expect(edit).toContain('-a\n+b');
  });
});

describe('跳过计数与如实披露', () => {
  it('thinking/turn_end/system 各计各的；没能内联的图片计 imagesSkipped', async () => {
    const { stats } = await framesOf([
      userMsg('q', { attachments: ['C:\\p\\a.png', 'C:\\p\\notes.md'] }),
      { kind: 'thinking', id: 'th', turnId: 1, text: 'x', streaming: false, createdAt: 1 } as never,
      { kind: 'turn_end', id: 'te', turnId: 1, stopReason: 'stop', createdAt: 1 } as never,
      { kind: 'system', id: 'sy', turnId: -1, text: 'chrome', createdAt: 1 } as never,
      textMsg('a'),
    ]);
    expect(stats.skipped).toEqual({ thinking: 1, turnEnd: 1, system: 1 });
    // 附件路径都不存在（读盘失败）→ 该内联却没内联，如实计数；非图片附件（notes.md）不计。
    expect(stats.images).toBe(0);
    expect(stats.imagesSkipped).toBe(1);
    expect(stats.extra).toMatchObject({ framing: 'concatenated-zstd-frames', shellTool: dshShellTool() });
    expect(typeof stats.extra?.diskBytes).toBe('number');
    expect(stats.extra?.frames).toBeGreaterThan(1);
  });

  it('计划/权限/提问/错误 → user/message 注记（正文 【…】 标明来源），并计入 extra.notes', async () => {
    const { events, stats } = await eventsOf([
      userMsg('q'),
      { kind: 'permission', id: 'p1', turnId: 1, requestId: 'r1', title: 'Bash: rm -rf x', options: [], answeredOptionId: 'o1', createdAt: 1 } as never,
      { kind: 'error', id: 'e1', turnId: 1, message: 'boom', createdAt: 1 } as never,
      textMsg('a'),
    ]);
    // 3 条 user/message = 1 条真用户回合 + 2 条注记（注记不用 system/message，
    // 见 dshCodec 文件头第 9 条；头是另一条空 system/message，不携带文本）。
    const users = events.filter((e) => e.type === 'user/message');
    expect(users).toHaveLength(3);
    expect(users[0].data.content[0].text).toBe('q');
    expect(users[1].data.content[0].text).toContain('【权限】');
    expect(users[2].data.content[0].text).toContain('【错误】boom');
    // 注记与其承载事件类型同款（身份字段齐备），不是「伪造成另一种事件」。
    for (const n of users.slice(1)) expect(n.data.source.kind).toBe('user');
    // 整份日志只有那条空系统头（注记不占用 system/message）。
    expect(events.filter((e) => e.type === 'system/message')).toHaveLength(1);
    expect(stats.extra?.notes).toBe(2);
  });

  it('空历史 / 无正文 → 空产物（不产帧，调用方据此回落）', () => {
    expect(encodeDshSessionLog([], ctx()).frames).toBe('');
    expect(encodeDshSessionLog([textMsg('   ')], ctx()).frames).toBe('');
  });
});

describe('图片附件（内容寻址实体 + user/message 引用块）', () => {
  // 样本：探针自造的真 PNG（462x154，omp 真机读出过它的暗号）——与 omp 侧用例同源。
  const PNG = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'probe-selftest.png');
  const PNG_BYTES = readFileSync(PNG);
  const PNG_SHA = createHash('sha256').update(PNG_BYTES).digest('hex');
  const objectPath = (sha: string): string => dshAttachmentObjectPath(home, sha);
  /** 取第一条 user/message 的 content 数组（本档的图片引用就挂在那里）。 */
  const contentOf = (events: any[]): any[] => events.find((e) => e.type === 'user/message').data.content;

  it('★ 真 PNG → 实体落盘 + 引用块（键集恰好、bytes/width/height 与实体逐项同源）', async () => {
    const { events, stats } = await eventsOf([userMsg('看这张图', { attachments: [PNG] }), textMsg('看到了')]);
    const content = contentOf(events);
    expect(content).toHaveLength(2);
    expect(content[0]).toEqual({ type: 'text', text: '看这张图' });
    // 块键集**恰好** {type, attachment}（源码 payload-validation 的 exactRecord 口径）
    expect(Object.keys(content[1]).sort()).toEqual(['attachment', 'type']);
    expect(content[1].type).toBe('image');
    // attachment 键集恰好这六键（五必填 + name 可选）；**不写** originalDimensions
    expect(Object.keys(content[1].attachment).sort()).toEqual(['attachmentId', 'bytes', 'height', 'mediaType', 'name', 'width']);
    expect(content[1].attachment).toEqual({
      attachmentId: `sha256:${PNG_SHA}`,
      mediaType: 'image/png',
      bytes: PNG_BYTES.byteLength,
      width: 462,
      height: 154,
      name: 'probe-selftest.png',
    });
    // 实体：<DSH_HOME>/attachments/v1/objects/<sha[:2]>/<sha>，字节与源文件逐字节相同
    expect(objectPath(PNG_SHA)).toBe(join(home, 'attachments', 'v1', 'objects', PNG_SHA.slice(0, 2), PNG_SHA));
    expect(readFileSync(objectPath(PNG_SHA)).equals(PNG_BYTES)).toBe(true);
    // 内联成功 → 不留路径文本；统计如实
    expect(JSON.stringify(content)).not.toContain('附件:');
    expect(stats.images).toBe(1);
    expect(stats.imagesSkipped).toBe(0);
    expect(stats.extra?.attachmentRoot).toBe(dshAttachmentRoot(home));
    // 准入类型白名单与共享/引擎口径一致
    expect(DSH_IMAGE_MEDIA_TYPES.has('image/png')).toBe(true);
  });

  it('★ 硬约束：引用里的数字与实体**不可能**不一致（同一份字节派生）；实体被占且摘要不符 → 编码期抛错', async () => {
    // 引用三数字（bytes/width/height）与 attachmentId 都来自同一个 NativeImagePayload
    // （一次读盘、一次解析）→ 构造上不可能分家；这里用「**已存在的同名实体内容不符**」
    // 把最后一道防线打出来：必须**抛错**（调用方回落文本种子 + 记账），
    // **绝不**写出一份引用与实体对不上的日志 —— 那种日志会让该会话此后每回合都失败
    //（静默砖化，错误还被伪装成 TRANSPORT：`.dev/_img-E.json` E3 臂实测）。
    mkdirSync(dirname(objectPath(PNG_SHA)), { recursive: true });
    writeFileSync(objectPath(PNG_SHA), 'someone elses bytes');
    await expect(framesOf([userMsg('看', { attachments: [PNG] })])).rejects.toThrow(/does not match its digest/);
    // 既有实体一个字节都没被改
    expect(readFileSync(objectPath(PNG_SHA), 'utf8')).toBe('someone elses bytes');
  });

  it('★ 超预算的图跳过并如实计数（>2048² 像素 / >4MiB 字节）——不写会被引擎重编码的图', async () => {
    const big = join(tmp, 'big.png'); // 3000x1500 = 4.5M px > 2048² 的归一路径上限
    writeFileSync(big, makePng(3000, 1500));
    const huge = join(tmp, 'huge.png'); // 头部合法但整体超过单张字节上限
    writeFileSync(huge, Buffer.concat([makePng(8, 8), randomBytes(DSH_MAX_IMAGE_BYTES)]));
    const { events, stats } = await eventsOf([userMsg('看', { attachments: [big, huge] })]);
    expect(contentOf(events).filter((b) => b.type === 'image')).toEqual([]);
    expect(stats.images).toBe(0);
    expect(stats.imagesSkipped).toBe(2);
    // 两张图的路径都随行（信息不丢），且**一个实体都没落**
    expect(contentOf(events)[0].text).toContain(big);
    expect(contentOf(events)[0].text).toContain(huge);
    expect(existsSync(join(home, 'attachments'))).toBe(false);
    // 边界：恰好 2048x2048（= 预算上限，不触发归一化）→ 照常内联
    const edge = join(tmp, 'edge.png');
    writeFileSync(edge, makePng(2048, 2048));
    const { stats: s2 } = await eventsOf([userMsg('看', { attachments: [edge] })]);
    expect(s2.images).toBe(1);
    expect(DSH_MAX_IMAGE_PIXELS).toBe(2048 * 2048);
  });

  it('同 hash 重复（同一张图两次 / 两个用户回合）→ 一个实体、多次引用；重复写不破坏既有实体', async () => {
    const copy = join(tmp, 'same.png');
    writeFileSync(copy, PNG_BYTES);
    const { events, stats } = await eventsOf([userMsg('两张一样的', { attachments: [PNG, copy] })]);
    const blocks = contentOf(events).filter((b) => b.type === 'image');
    expect(blocks).toHaveLength(2);
    expect(blocks[0].attachment.attachmentId).toBe(blocks[1].attachment.attachmentId);
    expect(stats.images).toBe(2);
    const objects = readdirSync(join(home, 'attachments', 'v1', 'objects', PNG_SHA.slice(0, 2)));
    expect(objects).toEqual([PNG_SHA]); // 只有一个实体，且没留 .tmp 残骸
  });

  it('★ home 解析不一致 → 拒绝走原生档（encode / materialize / newSessionId 三处同一道闸门）', async () => {
    // 引擎继承本进程的 DSH_HOME（宿主 `env: spec.env ?? process.env`），故 ctx.dshHome
    // 与环境不一致 = 「实体写 A、引擎读 B」—— 实测后果是整条会话**此后每回合都失败**
    // （静默砖化）。宁可这次交接回落文本种子（可感知、可记账），也不写一份会砖化的日志。
    const other = join(tmp, 'other-home');
    const split: DshCodecContext = ctx({ dshHome: other });
    expect(() => encodeDshSessionLog([userMsg('q')], split)).toThrow(/home mismatch/);
    const { frames } = encodeDshSessionLog([userMsg('q')], ctx());
    expect(() => writeDshSessionLog(frames, split)).toThrow(/home mismatch/);
    expect(() => dshNativeCodec.newSessionId!(split as never)).toThrow(/home mismatch/);
    // 一致时三处都放行（本套件的 beforeEach 已把 env 指到同一处）
    expect(existsSync(other)).toBe(false); // 拒绝路径上一个字节都没写
    const ok = ctx({ dshHome: home });
    const id = dshNativeCodec.newSessionId!(ok as never);
    expect(writeDshSessionLog(encodeDshSessionLog([userMsg('q')], { ...ok, sessionId: id }).frames, { ...ok, sessionId: id })).toBe(
      join(home, 'sessions', dshProjectKey(CWD), id, 'session.v3.jsonl.zstd'),
    );
  });

  it('只有图、没有文本的提问照样产出（图就是全部内容）', async () => {
    const { events, stats } = await eventsOf([userMsg('', { attachments: [PNG] })]);
    const content = contentOf(events);
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe('image');
    expect(stats.turns).toBe(1);
  });
});

describe('writeDshSessionLog：原子写 + 目录形态 + 失败不留残骸', () => {
  it('★ 落盘到 <home>/sessions/<projectKey>/<id>/session.v3.jsonl.zstd，回读帧可解', async () => {
    const { frames, stats } = encodeDshSessionLog([userMsg('q'), textMsg('a')], ctx());
    const path = writeDshSessionLog(frames, ctx());
    expect(path).toBe(join(home, 'sessions', dshProjectKey(CWD), SID, 'session.v3.jsonl.zstd'));
    expect(existsSync(path)).toBe(true);
    const bytes = readFileSync(path);
    expect(bytes.byteLength).toBe(stats.extra?.diskBytes);
    const lines = decodeDshFrames(bytes);
    expect(JSON.parse(lines[0]!).type).toBe('session');
    expect(lines.join('')).toContain('"type":"user/message"');
    // 原子写不留临时文件（temp 必须已被 rename 掉）。
    expect(readdirSync(join(home, 'sessions', dshProjectKey(CWD), SID))).toEqual(['session.v3.jsonl.zstd']);
  });

  it('★ 目录已存在即拒绝（绝不覆盖别人的历史）', async () => {
    const { frames } = encodeDshSessionLog([userMsg('q')], ctx());
    const dir = dshSessionDir(home, CWD, SID);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.v3.jsonl.zstd'), 'EXISTING');
    expect(() => writeDshSessionLog(frames, ctx())).toThrow(/already exists/);
    // 既有内容原样保留。
    expect(readFileSync(join(dir, 'session.v3.jsonl.zstd'), 'utf8')).toBe('EXISTING');
  });

  it('★ 写盘失败 → 抛错且**不留半个分片目录**（sessions/ 下的残缺目录会拖垮 session/list）', async () => {
    const orphan = join(home, 'sessions');
    // 让会话目录**无法创建**：把 projectDir 位置先放一个同名**文件**（mkdir 必失败）。
    const key = dshProjectKey(CWD);
    mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, key), 'not a dir');
    expect(() => writeDshSessionLog(Buffer.from('x').toString('base64'), ctx())).toThrow();
    // sessions/ 下除了那个占位文件，不应新增任何目录。
    expect(readdirSync(orphan)).toEqual([key]);
    expect(existsSync(dshSessionDir(home, CWD, SID))).toBe(false);

    // 另一种失败：产物不为空但 id 目录建得出来、rename 前抛（用只读的 target 名不可控），
    // 这里改用「空产物」与「非绝对 cwd」两条编码前失败路径，断言目录**根本没被创建**。
    rmSync(join(orphan, key), { force: true });
    expect(() => writeDshSessionLog('', ctx())).toThrow(/empty dsh session artifact/);
    expect(() => writeDshSessionLog(Buffer.from('x').toString('base64'), ctx({ cwd: 'rel' }))).toThrow(/absolute/);
    // 两条编码前失败路径都不该在 sessions/ 下留下任何东西。
    expect(readdirSync(orphan)).toEqual([]);
  });

  it('★ 空产物不落盘（写一个空会话等于往列表里塞垃圾）', () => {
    expect(() => writeDshSessionLog('', ctx())).toThrow(/empty/);
  });
});

describe('freshDshSessionId / available 闸门', () => {
  it('★ 目录已占用则重生成（绝不覆盖既有会话）', () => {
    const free = 'aaaaaaaa-0000-4000-8000-000000000001';
    const taken = 'bbbbbbbb-0000-4000-8000-000000000002';
    mkdirSync(dshSessionDir(home, CWD, taken), { recursive: true });
    const seq = [taken, free];
    expect(freshDshSessionId(home, CWD, () => seq.shift()!)).toBe(free);
  });

  it('连续撞满重试上限则抛错（由调用方回落文本种子）', () => {
    mkdirSync(dshSessionDir(home, CWD, SID), { recursive: true });
    expect(() => freshDshSessionId(home, CWD, () => SID)).toThrow(/exhausted/);
  });

  it('★ newSessionId 也读 ctx.dshHome（三处必须看同一个 home，否则查重与落盘会分叉）', () => {
    const other = join(tmp, 'other-dsh-home'); // 模拟「环境 DSH_HOME」与注入的 dshHome 分叉
    const prev = process.env.DSH_HOME;
    process.env.DSH_HOME = other;
    try {
      const c: DshCodecContext = { sessionId: 'x', cwd: CWD, model: 'm', now: NOW, dshHome: home };
      // 分叉时**直接拒绝**（不是「挑一边用」）：写下去就是实体/会话分家 → 砖化。
      expect(() => dshNativeCodec.newSessionId!(c as never)).toThrow(/home mismatch/);
      expect(existsSync(other)).toBe(false); // 环境 DSH_HOME 一个字节都没被碰
      expect(existsSync(home)).toBe(false); // 被拒绝的 home 也没被碰
      // 读取侧：把 ctx.dshHome 换成 `path.join` 拒收的值 —— 它真的被消费才会抛
      //（若 newSessionId 绕过 ctx 去读 dshHome()，这里会正常返回一个 id，不会抛）。
      process.env.DSH_HOME = home;
      expect(() => dshNativeCodec.newSessionId!({ ...c, dshHome: {} } as never)).toThrow(/must be of type string/);
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prev;
    }
  });

  it('★ codec 形态：engine/capability/newSessionId 齐备（文件级：有 encode + materialize，无 inject）', () => {
    expect(dshNativeCodec.engine).toBe('dsh');
    // 图片能力为 true（内容寻址附件已探针实证）——note 要写明实体位置与预算依据。
    expect(dshNativeCodec.capability.images).toBe(true);
    expect(dshNativeCodec.capability.note).toContain('attachments');
    expect(dshNativeCodec.capability.toolTurns).toBe(true);
    expect(typeof dshNativeCodec.newSessionId).toBe('function');
    expect(typeof dshNativeCodec.available).toBe('function');
    expect(dshNativeCodec.inject).toBeUndefined();
  });

  it('★ available() 是版本 + 可定位性的闸门（本机未探测 → false，绝不静默）', () => {
    // 闸门依赖「已探测并缓存的版本」：测试进程里没有探测过 → 必须 false
    //（写一份形态不确定的会话文件比回落文本种子危险得多）。
    // 注意：这是**同步纯读**，不 spawn 任何进程。
    expect(dshNativeHandoverAvailable()).toBe(false);
    expect(dshNativeCodec.available!()).toBe(false);
  });

  it('★ 版本闸门语义：≥0.1.3-alpha.1 才放行（与适配器 spawn 前的闸门同一常量）', () => {
    expect(isDshProtocolCompatible('0.1.3-alpha.1')).toBe(true);
    expect(isDshProtocolCompatible('0.1.6-alpha.1')).toBe(true);
    expect(isDshProtocolCompatible('0.1.11-alpha.1')).toBe(true);
    expect(isDshProtocolCompatible('0.2.0')).toBe(true);
    expect(isDshProtocolCompatible('0.1.2-alpha.1')).toBe(false);
    expect(isDshProtocolCompatible('0.1.1-rc.2')).toBe(false); // 本机 PATH 上那份旧全局安装
  });

  it('★ 写侧存储闸门比协议闸门严：0.1.3/0.1.4 协议可用但会写出引擎读不了的 v3', () => {
    // 回归锚点（真机实证的兼容断口）：本程序写 **v3** 会话日志
    //（`DSH_SESSION_FORMAT_VERSION`），而各发布代的 `SESSION_FORMAT_VERSION` 是
    //   ≤0.1.2 → v0 ／ 0.1.3·0.1.4 → v2 ／ 0.1.5·0.1.6 → v3 ／ 0.1.7+ → v4
    //（`git show <tag>:packages/core/session/src/types.ts` 逐 tag 实测）。
    // 引擎读到**更高**版本一律硬拒（SessionFormatUnsupportedError），且该会话在
    // session/list 里整体不可见 —— 故只按协议下限放行 = 写出一个引擎读不了的产物。
    expect(DSH_SESSION_FORMAT_VERSION).toBe(3); // 改这个常量必须同时改存储下限
    // 协议够、存储不够 → 必须拒绝（这正是旧实现漏掉的一格）。
    expect(isDshProtocolCompatible('0.1.3-alpha.1')).toBe(true);
    expect(dshNativeHandoverRefusal('0.1.3-alpha.1')).toMatch(/session-format floor/);
    expect(dshNativeHandoverRefusal('0.1.4-alpha.1')).toMatch(/session-format floor/);
    // 首个 v3 发布代起放行（0.1.5 / 0.1.6 与本程序同为 v3）。
    expect(dshNativeHandoverRefusal('0.1.5-alpha.1')).toBeUndefined();
    expect(dshNativeHandoverRefusal('0.1.6-alpha.2')).toBeUndefined();
    // 0.1.7 起是 v4，但 v3 会被**迁移读出**（非拒绝）→ 仍放行。
    expect(dshNativeHandoverRefusal('0.1.7-rc.1')).toBeUndefined();
    // 协议都不够的：报协议那一条（先判协议，报更根本的原因）。
    expect(dshNativeHandoverRefusal('0.1.2-alpha.5')).toMatch(/protocol floor/);
    // 未探测 = 不可用（写一份形态不确定的会话文件比回落文本种子危险得多）。
    expect(dshNativeHandoverRefusal(undefined)).toMatch(/not probed/);
  });

  it('★ 可定位性：显式 CLI 路径不存在即不可定位（闸门据此拒绝）', () => {
    expect(dshInstalledStatic({ cliPath: join(home, 'no-such-dsh.exe') })).toBe(false);
  });
});

describe('scanDshFrames：结构化切帧（移植 dsh 自己的 scanZstdFrames）', () => {  it('★ 我们自己写的帧按帧结构逐帧扫全（含末尾无撕裂帧）', async () => {
    const { split, packed } = await framesOf([userMsg('q'), textMsg('a'), toolMsg()]);
    const scan = scanDshFrames(packed);
    expect(scan.frames.length).toBe(split.length);
    expect(scan.tornStart).toBeUndefined();
    // 逐帧首四字节都是 magic —— 与 dsh 读侧同一判据。
    for (const f of scan.frames) expect(f.subarray(0, 4).equals(DSH_ZSTD_MAGIC)).toBe(true);
    // 帧边界必须首尾相接、覆盖整个文件（结构化扫法的意义就在这里）。
    expect(scan.frames.reduce((n, f) => n + f.length, 0)).toBe(packed.length);
  });

  it('★ 末尾半截帧 → 记为 tornStart 且不抛（引擎自己会修复「写到一半」）', async () => {
    const { packed } = await framesOf([userMsg('q'), textMsg('a')]);
    const truncated = packed.subarray(0, packed.length - 5); // 切掉最后一帧的尾巴
    const scan = scanDshFrames(truncated);
    expect(scan.tornStart).toBeDefined();
    expect(scan.frames.length).toBeGreaterThan(0);
    // 完整帧照常可解；撕裂帧不在 frames 里（不会被当成完整数据）。
    expect(decodeDshFrame(scan.frames[0]!)).toContain('"type":"session"');
  });

  it('★ 非 zstd 字节流 → 抛可读错（不静默当成 0 帧）', () => {
    expect(() => scanDshFrames(Buffer.from('这不是 zstd'))).toThrow(/invalid frame magic/);
  });
});

// ──── decodeDshFrame 的**承重**判据：必须吃得下「无 contentSize 的流式帧」 ────
//
// 这条判据（以及「第三方 `Simple.decompress` 解不了这类帧、第三方侧必须走
// `Streaming.decompress`」的证伪）随 zstd 后端选择一起**搬到了 `zstdFrames.test.ts`**：
// 它现在属于**后端选择**那一层的知识，而本文件已不再直接依赖第三方 API（经
// `zstdFrames` 取用）。真实的**引擎自产帧 fixture**（出处与 dsh 版本一并标注）与两侧
// 断言的完整版都在那里 —— 只喂我们自己的帧时「把实现换回 Simple 仍然全绿」，故那两条
// 反证必须喂**引擎真帧**，放在能同时控制两个后端的那一层才验证得了。

// ───────── 子代理卡 → dsh 的**降级形态**（minimal preset 无子代理工具） ─────────
//
// 用户硬要求：**目标与结果不计大小、全文过境**（下游 AI 要据此执行），**内部过程不需要**。
// dsh 的 minimal preset **只有一个工具**（持久 shell，真实 `request/header` 实证），
// **没有子代理工具** —— 故这里**绝不编造 `task` 工具名**（写一个引擎里不存在的工具名
// 会让历史看起来来自另一个引擎）。降级形态 = 三件套：
//   ① `【子代理】` 显式注记（搭 user/message 的车）：说清「这是子代理卡 / 本引擎无子代理
//      工具 / 本次派发降级为命令文本，该命令未被真实执行」+ 目标全文；
//   ② 一条**真能表达**「打印任务书」的 shell 命令（here-string / heredoc，与 `edit`
//      分支同一先例）：目标全文原样打印，不落盘（不凭空造一个要写的文件）；
//   ③ 紧随配对的结果回执：结果全文（**只落这一处**，注记只指路、不复制正文）。
// extra 里如实报本引擎独有的降级声明 `subagentCardsAsShellText`。

describe('子代理卡：dsh 侧降级为命令文本（目标 + 结果全文随行、内部过程不带）', () => {
  const GOAL = '把 dsh codec 的帧切分规则复述一遍，逐条给行号依据';
  const RESULT = 'HEAD-结果\n帧切分规则共 5 条……\nTAIL-结果';

  /** 子代理卡：形状取 IR 真实字段（`toolKind:'task'` + `taskPrompt` + `subagent`）。 */
  const subagentMsg = (content: Record<string, unknown>, over: Record<string, unknown> = {}): UnifiedMessage =>
    toolMsg({ toolKind: 'task', title: '查一下 dsh codec', toolCallId: 'toolu_sub_1', content, ...over });

  const shell = dshShellTool();
  /** `【子代理】` 注记的正文（`user/message` 里带该前缀的那些）。 */
  const subagentNotes = (events: any[]): string[] =>
    events
      .filter((e) => e.type === 'user/message' && String(e.data.content?.[0]?.text ?? '').startsWith('【子代理】'))
      .map((e) => e.data.content[0].text as string);
  /** tool/call 里承载的那条命令原文。 */
  const commandOf = (events: any[]): string =>
    JSON.parse(events.find((e) => e.type === 'tool/call').data.arguments).command as string;

  it('★ 目标落位：一条显式注记（说清降级事实）+ 一条打印任务书的 shell 命令', async () => {
    const { events, stats } = await eventsOf([userMsg('q'), subagentMsg({ taskPrompt: GOAL, text: RESULT })]);
    const notes = subagentNotes(events);
    expect(notes).toHaveLength(1);
    // 注记必须把三件事实一次说清（防模型误以为真跑过命令）。
    expect(notes[0]).toContain('【子代理】查一下 dsh codec');
    expect(notes[0]).toContain('本引擎无子代理工具');
    expect(notes[0]).toContain('该命令未被真实执行');
    expect(notes[0]).toContain(GOAL); // 目标全文在注记里

    // 目标也在那条真能表达的 shell 命令里（here-string / heredoc 原样打印，不转义）。
    const call = events.find((e) => e.type === 'tool/call');
    const command = commandOf(events);
    expect(call.data.name).toBe(shell);
    expect(command).toContain(GOAL);
    expect(command.startsWith(shell === 'pwsh' ? "@'" : "cat <<'DSH_SUBAGENT'")).toBe(true);
    expect(call.data.name).not.toBe('task'); // ★ 绝不编造 `task` 工具名
    expect(stats.toolCalls).toBe(1);
  });

  it('★ 结果全文落位在紧随配对的 tool/result，且注记里**不复制**结果正文', async () => {
    const { events } = await eventsOf([userMsg('q'), subagentMsg({ taskPrompt: GOAL, text: RESULT })]);
    const call = events.find((e) => e.type === 'tool/call');
    const result = events.find((e) => e.type === 'tool/result');
    expect(result.data.message.source).toEqual({ kind: 'tool', callId: call.data.callId });
    expect(result.data.message.content[0].toolCallId).toBe(call.data.callId);
    expect(result.data.message.content[0].content).toEqual([{ type: 'text', text: RESULT }]); // 全文零截断
    expect(result.data.message.content[0].isError).toBe(false);

    const [note] = subagentNotes(events);
    expect(note).not.toContain(RESULT); // 结果只落一处（20k+ 的结果复制两遍是纯浪费上下文）
    expect(note).toContain('结果：见紧随其后的命令回执');
  });

  it('★ 结果 >200KB 仍全文过境（头/中/尾哨兵全在，零截断）', async () => {
    const HEAD = 'SENTINEL-HEAD-7b2e';
    const MID = 'SENTINEL-MID-7b2e';
    const TAIL = 'SENTINEL-TAIL-7b2e';
    const big = `${HEAD}\n${'甲'.repeat(120_000)}\n${MID}\n${'乙'.repeat(120_000)}\n${TAIL}`;
    expect(Buffer.byteLength(big, 'utf8')).toBeGreaterThan(200 * 1024);
    const { events } = await eventsOf([userMsg('q'), subagentMsg({ taskPrompt: GOAL, text: big })]);
    const text = events.find((e) => e.type === 'tool/result').data.message.content[0].content[0].text as string;
    expect(text).toBe(big);
    expect(text).toContain(HEAD);
    expect(text).toContain(MID);
    expect(text).toContain(TAIL);
  });

  it('任务书缺失 / 已截断 → 注记与命令里都如实标注（绝不伪造任务书）', async () => {
    const { events: missing } = await eventsOf([
      userMsg('q'),
      subagentMsg({ taskPromptMissing: true, text: RESULT }),
    ]);
    expect(subagentNotes(missing)[0]).toContain('（任务书缺失）');
    expect(commandOf(missing)).toContain('（任务书缺失）');

    const { events: cut } = await eventsOf([
      userMsg('q'),
      subagentMsg({ taskPrompt: GOAL, taskPromptTruncated: true, text: RESULT }),
    ]);
    for (const s of [subagentNotes(cut)[0]!, commandOf(cut)]) {
      expect(s).toContain(GOAL);
      expect(s).toContain('（任务书已截断）');
    }
  });

  it('派发回执（receipt 且无结果正文）→ 回执里如实标注「结果未回传」，不得当成结果', async () => {
    const { events } = await eventsOf([userMsg('q'), subagentMsg({ taskPrompt: GOAL, receipt: true })]);
    const block = events.find((e) => e.type === 'tool/result').data.message.content[0];
    expect(block.content).toEqual([{ type: 'text', text: '（派发回执：结果未回传）' }]);
    expect(block.isError).toBe(false);
    // 目标照旧随行（回执卡也带任务书，见 OpencodeAdapter 同类注释）。
    expect(subagentNotes(events)[0]).toContain(GOAL);
  });

  it('★ 回执**带正文**（receipt + text）→ 结果仍是标注 + 回执原文，不得把回执文案本身当结果（旧实现「正文判在前」在本条上必然假绿）', async () => {
    // 真实生产者在终态**仍带**回执文案，所以只防「回执且无正文」等于没防。
    const receiptText = 'Background task task-7 complete.';
    const { events } = await eventsOf([
      userMsg('q'),
      subagentMsg({ taskPrompt: GOAL, receipt: true, text: receiptText }),
    ]);
    const block = events.find((e) => e.type === 'tool/result').data.message.content[0];
    expect(block.content).toEqual([{ type: 'text', text: `（派发回执：结果未回传）\n\n${receiptText}` }]);
    expect(block.content[0].text).not.toBe(receiptText); // ← 旧实现的返回值
    expect(block.isError).toBe(false);
    // 目标照旧随行（回执卡的注记/命令不受结果口径影响）。
    expect(subagentNotes(events)[0]).toContain(GOAL);
  });

  it('★ 内部过程（progress.transcript / line / tail）一律不写', async () => {
    const { events } = await eventsOf([
      userMsg('q'),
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
    const wire = JSON.stringify(events);
    expect(wire).not.toContain('TRANSCRIPT-SENTINEL');
    expect(wire).not.toContain('PROGRESS-LINE-SENTINEL');
    expect(wire).not.toContain('PROGRESS-TAIL-SENTINEL');
    // 反向锚点：目标与结果**在**（否则上面的 not.toContain 可能是空转）。
    // 注意比对**解码后的正文**而非上面那串 JSON —— JSON 里换行是 `\n` 转义，
    // 拿含换行的正文去 `toContain` 会假红（哨兵串本身无换行，故上面三条不受影响）。
    expect(subagentNotes(events)[0]).toContain(GOAL);
    expect(events.find((e) => e.type === 'tool/result').data.message.content[0].content[0].text).toBe(RESULT);
  });

  it('★ extra 如实披露降级：subagentCardsAsShellText（本引擎独有）+ 三个同名键', async () => {
    const { stats } = await eventsOf([userMsg('q'), subagentMsg({ taskPrompt: GOAL, text: 'r' })]);
    expect(stats.extra).toMatchObject({
      subagentCardsAsShellText: 1,
      subagentCards: 1,
      subagentPromptMissing: 0,
      subagentPromptTruncated: 0,
    });

    // 没有子代理卡 → 那四个键**都不建**（不给每个会话挂恒 0 噪声）。
    const { stats: plain } = await eventsOf([userMsg('q'), toolMsg()]);
    expect(plain.extra!.subagentCardsAsShellText).toBeUndefined();
    expect(plain.extra!.subagentCards).toBeUndefined();
    expect(plain.extra!.subagentPromptMissing).toBeUndefined();
    expect(plain.extra!.subagentPromptTruncated).toBeUndefined();
  });

  it('非子代理卡行为不变（回归锚点）：仍走 dshToolCommand、不产 【子代理】 注记', async () => {
    const { events, stats } = await eventsOf([userMsg('q'), toolMsg()]);
    expect(subagentNotes(events)).toHaveLength(0);
    const call = events.find((e) => e.type === 'tool/call');
    expect(call.data.name).toBe(shell);
    expect(commandOf(events)).toBe(shell === 'pwsh' ? 'Get-Content -Raw "src/a.ts"' : 'cat "src/a.ts"');
    // 普通卡的结果正文照旧（不经过子代理口径：无回执标注、无未完成标记）。
    expect(events.find((e) => e.type === 'tool/result').data.message.content[0].content).toEqual([
      { type: 'text', text: 'TOOL-OUTPUT-Secret-42' },
    ]);
    expect(stats.toolCalls).toBe(1);
  });

  it('capability.note 声明降级形态（全文随行 + 内部过程不带 + 降级为命令文本）', () => {
    const note = dshNativeCodec.capability.note;
    expect(note).toContain('子代理目标+结果全文随行、内部过程不带');
    expect(note).toContain('降级为命令文本');
    expect(note).toContain('subagentCardsAsShellText');
  });
});
