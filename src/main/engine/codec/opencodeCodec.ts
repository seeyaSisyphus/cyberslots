/**
 * opencodeCodec — 跨引擎交接「原生格式 codec」v4：**第一个协议级实现**
 * （claude / codex / omp / dsh 是文件级，opencode 没有「产物文件」只有一条注入通道）。
 *
 * 与文件级的**根本差异**（接口契约见 `./types` 的 `NativeCodec.inject`）：
 *   · 目标会话**不是我们造的**：适配器 `start()` 建/续的会话就是注入目标，其 id 通过
 *     `NativeCodecContext.sessionId` 进来。**本 codec 绝不另建会话** —— 另建一个只会
 *     让历史落进一个引擎永远不会续的会话（适配器聊的还是原来那个）。
 *   · 没有产物、没有 `materialize`：注入是**远程副作用**，成败即结果。所以
 *     `injectPendingNativeHandover`（SessionManager）不能在 fork 时预置引擎侧 id，
 *     只能落 `nativeHandoverPending` 标记、等会话建好后注入。
 *   · 幂等性是**调用方**的责任（标记先清后注入，失败不重试：重试会两面都灌）；
 *     本 codec 只保证「失败抛出可读错误」。
 *
 * 格式事实来源（**探针实证，不重复探**）：`.dev/probe-opencode-synth.mjs`
 * （opencode-ai 1.18.31 / server 1.18.31）：
 *   1. 注入主通道 = `POST /sync/replay` body `{directory, events:[{id,aggregateID,seq,type,data}]}`
 *      → `{sessionID}`。它写的是引擎自己的 **event log + 读模型**，不受表结构漂移影响
 *      （对照臂直写 SQLite 需要停 server，且表结构一变就碎）。
 *   2. **seq 必须紧邻递增**，且**起点由我们自己算准**（`nextSeq` → `event_sequence.seq+1`）。
 *      早期探针记「跳号会报 `expected N, got M`，可据此自愈」；**2026-09-23 真机复核（1.18.31）
 *      推翻了这条**：gap / 落在已消费 seq 等异常一律 `HTTP 500 Unexpected server error`（不含
 *      expected 字样），而**重复 seq 反而被 200 幂等接受**。故 `expectedSeqFromError` 自愈链在
 *      该版本上**不会被触发**（等于死代码），真正保命的只有「起点算对 + 回读校验 + 失败回落」。
 *      保留该自愈链是为了「万一上游恢复把期望值写进错误」时的兜底，注释如实标注未证实。
 *   3. `message.part.updated.1` 的 `data.time`（毫秒）**必填**：缺则 500
 *      `SchemaError(Missing key at ["time"])`。
 *   4. `POST /session` **不接受 body 里的 id**（传了静默忽略）→ 会话 id 只能由服务端给，
 *      这也是「协议级必须在引擎会话建好后才能注入」的根因。
 *   5. **200 ≠ 生效**：探针见过一次 `message.updated.1` 返回 200 但 user 行未物化 →
 *      注入后**必须回读核对**（`GET /session/{id}/message`），核对不过按失败处理。
 *      **但这不等于「立刻重发」**：读模型滞后是常态（event log 已落、读模型没跟上），
 *      故核对不过先**延长回读**（5s 窗口，见 READBACK_DELAYS_MS），窗口走完才重发，
 *      且重发**复用同一批事件**（id 不变，只平移 seq —— 见 reseqBatch）。
 *
 * ── transport 契约（由**适配器**提供；`EngineAdapter.nativeInjectTransport()` 返回它）
 * 形状定义在本文件的 `OpencodeInjectTransport`（通用层只把它当 `unknown` 透传，不泄类型）：
 *
 *   · `sessionModel(sessionID)` → `GET /session/{id}` 的 model（`{providerID,modelID,variant?}`）。
 *     为什么要有：`ctx.model` 是 SessionManager 的**意图快照**，适配器 `start()` 里可能
 *     因 slug 非法/不在目录而换成兜底模型 —— 两者会分叉。事件里写「引擎实际会用」的那个
 *     才自洽（历史是合成的，模型标签取当下生效值最不易误导）。
 *   · `nextSeq(sessionID)` → 该聚合下一条 event 的 seq（`event_sequence.seq + 1`）。
 *     **可选**：拿不到（老 server 无该端点 / 端点行为随版本漂移）时本 codec 从 1 起头，
 *     靠 seq 冲突自愈落到真值 —— 这条路径的代价只是一次多余往返。
 *   · `replay(sessionID, directory, events)` → `POST /sync/replay`。**低层原语**：只如实
 *     回报 `{ok, status, error}`（`error` = 服务端响应原文），**不自愈** —— 自愈策略
 *     在 codec 里（哪个错误算 seq 冲突、重发几次，是编码器的知识，不是传输层的）。
 *   · `readMessages(sessionID, directory)` → `GET /session/{id}/message` 的原始数组
 *     （`[{info, parts}]`）。只做回读校验用，本 codec 不认识其余字段。
 *
 * ── 图片（v2 起支持；格式面由 `.dev/probe-opencode-image.mjs` 探针实证，1.18.31）
 *   · 形状：图片是**普通 `message.part.updated.1` 事件里的 `type:'file'` part**，逐字段恒为
 *     `{id, sessionID, messageID, type:'file', mime, url:'data:<mime>;base64,…'}`，
 *     `filename` 可选、**不写 `source`**（schema `additionalProperties:false`，真实数据
 *     也从不写）。本 codec 连 `filename` 一起省掉 —— 探针臂 F 实证**最小字段集**
 *     （id/sessionID/messageID/type/mime/url）足以让模型真读到像素；硬凑 filename 需要
 *     重推 `inlineImages` 的筛取决策（重复实现共享件，明令禁止），而真实样本里
 *     `filename` 与 `mime` 会不一致（以 mime 为准）——少写一个可选字段胜过写错一个。
 *   · 布局：同一 user 消息里 **text part 在前、file part 紧随其后**（真实样本 time 差
 *     2–4ms）；多图 = 同一消息挂多个 file part（顺序保留）。
 *   · `url` **必须是 `data:` URL**：`file://` 经 replay **原样落库**（服务端只在 prompt
 *     受理时归一化），模型轮询时抛 `AI_DownloadError: URL scheme must be http, https,
 *     or data` —— HTTP 200 + 回读形状全对 + 模型什么也没看到，**回读校验看不出来**。
 *     故本 codec 只产出 data URL（测试里有专门的反例锚点）。
 *   · 体积：同一 base64 在 `part` 与 `event` 两处各存一份（存储放大 ≈2×）→ 沿用共享
 *     `inlineImages` 的 8 张 / 单张 4MB 预算（与 claude / codex 同源）。
 *   · mime 由**我们自己**按扩展名映射（`inlineImages` → `inlineImageMime`）：引擎不校验
 *     mime（PNG 谎称 gif 也照发）→ 不能指望引擎兜底。
 *
 * v1 刻意不做的事（各有注释）：
 *   · **不写 `session.created.1`**：目标会话已存在（适配器建的），补一条自造的创建事件
 *     只会与真表冲突；
 *   · **失败的工具不写 `state.status='error'`**：探针只校准了 `completed` 的必备字段
 *     （input/output/title/metadata/time），error 分支的形状未实证 —— 猜错就是 500
 *     SchemaError（整个注入失败）。故一律写 `completed`，把「未完成/失败」写进
 *     **output 正文**（与 claude/codex/omp 的 UNFINISHED_MARK 同口径，信息不丢），
 *     并在 `stats.extra.toolErrorsAsCompleted` 如实计数；
 *   · usage 恒 0：这些「回合」从未真实发生，0 是**最少声明**（不编造 token 数）。
 */

