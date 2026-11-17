/**
 * codexCodec 回归锚点 —— IR → codex rollout（JSONL）的映射、夹取、id 仲裁与落盘。
 *
 * 全部纯函数测试：**不碰真实 `~/.codex`**（每次用例把 `CODEX_HOME` 指向临时目录，
 * 并在首个用例里断言 `codexHomeDir()` 确实指向它），不启动 Electron、不 spawn CLI。
 * 格式断言对齐真实 `~/.codex/sessions/**` 样本与探针
 * `.dev/probe-codex-synth.mjs` 的实测范式（见 codexCodec 文件头）。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import type { NativeCodecContext } from './types';

// 版本探测走真实 npm 全局扫描（随机器而变）→ 桩掉，让 cli_version 断言可复现；
// 「真实扫描」这条链路由 resolveCodex 侧既有测试负责，不是本文件的目标。
vi.mock('../npmGlobal', () => ({ newestNpmPackage: () => undefined }));

import { codexHomeDir } from '../codex/codexHome';
import {
  codexNativeCodec,
  encodeCodexRollout,
  freshCodexSessionId,
  isCodexThreadIdTaken,
  materializeCodexRollout,
} from './codexCodec';

const NOW = 1_700_000_000_000; // 2023-11-14T22:13:20Z
/** 固定 id（UUIDv7 形状，与真实 codex 会话 id 同形）。 */
const SID = '01a0c9b9-17a0-77ee-aa7b-1c2eaa161327';
const CWD = 'D:\\ai-agent\\cyberslots';

