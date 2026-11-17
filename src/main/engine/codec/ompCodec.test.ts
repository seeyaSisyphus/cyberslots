/**
 * ompCodec 回归锚点 —— IR → omp transcript v3（JSONL）的行形状、工具配对、id/slug
 * 规则与落盘。
 *
 * 全部纯函数测试：**不碰真实 `~/.omp`**（`materializeOmpTranscript` 的 agentDir 由
 * 每个用例指到临时目录；用例结束即删），不启动 Electron、不 spawn CLI。
 * 格式断言对齐探针 `.dev/probe-omp-synth.mjs`（omp 18.1.18，五臂全 PASS）与本机真实
 * store 的只读采样（110 个 slug / 4000+ toolCall 块）。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import { ompSessionStorage } from '../ompShared/ompHome';
import {
  OMP_MAX_IMAGES,
  OMP_TOOL_NAMES,
  encodeOmpTranscript,
  materializeOmpTranscript,
  ompNativeCodec,
  ompSessionFileName,
  ompSessionSlug,
  ompToolCall,
  uuidv7At,
  uuidv7Timestamp,
  type OmpCodecContext,
} from './ompCodec';

const NOW = 1_700_000_000_000; // 2023-11-14T22:13:20Z
/** 固定的 v7 id（前 48bit = NOW，与文件名时间戳同源 —— 见 uuidv7At）。 */
const SID = uuidv7At(NOW);
const CWD = 'D:\\ai-agent\\cyberslots';

const dirs: string[] = [];
let tmp = '';
let agentDir = '';
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'omp-codec-'));
  dirs.push(tmp);
  agentDir = join(tmp, 'agent');
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ctx = (over: Partial<OmpCodecContext> = {}): OmpCodecContext =>
  ({ sessionId: SID, cwd: CWD, model: 'openrouter/google/gemini-2.5-flash-lite', now: NOW, agentDir, ...over });

/** JSONL → 行对象（顺带断言每一行都是合法 JSON —— 裸换行会当场露馅）。 */
function parseLines(jsonl: string): any[] {
  expect(jsonl.endsWith('\n')).toBe(true);
  return jsonl
    .slice(0, -1)
    .split('\n')
    .map((l) => JSON.parse(l) as unknown);
}

const userMsg = (
  text: string,
  over: Partial<Extract<UnifiedMessage, { kind: 'user' }>> = {},
): Extract<UnifiedMessage, { kind: 'user' }> =>
  ({ kind: 'user', id: `u-${text.slice(0, 6)}`, turnId: 1, text, createdAt: 1, ...over });
const textMsg = (text: string): Extract<UnifiedMessage, { kind: 'text' }> =>
  ({ kind: 'text', id: `a-${text.slice(0, 6)}`, turnId: 1, text, streaming: false, createdAt: 1 });
const toolMsg = (
  over: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>> = {},
): Extract<UnifiedMessage, { kind: 'tool_call' }> => ({
  kind: 'tool_call',
  id: 't1',
  turnId: 1,
  toolCallId: 'toolu_1',
  title: '读文件',
  toolKind: 'read',
  status: 'completed',
  createdAt: 1,
  ...over,
});

const msgLines = (lines: any[]): any[] => lines.filter((l) => l.type === 'message');

