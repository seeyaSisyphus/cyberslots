#!/usr/bin/env node
/**
 * 探针：claude 原生 transcript（~/.claude/projects/<slug>/<sid>.jsonl）的
 * **可合成性**判定 —— 跨引擎交接「原生格式 codec」的可行性闸门。
 *
 * 背景：切引擎目前把历史压成一份纯文本种子（信息无损但有损结构：没有真
 * tool_use/tool_result 配对、图片只能带视觉转写文本、模型把它当「文档」读）。
 * 上限方案是 codec：把我们的统一消息日志（IR）**合成目标引擎的原生会话文件**，
 * 让新引擎把它当自己的真回合读。同引擎 fork 已经用了「复制真 transcript」
 * （SessionManager.forkClaudeTranscript，实测 CLI 会接受外来 transcript 并在
 * resume 时迁移）——但「复制」不等于「合成」，合成行是否合法必须实测。
 *
 * 模式：
 *   node scripts/probe-claude-transcript-synth.mjs            # schema dump（零副作用）
 *   node scripts/probe-claude-transcript-synth.mjs --blocks   # tool_use/tool_result/image 块范式
 *   node scripts/probe-claude-transcript-synth.mjs --synth    # 合成纯文本回合 + 暗号回忆验证
 *   node scripts/probe-claude-transcript-synth.mjs --synth-tools  # 合成 tool_use/tool_result 回合并验证
 *
 * --synth 判定法（暗号回忆）：往合成历史里塞一个不可能猜到的暗号，然后
 * `claude --resume <合成id> -p "暗号是什么"`；回答里出现暗号 = 引擎真的把合成
 * 历史当上下文读了（而不是忽略文件另起新会话）。
 *
 * 副作用：会在 ~/.claude/projects/<临时目录slug>/ 下留一份合成 jsonl（探针证据，
 * 路径会打印出来）；不触碰任何既有 transcript。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const PROJECTS = join(homedir(), '.claude', 'projects');
const SYNTH = process.argv.includes('--synth');

/** 解析 CLI 可执行体（对齐 resolveClaude 的候选顺序）。Windows 上 PATH shim 是
 *  `claude.cmd`，Node 直接 spawn('claude') 不套 PATHEXT 会 ENOENT —— 故命中
 *  shim 时必须 shell:true（仓库适配器同口径）。 */
function resolveCli() {
  const cands = [
    process.env.CLAUDE_CLI,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'claude', 'claude.exe') : undefined,
    process.env.APPDATA ? join(process.env.APPDATA, 'npm', 'claude.cmd') : undefined,
    join(homedir(), '.local', 'bin', 'claude'),
    'claude',
  ].filter(Boolean);
  for (const c of cands) {
    if (c === 'claude') return { command: c, shell: true, label: 'claude (PATH shim)' };
    if (existsSync(c)) return { command: c, shell: c.endsWith('.cmd') || c.endsWith('.bat'), label: c };
  }
  return { command: 'claude', shell: true, label: 'claude (PATH shim)' };
}

/** CLI 的 project slug 规则：非字母数字一律替换为 '-'（实测 D:\ai-agent\cyberslots → D--ai-agent-cyberslots）。 */
const slugOf = (dir) => dir.replace(/[^a-zA-Z0-9]/g, '-');

function allTranscripts() {
  if (!existsSync(PROJECTS)) return [];
  const out = [];
  for (const d of readdirSync(PROJECTS)) {
    const dir = join(PROJECTS, d);
    let files = [];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files) out.push(join(dir, f));
  }
  return out.sort((a, b) => statSync(b).size - statSync(a).size);
}

