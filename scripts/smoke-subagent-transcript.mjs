/**
 * smoke-subagent-transcript.mjs — 子代理过程流转换器的真实行为验证（一次性脚本）。
 *
 * 用 esbuild 把 src/shared 的纯函数打包后直跑，断言端到端契约：
 *  ① 分离式（kimi/claude：tool_call + 独立 tool_result）→ 配对成一张卡，带输出；
 *  ② 自足式（codex/opencode：同一 seq 的 tool_call 带 output）→ 成卡且为 completed；
 *  ③ 文本/思考相邻段合并成一条气泡（不碎成一地）；
 *  ④ 工具卡打断正文续写（其后文本另起一条）；
 *  ⑤ closed=true 才封 turn_end → foldFinishedTurns 才折叠；进行中不折叠。
 *
 * 用法：node scripts/smoke-subagent-transcript.mjs
 */
import { build } from 'esbuild';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'tx-smoke-'));
const entry = join(dir, 'entry.ts');
writeFileSync(
  entry,
  `export { buildTranscriptMessages, truncateMiddle, createTailCoalescer, SUBAGENT_TRANSCRIPT_TEXT_MAX } from ${JSON.stringify(
    join(process.cwd(), 'src/shared/subagentTranscript.ts').replace(/\\/g, '/'),
  )};
export { buildStream, foldFinishedTurns } from ${JSON.stringify(
    join(process.cwd(), 'src/shared/turnFold.ts').replace(/\\/g, '/'),
  )};`,
);
const out = join(dir, 'bundle.mjs');
await build({ entryPoints: [entry], outfile: out, bundle: true, format: 'esm', platform: 'node', logLevel: 'error' });
const mod = await import(pathToFileURL(out).href);

