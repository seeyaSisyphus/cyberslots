/**
 * codexCodec — 跨引擎交接「原生格式 codec」v2（codex 目标，第二个原生迁移引擎）。
 *
 * 背景：与 claudeCodec 同一诉求 —— 切引擎不再把历史压成一段纯文本种子，而是
 * 合成**目标引擎自己的会话文件**，让引擎把历史当自己的真回合读。
 *
 * 格式事实来源（**先读真实样本，不照抄 claude 的形状**）：
 *   · 用户真实 `~/.codex/sessions/**` 的只读采样（本机 464 份 rollout / 8 万+ 行，
 *     codex CLI 0.154.0）；
 *   · 探针 `.dev/probe-codex-synth.mjs`（文件级合成 + 暗号回忆实测 PASS，
 *     最小可加载集 = 2 行 / 861B）。
 *
 * 实测坐实的事实（本文件全部依赖它们，注释里逐条标注出处）：
 *   1. 会话真源 = `<codexHome>/sessions/<YYYY>/<MM>/<DD>/rollout-<本地时间>-<id>.jsonl`
 *      （逐行 JSONL；文件名**必须**含 `rollout-` 前缀，否则引擎报
 *      `no rollout found`；目录分区不必须，扁平亦可）；
 *   2. 行信封 = `{timestamp, ordinal?, type, payload}`，`type ∈ session_meta |
 *      response_item | event_msg | turn_context | …`；
 *   3. 最小可加载集 = `session_meta` + 一条 `response_item`（message）；
 *   4. 索引是**派生物**：codex 自己扫描 sessions 目录并写 `state_5.sqlite#threads`，
 *      我们**不写任何索引** —— 但 id 必须**全新且不在该表里**，复用已索引 id 会让
 *      我们的产物被静默忽略（实测）；
 *   5. `session_meta.history_mode`：本文件**刻意不写**该键（= legacy 口径）——
 *      `paginated` 档把回合历史另存 `thread_history_*.sqlite`，只写 rollout 文件的
 *      历史不会被读到（真实样本里本应用自己的会话正是 paginated）。
 *   6. 子代理（multi-agent collab）的调用是 `function_call` / `name:'spawn_agent'` /
 *      `namespace:'collaboration'`，任务书在 `arguments.message`；而它的
 *      `function_call_output` **只是受理回执**（`{"task_name":"/root/x"}`），真结果由
 *      子线程以 `agent_message` response_item 投递（见 nativeSubagentCall 的取舍）。
 *
 * 职责边界与 claudeCodec 完全一致：纯编码 + 薄写盘，不认识会话、不做回落决策，
 * 失败一律抛出（调用方回落文本种子 + compatAudit + log）。
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import type { UnifiedMessage } from '@shared/types';

import { codexHomeDir } from '../codex/codexHome';
import { newestNpmPackage } from '../npmGlobal';
import { DEFAULT_MAX_IMAGE_BYTES, DEFAULT_MAX_IMAGES, inlineImages } from './inlineImages';
// 子代理卡判据：**唯一实现在 `./subagentCard`**（原先 codex / claude 各持一份逐字相同的
// 副本 ——「两处必须逐字同源」靠人工抄写，本轮复用点变五处后抽成共享件；判据的三条命中
// 点与「第三条不可省」的论证随实现一起搬了过去）。本轮**只**换导入，其余逻辑未动。
import { isSubagentCard, subagentResultText } from './subagentCard';
import { newToolCallId } from './toolCallId';
import type { NativeCodec, NativeCodecContext, NativeCodecStats } from './types';

/** 未完成工具的 `function_call_output.output` 标记（与 claudeCodec 的
 *  UNFINISHED_MARK **同口径**：两个引擎对同一件事必须说同一句话）。 */
const UNFINISHED_MARK = '（未完成/被中断）';

/** 子代理任务书**缺失** / **已截断**的如实标注（写进 `spawn_agent` 的 `message` 参数
 *  正文里）—— 与 claudeCodec 的两个常量**同文同口径**：绝不伪造一本不存在的任务书。
 *  IR 侧的显式布尔见 @shared/types 的 ToolCallContent（`taskPromptMissing` /
 *  `taskPromptTruncated`）。 */
const SUBAGENT_PROMPT_MISSING = '（任务书缺失）';
const SUBAGENT_PROMPT_TRUNCATED = '（任务书已截断）';