describe('ompSessionSlug：cwd → 会话子目录名（三分支，与真实 store 逐条对齐）', () => {
  const HOME = 'C:\\Users\\me';
  const TEMP = 'C:\\Users\\me\\AppData\\Local\\Temp';

  it('★ 工作区在 home 之外 → `--<绝对路径编码>--`（点与空格原样保留）', () => {
    // 真实 store 实证：D:\ai-agent\cyberslots → --D--ai-agent-cyberslots--
    expect(ompSessionSlug('D:\\ai-agent\\cyberslots', HOME, TEMP)).toBe('--D--ai-agent-cyberslots--');
    // 盘符冒号与反斜杠各换成一个 `-`，首尾各包一层 `--`：
    // `D:\a\b` → `D--a-b` → `--D--a-b--`（**注意不是** `--D--a--b--`：源码是
    // `replace(/[/\\:]/g,'-')`，单个分隔符只出一个 `-`；真实 store 110/110 吻合）
    expect(ompSessionSlug('D:\\a\\b', HOME, TEMP)).toBe('--D--a-b--');
    // ★ 点**不**替换（claude 的规则会把 `\.` 压成 `--`，那会 resume 不到）
    expect(ompSessionSlug('D:\\ai-agent\\cyberslots\\.dev\\omp-async-probe', HOME, TEMP)).toBe(
      '--D--ai-agent-cyberslots-.dev-omp-async-probe--',
    );
    expect(ompSessionSlug('D:\\ai-agent\\computer use demo', HOME, TEMP)).toBe('--D--ai-agent-computer use demo--');
  });

  it('cwd 在 home 下 → 相对 home 编码（单前缀 `-`，无尾 `--`）', () => {
    expect(ompSessionSlug('C:\\Users\\me\\.claude', HOME, TEMP)).toBe('-.claude');
    expect(ompSessionSlug('C:\\Users\\me\\AppData\\Roaming\\CyberSlots\\scratch\\2a6a', HOME, TEMP)).toBe(
      '-AppData-Roaming-CyberSlots-scratch-2a6a',
    );
    // ★ home 本身（相对路径为空）→ 只剩前缀
    expect(ompSessionSlug(HOME, HOME, TEMP)).toBe('-');
  });

  it('home 的**同前缀兄弟目录**不算在 home 下（按路径边界判，不是 startsWith）', () => {
    expect(ompSessionSlug('C:\\Users\\me2\\x', HOME, TEMP)).toBe('--C--Users-me2-x--');
  });

  it('临时目录下（且不在 home 下）→ `-tmp` 前缀', () => {
    expect(ompSessionSlug('D:\\tmp\\proj', 'C:\\Users\\me', 'D:\\tmp')).toBe('-tmp-proj');
    expect(ompSessionSlug('D:\\tmp', 'C:\\Users\\me', 'D:\\tmp')).toBe('-tmp');
  });

  it('★ 路径 realpath 归一：symlink 等价路径 → **同一个 slug**（引擎也 realpath）', () => {
    // 引擎对 home 与 cwd 都 realpath：同一目录的两种写法在它眼里是一个目录。我们
    // 不归一 → 算出的 slug 不同 → 合成的会话文件落在引擎不会去看的目录 → resume
    // 找不到 → 静默开新会话（历史凭空丢）。旧实现这里必然给出两个不同的 slug。
    const root = mkdtempSync(join(tmpdir(), 'omp-slug-link-'));
    dirs.push(root);
    const real = join(root, 'real-proj');
    mkdirSync(real);
    const link = join(root, 'link-proj');
    // Windows 用 junction（普通用户可建，无需管理员/开发者模式）；POSIX 忽略该参数
    symlinkSync(real, link, 'junction');
    const viaReal = ompSessionSlug(real, homedir(), tmpdir());
    const viaLink = ompSessionSlug(link, homedir(), tmpdir());
    // 归一后两者必须落同一个 slug（Windows 上临时目录在 home 之下 → 走 home 分支；
    // 断言只要求「不是绝对路径分支」，免得把 home/tmp 分支的判定也写死进这里）
    expect(viaLink).toBe(viaReal);
    expect(viaReal.startsWith('--')).toBe(false);
    // 旧实现（不 realpath）的两个 slug 必然不同：一个带 `link-proj`、一个带 `real-proj`
    expect(real).not.toBe(link);
  });

  it('realpath 失败（路径不存在）→ 三个入参整体回落原值（全有或全无，不混用）', () => {
    // 单测里的合成路径本就不存在 —— 归一必须整体失败回落，否则会出现「根已解析、
    // 目标未解析」的假相对路径（`..\\..`），比不归一更糟。
    expect(ompSessionSlug('C:\\Users\\me\\.claude', 'C:\\Users\\me', 'D:\\tmp')).toBe('-.claude');
    expect(ompSessionSlug('D:\\nope\\proj', 'C:\\Users\\me', 'C:\\Users\\me\\Temp')).toBe('--D--nope-proj--');
  });
});

