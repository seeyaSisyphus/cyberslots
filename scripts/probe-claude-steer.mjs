/**
 * probe-claude-steer.mjs — Claude Code CLI「回合内插话（steer）」协议实测探针。
 *
 * 背景：docs/features/04-features/04-05-send-queue-steer.md 记的 2.1.220 结论是
 * 「运行中发 user 消息 = 排队到下一工具边界，近似注入需改回合状态机，暂保持降级」。
 * 上游 2.1.275+ 起把「排队命令的命运」显式发到 stdout（init 能力位
 * msg_lifecycle_v1 / interrupt_cancel_queued_v1 / interrupt_send_now_v1 +
 * system/command_lifecycle 帧），使「这条 steer 到底进没进当前回合」第一次可判定。
 *
 * 本探针只做**只读观测**（不写产品代码），回答四个地面真值问题：
 *   Q1 init 帧里能力位的**确切字段名与形状**（不能靠版本嗅探，要 feature-detect）。
 *   Q2 工具执行中写第二条 user 消息（带 uuid）→ 是否有 command_lifecycle 帧？
 *      信封是 `type:'command_lifecycle'` 还是 `type:'system',subtype:'command_lifecycle'`？
 *      state 序列是什么？是否在**本回合 result 之前** started（= 真插队）？
 *   Q3 纯文本回合（无工具）中写 steer → 是否另起一个回合（result 数 = 2）？
 *   Q4 control_request{interrupt,cancel_queued:true} 的回执形状（cancelled/still_queued）。
 *
 * 用法：node scripts/probe-claude-steer.mjs [q1|q2|q3|q4|all]
 * 证据落盘：.dev/probe-claude-steer/<phase>.jsonl（逐帧原始 NDJSON）
 */

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const PHASE = (process.argv[2] ?? 'all').toLowerCase();
const OUT_DIR = join(process.cwd(), '.dev', 'probe-claude-steer');
mkdirSync(OUT_DIR, { recursive: true });
const CWD = mkdtempSync(join(tmpdir(), 'probe-steer-'));
const MODEL = process.env.PROBE_MODEL ?? 'haiku';

function log(...a) {
  console.log('[probe]', ...a);
}

function spawnClaude(tag) {
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--include-partial-messages',
    '--verbose',
    '--permission-prompt-tool', 'stdio',
    '--permission-mode', 'bypassPermissions',
    '--allow-dangerously-skip-permissions',
    // Q2b 起加入：把上行 user 消息回显到 stdout，用于确认 steer 内容真的进了会话
    // （没有它时「模型是否看到」无法从帧流判定）。
    ...(process.env.PROBE_REPLAY === '1' ? ['--replay-user-messages'] : []),
    '--model', MODEL,
  ];
  log(`spawn claude ${args.join(' ')}  (cwd=${CWD})`);
  const child = spawn('claude', args, { cwd: CWD, shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => process.stderr.write('[stderr] ' + d));
  const file = join(OUT_DIR, `${tag}.jsonl`);
  writeFileSync(file, '');
  return { child, file };
}

/** 逐行解析 NDJSON；handler(obj, t0)。 */
function onLines(child, handler) {
  let buf = '';
  const t0 = Date.now();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        console.log('[raw非JSON]', line.slice(0, 200));
        continue;
      }
      handler(obj, t0);
    }
  });
}

const send = (child, obj) => child.stdin.write(JSON.stringify(obj) + '\n');
const userMsg = (text, uuid) => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'text', text }] },
  ...(uuid ? { uuid } : {}),
});

/** 帧摘要（只打关键字段，避免刷屏）。 */
function brief(obj) {
  if (obj.type === 'system') {
    return `system/${obj.subtype}${obj.status ? ':' + obj.status : ''}${
      obj.state ? ` state=${obj.state} cmd=${String(obj.command_uuid ?? '').slice(0, 8)}` : ''
    }`;
  }
  if (obj.type === 'result') return `result(${obj.subtype})`;
  if (obj.type === 'command_lifecycle') return `command_lifecycle state=${obj.state} cmd=${String(obj.command_uuid ?? '').slice(0, 8)}`;
  if (obj.type === 'control_response') return `control_response(${obj.response?.subtype ?? '?'})`;
  return obj.type;
}