import { randomBytes } from 'node:crypto';

import type { UnifiedMessage } from '@shared/types';

import { sleep } from '../../util/async';
// 子代理卡的**判据与随行文案**（跨引擎单一真源，见该文件头）：判据五处共用一份，
// 目标/结果的如实拼装（缺失/截断/回执标注）也走同一实现。
import {
  subagentGoalText,
  subagentResultText,
  tallySubagentCard,
  type SubagentCardMsg,
  type SubagentTally,
} from './subagentCard';
import type { NativeCodec, NativeCodecContext, NativeCodecStats } from './types';
import { DEFAULT_MAX_IMAGE_BYTES, DEFAULT_MAX_IMAGES, inlineImages, type InlineImageData } from './inlineImages';

/** 未完成/失败工具的 output 前置标记（与 claudeCodec / codexCodec / ompCodec 的
 *  UNFINISHED_MARK **同口径**：四个引擎对同一件事必须说同一句话）。 */
const UNFINISHED_MARK = '（未完成/被中断）';

/** 历史回合的 `agent` 标签：探针实测的合成/真实值都是 `build`（plan 模式才是 `plan`，
 *  历史重放不该把过去的回合伪装成计划回合）。 */
const OC_AGENT = 'build';

/** 注入后回读校验的重试节奏：探针观察到 replay 返回后极短时间内读模型可能还没物化
 *  （探针自身 sleep 600ms 再读）。首个 `0` = 返回后立刻先读一次（多数情况下事件
 *  已物化，不必白等）；其后四次**延长**采样（间隔 750/1000/1500/1750ms **递增**）——
 *  总窗口 5.0s。
 *
 *  为什么把窗口从 v1 的 1.2s 拉长到 5s：「200 但读模型还没跟上」是**正常滞后**，
 *  不是失败。滞后时「再等等」远比「重发」便宜 —— 重发要再吃一遍 seq（自愈往返），
 *  且一旦引擎侧不是按 id upsert，同一条历史就会被写两遍（见 MAX_RESENDS 注释）。
 *  间隔递增的依据：滞后绝大多数是毫秒级（先密的采样能尽早确认成功、尽早返回），
 *  而少数长尾滞后值得用后面更疏的采样去等 —— 一次失败的总代价仍被 5s 封顶。 */
const READBACK_DELAYS_MS = [0, 750, 1000, 1500, 1750];

/** `/sync/replay` 的调用预算（含 seq 自愈与「200 但未物化」的重发）：
 *  正常路径 1 次；自愈最多 +1；重发再自愈最多 +1。给到 5 是留余量，
 *  超了就是真失败（抛错让调用方回落文本种子）。 */
const MAX_REPLAY_CALLS = 5;

/** 「200 但未物化」**走完整个回读窗口（5s）**仍无一物化 → 才重发，且只重发一次。
 *
 *  重发复用**同一批事件对象**（`reseqBatch` 只平移 seq）：message / part / event id
 *  全不变。**upsert 语义已真机实证**（2026-09-23，opencode 1.18.31）：
 *  同一批事件以相同 message/part id 再 replay，读模型仍 1 行/条、part 无重复；
 *  进一步「同 message/part id + 换新 event id + 落在合法新 seq」绕过事件层去重后重放，
 *  行数与 part 数同样不翻倍 —— 投影层按 **message id + part id** upsert（非追加）。
 *  探针 `.dev/probe-opencode-codec.ts --upsert-arm`（含真实 DB 未变的 before/after 断言）。
 *
 *  两条必须守住的不变量（任何「重编码」都会破坏它们 → 历史翻倍）：
 *  ① **part id 是内容的身份**（不是 message id）：真机实测「同 message id + 新 part id」
 *     会让该消息挂上 2 个 part、正文在回读里出现两次 —— 故重发**只能平移 seq**，
 *     绝不可重新 `encodeOpencodeEvents`（那会产出全新随机 id）。
 *  ② 事件层对「完全相同的 seq」是**幂等 no-op**（真机 200 且 event log 不增），
 *     所以重发在事件层通常什么也没做，它的真实价值只是**再换一个 5s 回读窗口**。 */
const MAX_RESENDS = 1;

/** id 字母表（与引擎 `Identifier` 同表：base62）。 */
const ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

// ─────────────────────────── id 原语（与引擎同构） ───────────────────────────

/** 同毫秒内的自增计数（引擎 `Identifier.ascending` 的同一个不变量：seq = ms*4096 + n）。 */
let idClockMs = 0;
let idClockN = 0;

/**
 * 引擎自己的 identifier 形状（**二进制实证**：`opencode.exe` 里
 * `Identifier.ascending()` = 12 位十六进制（`ms*4096+counter` 的 6 字节大端）
 * + 14 位 base62 随机尾，共 **26** 字符）。
 *
 * 为什么照抄形状而不是随便来个 UUID：这些 id 会进引擎自己的 event log 与读模型，
 * 与它自建的 id 排列在一起（列表排序、日志排障都按这个前缀解析时间）。形状一致
 * 才不至于成为一眼可辨的异物。
 *
 * 注：探针里 `evt_` 用的是 20 字符占位（服务端不校验长度，实测照样通过），本 codec
 * 统一用引擎真实的 26 字符生成器 —— 三个前缀（msg_/prt_/evt_）同一实现。
 */
export function ocIdentifier(now: number): string {
  const ms = Math.max(0, Math.floor(now));
  if (ms !== idClockMs) {
    idClockMs = ms;
    idClockN = 0;
  }
  idClockN++;
  const v = BigInt(ms) * 4096n + BigInt(idClockN);
  let hex = '';
  for (let i = 0; i < 6; i++) hex += Number((v >> BigInt(40 - 8 * i)) & 0xffn).toString(16).padStart(2, '0');
  const rand = randomBytes(14);
  let tail = '';
  for (const b of rand) tail += ID_ALPHABET[b % 62];
  return hex + tail;
}