const { buildTranscriptMessages, buildStream, foldFinishedTurns } = mod;
let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ok   ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${extra === undefined ? '' : ` — ${JSON.stringify(extra)}`}`);
  }
};

// ① 分离式：tool_call 开卡 → tool_result 回填（kimi/claude 口径）
{
  const msgs = buildTranscriptMessages([
    { seq: 1, kind: 'text', text: '先看看目录', ts: 1 },
    { seq: 2, kind: 'tool_call', text: 'Read', input: '{"file":"a.ts"}', toolCallId: 'c1', toolKind: 'read', ts: 2 },
    { seq: 3, kind: 'tool_result', output: 'export const a = 1;', toolCallId: 'c1', ok: true, ts: 3 },
    { seq: 4, kind: 'text', text: '读完了', ts: 4 },
  ]);
  const cards = msgs.filter((m) => m.kind === 'tool_call');
  check('① 分离式配对成一张卡', cards.length === 1, cards.length);
  check('① 卡带工具名', cards[0]?.title === 'Read', cards[0]?.title);
  check('① 回填输出并落 completed', cards[0]?.status === 'completed' && cards[0]?.content?.text === 'export const a = 1;', cards[0]?.content);
  check('① 正文不碎（前后两段各自成条）', msgs.filter((m) => m.kind === 'text').length === 2);
}

// ② 自足式：同一 seq 带 output（codex/opencode 口径）
{
  const msgs = buildTranscriptMessages([
    { seq: 1, kind: 'tool_call', text: 'npm test', input: 'npm test', output: 'pass', toolCallId: 'c9', toolKind: 'execute', ok: true, ts: 1 },
  ]);
  const card = msgs.find((m) => m.kind === 'tool_call');
  check('② 自足工具条成卡即终态', card?.status === 'completed', card?.status);
  check('② 输出可见', card?.content?.text === 'pass', card?.content?.text);
}

// ③ 相邻同类文本合并
{
  const msgs = buildTranscriptMessages([
    { seq: 1, kind: 'text', text: 'A', ts: 1 },
    { seq: 1, kind: 'text', text: 'B', ts: 2 },
  ]);
  check('③ 相邻 text 合并成一条', msgs.filter((m) => m.kind === 'text').length === 1 && msgs[0]?.text === 'AB', msgs.map((m) => m.text));
}

// ④ 工具打断正文续写
{
  const msgs = buildTranscriptMessages([
    { seq: 1, kind: 'text', text: 'X', ts: 1 },
    { seq: 2, kind: 'tool_call', text: 'Read', toolCallId: 'c1', ts: 2 },
    { seq: 3, kind: 'text', text: 'Y', ts: 3 },
  ]);
  check('④ 工具后文本另起一条', msgs.filter((m) => m.kind === 'text').length === 2, msgs.filter((m) => m.kind === 'text').length);
}

// ⑤ 折叠：closed 才封口
{
  const entries = [
    { seq: 1, kind: 'text', text: '想一下', ts: 1 },
    { seq: 2, kind: 'tool_call', text: 'Read', toolCallId: 'c1', ts: 2 },
    { seq: 3, kind: 'text', text: '结论', ts: 3 },
  ];
  const running = buildTranscriptMessages(entries, { closed: false });
  const runningItems = foldFinishedTurns(buildStream(running), running);
  check('⑤ 进行中不折叠（无 worked 行）', !runningItems.some((i) => i.type === 'worked'), runningItems.map((i) => i.type));

  const done = buildTranscriptMessages(entries, { closed: true });
  const doneItems = foldFinishedTurns(buildStream(done), done);
  check('⑤ 终态折出 worked 行', doneItems.some((i) => i.type === 'worked'), doneItems.map((i) => i.type));
}

// ⑥ 超长截断保留头尾
{
  const long = `${'H'.repeat(5000)}TAIL`;
  const cut = mod.truncateMiddle(long, 100);
  check('⑥ 截断保留头部', cut.startsWith('H'), cut.slice(0, 10));
  check('⑥ 截断保留尾部', cut.endsWith('TAIL'), cut.slice(-10));
}

// ⑦ 转录正文上限：text/think 条目按 delta 累积重发全文，必须封顶
{
  const MAX = mod.SUBAGENT_TRANSCRIPT_TEXT_MAX;
  check('⑦ 正文上限常量为 8KB', MAX === 8192, MAX);
  const huge = 'x'.repeat(30 * 1024);
  const cut = mod.truncateMiddle(huge, MAX);
  check('⑦ 30KB 正文被压到上限量级', cut.length <= MAX + 1, cut.length);
  check('⑦ 截断后仍保头部', cut.startsWith('xxx'), cut.slice(0, 8));
}

// ⑧ 尾沿节流器：窗口内合并、尾条必发、结构事件立发、cancel 静默
{
  let n = 0;
  const c = mod.createTailCoalescer(20, () => { n += 1; });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  c.schedule();
  check('⑧ 首帧立发（窗口外不等）', n === 1, n);

  for (let i = 0; i < 5; i++) c.schedule();
  check('⑧ 窗口内多次 schedule 合并成一条尾巴', n === 1, n);
  await sleep(60);
  check('⑧ 尾条定时补发且只补一次', n === 2, n);
  await sleep(60);
  check('⑧ 补发后不再重复', n === 2, n);

  // 强制冲刷：挂起尾巴立发，且不再被定时器重复发送
  c.schedule(); // 窗口已过 → 立发
  c.schedule(); // 挂起
  const before = n;
  c.flush();
  check('⑧ flush 立发挂起尾巴', n === before + 1, { n, before });
  await sleep(60);
  check('⑧ flush 后定时器不再重复补发', n === before + 1, { n, before });

  // cancel：挂起尾巴被吞掉（卡片已收卡时不得再发陈旧状态）
  c.schedule(); // 立发
  c.schedule(); // 挂起
  const afterFlush = n;
  c.cancel();
  await sleep(60);
  check('⑧ cancel 吞掉挂起尾巴', n === afterFlush, { n, afterFlush });
}

console.log(failures === 0 ? '\nsmoke: 全部通过' : `\nsmoke: ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