// ------------------------------------------------------------------ Q1
async function q1() {
  log('=== Q1: init 能力位字段名 ===');
  const { child, file } = spawnClaude('q1-init');
  let done = false;
  await new Promise((resolve) => {
    onLines(child, (obj, t0) => {
      appendFileSync(file, JSON.stringify(obj) + '\n');
      if (obj.type === 'system' && obj.subtype === 'init') {
        log('init 顶层键:', Object.keys(obj).join(','));
        for (const [k, v] of Object.entries(obj)) {
          if (Array.isArray(v) && v.every((x) => typeof x === 'string')) {
            const caps = v.filter((s) => /_v\d+$/.test(s));
            if (caps.length) log(`  ★ 能力位字段 "${k}" =`, JSON.stringify(caps));
          }
        }
        log('init 全文:', JSON.stringify(obj).slice(0, 2500));
      }
      if (obj.type === 'result' && !done) {
        done = true;
        resolve();
      }
    });
    send(child, userMsg('Reply with exactly: OK'));
  });
  child.stdin.end();
  child.kill();
  log('Q1 完成 →', file);
}

// ------------------------------------------------------------------ Q2
async function q2() {
  log('=== Q2: 工具执行中 steer（带 uuid）===');
  const { child, file } = spawnClaude('q2-steer-in-tool');
  const steerUuid = randomUUID();
  const marks = [];
  let steered = false;
  let results = 0;
  let startedBeforeResult = null;

  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      log('Q2 超时兜底结束');
      resolve();
    }, 180_000);
    onLines(child, (obj, t0) => {
      appendFileSync(file, JSON.stringify(obj) + '\n');
      const ms = Date.now() - t0;
      marks.push({ ms, kind: brief(obj) });
      log(`  +${ms}ms`, brief(obj));

      // 见到 Bash tool_use 就立刻插话（工具执行窗口内）。
      if (!steered && obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
        const hasBash = obj.message.content.some((b) => b.type === 'tool_use' && /bash/i.test(String(b.name)));
        if (hasBash) {
          steered = true;
          const delay = Number(process.env.PROBE_STEER_DELAY_MS ?? 1200);
          setTimeout(() => {
            log(`  >>> 工具执行中写入 steer（uuid=${steerUuid.slice(0, 8)}）`);
            marks.push({ ms: Date.now() - t0, kind: 'STEER-WRITE' });
            send(child, userMsg('Change of plan: instead of the date, reply with exactly PINEAPPLE.', steerUuid));
          }, delay);
        }
      }
      // 观测 command_lifecycle（两种信封都收）
      const isLifecycle =
        obj.type === 'command_lifecycle' ||
        (obj.type === 'system' && obj.subtype === 'command_lifecycle');
      if (isLifecycle && obj.command_uuid === steerUuid) {
        log(`  ★★ lifecycle(${obj.type === 'system' ? 'system/' : ''}) state=${obj.state} @+${ms}ms`);
        if (obj.state === 'started' && startedBeforeResult === null) startedBeforeResult = results === 0;
      }
      if (obj.type === 'result') {
        results += 1;
        log(`  --- result #${results} (subtype=${obj.subtype}) @+${ms}ms`);
        if (results >= 2 || startedBeforeResult !== null) {
          clearTimeout(timer);
          setTimeout(resolve, 1500);
        }
      }
    });
    log('  >>> 首条消息（触发 bash 工具）');
    send(
      child,
      userMsg(
        'You MUST use the Bash tool for this. Run exactly this command with the Bash tool: `sleep 25`. ' +
          'Do not answer from memory, do not use any other tool. After the command finishes, tell me the current time.',
      ),
    );
  });

  log('--- Q2 结论 ---');
  log('steer 是否写出:', steered);
  log('result 帧数:', results, '（1 = 同回合插话；2 = 另起回合）');
  log('lifecycle started 是否早于首个 result:', startedBeforeResult);
  log('时间线:', JSON.stringify(marks.slice(-25), null, 1));
  child.stdin.end();
  child.kill();
  log('Q2 完成 →', file);
}