/** `session_meta.base_instructions.text`：探针实测定为一段通用 codex 系统提示
 *  （最小集 2 行 / 861B 里它就占大半）。**刻意短**：真实 rollout 里这是 CLI 自己
 *  生成的 11k–17k 字符长文，我们只负责让加载器认出「这是一份 codex 会话」——
 *  伪造一整份 CLI 系统提示既无必要也是编造。 */
const BASE_INSTRUCTIONS =
  'You are Codex, a coding agent. You and the user share the same workspace and collaborate to achieve the user\'s goals.';

/** 会话 id 新鲜度校验的重试上限：全新 UUIDv7 撞上已索引 id 的概率约等于 0，
 *  重试几次只为覆盖「同一毫秒批量生成」这类人为场景。 */
const ID_RETRY_LIMIT = 8;

// ─────────────────────────────── 工具名映射 ───────────────────────────────

/**
 * IR 的 `toolKind` → codex 原生工具名 + 入参。
 *
 * **依据（真实样本 8 万+ 行 / 0.154.0）**：
 *   · codex 的**通用**工具就是 `exec_command`（本机 32617 次 function_call 里
 *     26319 次是它，占绝对多数），入参形状实测为 `{cmd, workdir?, …}`（`cmd`,
 *     `cmd,workdir` 两种形状合计 1.9 万次）；
 *   · `apply_patch` 在真实样本里**只以 `custom_tool_call` 出现过（0 次
 *     function_call）**，其入参是自由文本 `input` 而非 `arguments` JSON ——
 *     故**绝不能**把它当 function_call 发（形状与真工具不符）。编辑一律走
 *     `exec_command`；
 *   · `view_image` / `web_search_call` 等虽存在，但前者的入参是本地图片路径、
 *     后者是**另一种 response_item 类型**（无 name/call_id），都不适合承载我们
 *     的 IR 语义 → fetch 也走 `exec_command`（codex 世界里抓取就是跑命令）。
 *
 * `think` 返回 undefined = 整条跳过（与 claudeCodec 同一取舍：跨引擎重放内部
 * 推理无意义，且我们连 claude 的 thinking 都不写）。
 *
 * 入参值是按 IR 残余信息**尽力合成**的（IR 没有引擎原始入参的完整存档）：
 * 路径取 `locations[0]`（缺则退回标题），命令取 `content.command`（缺则退回
 * 标题），搜索词取标题。**形状对（字段名与真工具一致）比值全更重要** ——
 * 模型据此知道「当时跑过一条读文件的命令」，值不全时它自己会再读一次。
 */
function nativeToolCall(m: Extract<UnifiedMessage, { kind: 'tool_call' }>, cwd: string): { name: string; args: Record<string, unknown> } | undefined {
  const firstPath = m.locations?.[0] ?? m.title;
  switch (m.toolKind) {
    case 'read':
      return { name: 'exec_command', args: { cmd: `cat "${firstPath}"`, workdir: cwd } };
    case 'edit':
      return { name: 'exec_command', args: { cmd: `apply_patch "${firstPath}"`, workdir: cwd } };
    case 'search':
      return { name: 'exec_command', args: { cmd: `grep -rn "${m.title}" .`, workdir: cwd } };
    case 'execute':
      return { name: 'exec_command', args: { cmd: m.content?.command ?? m.title, workdir: cwd } };
    case 'fetch':
      return { name: 'exec_command', args: { cmd: `curl -sL "${m.locations?.[0] ?? m.title}"`, workdir: cwd } };
    case 'think':
    case 'compact':
      return undefined;
    default:
      // 兜底：codex 侧一定存在的工具名（把标题当命令 —— 模型至少知道「执行过一条
      // 命令」这个事实；编造更具体的工具名反而会误导）。
      return { name: 'exec_command', args: { cmd: m.title, workdir: cwd } };
  }
}

/** 子代理卡判据：**唯一实现在 `./subagentCard`**（原先 codex / claude 各持一份逐字
 *  相同的副本 ——「两处必须逐字同源」靠人工抄写，本轮复用点变五处后抽成共享件；
 *  判据的三条命中点与「第三条不可省」的论证随实现一起搬了过去）。本轮**只**换导入，
 *  其余逻辑未动。见 `claudeCodec` 顶部同一处导入的说明。 */