/** 消息 id（`msg_` + 26）。 */
export const ocMsgId = (now: number): string => `msg_${ocIdentifier(now)}`;
/** part id（`prt_` + 26）。 */
export const ocPartId = (now: number): string => `prt_${ocIdentifier(now)}`;
/** event id（`evt_` + 26）。 */
export const ocEventId = (now: number): string => `evt_${ocIdentifier(now)}`;
/** 工具调用 id（`call_` + 24 hex）—— 只作 tool part 的 callID（IR 的 toolCallId 是
 *  源引擎的形状，写进 opencode 只会让格式自相矛盾；与 ompCodec 同一取舍）。 */
export const ocCallId = (): string => `call_${randomBytes(12).toString('hex')}`;

// ─────────────────────────────── 模型标签 ───────────────────────────────

/** 事件里写的模型（providerID/modelID[/variant]）。 */
export interface OpencodeModelRef {
  providerID: string;
  modelID: string;
  variant?: string;
}

/**
 * 复合 slug `providerID/modelID` → 模型三元组。**与 `OpencodeAdapter.parseModel`
 * 同规则**（首个 `/` 切分）：两处若分叉，历史里的模型标签会指向另一个模型。
 * 无 `/`（跨引擎 fork 继承来的旧引擎别名，如 `minimax-m3`）返回 undefined ——
 * 那种值写进事件只是伪造一个不存在的 provider/model 组合。
 */
export function opencodeModelRef(slug: string): OpencodeModelRef | undefined {
  const s = slug.trim();
  const i = s.indexOf('/');
  if (i <= 0 || i === s.length - 1) return undefined;
  return { providerID: s.slice(0, i), modelID: s.slice(i + 1) };
}

/** 实在拿不到模型标签时的**最后兜底**：`opencode` 是 zen 的 providerID（引擎自建会话
 *  的 provider），`unknown` 是明确的「未知」——不编造一个真实模型名（那会让排障把历史
 *  误判成跑过某个真型号）。是否走了这条兜底如实记进 `stats.extra.modelSource`。 */
const FALLBACK_MODEL: OpencodeModelRef = { providerID: 'opencode', modelID: 'unknown' };

// ─────────────────────────── 工具名 / 入参映射 ───────────────────────────

/**
 * IR 的 `toolKind` → opencode 内置工具名 + 入参。
 *
 * **依据（`OpencodeAdapter` 上的反向映射 + 引擎内建工具名）**：opencode 的原生工具名
 * 是 `bash` / `read` / `write` / `edit` / `grep` / `glob` / `webfetch` / `task` /
 * `todowrite`（适配器 `mapToolKind` 逐条对应：bash|shell→execute、edit|write|patch→edit、
 * grep|glob→search、read|list→read、fetch|search|web→fetch）。本 codec 只映射到这份
 * 清单里的名字 —— 编造清单外的工具名会让历史看起来来自一个不存在的工具。
 *
 * `think` 返回 undefined = 整条跳过（与另三个 codec 同一取舍：跨引擎重放内部推理无意义）。
 *
 * 入参值按 IR 残余信息**尽力合成**：路径取 `locations[0]`（缺则退回标题）、命令取
 * `content.command`（缺则退回标题）、搜索词取标题。**形状对（字段名与真工具一致）
 * 比值全更重要** —— 模型据此知道「当时用 read 看了 X」，值不全时它自己会再读一次。
 * `edit` 只带 `filePath`：IR 里没有 oldString/newString 对（只有 patch 残余），
 * **不伪造一对编辑参数**，改动内容随 output 一起进上下文（见 toolResultBody）。
 *
 * 与另三个 codec 不同，这里**不需要 cwd**：opencode 的工具入参里没有 workdir
 *（会话 directory 就是工作目录），硬塞一个 workdir 字段反而是清单外的形状。
 */
export function opencodeToolCall(
  m: Extract<UnifiedMessage, { kind: 'tool_call' }>,
): { name: string; args: Record<string, unknown> } | undefined {
  const firstPath = m.locations?.[0] ?? m.title;
  switch (m.toolKind) {
    case 'read':
      return { name: 'read', args: { filePath: firstPath } };
    case 'edit':
      // 入参只给路径（真工具的 edit 收 {filePath, oldString, newString}，我们没有后两者
      // —— 编一对假参数会让模型以为「当时这么改的」）。改动内容在 output 里。
      return { name: 'edit', args: { filePath: firstPath } };
    case 'search': {
      const args: Record<string, unknown> = { pattern: m.title };
      if (m.locations?.length) args.path = m.locations[0];
      return { name: 'grep', args };
    }
    case 'execute':
      return { name: 'bash', args: { command: m.content?.command ?? m.title } };
    case 'fetch':
      // opencode 有原生 webfetch（不是走 bash）。
      return { name: 'webfetch', args: { url: m.locations?.[0] ?? m.title } };
    case 'think':
      return undefined;
    default:
      // 兜底：一定存在的工具名 + 标题当命令（模型至少知道「执行过一条命令」这个事实；
      // 编造更具体的工具名反而会误导）。
      return { name: 'bash', args: { command: m.title } };
  }
}

/** 工具结果正文：IR 的 `content.text` / `content.patch` **全文，不截断**（本档相对
 *  文本种子的核心增益）。两者都在时并列，都不在时返回空串（调用方给占位）。
 *  **子代理卡不走这里**：它用 `./subagentCard` 的 `subagentResultText`（多一条
 *  「派发回执 ≠ 结果」的标注），普通工具卡的口径与它逐字一致。 */
function toolResultBody(m: Extract<UnifiedMessage, { kind: 'tool_call' }>): string {
  const parts: string[] = [];
  const text = m.content?.text?.trim();
  const patch = m.content?.patch?.trim();
  if (text) parts.push(text);
  if (patch && patch !== text) parts.push(patch);
  return parts.join('\n\n');
}

/** 权限/提问的作答标签（与 claudeCodec / codexCodec / ompCodec 的 answeredLabel
 *  **同口径**、各自独立：几处若分叉，以「各引擎对同一次决策给同一句话」为准）。 */
function answeredLabel(options: { optionId: string; name: string }[], id?: string): string {
  if (!id) return '未回答';
  if (id === '__cancelled__') return '未回答（已取消）';
  return options.find((o) => o.optionId === id)?.name ?? id;
}