describe('id 原语：UUIDv7 前 48bit = 毫秒时间戳', () => {
  it('★ uuidv7At(ms) 的时间戳可被反解，且版本/variant 位正确', () => {
    const id = uuidv7At(NOW);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(uuidv7Timestamp(id)).toBe(NOW);
    // 两次生成同毫秒：时间戳相同、正文随机（不撞）
    expect(uuidv7Timestamp(uuidv7At(NOW))).toBe(NOW);
    expect(uuidv7At(NOW)).not.toBe(id);
  });

  it('非法/非 v7 形状反解为 undefined（自校验不留假阳性）', () => {
    expect(uuidv7Timestamp('not-a-uuid')).toBeUndefined();
    expect(uuidv7Timestamp('123e4567-e89b-42d3-a456-426614174000')).toBeUndefined(); // v4
  });

  it('★ 文件名时间戳与 id 的前 48bit 同源（探针实证的合成范式）', () => {
    const { artifact } = encodeOmpTranscript([userMsg('hi')], ctx());
    const path = materializeOmpTranscript(artifact, ctx());
    // 分隔符由宿主的 path.join 决定（Windows `\` / POSIX `/`）—— 只取末段，不假定形态。
    const base = path.slice(Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')) + 1);
    expect(base).toBe(`${ompSessionFileName(SID, NOW)}`);
    const idInName = base.slice(base.lastIndexOf('_') + 1, -'.jsonl'.length);
    expect(idInName).toBe(SID);
    expect(uuidv7Timestamp(idInName)).toBe(NOW);
  });
});

describe('encodeOmpTranscript：行形状（JSONL 合法性 / 表头 / 追加式链）', () => {
  it('★ 最小 3 行：session 头 + user + assistant（表头必须首行）', () => {
    const { artifact, stats } = encodeOmpTranscript([userMsg('帮我 pull 一下'), textMsg('好的')], ctx());
    const lines = parseLines(artifact);
    expect(lines).toHaveLength(3);
    // 表头：加载器以**首条 entry** 判 invalidHeader → 首行必须是 session
    expect(lines[0]).toMatchObject({ type: 'session', version: 3, id: SID, cwd: CWD });
    expect(lines[0].timestamp).toBe(new Date(NOW).toISOString());
    // 首条消息 parentId: null（链头），其后逐条串联（追加式链，非数组）
    expect(lines[1]).toMatchObject({ type: 'message', parentId: null });
    expect(lines[2]).toMatchObject({ type: 'message', parentId: lines[1].id });
    for (const l of lines.slice(1)) expect(l.id).toMatch(/^[0-9a-f]{8}$/);
    // user 行：content 块 + attribution + 毫秒时间戳
    expect(lines[1].message).toMatchObject({ role: 'user', attribution: 'user' });
    expect(lines[1].message.content).toEqual([{ type: 'text', text: '帮我 pull 一下' }]);
    expect(typeof lines[1].message.timestamp).toBe('number');
    // assistant 行：api/provider/model/usage/stopReason 齐（真实样本字段集）
    expect(lines[2].message).toMatchObject({
      role: 'assistant',
      api: 'openai-completions',
      provider: 'openrouter',
      model: 'google/gemini-2.5-flash-lite',
      stopReason: 'stop',
    });
    expect(lines[2].message.usage).toMatchObject({ input: 0, output: 0, totalTokens: 0 });
    expect(lines[2].message.content).toEqual([{ type: 'text', text: '好的' }]);
    // 时间戳单调（行的顺序是唯一语义，时间戳只需递增）
    const stamps = msgLines(lines).map((l) => Date.parse(l.timestamp));
    expect(stamps).toEqual([...stamps].sort((a, b) => a - b));
    // 披露：两轮里只 1 条用户回合（与 historySeed 的 turns 同口径）
    expect(stats.turns).toBe(1);
    expect(stats.skipped).toEqual({ thinking: 0, turnEnd: 0, system: 0 });
  });

  it('无消息可写 → 空产物（防御分支：调用方前置条件本就是 history 非空）', () => {
    // 只有表头 / 只有空文本 → 不产出产物（宁可什么都不写，也不在引擎会话目录里留
    // 一个空文件：空文件加载器判 invalidHeader，resume 必败）。
    expect(encodeOmpTranscript([], ctx()).artifact).toBe('');
    expect(encodeOmpTranscript([userMsg('   '), textMsg('')], ctx()).artifact).toBe('');
  });

  it('不写 title / model_change / thinking_level_change（避免 pad 不变量坑）', () => {
    const { artifact } = encodeOmpTranscript([userMsg('hi'), textMsg('yo')], ctx());
    const types = parseLines(artifact).map((l) => l.type);
    expect(types).toEqual(['session', 'message', 'message']);
  });

  it('模型：空串写占位 unknown（不编造 provider）；无 "provider/" 前缀时两处同写该值', () => {
    const empty = parseLines(encodeOmpTranscript([textMsg('x')], ctx({ model: '' })).artifact);
    expect(empty[1].message).toMatchObject({ provider: 'unknown', model: 'unknown' });
    const bare = parseLines(encodeOmpTranscript([textMsg('x')], ctx({ model: 'gpt-5' })).artifact);
    expect(bare[1].message).toMatchObject({ provider: 'gpt-5', model: 'gpt-5' });
  });
});

describe('encodeOmpTranscript：工具回合配对与工具名映射', () => {
  it('★ toolCall ↔ toolResult 成对（id 相等），输出全文不截断', () => {
    const LONG = `HEAD${'x'.repeat(30_000)}TAIL`;
    const { artifact, stats } = encodeOmpTranscript(
      [
        userMsg('读一下文件'),
        toolMsg({ title: 'D:/repo/a.ts', locations: ['D:/repo/a.ts'], content: { text: LONG } }),
        textMsg('文件里是 hello'),
      ],
      ctx(),
    );
    const lines = msgLines(parseLines(artifact));
    expect(lines).toHaveLength(4);
    const call = lines[1].message;
    const out = lines[2].message;
    expect(call.role).toBe('assistant');
    expect(call.stopReason).toBe('toolUse');
    expect(call.content[0]).toMatchObject({ type: 'toolCall', name: 'read', arguments: { path: 'D:/repo/a.ts' } });
    expect(call.content[0].id).toMatch(/^call_\d+$/); // 实测形状 call_<数字>
    // 配对键：toolResult.toolCallId === toolCall.id，且 toolName 一致
    expect(out).toMatchObject({ role: 'toolResult', toolName: 'read', isError: false });
    expect(out.toolCallId).toBe(call.content[0].id);
    // 全文不截断（本档相对文本种子的核心增益）
    expect(out.content).toEqual([{ type: 'text', text: LONG }]);
    expect(stats.toolCalls).toBe(1);
    expect(lines[3].message).toMatchObject({ role: 'assistant', stopReason: 'stop' });
  });

  it('工具名映射按 IR toolKind（依据：omp 内置名清单 + 真实 store 入参普查）', () => {
    expect(ompToolCall(toolMsg({ toolKind: 'read' }), CWD)).toEqual({ name: 'read', args: { path: '读文件' } });
    expect(ompToolCall(toolMsg({ toolKind: 'execute', title: '跑命令', content: { command: 'ls' } }), CWD)).toEqual({
      name: 'bash',
      args: { command: 'ls', cwd: CWD },
    });
    expect(ompToolCall(toolMsg({ toolKind: 'search', title: 'needle' }), CWD)).toEqual({
      name: 'grep',
      args: { pattern: 'needle' },
    });
    // edit 的入参是自由文本补丁位（input），有 patch 用 patch
    expect(ompToolCall(toolMsg({ toolKind: 'edit', content: { patch: '--- a\n+++ b' } }), CWD)).toEqual({
      name: 'edit',
      args: { input: '--- a\n+++ b' },
    });
    // omp **没有** fetch 这个内置工具 → 走 bash（不写清单外的工具名）
    expect(ompToolCall(toolMsg({ toolKind: 'fetch', locations: ['https://x/y'] }), CWD)).toMatchObject({
      name: 'bash',
    });
    // think 整条跳过
    expect(ompToolCall(toolMsg({ toolKind: 'think' }), CWD)).toBeUndefined();
    // 映射出的名字必须在实测清单里
    for (const k of ['read', 'edit', 'search', 'execute', 'fetch'] as const) {
      const t = ompToolCall(toolMsg({ toolKind: k }), CWD);
      if (t) expect<readonly string[]>(OMP_TOOL_NAMES).toContain(t.name);
    }
  });

  it('未完成工具：加中文标记且 isError 跟随 status', () => {
    const running = parseLines(
      encodeOmpTranscript([toolMsg({ status: 'in_progress', content: { text: '半截输出' } })], ctx()).artifact,
    );
    expect(running[2].message.content[0].text).toBe('（未完成/被中断）\n\n半截输出');
    const failed = parseLines(
      encodeOmpTranscript([toolMsg({ status: 'failed', content: { text: 'boom' } })], ctx()).artifact,
    );
    expect(failed[2].message.isError).toBe(true);
  });
});

describe('encodeOmpTranscript：图片（blob 实体 + 三键块）', () => {
  // 样本取自 fixtures/（真字节；dims 由 Pillow 独立解出）——PNG 是探针自造、omp 真机
  // 读出过暗号的那张，其余来自真实 store 抽取。见 imagePayload.test.ts 文件头出处表。
  const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
  const PNG = join(FIXTURES, 'probe-selftest.png'); // 462x154
  const PNG_BYTES = readFileSync(PNG);
  const PNG_SHA = createHash('sha256').update(PNG_BYTES).digest('hex');
  const blobPath = (hex: string): string => join(agentDir, 'blobs', hex);

  it('★ 真 PNG → blob 实体 + 三键图片块（键集/mime/ref 形状/sha256 与实体逐字节一致）', () => {
    const { artifact, stats } = encodeOmpTranscript([userMsg('看图', { attachments: [PNG] })], ctx());
    const content = parseLines(artifact)[1].message.content;
    expect(content).toHaveLength(2);
    expect(content[0]).toMatchObject({ type: 'text', text: '看图' });
    // 块**恒三键**（真实样本的键集，无 width/height/detail/path —— 多写即偏离实测形状）
    expect(Object.keys(content[1]).sort()).toEqual(['data', 'mimeType', 'type']);
    expect(content[1]).toMatchObject({ type: 'image', data: `blob:sha256:${PNG_SHA}`, mimeType: 'image/png' });
    // 实体落在 agentDir 覆盖档的 blobs/ 下，字节与源文件**逐字节相同**（sha256 作用在原始字节上）
    expect(readFileSync(blobPath(PNG_SHA)).equals(PNG_BYTES)).toBe(true);
    // 内联成功 → 不再留路径文本（路径只在「没能内联」时才随行）
    expect(JSON.stringify(content)).not.toContain('附件:');
    expect(stats.images).toBe(1);
    expect(stats.imagesSkipped).toBe(0);
    expect(stats.extra!.imageBudget).toBe(5); // 依据：未知 provider 预算（见 OMP_MAX_IMAGES）
  });

  it('★ mimeType 用**真实类型**：JPEG 改名成 .png 也写 image/jpeg（错类型 = 图静默不送达）', () => {
    const disguised = join(tmp, 'disguised.png');
    writeFileSync(disguised, readFileSync(join(FIXTURES, 'omp-store-sample.jpg')));
    const { artifact, stats } = encodeOmpTranscript([userMsg('看', { attachments: [disguised] })], ctx());
    const block = parseLines(artifact)[1].message.content[1];
    expect(block.mimeType).toBe('image/jpeg');
    expect(stats.images).toBe(1);
  });

  it('★ 张数上限 = 5（未知 provider 预算）：6 张 → 只写 5，第 6 张计 imagesSkipped', () => {
    expect(OMP_MAX_IMAGES).toBe(5);
    // 6 张**各不相同**的图（靠临时文件内容区分；真字节用同一张 PNG 的多种改法）
    const paths = Array.from({ length: 6 }, (_, i) => {
      const p = join(tmp, `img-${i}.png`);
      // 在 IDAT 尾部追加一个不同的 tEXt 块：仍是合法 PNG（解析只看 IHDR），字节不同 → 不同 sha
      writeFileSync(p, Buffer.concat([PNG_BYTES.subarray(0, PNG_BYTES.length - 12), Buffer.from(`tEXt${'x'.repeat(i + 1)}`, 'latin1'), PNG_BYTES.subarray(PNG_BYTES.length - 12)]));
      return p;
    });
    const { artifact, stats } = encodeOmpTranscript([userMsg('看这六张', { attachments: paths })], ctx());
    const content = parseLines(artifact)[1].message.content;
    expect(content.filter((b: any) => b.type === 'image')).toHaveLength(5);
    expect(stats.images).toBe(5);
    expect(stats.imagesSkipped).toBe(1);
    // 超出的那张**不静默蒸发**：路径文本随行（信息不丢）
    expect(content[0].text).toContain(paths[5]!);
    // 调用方给的 maxImages 只能**更小**（provider 硬预算不许被放大）
    const capped = encodeOmpTranscript([userMsg('看', { attachments: paths })], ctx({ maxImages: 8 }));
    expect(capped.stats.images).toBe(5);
    const smaller = encodeOmpTranscript([userMsg('看', { attachments: paths })], ctx({ maxImages: 2 }));
    expect(smaller.stats.images).toBe(2);
    expect(smaller.stats.imagesSkipped).toBe(4);
  });

  it('同 hash 的图 → 同一个实体、两个块（内容寻址去重，重复写不破坏既有实体）', () => {
    const copy = join(tmp, 'same.png');
    writeFileSync(copy, PNG_BYTES);
    const { artifact, stats } = encodeOmpTranscript([userMsg('两张一样的', { attachments: [PNG, copy] })], ctx());
    const blocks = parseLines(artifact)[1].message.content.filter((b: any) => b.type === 'image');
    expect(blocks).toHaveLength(2);
    expect(blocks[0].data).toBe(blocks[1].data);
    expect(stats.images).toBe(2);
    expect(readdirSync(join(agentDir, 'blobs'))).toEqual([PNG_SHA]); // 只有一个实体，且没留 .tmp
  });

  it('没能内联的图如实计数（坏字节 / 缺文件），非图片附件不计「跳过」', () => {
    const broken = join(tmp, 'broken.png');
    writeFileSync(broken, 'not a png');
    const missing = join(tmp, 'gone.png');
    const doc = join(tmp, 'spec.pdf');
    writeFileSync(doc, 'x');
    const { artifact, stats } = encodeOmpTranscript(
      [userMsg('看图', { attachments: [broken, missing, doc] })],
      ctx(),
    );
    const text = parseLines(artifact)[1].message.content[0].text;
    expect(text).toContain(`附件: ${broken}, ${missing}, ${doc}`); // 信息不丢（路径随行）
    expect(stats.images).toBe(0);
    // 坏字节与读盘失败都是「该内联却没内联」；pdf 本来就不该内联 → 不计
    expect(stats.imagesSkipped).toBe(2);
  });

  it('只有图、没有文本的提问照样产出（图就是全部内容）', () => {
    const { artifact, stats } = encodeOmpTranscript([userMsg('', { attachments: [PNG] })], ctx());
    const content = parseLines(artifact)[1].message.content;
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe('image');
    expect(stats.turns).toBe(1);
  });
});

describe('encodeOmpTranscript：能力边界（chrome 跳过与计数）', () => {

  it('thinking / turn_end / system 跳过并计数；计划只留最后一版；权限/提问/错误进注记行', () => {
    const plan1: UnifiedMessage = { kind: 'plan', id: 'p1', turnId: 1, entries: [{ status: 'pending', content: '旧计划' }], createdAt: 1 };
    const plan2: UnifiedMessage = { kind: 'plan', id: 'p2', turnId: 1, entries: [{ status: 'completed', content: '新计划' }], createdAt: 2 };
    const { artifact, stats } = encodeOmpTranscript(
      [
        { kind: 'thinking', id: 'th1', turnId: 1, text: '内部推理', streaming: false, createdAt: 1 },
        plan1,
        plan2,
        { kind: 'permission', id: 'pm1', turnId: 1, requestId: 'req-1', title: '写文件', options: [{ optionId: 'a', name: '允许', kind: 'allow_once' }], answeredOptionId: 'a', createdAt: 1 },
        { kind: 'ask_user', id: 'q1', turnId: 1, requestId: 'req-q1', question: '选哪个？', options: [], answeredNote: '选 A', createdAt: 1 },
        { kind: 'error', id: 'e1', turnId: 1, message: '炸了', createdAt: 1 },
        { kind: 'turn_end', id: 'te1', turnId: 1, stopReason: 'end_turn', createdAt: 1 },
        { kind: 'system', id: 's1', turnId: 1, text: '公告', createdAt: 1 },
      ],
      ctx(),
    );
    expect(stats.skipped).toEqual({ thinking: 1, turnEnd: 1, system: 1 });
    const texts = msgLines(parseLines(artifact)).map((l) => l.message.content[0].text);
    expect(texts).toHaveLength(4); // 计划（末版）+ 权限 + 提问 + 错误
    expect(texts[0]).toContain('新计划');
    expect(texts.some((t: string) => t.includes('旧计划'))).toBe(false);
    expect(texts[1]).toContain('【权限】写文件 → 允许');
    expect(texts[2]).toContain('【AI 提问】选哪个？ → 用户回答: 选 A');
    expect(texts[3]).toContain('【错误】炸了');
    // 机器注记**不伪装成用户发言**：真实格式里这是合成 user 消息（attribution=agent）
    const notes = msgLines(parseLines(artifact));
    expect(notes.every((l) => l.message.attribution === 'agent' && l.message.synthetic === true)).toBe(true);
  });

  it('extra 如实披露布局与「不写 title」', () => {
    // 显式给了 agentDir ⇒ 报「覆盖档」（不是进程环境的布局）
    expect(encodeOmpTranscript([userMsg('hi')], ctx()).stats.extra).toMatchObject({
      layout: 'agentDirOverride',
      titleLine: 'omitted',
    });
    const noOverride = encodeOmpTranscript([userMsg('hi')], ctx({ agentDir: undefined }));
    expect(['default', 'agentDirOverride', 'profile']).toContain(noOverride.stats.extra!.layout);
  });
});

describe('materializeOmpTranscript：落盘（临时 agentdir，绝不碰真实 ~/.omp）', () => {
  it('★ 写到注入的 agentDir，路径形状 <agentDir>/sessions/<slug>/<stamp>_<id>.jsonl', () => {
    const { artifact } = encodeOmpTranscript([userMsg('hi'), textMsg('yo')], ctx());
    const path = materializeOmpTranscript(artifact, ctx());
    // 目录由 codec 建出来（引擎按 slug 子目录找会话），内容逐字节等于 artifact
    expect(path).toBe(join(agentDir, 'sessions', '--D--ai-agent-cyberslots--', ompSessionFileName(SID, NOW)));
    expect(readFileSync(path, 'utf8')).toBe(artifact);
  });

  it('非法 id（含路径分隔符）直接抛错，不写盘', () => {
    expect(() => materializeOmpTranscript('x', ctx({ sessionId: '../../evil' }))).toThrow(/invalid omp session id/);
  });

  it('★ 空产物不落盘（0 字节 .jsonl 缺表头 → 引擎 invalidHeader → 静默降级新会话）', () => {
    // 历史里没有可编码内容时 encode 返回 artifact:''（见上行范式用例）；旧实现照样
    // writeFileSync+rename，落出一个 0 字节会话文件 —— 引擎读它必判 invalidHeader，
    // 静默开新会话（历史凭空丢）。
    expect(encodeOmpTranscript([{ kind: 'thinking', id: 'k', turnId: 1, text: '想', streaming: false, createdAt: 1 }], ctx()).artifact).toBe('');
    expect(() => materializeOmpTranscript('', ctx())).toThrow(/empty omp transcript/i);
    // 拒绝发生在任何写盘之前：sessions 根都没建出来
    expect(existsSync(join(agentDir, 'sessions'))).toBe(false);
  });
});

describe('ompNativeCodec：接口契约', () => {
  it('文件级：有 encode + materialize，无 inject；engine 与能力声明自洽', () => {
    expect(ompNativeCodec.engine).toBe('omp');
    expect(typeof ompNativeCodec.encode).toBe('function');
    expect(typeof ompNativeCodec.materialize).toBe('function');
    expect(ompNativeCodec.inject).toBeUndefined();
    expect(ompNativeCodec.capability.toolTurns).toBe(true);
    expect(ompNativeCodec.capability.note.length).toBeGreaterThan(0);
    // 图片能力为 true（探针六臂 PASS）——note 要写明实体位置与张数预算的来源依据，
    // 否则用户看到「只带了 5 张」在日志里查无实据。
    expect(ompNativeCodec.capability.images).toBe(true);
    expect(ompNativeCodec.capability.note).toContain('blobs');
  });

  it('newSessionId 产出的 id 前 48bit = ctx.now（文件名时间戳同源）', () => {
    const id = ompNativeCodec.newSessionId!(ctx());
    expect(uuidv7Timestamp(id)).toBe(NOW);
  });

  it('available() 是布尔闸门（布局未实证时收口为 false，见 ompHome）', () => {
    expect(typeof ompNativeCodec.available!()).toBe('boolean');
  });
});

/** agent 目录推导（ompHome）：默认档 / 覆盖档 / profile 档 / XDG 闸门。 */
describe('ompSessionStorage：布局分支与可用性闸门', () => {
  it('默认档 = <home>/.omp/agent；PI_CODING_AGENT_DIR 覆盖（相对值按 resolve 解析）', () => {
    const base = ompSessionStorage({});
    expect(base.agentDir).toBe(join(homedir(), '.omp', 'agent'));
    expect(base.sessionsRoot).toBe(join(base.agentDir, 'sessions'));
    expect(base.verified).toBe(true);
    const over = ompSessionStorage({ PI_CODING_AGENT_DIR: agentDir });
    expect(over.agentDir).toBe(agentDir);
    expect(over.layout).toBe('agentDirOverride');
    expect(over.verified).toBe(true);
  });

  it('有 profile 时走 profiles/<name>/agent，且**忽略** PI_CODING_AGENT_DIR（与 omp 源码同款）', () => {
    const s = ompSessionStorage({ OMP_PROFILE: 'work', PI_CODING_AGENT_DIR: agentDir });
    expect(s.agentDir).toBe(join(homedir(), '.omp', 'profiles', 'work', 'agent'));
    expect(s.layout).toBe('profile');
    // 'default' / 空串 = 默认档（无 profile）
    expect(ompSessionStorage({ OMP_PROFILE: 'default', PI_CODING_AGENT_DIR: agentDir }).layout).toBe('agentDirOverride');
  });

  it('★ profile 档**一律 verified:false**（未真机实证 + profile×XDG 规则不完整）→ codec 闸门也关', () => {
    // 旧实现这里返回 verified:true ⇒ 我们会往「按推导算出的」位置写会话文件；而
    // linux/darwin 上「命名 profile + 已存在的 $XDG_DATA_HOME/omp/profiles/<name>」
    // 会让真实 sessions 根落在别处 → 引擎读不到 → 静默失忆。宁少不丢：收口回落种子。
    const s = ompSessionStorage({ OMP_PROFILE: 'work', PI_CODING_AGENT_DIR: agentDir });
    expect(s.layout).toBe('profile');
    expect(s.verified).toBe(false);
    expect(s.reason).toContain('OMP_PROFILE');
    // 路径推导保留（是事实陈述，只是不作为「可写」的依据）
    expect(s.sessionsRoot).toBe(join(s.agentDir, 'sessions'));

    // codec 的可用性闸门与之一致（消费点行为不变：false → 调用方回落文本种子）
    const prev = process.env.OMP_PROFILE;
    process.env.OMP_PROFILE = 'work';
    try {
      expect(ompNativeCodec.available!()).toBe(false);
      expect(ompSessionStorage().verified).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.OMP_PROFILE;
      else process.env.OMP_PROFILE = prev;
    }
  });

  it('非法 profile 名 → verified:false（omp CLI 自己也会拒绝启动，不猜路径）', () => {
    const s = ompSessionStorage({ OMP_PROFILE: '../evil' });
    expect(s.verified).toBe(false);
    expect(s.reason).toContain('invalid');
  });
});

// ───────── 子代理卡 → omp 自家 `task` 工具（目标 + 结果**全文**随行、内部过程不带） ─────────
//
// 用户硬要求：**目标与结果不计大小、全文过境**（下游 AI 要据此执行），**内部过程不需要**。
// 判据与三处标注（缺失 / 截断 / 回执）来自共享件 `codec/subagentCard`（五个引擎同一份，
// 见该文件头）；本档钉死 omp 侧的**落位形态**：子代理卡写成自家 `task` 工具的 toolCall +
// 紧随其后的配对 toolResult，**不伪造**别家引擎的子代理工具名。
//
// 形态依据（详见 `ompSubagentTaskCall` 的注释，此处只留结论）：omp 18.1.18 源码
// `src/task/types.ts` 的 `taskSchema`（单发 = `{name?, agent?, task}`）；真实 store 只
// 采样到 batch 形态（`{context, tasks:[…]}`，字段名一致）→ 取单发形态：IR 里没有「同一次
// fanout」这个事实，编一个 `context` 就是伪造。

describe('encodeOmpTranscript：子代理卡（task 工具；目标 + 结果全文随行、内部过程不带）', () => {
  const GOAL = '把 codec 目录下每个文件的职责写成一段话，逐条给行号依据';
  const RESULT = 'HEAD-结果\ncodec 目录共 20 个文件……\nTAIL-结果';

  /** 子代理卡：形状取 IR 真实字段（`toolKind:'task'` + `taskPrompt` + `subagent`）。 */
  const subagentMsg = (content: Record<string, unknown>, over: Record<string, unknown> = {}): UnifiedMessage =>
    toolMsg({ toolKind: 'task', title: '查一下 codec 目录', toolCallId: 'toolu_sub_1', content, ...over });

  /** 编码 → 取「toolCall 的 content[0]」与「紧随其后的 toolResult 消息」。 */
  const callAndResult = (messages: UnifiedMessage[]): { call: any; out: any; artifact: string; stats: any } => {
    const { artifact, stats } = encodeOmpTranscript(messages, ctx());
    const lines = msgLines(parseLines(artifact));
    return { call: lines[0].message.content[0], out: lines[1].message, artifact, stats };
  };

  it('★ 目标 + 结果全文落位：toolCall(name=task) + 紧随配对 toolResult（零截断）', () => {
    const { call, out } = callAndResult([
      subagentMsg({ taskPrompt: GOAL, text: RESULT, subagent: { agentType: 'Explore' } }),
    ]);
    // 工具名是 omp 自家真实存在的 `task`（真实 store 的 toolCall 名普查里有它），
    // 不是别家引擎的名字。
    expect(call).toMatchObject({ type: 'toolCall', name: 'task' });
    // 目标（任务书）落在入参的 `task` 槽；`name` 是名字槽、`agent` 是角色槽（18.1.18 taskSchema）。
    expect(call.arguments).toEqual({ name: '查一下 codec 目录', agent: 'Explore', task: GOAL });
    // 结果全文：一字不截（与普通工具卡共用「紧随配对」范式）。
    expect(out).toMatchObject({ role: 'toolResult', toolName: 'task', isError: false });
    expect(out.toolCallId).toBe(call.id); // 配对键
    expect(out.content).toEqual([{ type: 'text', text: RESULT }]);
  });

  it('★ 结果 >200KB 仍全文过境（头/中/尾哨兵全在，零截断）', () => {
    const HEAD = 'SENTINEL-HEAD-9f1c';
    const MID = 'SENTINEL-MID-9f1c';
    const TAIL = 'SENTINEL-TAIL-9f1c';
    const big = `${HEAD}\n${'甲'.repeat(120_000)}\n${MID}\n${'乙'.repeat(120_000)}\n${TAIL}`;
    expect(Buffer.byteLength(big, 'utf8')).toBeGreaterThan(200 * 1024); // 用例前提：确实 >200KB
    const { out } = callAndResult([subagentMsg({ taskPrompt: GOAL, text: big })]);
    expect(out.content[0].text).toBe(big); // 逐字节相等 = 零截断
    expect(out.content[0].text).toContain(HEAD);
    expect(out.content[0].text).toContain(MID);
    expect(out.content[0].text).toContain(TAIL);
  });

  it('任务书缺失（taskPromptMissing）→ 如实写「（任务书缺失）」，绝不伪造', () => {
    const { call } = callAndResult([subagentMsg({ taskPromptMissing: true, text: RESULT })]);
    expect(call.arguments.task).toBe('（任务书缺失）');
  });

  it('任务书已截断（taskPromptTruncated）→ 正文尾部如实附「（任务书已截断）」', () => {
    const { call } = callAndResult([subagentMsg({ taskPrompt: GOAL, taskPromptTruncated: true, text: RESULT })]);
    expect(call.arguments.task).toBe(`${GOAL}\n\n（任务书已截断）`);
  });

  it('派发回执（receipt 且无结果正文）→ 如实标注「结果未回传」，不得当成结果', () => {
    const { out } = callAndResult([subagentMsg({ taskPrompt: GOAL, receipt: true })]);
    expect(out.content).toEqual([{ type: 'text', text: '（派发回执：结果未回传）' }]);
    expect(out.isError).toBe(false); // 回执不是失败
  });

  it('★ 回执**带正文**（receipt + text）→ 结果仍是「派发回执：结果未回传」+ 回执原文，不得把回执文案本身当结果（旧实现「正文判在前」在本条上必然假绿）', () => {
    // omp fanout 的**终态**回执就长这样（`Background task X complete.`）：只看
    // 「回执且无正文」等于没防 —— 真实生产者恰恰是**带文案**的那一支。
    const receiptText = 'Background task task-7 complete.';
    const { out } = callAndResult([subagentMsg({ taskPrompt: GOAL, receipt: true, text: receiptText })]);
    expect(out.content).toEqual([{ type: 'text', text: `（派发回执：结果未回传）\n\n${receiptText}` }]);
    expect(out.content[0].text).not.toBe(receiptText); // ← 旧实现的返回值
    expect(out.isError).toBe(false); // 回执不是失败
  });

  it('★ 内部过程（progress.transcript / line / tail）一律不写', () => {
    const { call, out, artifact } = callAndResult([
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
    expect(artifact).not.toContain('TRANSCRIPT-SENTINEL');
    expect(artifact).not.toContain('PROGRESS-LINE-SENTINEL');
    expect(artifact).not.toContain('PROGRESS-TAIL-SENTINEL');
    // 反向锚点：目标与结果**在**（否则上面的 not.toContain 可能是空转）
    expect(call.arguments.task).toBe(GOAL);
    expect(out.content[0].text).toBe(RESULT);
  });

  it('非子代理卡行为不变（回归锚点）+ extra 键名与 claude/codex 同名同口径', () => {
    // 普通 read 卡：判据不能把普通卡吞进子代理分支。
    const plain = encodeOmpTranscript([toolMsg({ content: { text: 'X' } })], ctx());
    const plainLines = msgLines(parseLines(plain.artifact));
    expect(plainLines[0].message.content[0]).toMatchObject({
      type: 'toolCall',
      name: 'read',
      arguments: { path: '读文件' },
    });
    expect(plainLines[1].message.content).toEqual([{ type: 'text', text: 'X' }]);
    // 没有子代理卡 → 那三个键**不建**（不给每个会话挂一组恒 0 的噪声）。
    expect(plain.stats.extra!.subagentCards).toBeUndefined();
    expect(plain.stats.extra!.subagentPromptMissing).toBeUndefined();
    expect(plain.stats.extra!.subagentPromptTruncated).toBeUndefined();

    // 有子代理卡 → 三个键齐备且口径正确（缺失 / 截断只在**真置位**时计数）。
    const { stats } = callAndResult([
      subagentMsg({ taskPrompt: GOAL, text: 'r' }),
      subagentMsg({ taskPromptMissing: true, text: 'r' }, { id: 't2', toolCallId: 'toolu_sub_2' }),
      subagentMsg({ taskPrompt: GOAL, taskPromptTruncated: true, text: 'r' }, { id: 't3', toolCallId: 'toolu_sub_3' }),
    ]);
    expect(stats.extra).toMatchObject({ subagentCards: 3, subagentPromptMissing: 1, subagentPromptTruncated: 1 });
  });

  it('capability.note 声明「子代理目标+结果全文随行、内部过程不带」', () => {
    expect(ompNativeCodec.capability.note).toContain('子代理目标+结果全文随行、内部过程不带');
  });
});
