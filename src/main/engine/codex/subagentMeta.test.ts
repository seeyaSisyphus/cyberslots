/**
 * codex 子代理元数据取证回归单测（纯函数，无 electron / 无 fs / 无 rpc）。
 *
 * 每个 describe 的判据都对应一条**真机实证**（2026-10-04，本机 174 份子线程 rollout +
 * 安装版 codex-cli 0.160.0 的 thread/list 实测），并配「退化实现必须判红」的反向锚点。
 */
import { describe, expect, it } from 'vitest';

import {
  extractSubagentTaskPrompt,
  isForkedRolloutHead,
  isInsideCodexHome,
  parseThreadListMeta,
} from './subagentMeta';

/** 真实信封（字段取自 rollout `response_item/agent_message` 实测形状）。 */
function envelope(taskName: string, payload: string): string {
  return [
    'Message Type: NEW_TASK',
    `Task name: ${taskName}`,
    'Sender: /root',
    'Payload:',
    payload,
  ].join('\n');
}

function agentMessageLine(taskName: string, payload: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    timestamp: '2026-10-04T05:33:24.089Z',
    ordinal: 9,
    type: 'response_item',
    payload: {
      type: 'agent_message',
      id: 'amsg_1',
      author: '/root',
      recipient: taskName,
      content: [{ type: 'input_text', text: envelope(taskName, payload) }],
      ...extra,
    },
  });
}

function sessionMetaLine(): string {
  return JSON.stringify({ type: 'session_meta', payload: { id: 'x', parent_thread_id: 'p' } });
}

describe('extractSubagentTaskPrompt：认领键 = Task name ≡ agent_path', () => {
  it('基本形态：命中则返回 Payload 之后的全文（不含信封头）', () => {
    const text = [sessionMetaLine(), agentMessageLine('/root/review_x', '仓库：D:\\repo\n只读评审。')].join('\n');
    expect(extractSubagentTaskPrompt(text, '/root/review_x')).toBe('仓库：D:\\repo\n只读评审。');
  });

  it('★ 反向锚点：`type:"message"` 的 developer 模板不得假命中（真实 decoy 形态）', () => {
    // 实测形态（rollout-…-7a52 第 40 行）：子线程 developer 指令模板里就写着这套信封格式，
    // 且**同时带 `Task name:` 与 `Payload:` 行** —— 光靠 Task name 全等挡不住它，
    // 必须同时要求 `type==='response_item'` && `payload.type==='agent_message'` && 行首 NEW_TASK。
    // 变异自检（复审实测口径）：去掉 `payload.type` 门 / 去掉行首 `^` 锚 / 不做 Payload 截取，
    // 本条都必须判红 —— decoy 的 Task name 与目标**故意写成一致**，让结构门成为唯一防线。
    const decoy = JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'developer',
        content: [
          {
            type: 'input_text',
            text: [
              'You will receive messages in the analysis channel in the form:',
              '```',
              'Message Type: NEW_TASK | MESSAGE | FINAL_ANSWER',
              'Task name: /root/real',
              'Sender: <author>',
              'Payload:',
              '<payload text>',
              '```',
            ].join('\n'),
          },
        ],
      },
    });
    const text = [decoy, agentMessageLine('/root/real', '真任务书')].join('\n');
    // 只做子串匹配 / 不校验 payload.type 的退化实现会返回 '<payload text>'。
    expect(extractSubagentTaskPrompt(text, '/root/real')).toBe('真任务书');
  });

  it('★ 反向锚点：agent_message 正文里**引用**信封格式时不得假命中（行首锚的唯一防线）', () => {
    // 真实形态：后续 `MESSAGE` 型通信的正文里引用/复述 NEW_TASK 格式（含 Task name 与
    // Payload 行）。此时 type 门**挡不住**（它确实是 agent_message）—— 唯一防线是
    // 「NEW_TASK 必须在正文**行首**」。变异自检：去掉 `NEW_TASK_HEAD` 的行首 `^` 锚，本条判红。
    const quoted = JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'agent_message',
        author: '/root',
        recipient: '/root/real',
        content: [
          {
            type: 'input_text',
            text: [
              'Message Type: MESSAGE',
              'Task name: /root/real',
              'Sender: /root',
              'Payload:',
              '收到你的消息。格式回顾：',
              'Message Type: NEW_TASK',
              'Task name: /root/real',
              'Sender: /root',
              'Payload:',
              '这是被引用的格式示例，不是真任务书',
            ].join('\n'),
          },
        ],
      },
    });
    expect(extractSubagentTaskPrompt(quoted, '/root/real')).toBeUndefined();
  });

  it('★ fork 型：父历史重放的 agent_message 在前，必须认领 Task name 匹配的那条', () => {
    const replayed = agentMessageLine('/root/parent_task', '父会话历史里的旧派发');
    const real = agentMessageLine('/root/fork_child', '本次派发书');
    const text = [sessionMetaLine(), replayed, real].join('\n');
    expect(extractSubagentTaskPrompt(text, '/root/fork_child')).toBe('本次派发书');
    // 取「第一条 agent_message」的退化实现会返回旧派发 → 下面这条判红。
    expect(extractSubagentTaskPrompt(text, '/root/fork_child')).not.toBe('父会话历史里的旧派发');
  });

  it('★ 同 agent_path 多条 NEW_TASK（followup 复用）时取第一条匹配', () => {
    const first = agentMessageLine('/root/t', '第一次派发');
    const second = agentMessageLine('/root/t', '第二次派发');
    expect(extractSubagentTaskPrompt([first, second].join('\n'), '/root/t')).toBe('第一次派发');
  });

  it('agentPath 缺失 / 不匹配 → undefined（宁缺勿假，绝不返回别的子代理的任务书）', () => {
    const text = agentMessageLine('/root/a', '任务书');
    expect(extractSubagentTaskPrompt(text, '')).toBeUndefined();
    expect(extractSubagentTaskPrompt(text, '   ')).toBeUndefined();
    expect(extractSubagentTaskPrompt(text, '/root/b')).toBeUndefined();
  });

  it('畸形 JSON / 残行 / 非 NEW_TASK 一律跳过，不抛错', () => {
    const text = [
      '{"type":"response_item","payload":{', // 流式读取的尾部截断残行
      'not json at all',
      agentMessageLine('/root/x', '正文'),
    ].join('\n');
    expect(extractSubagentTaskPrompt(text, '/root/x')).toBe('正文');
    expect(extractSubagentTaskPrompt('', '/root/x')).toBeUndefined();
  });

  it('Payload 后为空 → undefined（不产出空任务书）', () => {
    expect(extractSubagentTaskPrompt(agentMessageLine('/root/e', '   '), '/root/e')).toBeUndefined();
  });

  it('★ 数据层不截断：跨过历史刀口（64KB）仍逐字全文', () => {
    const body = `HEAD${'x'.repeat(70 * 1024)}TAIL`;
    const got = extractSubagentTaskPrompt(agentMessageLine('/root/big', body), '/root/big');
    expect(got).toBe(body);
    expect(got?.length).toBe(body.length);
    expect(got).not.toContain('…');
  });

  it('content 为纯字符串形态同样支持（引擎两种形态都出现过）', () => {
    const line = JSON.stringify({
      type: 'response_item',
      payload: { type: 'agent_message', content: envelope('/root/s', '字符串形态') },
    });
    expect(extractSubagentTaskPrompt(line, '/root/s')).toBe('字符串形态');
  });
});