function schemaDump() {
  const files = allTranscripts().slice(0, 3);
  if (!files.length) {
    console.log(`没有找到 transcript（${PROJECTS} 不存在或为空）`);
    return;
  }
  for (const f of files) {
    const lines = readFileSync(f, 'utf8').split('\n').filter(Boolean);
    const keys = new Map();
    const types = new Map();
    const roles = new Map();
    const blocks = new Map();
    for (const raw of lines) {
      let o;
      try {
        o = JSON.parse(raw);
      } catch {
        continue;
      }
      for (const k of Object.keys(o)) keys.set(k, (keys.get(k) ?? 0) + 1);
      types.set(o.type ?? '<none>', (types.get(o.type ?? '<none>') ?? 0) + 1);
      const msg = o.message;
      if (msg) {
        roles.set(msg.role ?? '<none>', (roles.get(msg.role ?? '<none>') ?? 0) + 1);
        const content = Array.isArray(msg.content) ? msg.content : [];
        for (const b of content) blocks.set(b?.type ?? '<none>', (blocks.get(b?.type ?? '<none>') ?? 0) + 1);
        for (const k of Object.keys(msg)) keys.set(`message.${k}`, 1);
      }
    }
    console.log(`── ${f.replace(PROJECTS, '~/.claude/projects')}`);
    console.log(`   行数 ${lines.length} / ${(statSync(f).size / 1024).toFixed(0)} KB`);
    console.log(`   type: ${[...types].map(([k, v]) => `${k}×${v}`).join(' ')}`);
    console.log(`   message.role: ${[...roles].map(([k, v]) => `${k}×${v}`).join(' ')}`);
    console.log(`   content 块: ${[...blocks].map(([k, v]) => `${k}×${v}`).join(' ')}`);
    console.log(`   顶层键（出现次数）: ${[...keys].sort().map(([k, v]) => `${k}:${v}`).join(' ')}`);
    // 首条 user 行原样打出（合成器的模板来源）。
    const firstUser = lines.map((l) => JSON.parse(l)).find((o) => o.type === 'user');
    if (firstUser) console.log(`   首条 user 行范式: ${JSON.stringify(firstUser).slice(0, 700)}`);
    const firstAsst = lines.map((l) => JSON.parse(l)).find((o) => o.type === 'assistant');
    if (firstAsst) console.log(`   首条 assistant 行范式: ${JSON.stringify(firstAsst).slice(0, 700)}`);
    console.log();
  }
}