/**
 * 子代理卡 → codex 原生 collab（multi-agent）工具调用：**目标（任务书）随行**。
 *
 * 形状实证（本机真实 `~/.codex/sessions/**` rollout 只读采样，3 份含 `spawn_agent`）：
 *   `{type:'function_call', id:<uuid>, name:'spawn_agent', namespace:'collaboration',
 *     arguments:'{"task_name":…,"fork_turns":…,"message":…}', encrypted_function_args:[],
 *     call_id:'call_00_…'}`
 * —— 任务书 = `arguments.message`（`task_name` 是引擎侧称呼、`fork_turns` 是 fork 档）。
 * `namespace` / `encrypted_function_args` 是真实样本**恒带**的两个键：第三方 Responses
 * 提供方链路正是靠它们把入参判为「明文」（见 `resources/ai-server/codex-multiagent.js`
 * 的说明），缺了会被包成 `encrypted_content` → 子代理收不到任务正文。故照抄。
 *
 * 结果：真实 rollout 里 spawn 的 `function_call_output` **只是受理回执**
 * （实测形状 `{"task_name":"/root/x"}`），真结果由子线程以 `agent_message` response_item
 * 投递给父线程。本 codec **不伪造**那条跨线程投递（author / recipient / turn_id 全是
 * 引擎侧事实，编出来就是伪造），改用与其余工具同一套 `function_call_output` 配对承载
 * 结果正文 —— 模型读到的仍是「派了什么活 + 拿回什么」（IR 里结果本就在同一张子代理卡上，
 * 见 CodexAdapter.closeSubagentCard 的 2000 字符尾窗）。
 *
 * 刻意**不**写子代理的内部过程（IR 的 `progress.transcript`）：用户明确不要，
 * 且那部分本就是截断的（每条约 4000 字符上限）。
 */