describe('parseThreadListMeta：thread/list → 子代理元数据索引', () => {
  const thread = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: '01a10567-1340',
    parentThreadId: '01a10289-2ff2',
    agentRole: 'default',
    model: 'wb/g:deepseek-flash',
    path: 'C:\\Users\\me\\.codex\\sessions\\2026\\10\\04\\rollout-x.jsonl',
    source: {
      subAgent: {
        thread_spawn: {
          parent_thread_id: '01a10289-2ff2',
          depth: 1,
          agent_path: '/root/review_plan_protocol',
          agent_nickname: 'Lovelace',
          agent_role: 'default',
        },
      },
    },
    ...over,
  });

  it('取出 model / role / path / agentPath 四件套', () => {
    const out = parseThreadListMeta({ data: [thread()], nextCursor: null });
    expect(out).toEqual([
      {
        threadId: '01a10567-1340',
        model: 'wb/g:deepseek-flash',
        role: 'default',
        rolloutPath: 'C:\\Users\\me\\.codex\\sessions\\2026\\10\\04\\rollout-x.jsonl',
        agentPath: '/root/review_plan_protocol',
      },
    ]);
  });

  it('★ 缺 parentThreadId 的条目必须丢弃（旧版引擎忽略未知过滤参数会把全部线程倒回来）', () => {
    const out = parseThreadListMeta({ data: [thread({ parentThreadId: undefined }), thread({ id: 'keep' })] });
    expect(out.map((t) => t.threadId)).toEqual(['keep']);
  });

  it('字段缺失不编造（model/role/path 可缺席；空串按缺失处理）', () => {
    const out = parseThreadListMeta({
      data: [thread({ model: '', agentRole: '  ', path: null, source: undefined })],
    });
    expect(out[0]).toEqual({ threadId: '01a10567-1340' });
  });

  it('非对象 / 非数组 / 空响应 → 空数组，不抛错', () => {
    expect(parseThreadListMeta(undefined)).toEqual([]);
    expect(parseThreadListMeta({})).toEqual([]);
    expect(parseThreadListMeta({ data: 'nope' })).toEqual([]);
    expect(parseThreadListMeta({ data: [null, 1, 'x'] })).toEqual([]);
  });

  it('★ Guardian 审查线程（source.subAgent.other === "guardian"）被剔除（防幻影子代理元数据）', () => {
    // codex ≥0.163 起 Guardian 审查线程会落库（state DB 的 recent 列表按同一 source
    // 字面量排除，TUI 也拒绝 resume 它们）；它们挂在被审线程之下，会混进
    // thread/list { parentThreadId } 的结果 —— 必须在此剔除。
    const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
      id: '01a10567-1340',
      parentThreadId: '01a10567-0000',
      model: 'gpt-5',
      path: 'C:\\Users\\me\\.codex\\sessions\\2026\\x.jsonl',
      source: { subAgent: { thread_spawn: { agent_path: '/root/x' } } },
      ...over,
    });
    const out = parseThreadListMeta({
      data: [row(), row({ id: 'g-1', source: { subAgent: { other: 'guardian' } } })],
    });
    expect(out.map((m) => m.threadId)).toEqual(['01a10567-1340']);
    expect(out[0]?.agentPath).toBe('/root/x');
  });
});

