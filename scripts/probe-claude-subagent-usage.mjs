/**
 * probe-claude-subagent-usage.mjs — 判定 **claude 的 `result.usage` 是否已包含
 * 子代理（Task/Agent 工具转发消息）的 API 调用用量**。
 *
 * 为什么要测这个：claude 适配器的回合用量**只**来自最后那条 `result` 帧的
 * `usage`（`ClaudeAdapter.handleResult` → `mergeHeldUsage`）。而子代理每一次
 * API 调用其实带着完整三桶（`message.usage`，随 `parent_tool_use_id` 非空的
 * assistant 消息转发），适配器目前**只**把它当「子代理实时模型」的元数据用，
 * 从不入回合账。
 *
 * 于是有两种互斥可能：
 *   (A) `result.usage` 已含子代理调用 → 子代理消耗**已计入**会话/全局统计，
 *       只是**归属到主模型**；此时再按逐调用并入 = **双计**，绝不能并入。
 *   (B) `result.usage` 不含子代理调用 → 子代理消耗**完全丢失**（只有卡上的
 *       `stats.totalTokens`），必须并入逐调用用量才是治本。
 *
 * 本探针单次真机运行即可判定：把该回合**全部** assistant 完整消息的
 * `message.usage` 按「主线程 / 子代理（parent_tool_use_id 非空）」分桶求和，
 * 与 `result.usage` 逐桶对比：
 *   result ≈ main+sub → (A) 已包含   result ≈ main → (B) 不包含
 * 同时顺带钉住三件事（都是修复设计要用的事实）：
 *   1. `result.modelUsage` 是否含子代理模型条目、其值是否含子代理 tokens；
 *   2. 子代理卡上的 `tool_use_result.totalTokens` 与「该子代理逐调用之和」的关系
 *      （卡上数字到底是 total(in+out) 还是别的口径 —— 台账展示口径要用）；
 *   3. `system/task_notification` 等帧是否另带 usage。
 *
 * 运行：node scripts/probe-claude-subagent-usage.mjs [--model <主模型>] [--prompt-file <路径>]
 * 产物：.dev/probe-subagent-usage/stream.jsonl（全量 NDJSON，每条带相对时戳）
 *       + stdout 报告（分桶求和 / result 对比 / modelUsage / 卡片数字）
 *
 * 判读：报告末尾的「判定」一行给出 (A)/(B)；若两种都不接近（|Δ| 显著且不为零），
 * 说明 CLI 还夹带了第三条来源（如内部调用），该行会标 INCONCLUSIVE 并打出差额。
 */
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const OUT_DIR = join(ROOT, '.dev', 'probe-subagent-usage');
mkdirSync(OUT_DIR, { recursive: true });
const OUT = join(OUT_DIR, 'stream.jsonl');
const log = createWriteStream(OUT, { flags: 'w' });

const argv = process.argv.slice(2);
const argOf = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const MODEL = argOf('--model');
const HARD_TIMEOUT_MS = Number(argOf('--timeout-ms') ?? 8 * 60_000);

const args = [
  '-p',
  '--input-format', 'stream-json',
  '--output-format', 'stream-json',
  '--include-partial-messages',
  '--verbose',
  '--permission-mode', 'bypassPermissions',
  '--forward-subagent-text',
];
if (MODEL) args.push('--model', MODEL);

const t0 = Date.now();
const ts = () => Date.now() - t0;

console.log(`[spawn] claude ${args.join(' ')}\n[cwd] ${ROOT}\n[out] ${OUT}\n`);

const child = spawn('claude', args, { cwd: ROOT, shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => process.stderr.write('[stderr] ' + String(d).slice(0, 400)));

// ---------------------------------------------------------------- 分桶账
const ZERO = () => ({ calls: 0, input: 0, cacheRead: 0, cacheCreate: 0, output: 0 });
const addBuckets = (into, u) => {
  into.calls += 1;
  into.input += Number(u?.input_tokens ?? 0) || 0;
  into.cacheRead += Number(u?.cache_read_input_tokens ?? 0) || 0;
  into.cacheCreate += Number(u?.cache_creation_input_tokens ?? 0) || 0;
  into.output += Number(u?.output_tokens ?? 0) || 0;
};
const main = ZERO();
const sub = ZERO();
/** parent_tool_use_id → 分桶（每个子代理一份，对齐卡上的 totalTokens） */
const perSub = new Map();
/** Agent/Task 工具的 tool_result 结构化结果（卡上数字的来源） */
const agentResults = [];
const taskNotifications = [];
const results = [];

const isSubagentTool = (name) => /^(task|agent)$/i.test(String(name ?? ''));

function send(obj) {
  child.stdin.write(JSON.stringify(obj) + '\n');
}

let buf = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    log.write(JSON.stringify({ t: ts(), ...o }) + '\n');
    observe(o);
  }
});