function nativeSubagentCall(
  m: Extract<UnifiedMessage, { kind: 'tool_call' }>,
): { name: string; args: Record<string, unknown> } {
  const captured = m.content?.taskPrompt?.trim();
  const message = captured
    ? m.content?.taskPromptTruncated === true
      ? `${captured}\n\n${SUBAGENT_PROMPT_TRUNCATED}`
      : captured
    : SUBAGENT_PROMPT_MISSING;
  // task_name：真实样本里是引擎自起的短名（`cron_map` 这类）。IR 没有那个名字，
  // 取 IR 标题的单行化短截（claude 的 Task 标题就是 description）—— 它是**名字槽**，
  // 不是内容；标题与角色都缺时给一个中性名 `subagent`（真样本恒带该参数，
  // 少一个必填槽会让合成出来的调用看着就是残的）。
  const firstLine = (m.title ?? '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  const taskName = (firstLine || m.content?.subagent?.agentType?.trim() || 'subagent').slice(0, 60);
  return { name: 'spawn_agent', args: { task_name: taskName, message } };
}

/** 工具结果正文：IR 的 `content.text` / `content.patch` **全文，不截断**（本档
 *  相对文本种子的核心增益）。两者都在时并列，都不在时返回空串（调用方给占位）。 */
function toolResultBody(m: Extract<UnifiedMessage, { kind: 'tool_call' }>): string {
  const parts: string[] = [];
  const text = m.content?.text?.trim();
  const patch = m.content?.patch?.trim();
  if (text) parts.push(text);
  if (patch && patch !== text) parts.push(patch);
  return parts.join('\n\n');
}

/** 权限/提问的作答标签（与 claudeCodec 的 answeredLabel **同口径**、各自独立：
 *  两处若分叉，以「两个引擎对同一次决策给同一句话」为准）。 */
function answeredLabel(options: { optionId: string; name: string }[], id?: string): string {
  if (!id) return '未回答';
  if (id === '__cancelled__') return '未回答（已取消）';
  return options.find((o) => o.optionId === id)?.name ?? id;
}

// ─────────────────────────── id：全新 + 未占用 ───────────────────────────

/** UUIDv7（前 48 位 = 毫秒时间戳）：codex 自己的会话 id 就是这个形状（真实样本
 *  逐条验证：`01a0c9b9-…` / `01a050de-…`），照抄形状可让新会话在引擎侧的排序 /
 *  列表行为与它自己建的会话一致。 */
function uuidv7(): string {
  const ts = BigInt(Date.now());
  const b = randomBytes(16);
  b[0] = Number((ts >> 40n) & 0xffn);
  b[1] = Number((ts >> 32n) & 0xffn);
  b[2] = Number((ts >> 24n) & 0xffn);
  b[3] = Number((ts >> 16n) & 0xffn);
  b[4] = Number((ts >> 8n) & 0xffn);
  b[5] = Number(ts & 0xffn);
  b[6] = (b[6]! & 0x0f) | 0x70; // version 7
  b[8] = (b[8]! & 0x3f) | 0x80; // variant
  const h = Buffer.from(b).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** `state_5.sqlite` 的路径（codex 的线程索引库）。 */
function stateDbPath(home: string): string {
  return join(home, 'state_5.sqlite');
}

/** `node:sqlite` 的最小面（本仓 @types/node 是 20.x，没有该模块的类型；
 *  且 **Electron 33 / Node 20.18 运行时里根本没有这个内置模块** —— 实测
 *  `No such built-in module: node:sqlite`。故按需加载 + 就地声明最小接口）。 */
interface SqliteStatement {
  get(...params: unknown[]): unknown;
}
interface SqliteDb {
  prepare(sql: string): SqliteStatement;
  close(): void;
}
type SqliteCtor = new (path: string, opts?: { readOnly?: boolean }) => SqliteDb;

function loadSqlite(): SqliteCtor | undefined {
  try {
    // ESM 下取内置模块：createRequire 让这次加载失败**不抛到模块顶层**
    //（老运行时没有该内置模块是常态，不是错误）。
    const mod = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync?: SqliteCtor };
    return mod.DatabaseSync;
  } catch {
    return undefined;
  }
}

/**
 * 这个 id 是否已被 codex 的线程索引占用？
 *
 * 返回 `true`（已占用）/ `false`（确认未占用）/ `undefined`（**无法判定**，
 * 调用方据此如实披露而未必要回落）。
 *
 * 两条路：
 *   1. 有 `node:sqlite` 时查 `threads` 表（权威）；
 *   2. 没有时（**本应用运行时就是这种**：Electron 33 = Node 20.18，无该内置模块）
 *      退化为**字节扫描** `state_5.sqlite` 及其 `-wal`：id 若真被索引，其字符串
 *      必然出现在这两份文件里 —— 扫到即视为占用（**保守方向**：最多让我们白
 *      重生成一次 id，绝不会把已占用的 id 误判成新鲜）。
 *
 * 都不成（文件读不了）→ `undefined`。任何异常都不外抛（这是**校验**，不是主流程）。
 */
export function isCodexThreadIdTaken(home: string, id: string): boolean | undefined {
  const db = stateDbPath(home);
  // 两份文件都不存在 = 索引还没建起来（全新 home）→ 不存在占用的可能，
  // 「未占用」是**可判定**的结论，不是猜的。
  const present = [db, `${db}-wal`].filter((f) => existsSync(f));
  if (!present.length) return false;
  const Sqlite = loadSqlite();
  if (Sqlite) {
    try {
      const conn = new Sqlite(db, { readOnly: true }); // 只读：绝不与运行中的 codex 抢 -wal
      try {
        return !!conn.prepare('select 1 as hit from threads where id = ? limit 1').get(id);
      } finally {
        conn.close();
      }
    } catch {
      /* 表不存在 / 库损坏 / 无该内置模块 → 退到字节扫描 */
    }
  }
  // 字节扫描兜底：扫到即「占用」。**只会误判成占用（白重生成一次 id），绝不会
  // 把已占用的 id 误判成新鲜** —— 因为 id 若真在 threads 表里，它的字符串必然
  // 出现在这两份文件的字节里。
  let scanned = 0;
  for (const f of present) {
    try {
      if (readFileSync(f).includes(id)) return true;
      scanned++;
    } catch {
      /* 读不了这一份：还有另一份兜底 */
    }
  }
  // 至少扫成功过一份 → 「未占用」是查过的结论；一份都读不了 → 无法判定。
  return scanned > 0 ? false : undefined;
}

/**
 * 仲裁一个**全新且未被索引**的引擎侧会话 id（占用则重生成）。
 *
 * 为什么必须查重：codex 会把 sessions 目录扫进 `state_5.sqlite#threads`；若我们
 * 的文件名 id 与表中已有条目撞车，引擎会**静默忽略**我们的产物（实测）——历史
 * 看起来像凭空丢了，且没有任何报错。全新 UUIDv7 撞上的概率约等于 0，这一步是
 * 安全网而非主路径。
 */
export function freshCodexSessionId(
  home: string,
  /** id 生成器；缺省 UUIDv7。**仅供测试注入**（生产不要传）——没有这个缝就
   *  无法构造「第一个候选恰被占用」的用例（随机 id 撞不上任何东西）。 */
  makeId: () => string = uuidv7,
): { id: string; checked: boolean; retries: number } {
  for (let i = 0; i < ID_RETRY_LIMIT; i++) {
    const id = makeId();
    const taken = isCodexThreadIdTaken(home, id);
    if (taken === undefined) return { id, checked: false, retries: i };
    if (!taken) return { id, checked: true, retries: i };
  }
  // 连续 ID_RETRY_LIMIT 次都撞（现实中不可能）→ 抛出由调用方回落文本种子 + 记账。
  throw new Error(`codex thread id space exhausted after ${ID_RETRY_LIMIT} attempts`);
}

// ─────────────────────────────── 编码 ───────────────────────────────

/** 产物文件名里那段时间戳（真实样本：`rollout-2026-07-26T23-49-33-<id>.jsonl`）。
 *  **本地时间**且**不带冒号**（Windows 文件名非法字符）：真实样本的文件名与它所在
 *  的 `<Y>/<M>/<D>` 目录同为本地时间（实测：UTC 15:49 的会话落在 `.../07/26/`
 *  下的 `rollout-2026-07-26T23-49-33-…`，即 UTC+8 的 23:49）—— 两处必须同源，
 *  否则文件名与目录会跨日错位。 */
function rolloutStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

/** `session_meta.cli_version`：优先用调用方给的实测版本；缺省回落到本机 npm 全局
 *  里**实际安装**的 codex 版本（`newestNpmPackage` 是多 root 取最高版的既有实现，
 *  与 `resolveCodexCli` 同源）。都拿不到就**不写该键**（不编造版本号）。 */
function cliVersion(ctx: NativeCodecContext): string | undefined {
  return ctx.version?.trim() || newestNpmPackage('@openai/codex')?.version;
}

// `call_00_` + 24 位 base62 的形状由 `./toolCallId` 单一实现（dsh 的实测样本与
// codex 完全同形，两处各抄一份会出现「改一处漏一处」的静默漂移）。

const msgId = (): string => `msg_${uuidv7()}`;

/**
 * IR → codex rollout（JSONL）。纯函数：只**读**图片附件，不写盘（写盘走
 * `materializeCodexRollout`）。读盘失败不抛（图片退化为路径文本并计数），
 * 其余任何异常（非法 IR / id 已被占用等）一律抛出由调用方回落。
 *
 * 每行 `timestamp` 以 `now` 为基准逐行 +1ms、`ordinal` 逐行 +1 —— 行的**顺序**
 * 是唯一语义，时间戳只需单调（实测 minimal 集的 ordinal 是 0 与 4，跳号也照样加载）。
 *
 * `ctx.model` **本 codec 不使用**：codex 的模型标签写在 `turn_context` 行里，而
 * 我们的最小可加载集（session_meta + response_item）不含该行（探针实测不需要），
 * resume 时引擎用它**当前配置**的模型 —— 写一个我们并不确知的历史模型标签只会
 * 制造漂移面（claude 侧必须写是因为 CLI 的行 schema 里 model 是必填字段）。
 */
export function encodeCodexRollout(
  messages: UnifiedMessage[],
  ctx: NativeCodecContext,
): { artifact: string; stats: NativeCodecStats } {
  const now = ctx.now ?? Date.now();
  const maxImages = ctx.maxImages ?? DEFAULT_MAX_IMAGES;
  const maxImageBytes = ctx.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const home = codexHomeDir();
  const stats: NativeCodecStats = {
    turns: 0,
    toolCalls: 0,
    images: 0,
    imagesSkipped: 0,
    skipped: { thinking: 0, turnEnd: 0, system: 0 },
  };

  // 写盘前的**最后一道** id 校验（与 newSessionId 的重生成闭环同源）：若此刻
  // 已被索引（并发场景：另一个 codex 进程刚把同一个 id 索引进去），编码即失败 →
  // 调用方回落文本种子。宁可降级也不写一份会被引擎静默忽略的产物。
  const taken = isCodexThreadIdTaken(home, ctx.sessionId);
  if (taken === true) throw new Error(`codex thread id already indexed: ${ctx.sessionId}`);
  const extra: Record<string, string | number | boolean> = {
    // 如实披露校验强度：fresh = 查过索引且确认未占用；unverifiable = 索引读不了
    //（见 isCodexThreadIdTaken：Electron 33 没有 node:sqlite，字节扫描也读不到文件时）。
    threadIdIndex: taken === false ? 'fresh' : 'unverifiable',
    historyMode: 'legacy',
  };
  stats.extra = extra;

  /** 子代理卡的计数（写进上面的 extra，见文件末的赋值点）。 */
  let subagentCards = 0;
  let subagentPromptMissing = 0;
  let subagentPromptTruncated = 0;

  const lines: string[] = [];
  let seq = 0;

  /** 追加一行（信封 = `{timestamp, ordinal, type, payload}`，实测范式）。 */
  const emit = (type: string, payload: unknown): void => {
    lines.push(JSON.stringify({ timestamp: new Date(now + seq).toISOString(), ordinal: seq, type, payload }));
    seq++;
  };

  // ── 第 1 行：session_meta（最小可加载集的必需项，实测 2 行 / 861B 即可加载）
  //    `session_id` 与 `id` **同值**（实测：两者都等于会话 id，也是文件名里那个）。
  const version = cliVersion(ctx);
  emit('session_meta', {
    session_id: ctx.sessionId,
    id: ctx.sessionId,
    timestamp: new Date(now).toISOString(),
    cwd: ctx.cwd,
    // 元数据三件套：真实样本里本应用自己的会话就是 `originator:'cyberslots'`、
    // `source:'vscode'`、`thread_source:'user'`（本产物正是本应用建的会话）。
    originator: 'cyberslots',
    source: 'vscode',
    thread_source: 'user',
    ...(version ? { cli_version: version } : {}),
    base_instructions: { text: BASE_INSTRUCTIONS },
    // **刻意不写** model_provider / history_mode：前者本应用自己的会话写的是用户
    // config.toml 的当前值（我们在同一个 home、同一份 config 下被 resume，引擎会
    // 自己解析当前 provider，抄一份快照反而制造漂移面）；后者缺省即 legacy ——
    // 详见文件头第 5 条（paginated 会把历史另存 sqlite，只写文件读不到）。
  });

  /** 用户消息的正文与图片块（与 claudeCodec 同口径：附件路径附在正文里，
   *  选区引用不另附 —— 发送时已序列化进 `text`）。 */
  const userContent = (m: Extract<UnifiedMessage, { kind: 'user' }>): { text: string; content: unknown[] } => {
    const { images, plain, skippedImages } = inlineImages(m.attachments ?? [], {
      maxImages,
      maxImageBytes,
      used: stats.images,
    });
    stats.images += images.length;
    stats.imagesSkipped += skippedImages;
    const extras: string[] = [];
    if (plain.length) extras.push(`附件: ${plain.join(', ')}`);
    const text = extras.length ? `${m.text}\n（${extras.join('；')}）` : m.text;
    const content: unknown[] = [];
    if (text.trim()) content.push({ type: 'input_text', text });
    // 图片块形状**实测**（132 次真实出现）：`{type:'input_image', image_url,
    // detail}`，其中 image_url 是 `data:<mime>;base64,<bytes>` 的 data URL、
    // detail 实测值为 'high'。**不是** claude 的 `{source:{type:'base64'}}` 形状。
    for (const img of images) {
      content.push({ type: 'input_image', image_url: `data:${img.mediaType};base64,${img.data}`, detail: 'high' });
    }
    return { text, content };
  };

  /** 带标记的用户侧文本行（计划/权限/提问/错误）—— 与 claudeCodec 的 isMeta 行
   *  **同文案、不同容器**（codex 的 response_item 没有 isMeta，用普通 user 消息
   *  承载；这些是**我们的** UI 事实，不伪装成 codex 自己的记账）。 */
  const noteLine = (text: string): void => {
    emit('response_item', { type: 'message', id: msgId(), role: 'user', content: [{ type: 'input_text', text }] });
  };

  // 只保留**最后一版**计划快照（中间态被后续快照取代，与文本种子/claudeCodec 同口径）。
  const lastPlanId = [...messages].reverse().find((m) => m.kind === 'plan')?.id;

  for (const m of messages) {
    switch (m.kind) {
      case 'user': {
        const { content } = userContent(m);
        // 空消息/空文本不产生空行（非法行会污染整份 rollout）。
        if (!content.length) break;
        emit('response_item', { type: 'message', id: msgId(), role: 'user', content });
        stats.turns++;
        break;
      }
      case 'text': {
        // 助手正文；`streaming` 与历史交接无关（历史里的流式标记早已定格）→ 忽略。
        if (!m.text.trim()) break;
        emit('response_item', {
          type: 'message',
          id: msgId(),
          role: 'assistant',
          content: [{ type: 'output_text', text: m.text }],
        });
        break;
      }
      case 'tool_call': {
        // 子代理卡走 collab `spawn_agent`（**目标 + 结果随行**，见 nativeSubagentCall）；
        // 其余工具卡照旧走 nativeToolCall —— 非子代理卡的行为**完全不变**。
        const subagent = isSubagentCard(m);
        const tool = subagent ? nativeSubagentCall(m) : nativeToolCall(m, ctx.cwd);
        if (!tool) break; // toolKind:'think' → 整条跳过
        if (subagent) {
          subagentCards++;
          if (m.content?.taskPromptMissing === true) subagentPromptMissing++;
          if (m.content?.taskPromptTruncated === true) subagentPromptTruncated++;
        }
        const callId = newToolCallId();
        // function_call 形状实测：`{type, id:<uuid>, name, arguments:<JSON 字符串>,
        // call_id}` —— arguments 是**字符串**（不是对象），JSON.parse 后才是入参。
        // collab（multi-agent）工具的真实样本另带 `namespace` 与
        // `encrypted_function_args`（见 nativeSubagentCall 的实测出处）——只给子代理
        // 加这两个键：普通工具的实测样本里没有它们，加了就是无据的臆造。
        emit('response_item', {
          type: 'function_call',
          id: randomUUID(),
          name: tool.name,
          arguments: JSON.stringify(tool.args),
          call_id: callId,
          ...(subagent ? { namespace: 'collaboration', encrypted_function_args: [] } : {}),
        });
        stats.toolCalls++;
        const done = m.status === 'completed' || m.status === 'failed';
        const body = toolResultBody(m);
        // 子代理卡的结果口径走共享件（含「派发回执 ≠ 结果」守卫，五引擎同源）；其余
        // 工具卡仍按「完成给正文 / 未完成加标记」的通用口径。
        const output = subagent
          ? subagentResultText(m, { unfinished: UNFINISHED_MARK, empty: '（无输出）' })
          : done
            ? body || '（无输出）'
            : body
              ? `${UNFINISHED_MARK}\n\n${body}` // 未完成但有部分输出：标记 + 已落下的原文
              : UNFINISHED_MARK;
        // function_call_output 形状实测：`{type, id:'fco_<uuid>', call_id, output}`
        // —— output 是**纯字符串**，全文不截断（本档的核心增益）。子代理卡的结果也
        // 从这条配对走（真实 rollout 的 spawn 回执只是**受理 ack**，见 nativeSubagentCall）
        // ——同样全文不截断：codec 只如实搬运，不重复施加第二刀。
        emit('response_item', { type: 'function_call_output', id: `fco_${randomUUID()}`, call_id: callId, output });
        break;
      }
      case 'plan': {
        if (m.id !== lastPlanId) break; // 中间态计划快照：被取代，跳过
        const box = { pending: '[ ]', in_progress: '[~]', completed: '[x]' } as const;
        noteLine(`【计划】\n${m.entries.map((e) => `  ${box[e.status]} ${e.content}`).join('\n')}`);
        break;
      }
      case 'permission': {
        noteLine(`【权限】${m.title} → ${answeredLabel(m.options, m.answeredOptionId)}`);
        break;
      }
      case 'ask_user': {
        noteLine(`【AI 提问】${m.question} → 用户回答: ${m.answeredNote ?? answeredLabel(m.options, m.answeredOptionId)}`);
        break;
      }
      case 'error': {
        noteLine(`【错误】${m.message}`);
        break;
      }
      case 'thinking': {
        stats.skipped.thinking++; // 不写思考链（与 claudeCodec 同取舍）
        break;
      }
      case 'turn_end': {
        stats.skipped.turnEnd++; // 纯记账统计行，对模型无信息量
        break;
      }
      case 'system': {
        stats.skipped.system++; // 本应用的 UI chrome（切换分割线/公告）
        break;
      }
    }
  }

  // 子代理卡的**如实披露**：只在真有子代理卡时才加这几项（info 行不是恒 0 噪声）。
  // 任务书缺失/截断的**卡数**在这里计数 —— 正文标注已就地写在 nativeSubagentCall 里，
  // 计数只为让调用方在分割线/日志里如实说话（绝不静默）。
  if (subagentCards) {
    extra.subagentCards = subagentCards;
    extra.subagentPromptMissing = subagentPromptMissing;
    extra.subagentPromptTruncated = subagentPromptTruncated;
  }

  // 逐行 JSON.stringify（正文里的换行/引号天然被转义，**绝不**在行内插裸换行）；
  // 末行带换行 —— 真实 rollout 是 newline 结尾的。
  return { artifact: lines.length ? `${lines.join('\n')}\n` : '', stats };
}

/** rollout 的落盘相对目录：`sessions/<本地 YYYY>/<MM>/<DD>/`（真实样本的目录布局）。 */
function rolloutDir(home: string, ms: number): string {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return join(home, 'sessions', String(d.getFullYear()), p(d.getMonth() + 1), p(d.getDate()));
}

/**
 * 把合成好的 rollout 写到 `<codexHome>/sessions/<Y>/<M>/<D>/rollout-<时间戳>-<id>.jsonl`，
 * 返回文件路径。
 *
 * **文件名必须含 `rollout-` 前缀**（实测：否则引擎报 `no rollout found`，
 * `codex exec resume <id>` 直接找不到会话）。时间戳用**本地时间** ISO 去冒号。
 *
 * 原子性同 claudeCodec：先写 `<target>.tmp-<pid>` 再 rename（同目录原子替换）；
 * 失败清掉临时文件再抛（调用方回落）。
 */
export function materializeCodexRollout(artifact: string, ctx: NativeCodecContext): string {
  // 空产物**不落盘**：0 字节的 rollout 缺 session_meta 首行，codex resume 会当它
  // 不存在（或直接报错）→ 静默降级成新会话（历史凭空丢）。抛错由调用方记账
  //（compatAudit）+ 回落文本种子。（与 claudeCodec / ompCodec 的 materialize* 同一取舍。）
  if (!artifact) throw new Error('empty codex rollout artifact (no encodable history)');
  if (!/^[0-9a-fA-F-]{8,64}$/.test(ctx.sessionId)) {
    throw new Error(`invalid codex session id: ${ctx.sessionId}`);
  }
  const ms = ctx.now ?? Date.now();
  const dir = rolloutDir(codexHomeDir(), ms);
  const target = join(dir, `rollout-${rolloutStamp(ms)}-${ctx.sessionId}.jsonl`);
  mkdirSync(dir, { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, artifact, 'utf8');
    renameSync(tmp, target);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清理尽力而为：原错才是要抛的那个 */
    }
    throw err;
  }
  return target;
}