const dirs: string[] = [];
let tmp = '';
let prevCodexHome: string | undefined;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'codex-codec-'));
  dirs.push(tmp);
  prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = tmp;
});
afterEach(() => {
  if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = prevCodexHome;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const opts = (over: Partial<NativeCodecContext> = {}): NativeCodecContext =>
  ({ sessionId: SID, cwd: CWD, model: 'gpt-5', now: NOW, ...over });

/** JSONL → 行对象（顺带断言每一行都是合法 JSON —— 裸换行会当场露馅）。
 *  元素类型刻意是 `any`：JSON 天然无类型，断言自己把关值的形状。 */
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

/** 写一张「图片」（内容不需要是真图：codec 只按字节读，不做解码）。 */
function writeImage(name: string, bytes: number): string {
  const p = join(tmp, name);
  writeFileSync(p, Buffer.alloc(bytes, 7));
  return p;
}

/** 造一份 `state_5.sqlite`（内容随意；新鲜度校验只做「id 是否出现在索引里」）。 */
function fakeStateDb(idOnIndex: string | undefined): void {
  writeFileSync(join(tmp, 'state_5.sqlite'), `SQLite format 3\u0000threads…${idOnIndex ?? ''}…tail`);
}

const functionCalls = (lines: any[]): any[] =>
  lines.filter((l) => l.type === 'response_item' && l.payload?.type === 'function_call');
const functionOutputs = (lines: any[]): any[] =>
  lines.filter((l) => l.type === 'response_item' && l.payload?.type === 'function_call_output');
const messages = (lines: any[]): any[] =>
  lines.filter((l) => l.type === 'response_item' && l.payload?.type === 'message');

describe('行范式：合法 JSONL + 信封 + 时间戳单调', () => {
  it('每行一个合法 JSON 对象、末行带换行、信封为 {timestamp,ordinal,type,payload}', () => {
    const { artifact } = encodeCodexRollout([userMsg('你好'), textMsg('你好，有什么可以帮你的？')], opts());
    const lines = parseLines(artifact);
    expect(lines).toHaveLength(3); // session_meta + user + assistant
    for (const l of lines) {
      expect(Object.keys(l).sort()).toEqual(['ordinal', 'payload', 'timestamp', 'type']);
      expect(typeof l.type).toBe('string');
      expect(typeof l.payload).toBe('object');
    }
    // ordinal 逐行递增、timestamp 单调不减（顺序是唯一语义）
    expect(lines.map((l) => l.ordinal)).toEqual([0, 1, 2]);
    const times = lines.map((l) => Date.parse(l.timestamp) as number);
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThanOrEqual(times[i - 1]!);
  });

  it('正文里的换行与引号不劈行（JSON 转义在行内，绝不插裸换行）', () => {
    const { artifact } = encodeCodexRollout([userMsg('第一行\n第二行\n\n"引号"')], opts());
    expect(parseLines(artifact)).toHaveLength(2);
  });

  it('空历史 → 只剩 session_meta 一行（元数据行恒在：没有它整份产物都加载不了）', () => {
    const { artifact, stats } = encodeCodexRollout([], opts());
    const lines = parseLines(artifact);
    expect(lines).toHaveLength(1);
    expect(lines[0].type).toBe('session_meta');
    expect(stats.turns).toBe(0);
    expect(stats.toolCalls).toBe(0);
  });

  it('空文本且无附件的用户消息不成行；空助手正文不成行', () => {
    const { artifact } = encodeCodexRollout([userMsg('   '), textMsg(''), textMsg('  \n ')], opts());
    expect(parseLines(artifact)).toHaveLength(1); // 只剩 session_meta
  });
});

describe('session_meta：最小可加载集的必需字段', () => {
  const metaOf = (jsonl: string): any => parseLines(jsonl)[0];

  it('★ 首行是 session_meta，且 session_id/id 同值 = 传入的引擎侧 id', () => {
    const { artifact } = encodeCodexRollout([userMsg('hi')], opts());
    const line = metaOf(artifact);
    expect(line.type).toBe('session_meta');
    expect(line.payload.session_id).toBe(SID);
    expect(line.payload.id).toBe(SID);
  });

  it('必填字段逐项在场（实测最小集：timestamp/cwd/originator/cli_version/source/thread_source/base_instructions.text）', () => {
    const { artifact } = encodeCodexRollout([userMsg('hi')], opts({ version: '0.154.0' }));
    const p = metaOf(artifact).payload;
    expect(p.cwd).toBe(CWD);
    expect(new Date(p.timestamp).getTime()).toBe(NOW);
    expect(p.originator).toBe('cyberslots');
    expect(p.source).toBe('vscode');
    expect(p.thread_source).toBe('user');
    expect(p.cli_version).toBe('0.154.0');
    expect(p.base_instructions.text.length).toBeGreaterThan(0);
    // 索引是派生物：我们不写任何索引/水位字段
    expect(p.history_mode).toBeUndefined();
    expect(p.model_provider).toBeUndefined();
  });

  it('拿不到 CLI 版本时不写 cli_version（不编造版本号）', () => {
    const { artifact } = encodeCodexRollout([userMsg('hi')], opts());
    expect('cli_version' in metaOf(artifact).payload).toBe(false);
  });

  it('★ 刻意不写 history_mode（paginated 会把历史另存 sqlite，只写 rollout 读不到）', () => {
    const { artifact, stats } = encodeCodexRollout([userMsg('hi')], opts());
    expect(metaOf(artifact).payload.history_mode).toBeUndefined();
    expect(stats.extra?.historyMode).toBe('legacy');
  });
});

describe('工具调用：toolKind → codex 原生工具名（exec_command）', () => {
  const firstCall = (m: UnifiedMessage): any => functionCalls(parseLines(encodeCodexRollout([m], opts()).artifact))[0];
  const argsOf = (m: UnifiedMessage): any => JSON.parse(firstCall(m).payload.arguments);

  it('read → exec_command + cat <locations[0]> + workdir=会话 cwd', () => {
    const call = firstCall(toolMsg({ toolKind: 'read', locations: ['D:/repo/a.ts'] }));
    expect(call.payload.name).toBe('exec_command');
    expect(argsOf(toolMsg({ toolKind: 'read', locations: ['D:/repo/a.ts'] }))).toEqual({
      cmd: 'cat "D:/repo/a.ts"',
      workdir: CWD,
    });
  });

  it('read 无 locations → 退回标题当路径', () => {
    expect(argsOf(toolMsg({ toolKind: 'read', locations: undefined, title: 'D:/repo/b.ts' })).cmd).toBe('cat "D:/repo/b.ts"');
  });

  it('edit → exec_command + apply_patch（apply_patch 在真实样本里从不是 function_call）', () => {
    expect(argsOf(toolMsg({ toolKind: 'edit', locations: ['D:/repo/a.ts'] }))).toEqual({
      cmd: 'apply_patch "D:/repo/a.ts"',
      workdir: CWD,
    });
  });

  it('search → exec_command + grep 标题', () => {
    expect(argsOf(toolMsg({ toolKind: 'search', title: 'TODO' })).cmd).toBe('grep -rn "TODO" .');
  });

  it('execute → exec_command + 原始命令行（content.command 优先，缺则标题）', () => {
    expect(argsOf(toolMsg({ toolKind: 'execute', title: '展示标签', content: { command: 'echo raw' } })).cmd).toBe('echo raw');
    expect(argsOf(toolMsg({ toolKind: 'execute', title: '展示标签' })).cmd).toBe('展示标签');
  });

  it('fetch → exec_command + curl <locations[0]>', () => {
    expect(argsOf(toolMsg({ toolKind: 'fetch', locations: ['https://x.test/a'] })).cmd).toBe('curl -sL "https://x.test/a"');
  });

  it('other（未知 toolKind）→ exec_command + 标题兜底', () => {
    expect(argsOf(toolMsg({ toolKind: 'weird', title: '某工具' })).cmd).toBe('某工具');
  });

  it('★ think → 整条跳过（不写思考链），且不计 toolCalls', () => {
    const { artifact, stats } = encodeCodexRollout([toolMsg({ toolKind: 'think' })], opts());
    expect(functionCalls(parseLines(artifact))).toHaveLength(0);
    expect(stats.toolCalls).toBe(0);
  });

  it('arguments 是 JSON 字符串（真实样本形状），不是对象', () => {
    const call = firstCall(toolMsg({ toolKind: 'read', locations: ['D:/repo/a.ts'] }));
    expect(typeof call.payload.arguments).toBe('string');
    expect(call.payload.id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('工具结果：function_call_output 配对 + 全文不截断', () => {
  it('★ 25k 字符工具输出全文落地、不截断', () => {
    const long = `HEAD${'x'.repeat(25_000)}TAIL`;
    const { artifact } = encodeCodexRollout([toolMsg({ content: { text: long } })], opts());
    const out = functionOutputs(parseLines(artifact))[0];
    expect(out.payload.output).toBe(long);
  });

  it('call_id 成对：function_call 与紧跟的 function_call_output 同 call_id；output.id 是 fco_ 前缀', () => {
    const { artifact } = encodeCodexRollout([toolMsg({}), textMsg('好了')], opts());
    const lines = parseLines(artifact);
    const call = functionCalls(lines)[0];
    const out = functionOutputs(lines)[0];
    expect(out.payload.call_id).toBe(call.payload.call_id);
    expect(call.payload.call_id).toMatch(/^call_00_[A-Za-z0-9]{24}$/);
    expect(out.payload.id).toMatch(/^fco_[0-9a-f-]{36}$/);
    // 顺序：call 紧跟 output（配对的语义靠相邻 + call_id 双保险）
    expect(lines.indexOf(out)).toBe(lines.indexOf(call) + 1);
  });

  it('完成但无输出 → 占位；未完成 → 标记 + 已落下的原文', () => {
    const { artifact } = encodeCodexRollout([toolMsg({ content: undefined })], opts());
    expect(functionOutputs(parseLines(artifact))[0].payload.output).toBe('（无输出）');
    const canceled = encodeCodexRollout([toolMsg({ status: 'canceled', content: { text: '半截输出' } })], opts());
    expect(functionOutputs(parseLines(canceled.artifact))[0].payload.output).toBe('（未完成/被中断）\n\n半截输出');
    const bare = encodeCodexRollout([toolMsg({ status: 'canceled' })], opts());
    expect(functionOutputs(parseLines(bare.artifact))[0].payload.output).toBe('（未完成/被中断）');
  });

  it('patch 与 text 并列（text 是「已编辑」这类短标签时 patch 才是真 diff）', () => {
    const { artifact } = encodeCodexRollout([toolMsg({ toolKind: 'edit', content: { text: '已编辑 f.ts', patch: '@@ -1 +1 @@' } })], opts());
    expect(functionOutputs(parseLines(artifact))[0].payload.output).toBe('已编辑 f.ts\n\n@@ -1 +1 @@');
  });

  it('统计 toolCalls 只数真写出的', () => {
    const { stats } = encodeCodexRollout([toolMsg({}), toolMsg({ id: 't2' }), textMsg('ok')], opts());
    expect(stats.toolCalls).toBe(2);
  });
});

describe('图片：能力声明与真实样本一致（input_image + data URL）', () => {
  it('★ capability.images 为 true（真实样本实证 132 次 input_image）', () => {
    expect(codexNativeCodec.capability.images).toBe(true);
    expect(codexNativeCodec.capability.toolTurns).toBe(true);
    expect(codexNativeCodec.capability.note).toContain('rollout-');
  });

  it('★ 图片块是 {type:input_image,image_url:data URL,detail:high}，不是 claude 的 source/base64 形状', () => {
    const png = writeImage('a.png', 8);
    const { artifact, stats } = encodeCodexRollout([userMsg('看图', { attachments: [png] })], opts());
    const content = messages(parseLines(artifact))[0].payload.content;
    const img = content.find((b: any) => b.type === 'input_image');
    expect(Object.keys(img).sort()).toEqual(['detail', 'image_url', 'type']);
    expect(img.image_url.startsWith('data:image/png;base64,')).toBe(true);
    expect(img.detail).toBe('high');
    expect(content[0]).toEqual({ type: 'input_text', text: '看图' });
    expect(stats.images).toBe(1);
  });

  it('只有图片、正文为空的用户消息仍然成行（图片不是空消息）', () => {
    const png = writeImage('only.png', 4);
    const { artifact, stats } = encodeCodexRollout([userMsg('', { attachments: [png] })], opts());
    const content = messages(parseLines(artifact))[0].payload.content;
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe('input_image');
    expect(stats.turns).toBe(1);
  });

  it('超单张字节上限 → 不内联、计数、退化为路径文本', () => {
    const big = writeImage('big.png', 64);
    const { artifact, stats } = encodeCodexRollout([userMsg('大图', { attachments: [big] })], opts({ maxImageBytes: 32 }));
    const content = messages(parseLines(artifact))[0].payload.content;
    expect(content.filter((b: any) => b.type === 'input_image')).toHaveLength(0);
    expect(content[0].text).toContain('附件:');
    expect(stats.imagesSkipped).toBe(1);
  });

  it('非图片扩展名只留路径文本、不计 skipped（它本来就不该内联）', () => {
    const doc = join(tmp, 'spec.pdf');
    writeFileSync(doc, 'x');
    const { stats } = encodeCodexRollout([userMsg('看附件', { attachments: [doc] })], opts());
    expect(stats.images).toBe(0);
    expect(stats.imagesSkipped).toBe(0);
  });
});

describe('跳过计数与「我们的 chrome 不污染上下文」', () => {
  it('thinking / turn_end / system 一律跳过并分别计数', () => {
    const { artifact, stats } = encodeCodexRollout(
      [
        userMsg('hi'),
        { kind: 'thinking', id: 'k', turnId: 1, text: '想', streaming: false, createdAt: 1 },
        { kind: 'turn_end', id: 'e', turnId: 1, stopReason: 'end_turn', createdAt: 1 },
        { kind: 'system', id: 's', turnId: -1, text: '⇄ 分割线', createdAt: 1 },
      ],
      opts(),
    );
    expect(stats.skipped).toEqual({ thinking: 1, turnEnd: 1, system: 1 });
    const types = parseLines(artifact).map((l) => l.payload?.type);
    expect(types).not.toContain('reasoning');
    expect(messages(parseLines(artifact))).toHaveLength(1); // 只剩那条 user
  });

  it('计划/权限/提问/错误 以【…】标记的用户行承载（与 claudeCodec 同文案）', () => {
    const { artifact } = encodeCodexRollout(
      [
        { kind: 'plan', id: 'p1', turnId: 1, entries: [{ status: 'completed', content: '第一步' }], createdAt: 1 },
        { kind: 'permission', id: 'pm', turnId: 1, requestId: 'r', title: '跑命令', options: [{ optionId: 'yes', name: '允许', kind: 'allow_once' }], answeredOptionId: 'yes', createdAt: 1 },
        { kind: 'ask_user', id: 'q', turnId: 1, requestId: 'rq', question: '选哪个', options: [], answeredNote: '选 A', createdAt: 1 },
        { kind: 'error', id: 'er', turnId: 1, message: '炸了', createdAt: 1 },
      ],
      opts(),
    );
    const texts = messages(parseLines(artifact)).map((l: any) => l.payload.content[0].text);
    expect(texts[0]).toContain('【计划】');
    expect(texts[0]).toContain('[x] 第一步');
    expect(texts[1]).toBe('【权限】跑命令 → 允许');
    expect(texts[2]).toBe('【AI 提问】选哪个 → 用户回答: 选 A');
    expect(texts[3]).toBe('【错误】炸了');
  });

  it('只保留最后一版计划快照（中间态被取代）', () => {
    const { artifact } = encodeCodexRollout(
      [
        { kind: 'plan', id: 'p1', turnId: 1, entries: [{ status: 'pending', content: '旧' }], createdAt: 1 },
        { kind: 'plan', id: 'p2', turnId: 1, entries: [{ status: 'completed', content: '新' }], createdAt: 2 },
      ],
      opts(),
    );
    const texts = messages(parseLines(artifact)).map((l: any) => l.payload.content[0].text);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('新');
    expect(texts[0]).not.toContain('旧');
  });

  it('轮数只数真实用户回合（计划/权限等注记行不算）', () => {
    const { stats } = encodeCodexRollout(
      [userMsg('一'), textMsg('答'), userMsg('二'), { kind: 'error', id: 'er', turnId: 1, message: 'x', createdAt: 1 }],
      opts(),
    );
    expect(stats.turns).toBe(2);
  });
});

describe('id 新鲜度：全新且未被引擎索引占用', () => {
  it('索引文件不存在 → 可判定为「未占用」', () => {
    expect(isCodexThreadIdTaken(tmp, SID)).toBe(false);
  });

  it('★ 伪造「已被索引」→ 判为占用', () => {
    fakeStateDb(SID);
    expect(isCodexThreadIdTaken(tmp, SID)).toBe(true);
    expect(isCodexThreadIdTaken(tmp, '01a0c9b9-0000-7000-8000-000000000000')).toBe(false);
  });

  it('★ freshCodexSessionId：第一个候选被占用 → 重新生成（记下重试次数）', () => {
    fakeStateDb('taken-1');
    const candidates = ['taken-1', 'fresh-2', 'fresh-3'];
    let i = 0;
    const r = freshCodexSessionId(tmp, () => candidates[i++]!);
    expect(r.id).toBe('fresh-2');
    expect(r.retries).toBe(1);
    expect(r.checked).toBe(true);
  });

  it('连续占满重试上限 → 抛出（调用方回落文本种子，不静默写一份会被忽略的产物）', () => {
    fakeStateDb('');
    const taken = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8'];
    // 让每个候选都被判为占用：写入的文件里必须真的包含该候选串 —— 逐次追加。
    let appended = '';
    let i = 0;
    expect(() =>
      freshCodexSessionId(tmp, () => {
        const id = taken[i++]!;
        appended += id;
        writeFileSync(join(tmp, 'state_5.sqlite'), appended);
        return id;
      }),
    ).toThrow(/id space exhausted/);
  });

  it('★ encode 前的最后一道校验：id 已被索引 → 抛错（宁可回落也不写会被静默忽略的产物）', () => {
    fakeStateDb(SID);
    expect(() => encodeCodexRollout([userMsg('hi')], opts())).toThrow(/already indexed/);
  });

  it('未索引时如实披露校验强度（extra.threadIdIndex = fresh）', () => {
    const { stats } = encodeCodexRollout([userMsg('hi')], opts());
    expect(stats.extra?.threadIdIndex).toBe('fresh');
  });
});

describe('落盘：文件名与目录规则', () => {
  it('★ 文件名含 rollout- 前缀与 <本地时间戳>-<id>（否则引擎报 no rollout found）', () => {
    const { artifact } = encodeCodexRollout([userMsg('hi')], opts());
    const path = materializeCodexRollout(artifact, opts());
    expect(path.startsWith(join(tmp, 'sessions'))).toBe(true);
    expect(/\d{4}[/\\]\d{2}[/\\]\d{2}[/\\]rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-01a0c9b9-17a0-77ee-aa7b-1c2eaa161327\.jsonl$/.test(path)).toBe(true);
    // **文件名里**没有冒号（Windows 非法字符；路径里的盘符冒号不算）；内容逐字一致
    expect(path.split(/[/\\]/).pop()).not.toContain(':');
    expect(readFileSync(path, 'utf8')).toBe(artifact);
  });

  it('目录按本地日期分区，且与文件名里的时间戳**同源**（跨日不错位）', () => {
    const path = materializeCodexRollout('{}\n', opts());
    const d = new Date(NOW);
    const p = (n: number): string => String(n).padStart(2, '0');
    const dir = join('sessions', String(d.getFullYear()), p(d.getMonth() + 1), p(d.getDate()));
    expect(path).toContain(dir);
    // 文件名戳 = 同一个本地时刻（真实样本口径：目录与文件名都是本地时间）
    expect(path).toContain(
      `rollout-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}-`,
    );
  });

  it('非法 id 拒绝（不把路径注入写盘链路）；重复落盘覆盖而不留 .tmp', () => {
    mkdirSync(join(tmp, 'sessions'), { recursive: true });
    expect(() => materializeCodexRollout('{}', opts({ sessionId: '../evil' }))).toThrow(/invalid codex session id/);
    const a = materializeCodexRollout('{"v":1}\n', opts());
    const b = materializeCodexRollout('{"v":2}\n', opts());
    expect(b).toBe(a);
    expect(readFileSync(a, 'utf8')).toBe('{"v":2}\n');
    expect(existsSync(`${a}.tmp-${process.pid}`)).toBe(false);
  });

  it('写盘失败时清掉临时文件再抛（调用方回落）', () => {
    // 把 sessions 占成一个普通文件 → mkdir 抛 ENOTDIR/EEXIST
    writeFileSync(join(tmp, 'sessions'), 'blocked');
    expect(() => materializeCodexRollout('{}', opts())).toThrow();
    expect(existsSync(join(tmp, 'sessions'))).toBe(true);
  });

  it('★ 空产物不落盘（0 字节 rollout 缺 session_meta → resume 找不到/静默降级新会话）', () => {
    // codex 的 encode 恒写 session_meta 头行，故空产物只会来自调用方传错 —— 但
    // materialize 是**任何**调用方的写盘出口，契约上必须拒绝空产物：旧实现会
    // writeFileSync+rename 落出一个 0 字节 rollout，codex 无法据此 resume（历史凭空丢）。
    mkdirSync(join(tmp, 'sessions'), { recursive: true });
    expect(() => materializeCodexRollout('', opts())).toThrow(/empty codex rollout/i);
    // 连日期分区目录都没建（拒绝发生在任何写盘之前）
    expect(existsSync(join(tmp, 'sessions', String(new Date(NOW).getFullYear())))).toBe(false);
  });
});

describe('codexNativeCodec：接口实现与安全边界', () => {
  it('engine/available 与探针闸门口径一致；newSessionId 产出 UUIDv7 形状', () => {
    expect(codexNativeCodec.engine).toBe('codex');
    expect(codexNativeCodec.available?.()).toBe(true);
    const id = codexNativeCodec.newSessionId!(opts());
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('★ 测试期的 CODEX_HOME 重定向确实生效（绝不在真实 ~/.codex 上写盘）', () => {
    expect(codexHomeDir()).toBe(tmp);
  });
});

describe('子代理卡：collab spawn_agent 的目标 + 结果随行', () => {
  /** codex 侧真实形态的子代理卡（CodexAdapter.subagentCard）：toolKind='task' +
   *  toolCallId='subagent:<thread>' + content.taskPrompt（+ background）。 */
  const subMsg = (over: Record<string, unknown> = {}): UnifiedMessage =>
    toolMsg({
      toolCallId: 'subagent:sub-1',
      toolKind: 'task',
      toolName: 'subagent',
      title: '子代理',
      content: { taskPrompt: '盘点仓库里的 cron 子系统', background: true, subagent: { agentType: 'explorer' } },
      ...over,
    });

  it('★ 目标写进 spawn_agent 的 arguments.message（真实 rollout 的 collab 形状）', () => {
    const { artifact } = encodeCodexRollout([subMsg()], opts());
    const call = functionCalls(parseLines(artifact))[0];
    expect(call.payload.name).toBe('spawn_agent');
    // namespace / encrypted_function_args 是真实样本恒带的两个键（第三方提供方链路靠它们
    // 把入参判为明文），合成侧必须照抄。
    expect(call.payload.namespace).toBe('collaboration');
    expect(call.payload.encrypted_function_args).toEqual([]);
    // arguments 是 JSON **字符串**（同真实样本）
    expect(typeof call.payload.arguments).toBe('string');
    const args = JSON.parse(call.payload.arguments);
    expect(args.message).toBe('盘点仓库里的 cron 子系统');
    // task_name 是引擎侧的名字槽（真样本如 `cron_map`）——IR 无此名，取标题单行短截
    expect(args.task_name).toBe('子代理');
  });

  it('★ 结果写进配对的 function_call_output（call_id 一致、紧随其后）', () => {
    const { artifact } = encodeCodexRollout(
      [subMsg({ content: { taskPrompt: '盘点', text: '共 3 个 cron 服务' } })],
      opts(),
    );
    const lines = parseLines(artifact);
    const call = functionCalls(lines)[0];
    const out = functionOutputs(lines)[0];
    expect(out.payload.call_id).toBe(call.payload.call_id);
    expect(out.payload.output).toBe('共 3 个 cron 服务');
    expect(lines.indexOf(out)).toBe(lines.indexOf(call) + 1);
  });

  it('★ 结果全文不截断（>20k 字符原样落地）', () => {
    const long = `HEAD${'x'.repeat(25_000)}TAIL`;
    const { artifact } = encodeCodexRollout([subMsg({ content: { taskPrompt: '盘点', text: long } })], opts());
    expect(functionOutputs(parseLines(artifact))[0].payload.output).toBe(long);
  });

  it('任务书缺失 → 如实标注「（任务书缺失）」，不伪造任务书；并计入 stats.extra', () => {
    const { artifact, stats } = encodeCodexRollout(
      [subMsg({ content: { taskPromptMissing: true, background: true } })],
      opts(),
    );
    const args = JSON.parse(functionCalls(parseLines(artifact))[0].payload.arguments);
    expect(args.message).toBe('（任务书缺失）');
    expect(stats.extra).toMatchObject({
      historyMode: 'legacy',
      subagentCards: 1,
      subagentPromptMissing: 1,
      subagentPromptTruncated: 0,
    });
  });

  it('任务书已截断 → 正文尾附「（任务书已截断）」标注 + 计数', () => {
    const { artifact, stats } = encodeCodexRollout(
      [subMsg({ content: { taskPrompt: '头…尾', taskPromptTruncated: true } })],
      opts(),
    );
    const args = JSON.parse(functionCalls(parseLines(artifact))[0].payload.arguments);
    expect(args.message).toBe('头…尾\n\n（任务书已截断）');
    expect(stats.extra).toMatchObject({ subagentCards: 1, subagentPromptMissing: 0, subagentPromptTruncated: 1 });
  });

  it('opencode 形态的子代理卡（toolKind=other，只有 taskPrompt）也被认出（跨引擎判据）', () => {
    const { artifact } = encodeCodexRollout(
      [toolMsg({ toolKind: 'other', toolName: 'task', title: 'task', content: { taskPrompt: '盘点 cron' } })],
      opts(),
    );
    const call = functionCalls(parseLines(artifact))[0];
    expect(call.payload.name).toBe('spawn_agent');
    expect(JSON.parse(call.payload.arguments).message).toBe('盘点 cron');
  });

  it('子代理的内部过程（progress.transcript）**不写**进 rollout', () => {
    const { artifact } = encodeCodexRollout(
      [
        subMsg({
          content: {
            taskPrompt: '盘点',
            text: '结果摘要',
            progress: {
              line: '读文件',
              transcript: [{ seq: 1, kind: 'text', text: '子代理内部推理正文', ts: 1 }],
            },
          },
        }),
      ],
      opts(),
    );
    expect(artifact).toContain('结果摘要');
    expect(artifact).not.toContain('子代理内部推理正文');
  });

  it('派发回执：receipt 且**无**正文 → 如实标注「结果未回传」，不得当成结果', () => {
    const { artifact } = encodeCodexRollout(
      [subMsg({ status: 'in_progress', content: { taskPrompt: '后台盘点', background: true, receipt: true } })],
      opts(),
    );
    expect(functionOutputs(parseLines(artifact))[0].payload.output).toBe('（派发回执：结果未回传）');
  });

  it('★ 回执**带正文**（receipt + text）→ 结果仍是「派发回执：结果未回传」+ 回执原文，不得把回执文案本身当结果（旧实现「正文判在前」在本条上必然假绿）', () => {
    // 真实生产者在终态**仍带**这段回执文案，所以只防「回执且无正文」等于没防：
    // 回执文案一旦被当成产出交给下游模型，就是谎报「活儿干完且有产出」。
    const receiptText = 'Background task task-7 complete.';
    const { artifact } = encodeCodexRollout(
      [
        subMsg({
          status: 'in_progress',
          content: { taskPrompt: '后台盘点', background: true, receipt: true, text: receiptText },
        }),
      ],
      opts(),
    );
    const out = functionOutputs(parseLines(artifact))[0];
    expect(out.payload.output).toBe(`（派发回执：结果未回传）\n\n${receiptText}`);
    expect(out.payload.output).not.toBe(receiptText); // ← 旧实现的返回值
    // 目标照带（回执卡的入参不受结果口径影响）。
    expect(JSON.parse(functionCalls(parseLines(artifact))[0].payload.arguments).message).toBe('后台盘点');
  });

  it('非子代理卡行为不变：普通工具卡照旧不带 collab 键、extra 里也没有子代理计数', () => {
    const { artifact, stats } = encodeCodexRollout([toolMsg({ toolKind: 'execute', title: 'ls' })], opts());
    const call = functionCalls(parseLines(artifact))[0];
    expect(call.payload.name).toBe('exec_command');
    expect('namespace' in call.payload).toBe(false);
    expect('encrypted_function_args' in call.payload).toBe(false);
    expect(stats.extra).toEqual({ threadIdIndex: 'fresh', historyMode: 'legacy' });
  });
});