function observe(o) {
  const parent = o.parent_tool_use_id ? String(o.parent_tool_use_id) : '';
  const isDelta = o.type === 'stream_event' && o.event?.type === 'content_block_delta';
  const label = parent ? `sub(${parent.slice(-6)})` : 'main';

  if (o.type === 'assistant') {
    const u = o.message?.usage;
    if (u && (Number(u.input_tokens) || Number(u.output_tokens) || Number(u.cache_read_input_tokens) || Number(u.cache_creation_input_tokens))) {
      if (parent) {
        addBuckets(sub, u);
        if (!perSub.has(parent)) perSub.set(parent, ZERO());
        addBuckets(perSub.get(parent), u);
      } else {
        addBuckets(main, u);
      }
      const blocks = Array.isArray(o.message?.content) ? o.message.content : [];
      const tools = blocks.filter((b) => b.type === 'tool_use').map((b) => b.name).join(',');
      console.log(
        `[+${(ts() / 1000).toFixed(1)}s] usage ${label} model=${o.message?.model} in=${u.input_tokens ?? 0} cr=${u.cache_read_input_tokens ?? 0} cw=${u.cache_creation_input_tokens ?? 0} out=${u.output_tokens ?? 0}${tools ? ` tools=${tools}` : ''}`,
      );
    }
  }

  if (o.type === 'user') {
    const blocks = Array.isArray(o.message?.content) ? o.message.content : [];
    for (const b of blocks) {
      if (b.type !== 'tool_result') continue;
      const tur = b.tool_use_result;
      if (tur && typeof tur === 'object') {
        agentResults.push({
          toolUseId: String(b.tool_use_id ?? ''),
          totalTokens: tur.totalTokens,
          totalToolUseCount: tur.totalToolUseCount,
          totalDurationMs: tur.totalDurationMs,
          model: tur.model ?? tur.resolvedModel,
          status: tur.status,
        });
        console.log(
          `[+${(ts() / 1000).toFixed(1)}s] tool_result#${String(b.tool_use_id).slice(-6)} err=${!!b.is_error} structured={model:${tur.model ?? tur.resolvedModel ?? '-'} totalTokens:${tur.totalTokens ?? '-'} toolUses:${tur.totalToolUseCount ?? '-'} ms:${tur.totalDurationMs ?? '-'} status:${tur.status ?? '-'}}`,
        );
      }
    }
  }

  if (o.type === 'system' && o.subtype === 'task_notification') {
    taskNotifications.push({ taskId: o.task_id, usage: o.usage, status: o.status });
    console.log(`[+${(ts() / 1000).toFixed(1)}s] task_notification task=${String(o.task_id ?? '').slice(-6)} status=${o.status} usage=${o.usage ? JSON.stringify(o.usage) : 'none'}`);
  }

  if (o.type === 'result') {
    results.push(o);
    const u = o.usage ?? {};
    console.log(
      `[+${(ts() / 1000).toFixed(1)}s] RESULT#${results.length} subtype=${o.subtype} is_error=${o.is_error} num_turns=${o.num_turns} cost=${o.total_cost_usd} duration_ms=${o.duration_ms} usage={in:${u.input_tokens ?? 0} cr:${u.cache_read_input_tokens ?? 0} cw:${u.cache_creation_input_tokens ?? 0} out:${u.output_tokens ?? 0}}`,
    );
    const mu = o.modelUsage;
    if (mu && typeof mu === 'object') {
      for (const [id, v] of Object.entries(mu)) {
        console.log(`    modelUsage[${id}] = ${JSON.stringify(v)}`);
      }
    }
  }

  if (!isDelta && o.type === 'system' && o.subtype === 'init') {
    console.log(`[+${(ts() / 1000).toFixed(1)}s] init model=${o.model} permissionMode=${o.permissionMode}`);
  }
}

// ---------------------------------------------------------------- 收尾与报告
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (b) => `calls=${b.calls} in=${b.input} cr=${b.cacheRead} cw=${b.cacheCreate} out=${b.output} total(in+out)=${b.input + b.output}`;