/**
 * 子代理卡 → opencode **原生 `task` 工具**的 tool part 入参：**目标（任务书）随行**。
 *
 * 形状实证（本机真实事件流只读采样 `.dev/probe-opencode-subagent/events.jsonl`，
 * opencode 1.18.31）：`state.input = {description, prompt, subagent_type}`
 * （running 与 completed 两个快照的 input 完全一致；completed 时 state 为
 * `{status:'completed', input, output, metadata, title, time:{start,end}}`）。
 * 同一形状在适配器侧也有一条独立实证：`OpencodeAdapter.ts:1617-1626` 从
 * `input.prompt` 采任务书、从 `input.subagent_type` 取角色徽标。
 *
 * **比塞进 bash 保真**：真 `task` 工具是引擎自己的子代理入口，模型读到的是
 * 「派过一次 task、拿回什么」，而不是一条伪造的 shell 命令。
 *
 * 缺值取舍：`description` 取标题首行（真样本里就是它）、`subagent_type` 取 IR 的
 * `content.subagent.agentType` —— **IR 没给就省掉该键**（真样本里恒带，但值只能
 * 来自采集侧；编一个 `general` 就是声称「跑过某个内置代理」，那是伪造引擎事实）。
 */
export function opencodeSubagentTaskCall(m: SubagentCardMsg): { name: string; args: Record<string, unknown> } {
  const description = (m.title ?? '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  const agentType = m.content?.subagent?.agentType?.trim();
  return {
    name: 'task',
    args: {
      ...(description ? { description } : {}),
      prompt: subagentGoalText(m),
      ...(agentType ? { subagent_type: agentType } : {}),
    },
  };
}

// ─────────────────────────── 事件与编码 ───────────────────────────

/**
 * `/sync/replay` 的一条 event（形状逐字段来自探针实测）：
 *   · `id`          —— `evt_` + 26（引擎自建 event 的同一生成器）；
 *   · `aggregateID` —— 目标会话 id（聚合根）；
 *   · `seq`         —— **必须紧邻递增**（从 `event_sequence.seq + 1` 起）；
 *   · `type`        —— 本 codec 只产出 `message.updated.1` / `message.part.updated.1`；
 *   · `data`        —— `{sessionID, info}` / `{sessionID, part, time}`。
 */
export interface OpencodeReplayEvent {
  id: string;
  aggregateID: string;
  seq: number;
  type: 'message.updated.1' | 'message.part.updated.1';
  data: Record<string, unknown>;
}

/** 编码上下文：在通用 `NativeCodecContext` 上补两件协议级特有的事。
 *  （字段名 `modelRef` 而非 `model`：`NativeCodecContext.model` 是**字符串** slug，
 *  两者语义不同，同名会撞类型 —— 也提醒读者「这是解析后的模型三元组」。） */
export interface OpencodeEncodeContext extends NativeCodecContext {
  /** 起始 seq（缺省 1）。由调用方按 `nextSeq()` 或 seq 冲突自愈的结果给定。 */
  startSeq?: number;
  /** 事件里写的生效模型；缺省从 `ctx.model` 拆，再缺省用兜底占位。 */
  modelRef?: OpencodeModelRef;
}

/**
 * IR → opencode replay events（**纯函数**：不碰网络、不写盘；`inject` 负责发出去）。
 *
 * 事件序（每条 message 先 `message.updated.1` 建消息、再 `message.part.updated.1` 补 part）：
 *   user  → user info + 一个 text part（有正文时）+ N 个 file part（内联图片，
 *           data URL；未内联的附件路径附在正文里）
 *   text  → assistant info + 一个 text part
 *   tool  → assistant info + 一个 tool part（completed；`state` 五件套齐备）
 *   plan / permission / ask_user / error → **user 侧注记消息**（与另三个 codec 的
 *     noteLine 同形：这些是本应用的 UI 事实，不伪装成 opencode 自己的记账）
 *   thinking / turn_end / system → 跳过并计数
 */
export function encodeOpencodeEvents(
  messages: UnifiedMessage[],
  ctx: OpencodeEncodeContext,
): { events: OpencodeReplayEvent[]; stats: NativeCodecStats } {
  const now = ctx.now ?? Date.now();
  // 模型标签的解析链（引擎会话 → ctx.model → 兜底占位）在 `injectOpencodeHistory` 里
  // 走完并把结果放进 `ctx.modelRef`；纯函数这里只做「没给就自己拆，再没有就兜底」。
  const model = ctx.modelRef ?? opencodeModelRef(ctx.model ?? '') ?? FALLBACK_MODEL;
  const stats: NativeCodecStats = {
    turns: 0,
    toolCalls: 0,
    images: 0,
    imagesSkipped: 0,
    skipped: { thinking: 0, turnEnd: 0, system: 0 },
  };
  const events: OpencodeReplayEvent[] = [];
  let seq = ctx.startSeq ?? 1;
  let ts = now;
  /** 被我们写成 `completed` 的非 completed 工具数（见 extra 的如实披露）。 */
  let toolErrorsAsCompleted = 0;

  const push = (type: OpencodeReplayEvent['type'], data: Record<string, unknown>): void => {
    events.push({ id: ocEventId(ts), aggregateID: ctx.sessionId, seq: seq++, type, data });
  };
  /** 单调递增的（虚拟）时间：历史回合的先后**顺序**是唯一语义，时间戳只需单调 ——
   *  不用真实时钟（重放会在同一毫秒内落下几十条，时间戳全相同反而看不出顺序）。 */
  const at = (): number => ++ts;

  /** 上一条 user 消息 id —— assistant 的 `parentID` 指向它（探针实测的父子关系）。
   *  IR 里若历史从助手正文起头（无前置 user），则不写 parentID（服务端不强制）。 */
  let lastUserId: string | undefined;

  const userInfo = (id: string, created: number): Record<string, unknown> => ({
    id,
    sessionID: ctx.sessionId,
    role: 'user',
    time: { created },
    agent: OC_AGENT,
    model: {
      providerID: model.providerID,
      modelID: model.modelID,
      ...(model.variant ? { variant: model.variant } : {}),
    },
  });

  const assistantInfo = (id: string, created: number): Record<string, unknown> => ({
    id,
    sessionID: ctx.sessionId,
    role: 'assistant',
    ...(lastUserId ? { parentID: lastUserId } : {}),
    time: { created, completed: created + 1 },
    modelID: model.modelID,
    providerID: model.providerID,
    ...(model.variant ? { variant: model.variant } : {}),
    mode: OC_AGENT,
    agent: OC_AGENT,
    // path 是**会话目录事实**（探针实测为 cwd/root 同值）：历史回合就发生在这个目录，
    // 照实写。
    path: { cwd: ctx.cwd, root: ctx.cwd },
    // cost/tokens 恒 0：这些「请求」从未真实发生，0 是**最少声明**（不编造 token 数）。
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  });

  /** 用户消息 + 它的 part(s)：**text part（有正文时）在前、N 个 file part 紧随其后**
   *  —— 真实样本的布局（探针实证：同一 user 消息 text 在前、file 在后，time 差 2–4ms）。
   *
   *  为什么 message id 只有一个、part id 各自新生成：**part id 才是内容的身份**
   *  （重发只能平移 seq、绝不重新编码，见 MAX_RESENDS 注释）—— 一条消息挂多个 part
   *  是引擎本来的形状（真实样本亦然）。
   *
   *  为什么空正文**仍然**发消息：纯图消息（只发一张图不写字）是真实形态 —— 旧实现
   *  在这里 `return`，图片连消息一起蒸发；现在只要有图就发（这正是回读校验必须
   *  覆盖 file part 的原因：纯图消息没有正文可供指纹核对）。
   *
   *  各 part 的 `time`（data 层，缺则服务端 500）取 `at()` 的**单调递增值**：历史回合
   *  只有先后顺序这一个语义，`time` 递增即表达「text 先、图后」。 */
  const emitUserParts = (text: string, images: InlineImageData[]): void => {
    const id = ocMsgId(at());
    const created = at();
    push('message.updated.1', { sessionID: ctx.sessionId, info: userInfo(id, created) });
    if (text.trim()) {
      push('message.part.updated.1', {
        sessionID: ctx.sessionId,
        part: { id: ocPartId(at()), sessionID: ctx.sessionId, messageID: id, type: 'text', text },
        // `time` 在 **data 层**（不是 part 内）——缺它服务端直接 500。
        time: created,
      });
    }
    for (const img of images) {
      // **`url` 只能是 data URL**（base64 内联）：`file://` 经 replay 会原样落库，模型
      // 轮询时抛 `AI_DownloadError: URL scheme must be http, https, or data` —— 那是最
      // 阴的失败（HTTP 200、回读形状全对、模型什么也没看到）。故这里当场拼 data URL，
      // 绝不沿用适配器 prompt 受理侧的 `file://` 形状。
      push('message.part.updated.1', {
        sessionID: ctx.sessionId,
        part: {
          id: ocPartId(at()),
          sessionID: ctx.sessionId,
          messageID: id,
          type: 'file',
          // mime 来自扩展名映射（inlineImages → inlineImageMime），不是嗅探：引擎不校验
          // mime，没人替我们兜底。
          mime: img.mediaType,
          url: `data:${img.mediaType};base64,${img.data}`,
        },
        time: at(),
      });
    }
    lastUserId = id;
  };

  /** 助手消息 + 它的 part（text 或 tool）。`build` 拿到本条的 messageID 与其时间戳
   *  （part 里的 `state.time` 由它派生 —— 顺序语义只有「start ≤ end」这一条）。 */
  const emitAssistantPart = (build: (messageID: string, atMs: number) => Record<string, unknown>): void => {
    const id = ocMsgId(at());
    const created = at();
    push('message.updated.1', { sessionID: ctx.sessionId, info: assistantInfo(id, created) });
    push('message.part.updated.1', {
      sessionID: ctx.sessionId,
      part: { ...build(id, created), id: ocPartId(at()), sessionID: ctx.sessionId, messageID: id },
      time: created,
    });
  };

  /** 本应用的机器注记（计划/权限/提问/错误）→ **user 侧**消息（不伪装成助手发言）。
   *  注记永远无图（它是我们合成的文本行）。 */
  const note = (text: string): void => emitUserParts(text, []);

  // 只保留**最后一版**计划快照（中间态被后续快照取代，与文本种子/另三个 codec 同口径）。
  const lastPlanId = [...messages].reverse().find((m) => m.kind === 'plan')?.id;

  /** 子代理卡的计数（进 stats.extra 如实披露，键名与 claude/codex 一致）。 */
  const subagentTally: SubagentTally = { cards: 0, promptMissing: 0, promptTruncated: 0 };

  for (const m of messages) {
    switch (m.kind) {
      case 'user': {
        // 夹取（非图片格式 → 张数上限 → 单张字节上限 → 读盘兜底）与计数口径走
        // `codec/inlineImages` 的**单一实现**（与 claude / codex 同源）：未内联的附件
        // （含超限/读盘失败的图片）退化为路径文本并计数，绝不静默蒸发。
        // `used` 传已内联张数 = 整份历史的**全局**预算（不只是本条消息）。
        const { images, plain, skippedImages } = inlineImages(m.attachments ?? [], {
          maxImages: ctx.maxImages ?? DEFAULT_MAX_IMAGES,
          maxImageBytes: ctx.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES,
          used: stats.images,
        });
        stats.images += images.length;
        stats.imagesSkipped += skippedImages;
        const text = plain.length ? `${m.text}\n（附件: ${plain.join(', ')}）` : m.text;
        // 纯图消息（无正文但有图）**照样发**；两者皆空才跳过（不产生幽灵消息）。
        if (!text.trim() && !images.length) break;
        emitUserParts(text, images);
        stats.turns++;
        break;
      }
      case 'text': {
        // 助手正文；`streaming` 与历史交接无关（历史里的流式标记早已定格）→ 忽略。
        if (!m.text.trim()) break;
        emitAssistantPart(() => ({ type: 'text', text: m.text }));
        break;
      }
      case 'tool_call': {
        // 子代理卡走 opencode **原生 `task` 工具**（**目标 + 结果随行**，见
        // opencodeSubagentTaskCall —— 比塞进 bash 保真）；其余工具卡照旧走
        // opencodeToolCall —— 非子代理卡的行为**完全不变**（回归锚点见单测）。
        const subagent = tallySubagentCard(subagentTally, m);
        const tool = subagent ? opencodeSubagentTaskCall(m) : opencodeToolCall(m);
        if (!tool) break; // toolKind:'think' → 整条跳过
        const done = m.status === 'completed' || m.status === 'failed';
        const body = toolResultBody(m);
        // 未完成/失败：正文带标记（**不写 state.status='error'** —— 那条分支的形状
        // 未实证，猜错就是整次注入 500）。正文标记与另三个 codec 同口径。
        // 子代理卡走共享口径（结果全文 + 未完成标记 + 「派发回执 ≠ 结果」标注）。
        const output = subagent
          ? subagentResultText(m, { unfinished: UNFINISHED_MARK, empty: '（无输出）' })
          : done
            ? body || '（无输出）'
            : body
              ? `${UNFINISHED_MARK}\n\n${body}`
              : UNFINISHED_MARK;
        // 如实计数：这些工具**不是**真的 completed，我们只是把终态写成了 completed
        // （形状未实证的取舍）。数不清就是撒谎，进 extra 供排障。
        if (m.status !== 'completed') toolErrorsAsCompleted++;
        emitAssistantPart((_id, atMs) => ({
          type: 'tool',
          callID: ocCallId(),
          tool: tool.name,
          state: {
            // completed 的必备字段（探针实证）：input / output / title / metadata / time。
            status: 'completed',
            input: tool.args,
            output,
            title: m.title,
            metadata: {},
            time: { start: atMs, end: atMs + 1 },
          },
        }));
        stats.toolCalls++;
        break;
      }
      case 'plan': {
        if (m.id !== lastPlanId) break; // 中间态计划快照：被取代，跳过
        const box = { pending: '[ ]', in_progress: '[~]', completed: '[x]' } as const;
        note(`【计划】\n${m.entries.map((e) => `  ${box[e.status]} ${e.content}`).join('\n')}`);
        break;
      }
      case 'permission': {
        note(`【权限】${m.title} → ${answeredLabel(m.options, m.answeredOptionId)}`);
        break;
      }
      case 'ask_user': {
        note(`【AI 提问】${m.question} → 用户回答: ${m.answeredNote ?? answeredLabel(m.options, m.answeredOptionId)}`);
        break;
      }
      case 'error': {
        note(`【错误】${m.message}`);
        break;
      }
      case 'thinking': {
        stats.skipped.thinking++; // 不写思考链（与另三个 codec 同取舍）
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

  stats.extra = {
    // 如实披露事件件数与起始 seq（排障先看这两个：seq 不对会直接命中服务端的
    // "Sequence mismatch"）。
    events: events.length,
    // 注入体量（事件串的字符数）：协议级没有「产物文件」，文件级那边至少有
    // `diskBytes`/`seedChars` 可比；不报这个数的话，用户/排障看不到这次到底灌了
    // 多少内容（含 base64 图片时可比文本种子大一个量级）。**只是披露，不做闸门** ——
    // 尺寸闸门在 `planEngineSwitch`（按可用窗口判 tier），协议级注入同样受它约束。
    eventsChars: JSON.stringify(events).length,
    startSeq: ctx.startSeq ?? 1,
    model: `${model.providerID}/${model.modelID}`,
    ...(toolErrorsAsCompleted ? { toolErrorsAsCompleted } : {}),
    // 子代理卡的如实披露（键名与 claude/codex 一致；只在真有子代理卡时才建键）。
    // 目标/结果的标注已就地写进 tool part 的 state.input/output，计数只为让调用方
    // 在分割线/日志里如实说话（绝不静默）。
    ...(subagentTally.cards
      ? {
          subagentCards: subagentTally.cards,
          subagentPromptMissing: subagentTally.promptMissing,
          subagentPromptTruncated: subagentTally.promptTruncated,
        }
      : {}),
  };
  return { events, stats };
}

// ─────────────────────────── 传输层契约 ───────────────────────────

/** `POST /sync/replay` 的结果（**低层原语**：不自愈，只如实回报）。 */
export interface OpencodeReplayResult {
  ok: boolean;
  /** HTTP 状态码（0 = 请求根本没发出去/网络异常）。 */
  status: number;
  /** 失败时的服务端响应原文（**原样带回**：seq 冲突的期望值就写在里面）。 */
  error?: string;
}

/**
 * 协议级注入的**不透明**通道（由 `OpencodeAdapter.nativeInjectTransport()` 提供）。
 * 鉴权（Basic opencode:<password>）与目录路由（`x-opencode-directory`）**由适配器
 * 用既有的 `OpencodeServerHost.headers(cwd)` 统一携带** —— 本 codec 不认识它们。
 */
export interface OpencodeInjectTransport {
  /** 目标会话当前生效的模型（`GET /session/{id}`）；undefined = 引擎没报。 */
  sessionModel(sessionID: string): Promise<OpencodeModelRef | undefined>;
  /** 该聚合下一条 event 的 seq（`event_sequence.seq + 1`）。**可选**：缺席/抛错都会
   *  退回「从 1 起头 + seq 冲突自愈」（见 injectOpencodeHistory）。 */
  nextSeq?(sessionID: string): Promise<number>;
  /** `POST /sync/replay`。 */
  replay(sessionID: string, directory: string, events: OpencodeReplayEvent[]): Promise<OpencodeReplayResult>;
  /** `GET /session/{id}/message` → `[{info, parts}]`（回读校验用，原样返回）。 */
  readMessages(sessionID: string, directory: string): Promise<unknown[]>;
}

/** 从服务端错误原文里抠出「期望的 seq」：`Sequence mismatch for aggregate: expected N, got M`。
 *  抠不到返回 undefined（= 不是 seq 冲突，别拿它当自愈依据）。 */
export function expectedSeqFromError(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const m = /expected (\d+), got \d+/.exec(text);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** url 指纹取的**前缀长度**：`data:image/png;base64,`（22）再留 44 个 base64 字符
 *  ≈ 图片前 33 字节 —— 够把「换了一张图」区分开，又不会把整串 base64 留一份。 */
const URL_HEAD_CHARS = 64;

/** 回读里一个 file part 的指纹（**只留长度 + 前缀**：单张 base64 可达数 MB，
 *  逐条留整串就是与回读体同量级的内存放大）。 */
interface FilePartFingerprint {
  /** part id —— **内容的身份**（重发只平移 seq、绝不换 id，故 id 足以定位本批的图）。 */
  id: string;
  urlLen: number;
  urlHead: string;
}

/** 回读的 `[{info, parts}]` → 消息 id 集合 + **text part 正文** + part id → 形状指纹。
 *  只留我们核对要用的字段：**不再 `JSON.stringify` 整个回读体**（含 base64 的回读体
 *  一份就是几十 MB，那正是要防的放大）。 */
function readbackIndex(list: unknown[]): {
  ids: Set<string>;
  texts: string[];
  parts: Map<string, { type: string; urlLen: number; urlHead: string }>;
} {
  const ids = new Set<string>();
  const texts: string[] = [];
  const parts = new Map<string, { type: string; urlLen: number; urlHead: string }>();
  for (const row of list) {
    if (!isRecord(row)) continue;
    const id = isRecord(row.info) ? row.info.id : undefined;
    if (typeof id === 'string') ids.add(id);
    const list2 = Array.isArray(row.parts) ? row.parts : [];
    for (const p of list2) {
      if (!isRecord(p)) continue;
      if (typeof p.text === 'string') texts.push(p.text);
      if (typeof p.id === 'string') {
        const url = typeof p.url === 'string' ? p.url : undefined;
        parts.set(p.id, {
          type: typeof p.type === 'string' ? p.type : '',
          urlLen: url === undefined ? -1 : url.length,
          urlHead: url === undefined ? '' : url.slice(0, URL_HEAD_CHARS),
        });
      }
    }
  }
  return { ids, texts, parts };
}

/** 本批事件里**每条消息**的 id（user + assistant）与该批的「内容指纹」
 *  （末条 user 的正文 + 全部 file part 的 url 指纹 —— 回读时用它们证明「不只是空壳
 *  物化了」）。
 *  单趟扫完（历史可能上万条事件，逐条 `find` 是平方级）。 */
function expectedFromEvents(events: OpencodeReplayEvent[]): {
  messageIds: string[];
  probeText: string;
  fileParts: FilePartFingerprint[];
} {
  const messageIds: string[] = [];
  const fileParts: FilePartFingerprint[] = [];
  let probeText = '';
  let lastUserId = '';
  for (const e of events) {
    if (e.type === 'message.updated.1') {
      const info = isRecord(e.data.info) ? e.data.info : undefined;
      const id = info?.id;
      if (typeof id === 'string') {
        messageIds.push(id);
        if (info?.role === 'user') {
          lastUserId = id;
          // 换了一条 user 消息 → 正文指纹**重新起算**（要证明的是「**末条** user 的正文
          // 可见」；不重置的话，纯图消息会沿用上一条的正文，等于拿别的消息当替身）。
          probeText = '';
        }
      }
      continue;
    }
    // part 恒紧跟其 message（本 codec 的产出顺序）→ 只认末条 user 的 text part。
    const part = isRecord(e.data.part) ? e.data.part : undefined;
    if (!part) continue;
    if (part.type === 'text' && part.messageID === lastUserId && typeof part.text === 'string' && part.text.trim()) {
      probeText = part.text;
    }
    if (part.type === 'file' && typeof part.id === 'string') {
      const url = typeof part.url === 'string' ? part.url : '';
      fileParts.push({ id: part.id, urlLen: url.length, urlHead: url.slice(0, URL_HEAD_CHARS) });
    }
  }
  return { messageIds, probeText, fileParts };
}

/** 某个 file part 是否在回读里**原样物化**（存在 + type 对 + url 长度与前缀对）。 */
function filePartMaterialized(
  idx: { parts: Map<string, { type: string; urlLen: number; urlHead: string }> },
  f: FilePartFingerprint,
): boolean {
  const got = idx.parts.get(f.id);
  return !!got && got.type === 'file' && got.urlLen === f.urlLen && got.urlHead === f.urlHead;
}

/** 回读校验：本批**每条消息 id 都物化**、末条 user 正文原样可见、**每个图片 part 都
 *  带正确的 url 指纹**。
 *  「条数 + 内容 + 图片」三件都查：只查条数会漏掉「行在但正文空」；**不查 file part 会
 *  漏掉「消息行物化了、图没物化」** —— 那是纯图消息唯一的破绽（没有正文可核对），
 *  而「200 ≠ 生效」正是本档立命的判据（探针见过 200 但行未物化）。 */
function readbackOk(list: unknown[], events: OpencodeReplayEvent[]): boolean {
  const { messageIds, probeText, fileParts } = expectedFromEvents(events);
  if (!messageIds.length) return true; // 本批没有消息（只有跳过的东西）→ 无从校验
  const idx = readbackIndex(list);
  for (const id of messageIds) if (!idx.ids.has(id)) return false;
  if (probeText && !idx.texts.some((t) => t.includes(probeText))) return false;
  for (const f of fileParts) if (!filePartMaterialized(idx, f)) return false;
  return true;
}

/** 把整批事件的 `seq` 平移到新起点（`startSeq + i`）。**id 一个都不动** ——
 *  自愈与重发都必须复用它：事件批是 `encodeOpencodeEvents` 的产物，重新编码会换掉
 *  message/part id，于是「已进 event log 的旧 id」与「新 id」并存 → 目标会话历史
 *  **翻倍**（2026-09 对抗审查发现的真缺陷）。
 *  依据：引擎按 message id 物化读模型，同 id 重复写入是 upsert；seq 只需紧邻递增。 */
function reseqBatch(events: OpencodeReplayEvent[], startSeq: number): void {
  events.forEach((e, i) => {
    e.seq = startSeq + i;
  });
}

/**
 * 注入主流程（`NativeCodec.inject` 的实现体；抽出来是为了让测试能直接喂 transport）。
 *
 * 步骤与每一步的理由：
 *   1. **解析生效模型**：先问引擎（`sessionModel`），退回 `ctx.model` 拆解，再退回兜底
 *      —— 三者都没把握时的事在 `stats.extra.modelSource` 里如实标出；
 *   2. **定起始 seq**：`nextSeq()` 拿得到就用它；拿不到（老 server / 端点漂移）从 1
 *      起头，靠 seq 冲突自愈落到真值；
 *   3. **replay（带自愈）**：见下面的循环 —— 自愈只 `reseqBatch`，**绝不重新编码**；
 *   4. **回读校验**：`GET /session/{id}/message` 核对本批每条消息都物化了、正文与
 *      **图片 part 的 url 指纹**都对（200 ≠ 生效）。
 *      核对不过**先延长回读**（5s 窗口，`READBACK_DELAYS_MS`）—— 读模型滞后是常态，
 *      立刻重发既贵又可能把历史写两遍；
 *   5. 整段窗口仍无一物化 → **重发一次同一批事件**（id 不变、seq 平移）；再不过 → 抛错，
 *      由调用方回落文本种子（**绝不静默**）。
 *
 * 失败一律抛出可读错误（调用方负责 compatAudit + log.warn + 回落）。
 */
export async function injectOpencodeHistory(
  transport: OpencodeInjectTransport,
  messages: UnifiedMessage[],
  ctx: NativeCodecContext,
): Promise<NativeCodecStats> {
  const now = ctx.now ?? Date.now();

  // ── 1. 生效模型
  let model: OpencodeModelRef | undefined;
  let modelSource: 'engine-session' | 'ctx' | 'placeholder' = 'ctx';
  try {
    model = await transport.sessionModel(ctx.sessionId);
    if (model) modelSource = 'engine-session';
  } catch {
    // 模型标签取不到**不是**致命伤（历史事件照写，只是标签精度差一档）——不因此失败，
    // 由下面的回落链兜底，并在 extra.modelSource 如实标出来。
    model = undefined;
  }
  if (!model) {
    model = opencodeModelRef(ctx.model);
    modelSource = model ? 'ctx' : 'placeholder';
    if (!model) model = FALLBACK_MODEL;
  }

  // ── 2. 起始 seq（拿不到就交给自愈）
  let startSeq = 1;
  let seqSource: 'engine' | 'default' = 'default';
  if (transport.nextSeq) {
    try {
      const n = await transport.nextSeq(ctx.sessionId);
      if (Number.isFinite(n) && n >= 0) {
        startSeq = n;
        seqSource = 'engine';
      }
    } catch {
      seqSource = 'default'; // 老 server 没有该端点：从 1 起头，自愈会纠正
    }
  }

  // ── 3+4+5. replay（自愈 + 回读校验 + 必要时重发一次）
  let batch = encodeOpencodeEvents(messages, { ...ctx, now, startSeq, modelRef: model });
  if (!batch.events.length) {
    // 历史里没有可编码的东西（全是被跳过的 thinking/system/turn_end…）：**不发请求**
    // ——空 events 数组在服务端的行为未探针实证，为一个零信息批去赌它的边界不值得。
    // 如实返回「注入 0 轮」，调用方照常写回执（数字真、没有假成功）。
    batch.stats.extra = { ...(batch.stats.extra ?? {}), replayCalls: 0, seqHeals: 0, seqSource, modelSource };
    return batch.stats;
  }
  let calls = 0;
  let heals = 0;
  let resends = 0;
  let lastFailure = '';

  while (calls < MAX_REPLAY_CALLS) {
    calls++;
    const res = await transport.replay(ctx.sessionId, ctx.cwd, batch.events);
    if (!res.ok) {
      const expected = expectedSeqFromError(res.error);
      if (expected !== undefined && expected !== startSeq) {
        // 服务端把期望值写在错误里 → 照它平移 seq 再发（协议自愈，不猜）。
        // **只平移、不重编码**：id 必须保持不变，否则本批消息会在引擎里落两遍
        //（见 reseqBatch 注释）。
        heals++;
        startSeq = expected;
        reseqBatch(batch.events, startSeq);
        continue;
      }
      throw new Error(
        `opencode /sync/replay 失败：HTTP ${res.status}${res.error ? ` ${res.error.slice(0, 400)}` : ''}`,
      );
    }
    // 回读校验（**200 ≠ 生效**：探针见过 200 但行未物化）。整段 5s 窗口走完才
    // 判「没物化」—— 读模型滞后是常态，先等、别急着重发。
    const verdict = await verifyReadback(transport, ctx, batch.events);
    if (verdict.ok) {
      batch.stats.extra = {
        ...(batch.stats.extra ?? {}),
        // 起始 seq 报**实际用上的那个**（自愈过就不等于编码时的 ctx.startSeq）。
        startSeq,
        replayCalls: calls,
        seqHeals: heals,
        seqSource,
        modelSource,
      };
      return batch.stats;
    }
    lastFailure = verdict.detail;
    resends++;
    if (resends > MAX_RESENDS) break;
    // 重发**同一批事件**：id 不变（引擎按 message id 物化 ⇒ upsert 不翻倍），只把
    // seq 平移回本批起点。上一批已消费的序号会被服务端挡下（"expected N"）→ 下一轮
    // 自愈把整批对齐到真值。**绝不重新编码**（重新编码 = 换 id = 历史翻倍）。
    reseqBatch(batch.events, startSeq);
  }
  throw new Error(
    `opencode 注入回读校验不通过（已重发 ${resends} 次）：${lastFailure || '未知'}`,
  );
}

/** 回读校验（按 `READBACK_DELAYS_MS` 采样 5 次，总窗口 5.0s —— 读模型滞后是常态，
 *  等满窗口才判「没物化」，不给一个滞后中的服务端扣上失败的帽子）。
 *  读盘/网络异常按「未通过」处理并保留原文（一次读失败不该直接判死：它可能是
 *  物化延迟中的抖动）。 */
async function verifyReadback(
  transport: OpencodeInjectTransport,
  ctx: NativeCodecContext,
  events: OpencodeReplayEvent[],
): Promise<{ ok: boolean; detail: string }> {
  let last = '';
  for (const delay of READBACK_DELAYS_MS) {
    if (delay) await sleep(delay);
    try {
      const list = await transport.readMessages(ctx.sessionId, ctx.cwd);
      if (readbackOk(list, events)) return { ok: true, detail: '' };
      const { messageIds, fileParts } = expectedFromEvents(events);
      const idx = readbackIndex(list);
      const missing = messageIds.filter((id) => !idx.ids.has(id));
      const badImages = fileParts.filter((f) => !filePartMaterialized(idx, f));
      last =
        `期望 ${messageIds.length} 条消息，缺 ${missing.length} 条（如 ${missing[0] ?? '-'}）` +
        (fileParts.length ? `；期望 ${fileParts.length} 个图片 part，不符 ${badImages.length} 个（如 ${badImages[0]?.id ?? '-'}）` : '');
    } catch (err) {
      last = `回读请求失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return { ok: false, detail: last };
}

// ─────────────────────────── NativeCodec 实现 ───────────────────────────

/**
 * `NativeCodec` 的 opencode 实现（**协议级**：只有 `inject`，没有 `encode` /
 * `materialize` —— 没有产物可言）。
 *
 * 能力边界（`capability.note` 同步声明）：`POST /sync/replay` 协议级注入；会话 id
 * 由**服务端**生成（`POST /session` 不接受指定 id）；注入后**回读校验**（200 ≠ 生效，
 * 含图片 part 的 url 指纹）；图片内联为 `type:'file'` part（`data:` URL，探针实证
 * 1.18.31，见文件头）；thinking/turn_end/system 不写；失败的工具写 `completed` +
 * 正文标记（error 分支形状未实证）。
 *
 * `available()`：**恒 true**，理由说清（不为图省事）：协议级的可用性闸门不在 codec 里
 * ——它取决于适配器有没有实现 `nativeInjectTransport()`，而 `available()` 签名上拿不到
 * 适配器。真正的那道闸门在调用方：`injectPendingNativeHandover` 拿到 `undefined`
 * transport 时按失败处理（compatAudit 的 rejected-method + 回落文本种子 + 告警）。
 * 换个说法：这里返回 false 只会让**所有** opencode 交接静默退回文本种子，反而掩盖
 * 「适配器没接通道」这个真实原因。
 */
export const opencodeNativeCodec: NativeCodec = {
  engine: 'opencode',
  capability: {
    images: true,
    toolTurns: true,
    note: '协议级 POST /sync/replay（写引擎自己的 event log + 读模型）；会话 id 由服务端生成；注入后回读校验（含图片 part 的 url 指纹）；图片内联为 type:file part 的 data: URL（探针实证 1.18.31）；**子代理目标+结果全文随行、内部过程不带**（子代理卡写原生 task tool part，state.input={description,prompt,subagent_type}、state.output=结果全文，真事件流实证 1.18.31）；thinking/turn_end/system 不写；失败的工具写 completed + 正文标记',
  },
  available: () => true,
  inject: async (messages: UnifiedMessage[], ctx: NativeCodecContext & { transport: unknown }) => {
    const transport = ctx.transport as OpencodeInjectTransport | undefined;
    // 形状不对的 transport（undefined / 缺方法）= 适配器没接这条通道 —— 抛可读错误
    // （调用方按失败处理：记账 + 回落），**不猜**、不降级成别的通道。
    if (!transport || typeof transport.replay !== 'function' || typeof transport.readMessages !== 'function') {
      throw new Error('opencode 注入通道缺失或形状不符（期望 nativeInjectTransport 返回 OpencodeInjectTransport）');
    }
    if (typeof transport.sessionModel !== 'function') {
      // sessionModel 是必填项：缺席说明适配器实现的是旧契约。模型标签可以兜底，但
      // 静默吞掉「契约不符」会把排障引到错误方向 —— 明说。
      throw new Error('opencode 注入通道缺少 sessionModel()（契约见 opencodeCodec 头部）');
    }
    return injectOpencodeHistory(transport, messages, ctx);
  },
};
