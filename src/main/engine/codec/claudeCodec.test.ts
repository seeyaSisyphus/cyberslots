/**
 * claudeCodec 回归锚点 —— IR → claude 原生 transcript 的映射、夹取与落盘。
 *
 * 全部纯函数测试：**不碰真实 `~/.claude`**（projectRoot 由用例显式给临时目录），
 * 不启动 Electron、不 spawn CLI。格式断言对齐探针
 * `scripts/probe-claude-transcript-synth.mjs` 的实测范式（见 claudeCodec 文件头）。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import {
  DEFAULT_MAX_IMAGES,
  claudeProjectSlug,
  claudeTranscriptSupported,
  encodeClaudeTranscript,
  writeClaudeTranscript,
  type ClaudeCodecOpts,
} from './claudeCodec';

const NOW = 1_700_000_000_000;

const dirs: string[] = [];
let tmp = '';
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'claude-codec-'));
  dirs.push(tmp);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const opts = (over: Partial<ClaudeCodecOpts> = {}): ClaudeCodecOpts => ({
  sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  cwd: 'D:\\ai-agent\\cyberslots',
  model: 'sonnet',
  now: NOW,
  ...over,
});

/** JSONL → 行对象（顺带断言每一行都是合法 JSON —— 裸换行会当场露馅）。
 *  元素类型刻意是 `any`：JSON 天然无类型，而 tsc 的 `noUncheckedIndexedAccess`
 *  会把 `Record` 元素的下标访问全变成「可能 undefined」，让本文件几十处
 *  `lines[0].message.content[0]` 断言被 `!` 淹没（本文件是格式断言，值的形状
 *  由断言自己把关）。 */
function parseLines(jsonl: string): any[] {
  expect(jsonl.endsWith('\n')).toBe(true);
  return jsonl
    .slice(0, -1)
    .split('\n')
    .map((l) => JSON.parse(l) as unknown);
}

const userMsg = (text: string, over: Partial<Extract<UnifiedMessage, { kind: 'user' }>> = {}): UnifiedMessage => ({
  kind: 'user',
  id: `u-${text.slice(0, 6)}`,
  turnId: 1,
  text,
  createdAt: 1,
  ...over,
});

const textMsg = (text: string): UnifiedMessage => ({
  kind: 'text',
  id: `a-${text.slice(0, 6)}`,
  turnId: 1,
  text,
  streaming: false,
  createdAt: 1,
});