// ------------------------------------------------------------------ Q3
async function q3() {
  log('=== Q3: 纯文本回合（无工具）中 steer ===');
  const { child, file } = spawnClaude('q3-steer-text');
  const steerUuid = randomUUID();
  let steered = false;
  let results = 0;
  await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(), 120_000);
    onLines(child, (obj, t0) => {
      appendFileSync(file, JSON.stringify(obj) + '\n');
      const ms = Date.now() - t0;
      if (obj.type === 'result') {
        results += 1;
        log(`  --- result #${results} @+${ms}ms`);
      }
      if (!steered && obj.type === 'stream_event') {
        const d = obj.event?.delta;
        if (d?.type === 'text_delta' && String(d.text ?? '').length > 3) {
          steered = true;
          log('  >>> 正文吐字中写入 steer');
          send(child, userMsg('Stop and reply with exactly PINEAPPLE.', steerUuid));
        }
      }
      const isLifecycle = obj.type === 'command_lifecycle' || (obj.type === 'system' && obj.subtype === 'command_lifecycle');
      if (isLifecycle) log(`  ★ lifecycle(${obj.type}) state=${obj.state} cmd=${String(obj.command_uuid).slice(0, 8)}`);
      if (results >= 2) {
        clearTimeout(timer);
        setTimeout(resolve, 1500);
      }
    });
    send(child, userMsg('Count slowly from 1 to 40, one number per line, no tools.'));
  });
  log('--- Q3 结论：result 帧数 =', results, '（2 = 另起回合，与官方文档一致）');
  child.stdin.end();
  child.kill();
  log('Q3 完成 →', file);
}

// ------------------------------------------------------------------ Q4
async function q4() {
  log('=== Q4: interrupt{cancel_queued:true} 回执形状 ===');
  const { child, file } = spawnClaude('q4-cancel-queued');
  const steerUuid = randomUUID();
  let steered = false;
  let asked = false;
  await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(), 150_000);
    onLines(child, (obj, t0) => {
      appendFileSync(file, JSON.stringify(obj) + '\n');
      const ms = Date.now() - t0;
      log(`  +${ms}ms`, brief(obj));
      if (obj.type === 'control_response') {
        log('  ★★ interrupt 回执全文:', JSON.stringify(obj).slice(0, 1200));
      }
      if (!steered && obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
        if (obj.message.content.some((b) => b.type === 'tool_use' && /bash/i.test(String(b.name)))) {
          steered = true;
          setTimeout(() => {
            log('  >>> 写 steer + 立刻发 interrupt{cancel_queued:true}');
            send(child, userMsg('Reply with exactly PINEAPPLE.', steerUuid));
            send(child, {
              type: 'control_request',
              request_id: 'probe-int-' + randomUUID().slice(0, 8),
              request: { subtype: 'interrupt', cancel_queued: true },
            });
            asked = true;
          }, 1000);
        }
      }
      if (asked && obj.type === 'result') {
        clearTimeout(timer);
        setTimeout(resolve, 1500);
      }
    });
    send(child, userMsg('Run this bash command and nothing else: sleep 20. Then say done.'));
  });
  child.stdin.end();
  child.kill();
  log('Q4 完成 →', file);
}

const phases = PHASE === 'all' ? ['q1', 'q2', 'q3', 'q4'] : [PHASE];
for (const p of phases) {
  if (p === 'q1') await q1();
  else if (p === 'q2') await q2();
  else if (p === 'q3') await q3();
  else if (p === 'q4') await q4();
  else log('未知 phase:', p);
}
log('全部完成。证据目录:', OUT_DIR);