describe('isForkedRolloutHead：fork 型派发判定（thread/list 判不出来，只能看 rollout 首行）', () => {
  it('★ fork 型：首行 session_meta 带 forked_from_id（实测形状）', () => {
    const head = JSON.stringify({
      type: 'session_meta',
      payload: { id: '01a10227-7a52', session_id: '01a10227-0041', forked_from_id: '01a10227-0041-767e-8b1f', parent_thread_id: '01a10227-0041-767e-8b1f' },
    });
    expect(isForkedRolloutHead([head, '{"type":"session_meta","payload":{"id":"parent"}}'].join('\n'))).toBe(true);
  });

  it('非 fork 型：首行 session_meta 无 forked_from_id', () => {
    const head = JSON.stringify({
      type: 'session_meta',
      payload: { id: '01a10567-1340', session_id: '01a10567-1340', parent_thread_id: '01a10289-2ff2' },
    });
    expect(isForkedRolloutHead(head + '\n')).toBe(false);
  });

  it('★ 反面：`forkedFromId` 字段在 thread/list 里恒为 null，不可用作判据（本判据只看 rollout）', () => {
    // 实测：8 条子线程的 thread/list 响应 forkedFromId 全为 null；`sessionId !== id`
    // 也不成立（fork 线程 01a10227-7a52 的 sessionId 就是它自己）。
    expect(isForkedRolloutHead('')).toBe(false);
    expect(isForkedRolloutHead('not json\n')).toBe(false);
    expect(isForkedRolloutHead('{"type":"response_item","payload":{}}\n')).toBe(false);
  });
});

describe('isInsideCodexHome：rollout 读盘边界', () => {
  const HOME = 'C:\\Users\\me\\.codex';

  it('home 之下（含子目录）放行；大小写与分隔符不敏感', () => {
    expect(isInsideCodexHome('C:\\Users\\me\\.codex\\sessions\\2026\\x.jsonl', HOME)).toBe(true);
    expect(isInsideCodexHome('c:/users/me/.codex/sessions/2026/x.jsonl', HOME)).toBe(true);
    expect(isInsideCodexHome(HOME, HOME)).toBe(true);
  });

  it('★ 越界路径一律拒（防「引擎回报任意路径 → 读任意文件」）', () => {
    expect(isInsideCodexHome('C:\\Users\\me\\.codex-evil\\x.jsonl', HOME)).toBe(false);
    expect(isInsideCodexHome('C:\\Windows\\System32\\config\\SAM', HOME)).toBe(false);
    expect(isInsideCodexHome('D:\\elsewhere\\x.jsonl', HOME)).toBe(false);
    expect(isInsideCodexHome('', HOME)).toBe(false);
    expect(isInsideCodexHome('C:\\Users\\me\\.codex\\..\\..\\secret.txt', HOME)).toBe(false);
  });

  it('home 自身为空 → 一律拒（不把整个盘当允许面）', () => {
    expect(isInsideCodexHome('C:\\any\\x.jsonl', '')).toBe(false);
  });

  it('★ POSIX 绝对路径（Linux/macOS）：前导 `/` 必须保留（否则守卫恒 false → 取证整条死掉）', () => {
    // 2026-10-16 于 Linux 实测钉出：折叠循环把前导空段丢掉 → `/home/u/...` 归一成
    // `home/u/...`，与带前导斜杠的 home 永不相等 → 所有 rollout 读取被误拒。
    const POSIX_HOME = '/home/me/.codex';
    expect(isInsideCodexHome('/home/me/.codex/sessions/2026/x.jsonl', POSIX_HOME)).toBe(true);
    expect(isInsideCodexHome(POSIX_HOME, POSIX_HOME)).toBe(true);
    expect(isInsideCodexHome('/home/me/.codex-evil/x.jsonl', POSIX_HOME)).toBe(false);
    expect(isInsideCodexHome('/tmp/elsewhere/x.jsonl', POSIX_HOME)).toBe(false);
    expect(isInsideCodexHome('/home/me/.codex/../secret', POSIX_HOME)).toBe(false);
    expect(isInsideCodexHome('/home/me/.codex/a/../../secret', POSIX_HOME)).toBe(false);
  });
});