const toolMsg = (over: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>> = {}): UnifiedMessage => ({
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

describe('行范式：合法 JSONL + parentUuid 串联', () => {
  it('每条消息一行、首行 parentUuid 为 null、其后逐行串联、时间戳单调递增', () => {
    const { jsonl, stats } = encodeClaudeTranscript(
      [userMsg('你好'), textMsg('你好，有什么可以帮你的？'), userMsg('再看一眼')],
      opts(),
    );
    const lines = parseLines(jsonl);
    expect(lines).toHaveLength(3);
    expect(lines[0].parentUuid).toBeNull();
    for (let i = 1; i < lines.length; i++) expect(lines[i].parentUuid).toBe(lines[i - 1].uuid);
    // uuid 唯一（链不能自环）
    expect(new Set(lines.map((l) => l.uuid)).size).toBe(3);
    // 行级字段（探针实测范式）
    for (const l of lines) {
      expect(l).toMatchObject({
        isSidechain: false,
        cwd: 'D:\\ai-agent\\cyberslots',
        sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        gitBranch: '',
        userType: 'external',
      });
      expect(['user', 'assistant']).toContain(l.type);
    }
    expect(lines.map((l) => l.timestamp)).toEqual([
      new Date(NOW).toISOString(),
      new Date(NOW + 1).toISOString(),
      new Date(NOW + 2).toISOString(),
    ]);
    expect(stats).toMatchObject({ turns: 2, userTurns: 2, assistantTurns: 1, toolCalls: 0, images: 0 });
  });

  it('assistant 行的 message 形状与真实 transcript 同款（id/type/role/model/stop_reason/usage）', () => {
    const { jsonl } = encodeClaudeTranscript([userMsg('hi'), textMsg('ok')], opts({ model: 'opus', version: '2.1.274' }));
    const [assistant] = parseLines(jsonl).filter((l) => l.type === 'assistant');
    expect(assistant.message).toMatchObject({
      type: 'message',
      role: 'assistant',
      model: 'opus',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(assistant.message.id).toMatch(/^msg_[0-9a-f]{24}$/);
    expect(assistant.version).toBe('2.1.274');
  });

  it('version 缺省时不写该键（真实 transcript 的 queue-operation 行本就无 version）', () => {
    const { jsonl } = encodeClaudeTranscript([userMsg('hi')], opts());
    expect('version' in parseLines(jsonl)[0]).toBe(false);
  });

  it('model 为空串 → 用占位模型名（不写空 model）', () => {
    const { jsonl } = encodeClaudeTranscript([userMsg('hi'), textMsg('ok')], opts({ model: '   ' }));
    expect(parseLines(jsonl).find((l) => l.type === 'assistant').message.model).toBe('claude-sonnet-4-5');
  });

  it('正文里的换行不会劈开行（JSONL 一行 = 一条记录）', () => {
    const { jsonl } = encodeClaudeTranscript([userMsg('第一行\n第二行\n\n第三行')], opts());
    expect(jsonl.split('\n').filter(Boolean)).toHaveLength(1);
    expect(parseLines(jsonl)[0].message.content[0].text).toBe('第一行\n第二行\n\n第三行');
  });

  it('空消息/空文本不产生空行（避免非法行）', () => {
    const { jsonl, stats } = encodeClaudeTranscript(
      [userMsg('   '), textMsg(''), userMsg('有内容')],
      opts(),
    );
    expect(parseLines(jsonl)).toHaveLength(1);
    expect(stats.turns).toBe(1);
    expect(stats.assistantTurns).toBe(0);
  });

  it('空历史 → 空串（不写只有换行的文件）', () => {
    const { jsonl, stats } = encodeClaudeTranscript([], opts());
    expect(jsonl).toBe('');
    expect(stats).toMatchObject({ turns: 0, userTurns: 0, assistantTurns: 0 });
  });
});

describe('tool_call → tool_use + tool_result 配对', () => {
  const pairs = (jsonl: string) => {
    const lines = parseLines(jsonl);
    const use = lines.find((l) => l.message?.content?.[0]?.type === 'tool_use');
    const result = lines.find((l) => l.message?.content?.[0]?.type === 'tool_result');
    return { lines, use, result };
  };

  it('★ tool_use_id 一致、tool_result 紧跟其后、带 toolUseResult 与 sourceToolAssistantUUID', () => {
    const { lines, use, result } = pairs(
      encodeClaudeTranscript(
        [userMsg('跑一下'), toolMsg({ toolKind: 'execute', title: 'ls', toolCallId: 'toolu_abc', content: { text: 'a.txt' } })],
        opts(),
      ).jsonl,
    );
    expect(use.message.content[0]).toEqual({ type: 'tool_use', id: 'toolu_abc', name: 'Bash', input: { command: 'ls' } });
    expect(use.message.stop_reason).toBe('tool_use');
    // 配对行必须是 user 行、且**紧跟**在 tool_use 行之后（探针实测范式）
    expect(result.type).toBe('user');
    expect(lines.indexOf(result)).toBe(lines.indexOf(use) + 1);
    expect(result.parentUuid).toBe(use.uuid);
    expect(result.message.content[0]).toEqual({ type: 'tool_result', tool_use_id: 'toolu_abc', content: 'a.txt' });
    expect(result.toolUseResult).toEqual({ stdout: 'a.txt', stderr: '', interrupted: false, isImage: false });
    expect(result.sourceToolAssistantUUID).toBe(use.uuid);
  });

  it('工具名映射表逐个断言（read/edit/search/execute/fetch/other → claude 原生名）', () => {
    /** 单卡 → 写出的 tool_use 块。 */
    const useOf = (over: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>>) =>
      pairs(encodeClaudeTranscript([toolMsg(over)], opts()).jsonl).use.message.content[0];
    expect(useOf({ toolKind: 'read', title: 'D:\\repo\\a.ts' })).toEqual({
      type: 'tool_use',
      id: 'toolu_1',
      name: 'Read',
      input: { file_path: 'D:\\repo\\a.ts' },
    });
    expect(useOf({ toolKind: 'edit', title: '标题', locations: ['D:\\repo\\b.ts'] })).toEqual({
      type: 'tool_use',
      id: 'toolu_1',
      name: 'Edit',
      input: { file_path: 'D:\\repo\\b.ts' },
    });
    expect(useOf({ toolKind: 'search', title: 'TODO' })).toEqual({
      type: 'tool_use',
      id: 'toolu_1',
      name: 'Grep',
      input: { pattern: 'TODO' },
    });
    expect(useOf({ toolKind: 'execute', title: 'npm run typecheck' })).toEqual({
      type: 'tool_use',
      id: 'toolu_1',
      name: 'Bash',
      input: { command: 'npm run typecheck' },
    });
    expect(useOf({ toolKind: 'fetch', title: '取文档', locations: ['https://example.com/doc'] })).toEqual({
      type: 'tool_use',
      id: 'toolu_1',
      name: 'WebFetch',
      input: { url: 'https://example.com/doc' },
    });
    // 未知 toolKind → Bash 兜底（标题当命令），不编造更具体的工具名
    expect(useOf({ toolKind: 'other', title: '某引擎私有工具' })).toEqual({
      type: 'tool_use',
      id: 'toolu_1',
      name: 'Bash',
      input: { command: '某引擎私有工具' },
    });
  });

  it('execute 优先用 content.command（原始命令行），缺省才退回标题', () => {
    const withCmd = pairs(
      encodeClaudeTranscript([toolMsg({ toolKind: 'execute', title: '展示标签', content: { command: 'echo raw' } })], opts()).jsonl,
    ).use;
    expect(withCmd.message.content[0].input).toEqual({ command: 'echo raw' });
    const without = pairs(encodeClaudeTranscript([toolMsg({ toolKind: 'execute', title: '展示标签' })], opts()).jsonl).use;
    expect(without.message.content[0].input).toEqual({ command: '展示标签' });
  });

  it('toolKind: think 整条跳过（不写 tool_use、不计 toolCalls）', () => {
    const { jsonl, stats } = encodeClaudeTranscript(
      [userMsg('想一下'), toolMsg({ toolKind: 'think', title: '内部推理' })],
      opts(),
    );
    expect(jsonl).not.toContain('tool_use');
    expect(stats.toolCalls).toBe(0);
    expect(parseLines(jsonl)).toHaveLength(1); // 只剩 user 行
  });

  it('★ 工具输出全文不截断（>20k 字符原样保留 —— 本档相对文本种子的核心增益）', () => {
    const long = `HEAD${'x'.repeat(25_000)}TAIL`;
    const { jsonl } = encodeClaudeTranscript([toolMsg({ content: { text: long } })], opts());
    const { result } = pairs(jsonl);
    expect(result.message.content[0].content).toBe(long);
    expect(result.message.content[0].content).toHaveLength(4 + 25_000 + 4);
    expect(jsonl).toContain('TAIL');
  });

  it('edit 卡：text 标签与 patch 真 diff 都在时并列保留（不因 text 在场丢掉 patch）', () => {
    const patch = `--- a/f.ts\n+++ b/f.ts\n@@ -1 +1 @@\n-旧\n+新`;
    const { result } = pairs(encodeClaudeTranscript([toolMsg({ toolKind: 'edit', content: { text: '已编辑 f.ts', patch } })], opts()).jsonl);
    expect(result.message.content[0].content).toBe(`已编辑 f.ts\n\n${patch}`);
  });

  it('无输出 → 占位「（无输出）」（不产生空 content）', () => {
    const { result } = pairs(encodeClaudeTranscript([toolMsg({ content: undefined })], opts()).jsonl);
    expect(result.message.content[0].content).toBe('（无输出）');
  });

  it('未完成状态仍写 tool_use + tool_result，正文为「未完成/被中断」标记', () => {
    for (const status of ['pending', 'in_progress', 'canceled'] as const) {
      const { use, result } = pairs(encodeClaudeTranscript([toolMsg({ status })], opts()).jsonl);
      expect(use.message.content[0].type).toBe('tool_use');
      expect(result.message.content[0].content).toBe('（未完成/被中断）');
      expect(result.toolUseResult.interrupted).toBe(true);
    }
  });

  it('未完成但有部分输出：标记 + 已落下的原文（信息不丢）', () => {
    const { result } = pairs(encodeClaudeTranscript([toolMsg({ status: 'canceled', content: { text: '半截输出' } })], opts()).jsonl);
    expect(result.message.content[0].content).toBe('（未完成/被中断）\n\n半截输出');
    expect(result.toolUseResult.interrupted).toBe(true);
  });

  it('failed 状态的全文输出同样保留（interrupted 为 false）', () => {
    const { result } = pairs(encodeClaudeTranscript([toolMsg({ status: 'failed', content: { text: 'Exit code 1\nboom' } })], opts()).jsonl);
    expect(result.message.content[0].content).toBe('Exit code 1\nboom');
    expect(result.toolUseResult.interrupted).toBe(false);
  });
});

describe('图片内联与夹取', () => {
  it('图片附件内联为 base64 image 块，与正文**同一行**并列', () => {
    const png = writeImage('shot.png', 12);
    const { jsonl, stats } = encodeClaudeTranscript([userMsg('看这张图', { attachments: [png] })], opts());
    const lines = parseLines(jsonl);
    expect(lines).toHaveLength(1); // 正文与图片块同一行
    expect(lines[0].message.content[0]).toEqual({ type: 'text', text: '看这张图' });
    expect(lines[0].message.content[1]).toMatchObject({ type: 'image', source: { type: 'base64', media_type: 'image/png' } });
    expect(lines[0].message.content[1].source.data).toBe(Buffer.alloc(12, 7).toString('base64'));
    expect(stats.images).toBe(1);
    expect(stats.imagesSkipped).toBe(0);
  });

  it('扩展名决定 media_type（jpeg/webp/gif 白名单与 attachments 同源）', () => {
    const files = [writeImage('a.jpg', 4), writeImage('b.webp', 4), writeImage('c.gif', 4)];
    const { jsonl } = encodeClaudeTranscript([userMsg('三张', { attachments: files })], opts());
    const imgs = parseLines(jsonl)[0].message.content.filter((b: any) => b.type === 'image');
    expect(imgs.map((b: any) => b.source.media_type)).toEqual(['image/jpeg', 'image/webp', 'image/gif']);
  });

  it('★ 超过张数上限的图片退化为路径文本并计数（信息不丢）', () => {
    const files = [writeImage('1.png', 4), writeImage('2.png', 4), writeImage('3.png', 4)];
    const { jsonl, stats } = encodeClaudeTranscript([userMsg('三张', { attachments: files })], opts({ maxImages: 2 }));
    const content = parseLines(jsonl)[0].message.content;
    expect(content.filter((b: any) => b.type === 'image')).toHaveLength(2);
    expect(stats.images).toBe(2);
    expect(stats.imagesSkipped).toBe(1);
    // 被跳过的第三张以路径文本落地（模型可以自己 Read）——前两张已内联，不在文本里
    expect(content[0].text).toContain(`附件: ${files[2]}`);
    expect(content[0].text).not.toContain(files[0]!);
  });

  it('单张超过字节上限 → 不内联、退化为路径文本并计数', () => {
    const big = writeImage('big.png', 64);
    const { jsonl, stats } = encodeClaudeTranscript([userMsg('大图', { attachments: [big] })], opts({ maxImageBytes: 32 }));
    const content = parseLines(jsonl)[0].message.content;
    expect(content.filter((b: any) => b.type === 'image')).toHaveLength(0);
    expect(content[0].text).toContain('附件:');
    expect(stats.imagesSkipped).toBe(1);
  });

  it('读盘失败（文件不存在）静默跳过、计数、退化为路径文本（不抛错不断链）', () => {
    const ghost = join(tmp, 'ghost.png');
    const { jsonl, stats } = encodeClaudeTranscript(
      [userMsg('图没了', { attachments: [ghost] }), textMsg('继续')],
      opts(),
    );
    const lines = parseLines(jsonl);
    expect(lines).toHaveLength(2); // 后续回合照常，链不断
    expect(lines[0].message.content[0].text).toContain('附件:');
    expect(stats.imagesSkipped).toBe(1);
  });

  it('非图片扩展名只留路径文本（与文本种子同口径）', () => {
    const doc = join(tmp, 'spec.pdf');
    writeFileSync(doc, 'x');
    const { jsonl, stats } = encodeClaudeTranscript([userMsg('看附件', { attachments: [doc] })], opts());
    const content = parseLines(jsonl)[0].message.content;
    expect(content).toHaveLength(1);
    expect(content[0].text).toContain(`附件: ${doc}`);
    expect(stats.imagesSkipped).toBe(0); // 非图片不算「跳过」（它本来就不该内联）
  });

  it('只有图片、正文为空的用户消息仍然成行（图片不是空消息）', () => {
    const png = writeImage('only.png', 4);
    const { jsonl, stats } = encodeClaudeTranscript([userMsg('', { attachments: [png] })], opts());
    const content = parseLines(jsonl)[0].message.content;
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe('image');
    expect(stats.turns).toBe(1);
  });

  it(`缺省张数上限是 ${DEFAULT_MAX_IMAGES}（超出即退化）`, () => {
    const files = Array.from({ length: DEFAULT_MAX_IMAGES + 1 }, (_, i) => writeImage(`m${i}.png`, 4));
    const { stats } = encodeClaudeTranscript([userMsg('一堆图', { attachments: files })], opts());
    expect(stats.images).toBe(DEFAULT_MAX_IMAGES);
    expect(stats.imagesSkipped).toBe(1);
  });
});

describe('跳过与 isMeta 例外', () => {
  it('thinking / turn_end / system 跳过并计数（v1 不写思考链与 UI chrome）', () => {
    const { jsonl, stats } = encodeClaudeTranscript(
      [
        userMsg('开始'),
        { kind: 'thinking', id: 'k1', turnId: 1, text: '内部推理', streaming: false, createdAt: 1 },
        { kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'end_turn', createdAt: 1 },
        { kind: 'system', id: 's1', turnId: 1, text: '⇄ 已切换引擎 codex → claude · 全量交接 3 轮', createdAt: 1 },
      ],
      opts(),
    );
    expect(parseLines(jsonl)).toHaveLength(1);
    expect(jsonl).not.toContain('内部推理');
    expect(jsonl).not.toContain('⇄'); // 我们的分割线绝不进模型上下文
    expect(stats.skipped).toEqual({ thinking: 1, turnEnd: 1, system: 1 });
  });

  it('★ 最后一版计划快照渲染为 isMeta user 行（中间态被取代的跳过）', () => {
    const { jsonl, stats } = encodeClaudeTranscript(
      [
        userMsg('做计划'),
        { kind: 'plan', id: 'p1', turnId: 1, entries: [{ content: '旧步骤', status: 'pending' }], createdAt: 1 },
        { kind: 'plan', id: 'p2', turnId: 1, entries: [{ content: '读代码', status: 'completed' }, { content: '改代码', status: 'in_progress' }], createdAt: 2 },
      ],
      opts(),
    );
    const meta = parseLines(jsonl).filter((l) => l.isMeta === true);
    expect(meta).toHaveLength(1);
    expect(meta[0].type).toBe('user');
    expect(meta[0].message.content[0].text).toBe('【计划】\n  [x] 读代码\n  [~] 改代码');
    expect(jsonl).not.toContain('旧步骤');
    expect(stats.userTurns).toBe(2); // 【计划】行也是 user 行
  });

  it('error / permission / ask_user 渲染为 isMeta user 行（用户决策保留）', () => {
    const { jsonl } = encodeClaudeTranscript(
      [
        { kind: 'error', id: 'x1', turnId: 1, message: '引擎进程退出', createdAt: 1 },
        {
          kind: 'permission',
          id: 'pm1',
          turnId: 1,
          requestId: 'r1',
          title: '执行 rm -rf',
          options: [
            { optionId: 'allow', name: '允许', kind: 'allow_once' },
            { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
          ],
          answeredOptionId: 'deny',
          createdAt: 2,
        },
        {
          kind: 'ask_user',
          id: 'q1',
          turnId: 1,
          requestId: 'r2',
          question: '用哪个方案？',
          options: [{ optionId: 'a', name: '方案 A', kind: 'allow_once' }],
          answeredNote: '都不选，用方案 C',
          createdAt: 3,
        },
      ],
      opts(),
    );
    const texts = parseLines(jsonl).map((l) => {
      expect(l.isMeta).toBe(true);
      return l.message.content[0].text as string;
    });
    expect(texts).toEqual(['【错误】引擎进程退出', '【权限】执行 rm -rf → 拒绝', '【AI 提问】用哪个方案？ → 用户回答: 都不选，用方案 C']);
  });

  it('未作答复的权限卡 → 「未回答」；__cancelled__ → 「未回答（已取消）」', () => {
    const base = { kind: 'permission' as const, turnId: 1, requestId: 'r', title: 'T', options: [], createdAt: 1 };
    const texts = (id?: string) =>
      parseLines(encodeClaudeTranscript([{ ...base, id: 'p', answeredOptionId: id }], opts()).jsonl)[0].message.content[0].text;
    expect(texts()).toBe('【权限】T → 未回答');
    expect(texts('__cancelled__')).toBe('【权限】T → 未回答（已取消）');
  });

  it('plan 快照缺失时不影响其余映射（stats 如实）', () => {
    const { jsonl, stats } = encodeClaudeTranscript([userMsg('hi'), textMsg('ok')], opts());
    expect(jsonl).not.toContain('【计划】');
    expect(stats.skipped).toEqual({ thinking: 0, turnEnd: 0, system: 0 });
  });
});

describe('slug 规则与写盘', () => {
  it('slug = 非字母数字**逐字符**换 `-`（不折叠 —— 探针实测规则）', () => {
    // 最强证据：本机真实存在的项目目录 D--ai-agent-cyberslots（`D:\ai-agent\cyberslots`）
    expect(claudeProjectSlug('D:\\ai-agent\\cyberslots')).toBe('D--ai-agent-cyberslots');
    // 逐字符替换不折叠连续分隔符：`D:\a\b` → `:` `\` `\` 各换一个 `-`
    expect(claudeProjectSlug('D:\\a\\b')).toBe('D--a-b');
    expect(claudeProjectSlug('/home/user/proj')).toBe('-home-user-proj');
    expect(claudeProjectSlug('C:\\Users\\me\\AppData\\Local\\Temp\\x-1')).toBe('C--Users-me-AppData-Local-Temp-x-1');
    expect(claudeProjectSlug('already-slug_ok123')).toBe('already-slug-ok123');
  });

  it('★ writeClaudeTranscript：建目录 → 原子写 → 返回路径，且无 .tmp 残留', () => {
    const root = join(tmp, 'projects', 'D--ai-agent-cyberslots');
    const jsonl = encodeClaudeTranscript([userMsg('hi'), textMsg('ok')], opts()).jsonl;
    const file = writeClaudeTranscript(root, 'sid-1', jsonl);
    expect(file).toBe(join(root, 'sid-1.jsonl'));
    expect(readFileSync(file, 'utf8')).toBe(jsonl);
    expect(existsSync(`${file}.tmp-${process.pid}`)).toBe(false);
    expect(existsSync(root)).toBe(true);
  });

  it('覆盖写是原子替换（重切同一 id 不留半截文件）', () => {
    const root = join(tmp, 'proj');
    const a = encodeClaudeTranscript([userMsg('第一版')], opts()).jsonl;
    const b = encodeClaudeTranscript([userMsg('第二版'), textMsg('ok')], opts()).jsonl;
    writeClaudeTranscript(root, 'sid-2', a);
    writeClaudeTranscript(root, 'sid-2', b);
    expect(readFileSync(join(root, 'sid-2.jsonl'), 'utf8')).toBe(b);
  });

  it('非法 sessionId 直接拒绝（防路径穿越写坏别人的 transcript）', () => {
    const root = join(tmp, 'proj');
    expect(() => writeClaudeTranscript(root, '../evil', '{}')).toThrow(/invalid claude session id/);
    expect(existsSync(join(tmp, 'evil.jsonl'))).toBe(false);
  });

  it('目录创建失败时抛出（调用方据此回落文本种子，绝不静默）', () => {
    // 拿一个普通文件当父目录：mkdir 必失败
    const blocker = join(tmp, 'blocker');
    writeFileSync(blocker, 'x');
    expect(() => writeClaudeTranscript(join(blocker, 'projects'), 'sid-3', '{}\n')).toThrow();
  });

  it('claudeTranscriptSupported：v1 恒 true（真值以探针为准，单点收口）', () => {
    expect(claudeTranscriptSupported()).toBe(true);
  });

  it('★ 空产物不落盘（0 字节 transcript = CLI 判 invalidHeader → 静默降级新会话）', () => {
    // `encodeClaudeTranscript` 在历史全是跳过项时返回 jsonl:''（见上行范式）；
    // 旧实现照样 writeFileSync+rename，落出一个 0 字节的 .jsonl —— CLI resume 读它
    // 必判 invalidHeader，静默开新会话（历史凭空丢）。唯一写盘出口必须拒绝它
    // （codec 的 materialize 走的就是这里 → 调用方记账 + 回落文本种子）。
    expect(encodeClaudeTranscript([{ kind: 'thinking', id: 'k', turnId: 1, text: '想', streaming: false, createdAt: 1 }], opts()).jsonl).toBe('');
    const root = join(tmp, 'proj-empty');
    expect(() => writeClaudeTranscript(root, 'sid-0', '')).toThrow(/empty claude transcript/i);
    // 拒绝发生在任何写盘之前：目录都没建、更没有任何 .jsonl（含 .tmp 残留）
    expect(existsSync(root)).toBe(false);
  });
});

describe('子代理（Task）卡：目标 + 结果随行、内部过程不带', () => {
  /** 单卡 → 写出的 tool_use / tool_result 块（本档的新映射断言用）。 */
  const blocksOf = (m: UnifiedMessage) => {
    const lines = parseLines(encodeClaudeTranscript([m], opts()).jsonl);
    return {
      lines,
      use: lines.find((l) => l.message?.content?.[0]?.type === 'tool_use')?.message.content[0],
      result: lines.find((l) => l.message?.content?.[0]?.type === 'tool_result')?.message.content[0],
    };
  };
  /** 子代理卡（claude 侧的真实形态：toolKind='task' + taskPrompt + 角色徽标）。 */
  const subMsg = (over: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>> = {}): UnifiedMessage =>
    toolMsg({
      toolCallId: 'toolu_task1',
      toolKind: 'task',
      toolName: 'Task',
      title: '清点导出点',
      content: { taskPrompt: '把 src 下所有 export 点列出来', subagent: { agentType: 'Explore' } },
      ...over,
    });

  it('★ 目标写进 tool_use（Task 的真实入参形状）—— taskPrompt → input.prompt、标题 → description、角色 → subagent_type', () => {
    const { use } = blocksOf(subMsg());
    expect(use).toEqual({
      type: 'tool_use',
      id: 'toolu_task1',
      name: 'Task',
      input: { description: '清点导出点', prompt: '把 src 下所有 export 点列出来', subagent_type: 'Explore' },
    });
  });

  it('★ 结果写进配对的 tool_result（id 一致、紧跟其后）', () => {
    const { lines, use, result } = blocksOf(subMsg({ content: { taskPrompt: '盘点', text: '共 42 个导出点' } }));
    const useRow = lines.find((l) => l.message?.content?.[0]?.type === 'tool_use');
    const resultRow = lines.find((l) => l.message?.content?.[0]?.type === 'tool_result');
    expect(use.name).toBe('Task');
    expect(result).toEqual({ type: 'tool_result', tool_use_id: 'toolu_task1', content: '共 42 个导出点' });
    expect(lines.indexOf(resultRow)).toBe(lines.indexOf(useRow) + 1);
    expect(resultRow.parentUuid).toBe(useRow.uuid);
  });

  it('★ 结果全文不截断（>20k 字符原样落地 —— 与普通工具卡同一口径）', () => {
    const long = `HEAD${'x'.repeat(25_000)}TAIL`;
    const { result } = blocksOf(subMsg({ content: { taskPrompt: '盘点', text: long } }));
    expect(result.content).toBe(long);
    expect(result.content).toHaveLength(4 + 25_000 + 4);
  });

  it('任务书缺失 → 如实标注「（任务书缺失）」，不伪造任务书；并计入 stats.extra', () => {
    const { jsonl, stats } = encodeClaudeTranscript(
      [subMsg({ content: { taskPromptMissing: true, subagent: { agentType: 'Explore' } } })],
      opts(),
    );
    const use = parseLines(jsonl).find((l) => l.message?.content?.[0]?.type === 'tool_use').message.content[0];
    expect(use.input.prompt).toBe('（任务书缺失）');
    // 角色与标题照旧带上（缺的只有任务书本身）
    expect(use.input.subagent_type).toBe('Explore');
    expect(stats.extra).toEqual({ subagentCards: 1, subagentPromptMissing: 1, subagentPromptTruncated: 0 });
  });

  it('任务书已截断 → 正文尾附「（任务书已截断）」标注（不静默、不装作完整）', () => {
    const { jsonl, stats } = encodeClaudeTranscript(
      [subMsg({ content: { taskPrompt: '头…尾', taskPromptTruncated: true } })],
      opts(),
    );
    const use = parseLines(jsonl).find((l) => l.message?.content?.[0]?.type === 'tool_use').message.content[0];
    expect(use.input.prompt).toBe('头…尾\n\n（任务书已截断）');
    expect(stats.extra).toEqual({ subagentCards: 1, subagentPromptMissing: 0, subagentPromptTruncated: 1 });
  });

  it('opencode 形态的子代理卡（toolKind=other，只有 taskPrompt）也被认出（跨引擎判据）', () => {
    // opencode 的 mapToolKind 没有 task 分支（OpencodeAdapter.ts:2164 → 'other'），
    // 只靠 toolKind 判会漏掉这批卡。
    const { use } = blocksOf(toolMsg({ toolKind: 'other', title: 'task', content: { taskPrompt: '盘点 cron' } }));
    expect(use.name).toBe('Task');
    expect(use.input.prompt).toBe('盘点 cron');
  });

  it('子代理的内部过程（progress.transcript）**不写**进 transcript', () => {
    const { jsonl } = encodeClaudeTranscript(
      [
        subMsg({
          content: {
            taskPrompt: '盘点',
            text: '结果摘要',
            progress: {
              line: '读文件',
              transcript: [
                { seq: 1, kind: 'text', text: '子代理内部推理正文', ts: 1 },
                { seq: 2, kind: 'tool_call', text: 'Read', input: '{"file_path":"a.ts"}', ts: 2 },
              ],
            },
          },
        }),
      ],
      opts(),
    );
    expect(jsonl).toContain('结果摘要');
    expect(jsonl).not.toContain('子代理内部推理正文');
    expect(jsonl).not.toContain('"file_path"');
  });

  it('后台子代理卡（in_progress + background/receipt）：目标照带、结果按「派发回执」如实标注', () => {
    const { jsonl } = encodeClaudeTranscript(
      [subMsg({ status: 'in_progress', content: { taskPrompt: '后台盘点', background: true, receipt: true } })],
      opts(),
    );
    const use = parseLines(jsonl).find((l) => l.message?.content?.[0]?.type === 'tool_use').message.content[0];
    const result = parseLines(jsonl).find((l) => l.message?.content?.[0]?.type === 'tool_result').message.content[0];
    expect(use.name).toBe('Task');
    expect(use.input.prompt).toBe('后台盘点');
    // `receipt === true` 优先于「未完成标记」：这张卡只有派发受理这一步，如实说
    // 「结果未回传」比笼统的「未完成/被中断」更准（回执守卫见 ./subagentCard）。
    expect(result.content).toBe('（派发回执：结果未回传）');
    expect(result.tool_use_id).toBe('toolu_task1');
  });

  it('★ 回执**带正文**（receipt + text）→ 结果仍是「派发回执：结果未回传」+ 回执原文，不得把回执文案本身当结果（旧实现「正文判在前」在本条上必然假绿）', () => {
    // 真实生产者在终态**仍带**这段回执文案，所以只防「回执且无正文」等于没防：
    // 回执文案一旦被当成产出交给下游模型，就是谎报「活儿干完且有产出」。
    const receiptText = 'Background task task-7 complete.';
    const { jsonl } = encodeClaudeTranscript(
      [
        subMsg({
          status: 'in_progress',
          content: { taskPrompt: '后台盘点', background: true, receipt: true, text: receiptText },
        }),
      ],
      opts(),
    );
    const lines = parseLines(jsonl);
    const result = lines.find((l) => l.message?.content?.[0]?.type === 'tool_result').message.content[0];
    expect(result.content).toBe(`（派发回执：结果未回传）\n\n${receiptText}`);
    expect(result.content).not.toBe(receiptText); // ← 旧实现的返回值
    expect(result.tool_use_id).toBe('toolu_task1');
    // 目标照带（回执卡的入参不受结果口径影响）。
    const use = lines.find((l) => l.message?.content?.[0]?.type === 'tool_use').message.content[0];
    expect(use.input.prompt).toBe('后台盘点');
  });

  it('非子代理卡行为不变：普通工具卡照旧、且不产生子代理计数（不给每个会话挂恒 0 噪声）', () => {
    const { jsonl, stats } = encodeClaudeTranscript(
      [userMsg('跑一下'), toolMsg({ toolKind: 'execute', title: 'ls', content: { text: 'a.txt' } })],
      opts(),
    );
    expect(parseLines(jsonl).find((l) => l.message?.content?.[0]?.type === 'tool_use').message.content[0]).toEqual({
      type: 'tool_use',
      id: 'toolu_1',
      name: 'Bash',
      input: { command: 'ls' },
    });
    expect(stats.extra).toBeUndefined();
  });
});