function report() {
  const last = results[results.length - 1];
  console.log('\n================ 分桶求和 ================');
  console.log('main:', fmt(main));
  console.log('sub :', fmt(sub));
  const both = {
    calls: main.calls + sub.calls,
    input: main.input + sub.input,
    cacheRead: main.cacheRead + sub.cacheRead,
    cacheCreate: main.cacheCreate + sub.cacheCreate,
    output: main.output + sub.output,
  };
  console.log('main+sub:', fmt(both));
  console.log('\n每个子代理（parent_tool_use_id → 逐调用之和）:');
  for (const [id, b] of perSub) console.log(`  ${id} → ${fmt(b)}`);
  console.log('\n卡片数字（Agent 工具 tool_result.tool_use_result）:');
  if (!agentResults.length) console.log('  (无)');
  for (const r of agentResults) {
    const own = perSub.get(r.toolUseId);
    console.log(
      `  #${r.toolUseId.slice(-6)} model=${r.model ?? '-'} totalTokens=${r.totalTokens ?? '-'} toolUses=${r.totalToolUseCount ?? '-'} ms=${r.totalDurationMs ?? '-'}` +
        (own ? ` | 该子代理逐调用: in=${own.input} cr=${own.cacheRead} cw=${own.cacheCreate} out=${own.output} calls=${own.calls} total(in+out)=${own.input + own.output} out-only=${own.output}` : ' | (无同名转发消息)'),
    );
  }
  console.log('\ntask_notification 带 usage 的条数:', taskNotifications.filter((t) => t.usage).length, '/', taskNotifications.length);
  if (!last) {
    console.log('\n[判定] INCONCLUSIVE —— 未收到 result 帧');
    return;
  }
  const ru = last.usage ?? {};
  const rIn = Number(ru.input_tokens ?? 0) + Number(ru.cache_read_input_tokens ?? 0) + Number(ru.cache_creation_input_tokens ?? 0);
  const rOut = Number(ru.output_tokens ?? 0);
  const mainIn = main.input + main.cacheRead + main.cacheCreate;
  const bothIn = both.input + both.cacheRead + both.cacheCreate;
  console.log('\n================ result.usage 对比（上行三桶之和 / 下行） ================');
  console.log(`result: in=${rIn} out=${rOut} num_turns=${last.num_turns}`);
  console.log(`main  : in=${mainIn} out=${main.output}`);
  console.log(`m+s   : in=${bothIn} out=${both.output}`);
  console.log(`Δ(result - main) = in:${rIn - mainIn} out:${rOut - main.output}`);
  console.log(`Δ(result - m+s ) = in:${rIn - bothIn} out:${rOut - both.output}`);
  if (last.modelUsage && typeof last.modelUsage === 'object') {
    console.log('\nresult.modelUsage 逐模型:');
    for (const [id, v] of Object.entries(last.modelUsage)) {
      const vv = v ?? {};
      const tin = Number(vv.inputTokens ?? 0) + Number(vv.cacheReadInputTokens ?? 0) + Number(vv.cacheCreationInputTokens ?? 0);
      console.log(`  ${id}: in=${tin} out=${vv.outputTokens ?? 0} cost=${vv.costUSD ?? '-'} ctx=${vv.contextWindow ?? '-'} (raw=${JSON.stringify(vv)})`);
    }
  }
  const nearMain = Math.abs(rIn - mainIn) <= Math.max(50, mainIn * 0.02) && Math.abs(rOut - main.output) <= Math.max(50, main.output * 0.05);
  const nearBoth = Math.abs(rIn - bothIn) <= Math.max(50, bothIn * 0.02) && Math.abs(rOut - both.output) <= Math.max(50, both.output * 0.05);
  console.log('\n================ 判定 ================');
  if (nearBoth && !nearMain) console.log('(A) result.usage **已包含**子代理调用 —— 逐调用并入会双计，禁止并入。');
  else if (nearMain && !nearBoth) console.log('(B) result.usage **不含**子代理调用 —— 子代理消耗当前完全丢失，必须并入。');
  else if (nearMain && nearBoth) console.log('INCONCLUSIVE —— 两种都接近（很可能本回合没有子代理调用）。');
  else console.log('INCONCLUSIVE —— 两种都不接近，见上面的差额（CLI 可能夹带第三条来源）。');
}

let killed = false;
function finish(code) {
  if (killed) return;
  killed = true;
  report();
  log.end();
  console.log(`\n[done] results=${results.length} → 杀死子进程退出`);
  child.kill();
  process.exit(code);
}

// 第一个 result 到达后：若无 task_started（同步子代理）留 5s 收尾帧，否则留 45s 等注入回合
child.stdout.once('data', () => {});
const watch = setInterval(() => {
  if (results.length > 0) {
    clearInterval(watch);
    const delay = taskNotifications.length > 0 ? 45_000 : 5_000;
    console.log(`\n[+${(ts() / 1000).toFixed(1)}s] 收到 result，${delay / 1000}s 后收尾报告\n`);
    setTimeout(() => finish(0), delay);
  }
}, 500);

const PROMPT =
  argOf('--prompt') ??
  '请只调用一次 Agent 工具（subagent_type: "Explore"，run_in_background: false），其 prompt 为：' +
    '"列出 D:\\ai-agent\\cyberslots 仓库根目录下的文件名并数一数有几个，不要读任何文件内容"。' +
    ' Agent 返回后，只回复一个词 DONE，不要再调用任何其它工具。';

send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: PROMPT }] } });

setTimeout(() => {
  console.log(`[timeout] ${HARD_TIMEOUT_MS}ms 兜底收尾`);
  finish(2);
}, HARD_TIMEOUT_MS);