function synthTest() {
  const ref = allTranscripts()[0];
  if (!ref) throw new Error('需要至少一份真实 transcript 作为字段范式来源');
  const refLines = readFileSync(ref, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const refVersion = refLines.find((o) => o.version)?.version ?? '2.0.0';
  const refModel = refLines.find((o) => o.type === 'assistant' && o.message?.model)?.message.model ?? 'claude-sonnet-4-5';

  const cwd = join(process.env.TEMP || '/tmp', `probe-claude-synth-${randomUUID().slice(0, 6)}`);
  mkdirSync(cwd, { recursive: true });
  const slug = slugOf(cwd);
  const dir = join(PROJECTS, slug);
  mkdirSync(dir, { recursive: true });
  const sid = randomUUID();
  const file = join(dir, `${sid}.jsonl`);

  const CODEWORD = `蓝鲸-${Math.floor(1000 + Math.random() * 9000)}`;
  const now = Date.now();
  const base = { cwd, sessionId: sid, version: refVersion, gitBranch: '', userType: 'external', isSidechain: false };
  const u1 = randomUUID();
  const a1 = randomUUID();
  const lines = [
    {
      parentUuid: null,
      ...base,
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: `请记住暗号：${CODEWORD}。只回 OK。` }] },
      uuid: u1,
      timestamp: new Date(now).toISOString(),
    },
    {
      parentUuid: u1,
      ...base,
      type: 'assistant',
      message: {
        id: `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        type: 'message',
        role: 'assistant',
        model: refModel,
        content: [{ type: 'text', text: `OK，我记住了：${CODEWORD}` }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 12 },
      },
      uuid: a1,
      timestamp: new Date(now + 1000).toISOString(),
    },
  ];
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  console.log(`合成 transcript: ${file}`);
  console.log(`暗号: ${CODEWORD} · 模型字段: ${refModel} · version: ${refVersion}`);

  const cli = resolveCli();
  console.log(`CLI: ${cli.label}（shell=${cli.shell}）`);
  const res = spawnSync(cli.command, ['--resume', sid, '-p', '刚才我让你记的暗号是什么？只回答暗号本身。'], {
    cwd,
    encoding: 'utf8',
    timeout: 180_000,
    shell: cli.shell,
  });
  let out = res.stdout ?? '';
  const err = `${res.stderr ?? ''}${res.error ? res.error.message : ''}`;
  const recalled = out.includes(CODEWORD) || err.includes(CODEWORD);
  console.log(`\n判定: ${recalled ? 'PASS —— 引擎接受了合成历史（暗号被回忆）' : 'FAIL —— 合成历史未被采纳'}`);
  console.log(`原始输出(前 600): ${JSON.stringify((out || err).slice(0, 600))}`);
  if (!recalled) {
    console.log('→ 结论：claude 侧「合成 transcript」不可行（或字段不完整）；跨引擎交接仍应走文本种子通道。');
  } else {
    console.log('→ 结论：claude 侧可行 —— codec 可把 IR 合成为原生会话，实现真回合/原图交接。');
  }
}

function blocksDump() {
  const ref = allTranscripts()[0];
  const lines = readFileSync(ref, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const seen = new Set();
  for (const o of lines) {
    const content = Array.isArray(o.message?.content) ? o.message.content : [];
    for (const b of content) {
      if (b?.type && b.type !== 'text' && !seen.has(b.type)) {
        seen.add(b.type);
        console.log(`── content 块 ${b.type}（行 type=${o.type}）`);
        console.log(`   ${JSON.stringify(b).slice(0, 900)}`);
      }
    }
    if (o.toolUseResult && !seen.has('__toolUseResult')) {
      seen.add('__toolUseResult');
      console.log('── user 行的 toolUseResult 字段范式');
      console.log(`   ${JSON.stringify({ type: o.type, toolUseResult: o.toolUseResult, sourceToolAssistantUUID: o.sourceToolAssistantUUID }).slice(0, 900)}`);
    }
  }
}

function synthToolsTest() {
  const ref = allTranscripts()[0];
  const refLines = readFileSync(ref, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const refVersion = refLines.find((o) => o.version)?.version ?? '2.0.0';
  const refModel = refLines.find((o) => o.type === 'assistant' && o.message?.model)?.message.model ?? 'claude-sonnet-4-5';
  const cwd = join(process.env.TEMP || '/tmp', `probe-claude-synth-tools-${randomUUID().slice(0, 6)}`);
  mkdirSync(cwd, { recursive: true });
  const dir = join(PROJECTS, slugOf(cwd));
  mkdirSync(dir, { recursive: true });
  const sid = randomUUID();
  const file = join(dir, `${sid}.jsonl`);
  const WORD = `工具暗号-${Math.floor(1000 + Math.random() * 9000)}`;
  const now = Date.now();
  const base = { cwd, sessionId: sid, version: refVersion, gitBranch: '', userType: 'external', isSidechain: false };
  const u1 = randomUUID();
  const a1 = randomUUID();
  const u2 = randomUUID();
  const a2 = randomUUID();
  const toolId = `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const lines = [
    { parentUuid: null, ...base, type: 'user', message: { role: 'user', content: [{ type: 'text', text: '跑一条命令看看输出。' }] }, uuid: u1, timestamp: new Date(now).toISOString() },
    {
      parentUuid: u1,
      ...base,
      type: 'assistant',
      message: {
        id: `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        type: 'message',
        role: 'assistant',
        model: refModel,
        content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: `echo ${WORD}` } }],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 20 },
      },
      uuid: a1,
      timestamp: new Date(now + 1000).toISOString(),
    },
    {
      parentUuid: a1,
      ...base,
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: `${WORD}\n` }] },
      toolUseResult: { stdout: `${WORD}\n`, stderr: '', interrupted: false, isImage: false },
      sourceToolAssistantUUID: a1,
      uuid: u2,
      timestamp: new Date(now + 2000).toISOString(),
    },
    {
      parentUuid: u2,
      ...base,
      type: 'assistant',
      message: {
        id: `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        type: 'message',
        role: 'assistant',
        model: refModel,
        content: [{ type: 'text', text: `命令输出是 ${WORD}` }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 30, output_tokens: 15 },
      },
      uuid: a2,
      timestamp: new Date(now + 3000).toISOString(),
    },
  ];
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  console.log(`合成 transcript（含 tool_use/tool_result）: ${file}`);
  console.log(`工具输出暗号: ${WORD}`);
  const cli = resolveCli();
  const res = spawnSync(cli.command, ['--resume', sid, '-p', '刚才那条命令的输出是什么？只回答输出内容本身。'], {
    cwd,
    encoding: 'utf8',
    timeout: 180_000,
    shell: cli.shell,
  });
  const out = `${res.stdout ?? ''}`;
  const err = `${res.stderr ?? ''}${res.error ? res.error.message : ''}`;
  const ok = out.includes(WORD) || err.includes(WORD);
  console.log(`\n判定: ${ok ? 'PASS —— tool_use/tool_result 回合被接受' : 'FAIL —— 工具回合未被采纳（codec 应退化为纯文本回合）'}`);
  console.log(`原始输出(前 400): ${JSON.stringify((out || err).slice(0, 400))}`);
}

if (SYNTH) synthTest();
else if (process.argv.includes('--synth-tools')) synthToolsTest();
else if (process.argv.includes('--blocks')) {
  console.log(`transcript 根目录: ${PROJECTS}\n`);
  blocksDump();
}
else {
  console.log(`transcript 根目录: ${PROJECTS}\n`);
  schemaDump();
  console.log('下一步：node scripts/probe-claude-transcript-synth.mjs --synth');
}