/**
 * `NativeCodec` 的 codex 实现。
 *
 * 能力边界（`capability.note` 同步声明）：文件级产物（rollout-*.jsonl）；真
 * function_call/function_call_output 配对；图片以 data URL 内联 input_image
 *（**真实样本实证存在**，故 images: true）；子代理卡写 collab `spawn_agent` 的
 * **目标**（`taskPrompt` → `arguments.message`）与**结果**（`content.text` →
 * function_call_output 全文），子代理的内部过程不带；reasoning/turn_end/system
 * 不写；不写 model_provider / history_mode（见文件头）。
 */
export const codexNativeCodec: NativeCodec = {
  engine: 'codex',
  capability: {
    images: true,
    toolTurns: true,
    note: '文件级（sessions/<Y>/<M>/<D>/rollout-*.jsonl）；真 function_call/function_call_output 配对；图片 data URL 内联 input_image；子代理目标+结果随行（spawn_agent 的 arguments.message 与 function_call_output 全文），内部过程不带；reasoning/turn_end/system 不写；不写 model_provider 与 history_mode(legacy)',
  },
  available: () => true,
  newSessionId: (ctx) => freshCodexSessionId(codexHomeDir()).id,
  encode: (messages, ctx) => encodeCodexRollout(messages, ctx),
  materialize: (artifact, ctx) => materializeCodexRollout(artifact, ctx),
};
