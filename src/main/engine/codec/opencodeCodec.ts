/**
 * opencodeCodec — 跨引擎交接「原生格式 codec」**v2 版**（协议级）。
 *
 * ## 为什么是 v2 重写（2026-09-30）
 *
 * v1 版走 `POST /sync/replay`（把事件写进引擎自己的 event log + 读模型）。
 * **opencode v2 删除了该端点**（实测 405；`/sync/history` 同样不存在）——
 * 那条路整条断掉，v1 codec 与本适配器的 `nativeInjectTransport()` 一并移除。
 *
 * v2 的替代机制是 **`POST /api/experimental/session/import`**：客户端交一份
 * 完整体（`{info, messages}`，即 `SessionTransfer.Data`），服务端把它落成
 * 一个**真实的引擎会话**。真机实测（探针 `.dev/ocv2-probe/probe-import.mjs`）：
 * 导入后 `GET /api/session/{id}/context` 逐条读得回（含 reasoning / tool / idle），
 * 且**模型真的看见了历史** —— 让它复述导入的暗号，答 `PURPLE-ELEPHANT-42` ✅。
 *
 * ## 与 v1 路线关键差异（决定了本实现的形状）
 *
 *  1. **id 由客户端给**（`info.id`）。故它仍是**协议级**（没有产物文件、不能在
 *     fork 时凭空造出引擎会话），注入时机与 v1 相同 —— 适配器建好会话后灌。
 *  2. **导入到已存在的 id 会 409**（`ConflictError`）。而适配器 `start()` 已经
 *     建了一个占位会话（= 同一个 id）→ 注入前必须先 `DELETE` 它，再 import。
 *     **顺序不可颠倒**（先删后建），否则必然冲突。
 *  3. **消息 id 必须全局唯一**：重复 import 同一批 id 会 500（实测）。本 codec
 *     每次注入都生成全新 id，绝不复用。
 *
 * ## 保真度（本档相对文本种子的增益）
 *
 *  · **正文全文**（文本种子按预算截断）；
 *  · **工具调用与结果配对**（真 `tool` 内容块 + 终态 content 全文）；
 *  · **推理链随行**（`reasoning` 内容块）—— v1 的 replay 路线拿不到，v2 是一等公民；
 *  · **图片真内联**（`Prompt.FileAttachment` 的 `data`(base64) + `mime` + `source`）。
 *
 * 编码口径与另四个 codec 逐字对齐（未完成标记 / 子代理「派发回执 ≠ 结果」/
 * 机器注记走 user 侧 / thinking 与 turn_end 跳过并计数）。
 */

import { randomBytes } from 'node:crypto';

import type { UnifiedMessage } from '@shared/types';
import { log } from '../../log/logger';
import { sleep } from '../../util/async';
import { subagentGoalText, subagentResultText, tallySubagentCard, type SubagentTally } from './subagentCard';
import {
  NativeInjectFailure,
  type HandoverDocumentAttachment,
  type NativeCodec,
  type NativeCodecContext,
  type NativeCodecStats,
} from './types';
import { DEFAULT_MAX_IMAGE_BYTES, DEFAULT_MAX_IMAGES, inlineImages, type InlineImageData } from './inlineImages';
import { answeredLabel, toolResultBody, userMessageTextWithSelections } from './nativeShared';

/** 未完成/失败工具的 output 前置标记（与 claudeCodec / codexCodec / ompCodec **同口径**）。 */
const UNFINISHED_MARK = '（未完成/被中断）';

/** 历史回合的 `agent` 标签：真实值与探针合成值都是 `build`。 */
const OC_AGENT = 'build';

/**
 * id 字母表（与引擎 `Identifier` 同表：base62）。
 * 形状照抄（26 字符 = 12 hex 时间前缀 + 14 base62 随机尾）——这些 id 会进引擎自己的
 * 库与列表排序，形状一致才不至于成为一眼可辨的异物。
 */
const ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** 同毫秒内的自增计数（引擎 `Identifier.ascending` 的同一不变量：seq = ms*4096 + n）。 */
let idClockMs = 0;
let idClockN = 0;

/** 引擎自己的 identifier 形状（v2 实测同为 26 字符）。 */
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

/** 消息 id（`msg_` + 26）。**必须全局唯一**：重复 import 同一批 id 实测 500。 */
export const ocMsgId = (now: number): string => `msg_${ocIdentifier(now)}`;
/** 工具调用 id（`call_` + 24 hex）—— IR 的 toolCallId 是**源引擎**的形状，
 *  写进 opencode 只会让格式自相矛盾（与 ompCodec 同一取舍）。 */
export const ocCallId = (): string => `call_${randomBytes(12).toString('hex')}`;

// ─────────────────────────────── 模型标签 ───────────────────────────────

/** 会话与消息上写的模型（`{id, providerID, variant?}`，v2 的 `Model.Ref`）。 */
export interface OpencodeV2ModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

/**
 * 复合 slug `providerID/modelID` → v2 的 `Model.Ref`。**与 `OpencodeAdapter.parseModel`
 * 同规则**（首个 `/` 切分）：两处若分叉，历史里的模型标签会指向另一个模型。
 * 无 `/`（跨引擎 fork 继承的旧引擎别名）返回 undefined —— 那种值写进会话只是
 * 伪造一个不存在的 provider/model 组合。
 */
export function opencodeV2ModelRef(slug: string, variant?: string): OpencodeV2ModelRef | undefined {
  const s = slug.trim();
  const i = s.indexOf('/');
  if (i <= 0 || i === s.length - 1) return undefined;
  return { providerID: s.slice(0, i), id: s.slice(i + 1), ...(variant ? { variant } : {}) };
}

/** 实在拿不到模型标签时的**最后兜底**：`opencode` 是 zen 的 providerID（引擎自建
 *  会话的 provider），`unknown` 是明确的「未知」——不编造一个真实模型名。
 *  是否走了这条兜底如实记进 `stats.extra.modelSource`。 */
const FALLBACK_MODEL: OpencodeV2ModelRef = { providerID: 'opencode', id: 'unknown' };

// ─────────────────────────── 工具名 / 入参映射 ───────────────────────────

/**
 * IR 的 `toolKind` → opencode **v2 内置工具名** + 入参。
 *
 * ⚠ **v2 改了工具名与入参字段**（v1→v2 的 `RENAMED_TOOLS` 与实测帧双证）：
 *   · `bash` → **`shell`**；`task` → **`subagent`**；`apply_patch` → **`patch`**
 *   · 路径字段是 **`path`**（v1 是 `filePath`）—— 真机帧实证：
 *     `session.tool.called` 的 `input={"path":"package.json"}`。
 *  本 codec 只映射到这份**实测清单**里的名字：编造清单外的工具名会让历史看起来
 *  来自一个不存在的工具。
 *
 * `think` 返回 undefined = 整条跳过（与另四个 codec 同一取舍：跨引擎重放内部推理
 * 无意义 —— 注意这与「reasoning 内容块随行」不冲突：那是**助手消息自己的**推理链）。
 *
 * 入参值按 IR 残余信息**尽力合成**：路径取 `locations[0]`（缺则退回标题）、命令取
 * `content.command`（缺则退回标题）、搜索词取标题。**形状对（字段名与真工具一致）
 * 比值全更重要** —— 模型据此知道「当时用 read 看了 X」，值不全时它自己会再读一次。
 * `edit` 只带 `path`：IR 里没有 oldString/newString 对（只有 patch 残余），
 * **不伪造一对编辑参数**。
 */
export function opencodeV2ToolCall(
  m: Extract<UnifiedMessage, { kind: 'tool_call' }>,
): { name: string; input: Record<string, unknown> } | undefined {
  const firstPath = m.locations?.[0] ?? m.title;
  switch (m.toolKind) {
    case 'read':
      return { name: 'read', input: { path: firstPath } };
    case 'edit':
      // 入参只给路径（真 edit 收 {path, oldString, newString}，我们没有后两者
      // —— 编一对假参数会让模型以为「当时这么改的」）。改动内容在结果正文里。
      return { name: 'edit', input: { path: firstPath } };
    case 'search': {
      const input: Record<string, unknown> = { pattern: m.title };
      if (m.locations?.length) input.path = m.locations[0];
      return { name: 'grep', input };
    }
    case 'execute':
      // v2 的工具名是 `shell`（v1 是 bash）。
      return { name: 'shell', input: { command: m.content?.command ?? m.title } };
    case 'fetch':
      // opencode 有原生 webfetch（不是走 shell）。
      return { name: 'webfetch', input: { url: m.locations?.[0] ?? m.title } };
    case 'think':
    case 'compact':
      return undefined;
    default:
      // 兜底：一定存在的工具名 + 标题当命令（模型至少知道「执行过一条命令」这个事实；
      // 编造更具体的工具名反而会误导）。
      return { name: 'shell', input: { command: m.title } };
  }
}

/**
 * 子代理卡 → opencode **v2 原生 `subagent` 工具**的输入（**目标随行**）。
 *
 * 形状实证（v2 schema `tool/plugin/subagent.ts` 的 `Input` + 真机帧）：
 * `{agent, description, prompt, model?, sessionID?, background?}`。
 * 与 v1 的 `{description, prompt, subagent_type}` **字段名不同**：
 * 角色键从 `subagent_type` 改名为 **`agent`**。
 *
 * **比塞进 shell 保真**：真 `subagent` 工具是引擎自己的子代理入口，模型读到的是
 * 「派过一次子代理、拿回什么」，而不是一条伪造的 shell 命令。
 *
 * ⚠ v2 schema 里 `agent` 是必填，但本处是**历史记录**（不是要引擎真的派发），
 * 导入只需形状可容纳；IR 没给时**省掉该键**而非编造一个角色名（编造等于声称
 * 「跑过某个内置代理」，那是伪造引擎事实）。
 */
export function opencodeV2SubagentCall(m: Extract<UnifiedMessage, { kind: 'tool_call' }>): {
  name: string;
  input: Record<string, unknown>;
} {
  const description = (m.title ?? '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  const agentType = m.content?.subagent?.agentType?.trim();
  return {
    name: 'subagent',
    input: {
      ...(agentType ? { agent: agentType } : {}),
      ...(description ? { description } : {}),
      prompt: subagentGoalText(m),
    },
  };
}

// ─────────────────────────── v2 消息编码 ───────────────────────────

/** v2 消息 union 的**最小可用形状**（本 codec 只写其中几个 type）。 */
type V2Message = Record<string, unknown>;

/** `SessionTransfer.Data`（import 的请求体，`{info, messages}` + 顶层 location）。 */
export interface OpencodeImportPayload {
  info: Record<string, unknown>;
  messages: V2Message[];
  location: { directory: string };
}

export interface OpencodeV2EncodeContext extends NativeCodecContext {
  /** 项目 id（服务端按 `location.directory` 重新 resolve，故这里只是占位合法值）。 */
  projectID?: string;
  /** 显式模型三元组（由传输层按「引擎会话实际模型」解析后给入；缺省由
   *  `ctx.model` 拆 slug）。 */
  modelRef?: OpencodeV2ModelRef;
}

/**
 * IR → `SessionTransfer.Data`（**纯函数**：只读图片附件与调用方读好的文档载荷，不写盘、不发请求）。
 *
 * 输出顺序即引擎读到的历史顺序。映射表：
 *   user       → `user` 消息（正文 + 内联图片 files + 目标可原生收的文档 files）
 *   text       → `assistant` 消息（text 内容块）
 *   thinking   → `assistant` 消息（reasoning 内容块）★ v1 replay 拿不到，v2 是一等公民
 *   tool_call  → `assistant` 消息（tool 内容块，含终态 content）
 *   plan/permission/ask_user/error → **user 侧**机器注记（不伪装成助手发言）
 *   turn_end   → `idle` 消息（标记回合边界；引擎用它划分 turn）
 *   system     → 跳过并计数（本应用的 UI chrome）
 */
export function encodeOpencodeImport(
  messages: UnifiedMessage[],
  ctx: OpencodeV2EncodeContext,
): { payload: OpencodeImportPayload; stats: NativeCodecStats } {
  const now = ctx.now ?? Date.now();
  const explicit = ctx.modelRef ?? opencodeV2ModelRef(ctx.model ?? '');
  const model = explicit ?? FALLBACK_MODEL;
  const stats: NativeCodecStats = {
    turns: 0,
    toolCalls: 0,
    images: 0,
    imagesSkipped: 0,
    skipped: { thinking: 0, turnEnd: 0, system: 0 },
  };
  const out: V2Message[] = [];
  /** 虚拟时间：历史回合的**先后顺序**是唯一语义，时间戳只需单调。 */
  let ts = now;
  const at = (): number => ++ts;
  /** 被我们写成 `completed` 的非 completed 工具数（如实披露）。 */
  let toolErrorsAsCompleted = 0;
  /** 交接期内联的文档数（调用方已过能力闸门，见 ctx.handoverDocuments）。 */
  let documentsInlined = 0;
  const subagentTally: SubagentTally = { cards: 0, promptMissing: 0, promptTruncated: 0 };

  /** 一条 user 消息（正文 + 图片附件 + 目标可原生收的文档附件）。 */
  const emitUser = (
    text: string,
    images: InlineImageData[],
    documents: HandoverDocumentAttachment[] = [],
  ): void => {
    const created = at();
    out.push({
      id: ocMsgId(created),
      time: { created },
      type: 'user',
      text,
      ...(images.length || documents.length
        ? {
            files: [
              ...images.map((img) => ({
                // v2 的 `Prompt.FileAttachment`：`data` 是**纯 base64**（无 data URL 前缀，
                // schema 有 Base64 格式校验），`mime` 显式给，`source` 标 inline。
                // 这是 v2 相对 v1 的**真增益**：v1 的 file part 只能塞 data URL 字符串。
                data: img.data,
                mime: img.mediaType,
                source: { type: 'inline' },
              })),
              // 文档（PDF）走同一 `FileAttachment` 形状 —— 真机实证 user 消息的
              // `files` 就长这样（`{data,mime,source}`，`name` 可选）。能力闸门在
              // 调用方（只有目标模型确实声明 pdf 输入时才会给到这里）。
              ...documents.map((doc) => ({
                data: doc.data,
                mime: doc.mime,
                source: { type: 'inline' },
                name: doc.name,
              })),
            ],
          }
        : {}),
    });
  };

  /** 一条 assistant 消息（若干内容块）。 */
  const emitAssistant = (content: V2Message[]): void => {
    const created = at();
    out.push({
      id: ocMsgId(created),
      time: { created, streamed: created + 1, completed: created + 2 },
      type: 'assistant',
      agent: OC_AGENT,
      model,
      content,
      // 历史回合的「请求」从未真实发生：cost/tokens 恒 0 是**最少声明**。
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      finish: 'stop',
    });
  };

  /** 机器注记（计划/权限/提问/错误）→ **user 侧**消息（不伪装成助手发言）。 */
  const note = (text: string): void => emitUser(text, []);

  // 只保留**最后一版**计划快照（中间态被后续快照取代，与文本种子/另四个 codec 同口径）。
  const lastPlanId = [...messages].reverse().find((m) => m.kind === 'plan')?.id;

  for (const m of messages) {
    switch (m.kind) {
      case 'user': {
        // 调用方已判定「目标模型本次能原生收」的文档（PDF）走真文件块；其余附件
        // 仍按图片夹取策略处理（未内联的非图片退化为路径文本，信息不丢）。
        const nativeDocs: HandoverDocumentAttachment[] = [];
        const rest: string[] = [];
        for (const path of m.attachments ?? []) {
          const doc = ctx.handoverDocuments?.get(path);
          if (doc) nativeDocs.push(doc);
          else rest.push(path);
        }
        // 夹取策略与计数口径走 `codec/inlineImages` 的**单一实现**（与 claude/codex/omp 同源）。
        const { images, plain, skippedImages } = inlineImages(rest, {
          maxImages: ctx.maxImages ?? DEFAULT_MAX_IMAGES,
          maxImageBytes: ctx.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES,
          used: stats.images,
        });
        stats.images += images.length;
        stats.imagesSkipped += skippedImages;
        documentsInlined += nativeDocs.length;
        const baseText = userMessageTextWithSelections(m);
        const text = plain.length ? `${baseText}\n（附件: ${plain.join(', ')}）` : baseText;
        // 纯图/纯文档消息（无正文但附件在）**照样发**；全部为空才跳过（不产生幽灵消息）。
        if (!text.trim() && !images.length && !nativeDocs.length) break;
        emitUser(text, images, nativeDocs);
        stats.turns++;
        break;
      }
      case 'text': {
        if (!m.text.trim()) break;
        emitAssistant([{ type: 'text', text: m.text }]);
        break;
      }
      case 'thinking': {
        // ★ v2 增益：推理链作为 `reasoning` 内容块**随行**（v1 replay 没有这条通道）。
        if (!m.text.trim()) {
          stats.skipped.thinking++;
          break;
        }
        emitAssistant([
          {
            type: 'reasoning',
            text: m.text,
            ...(m.durationMs !== undefined ? { time: { created: at(), completed: at() } } : {}),
          },
        ]);
        break;
      }
      case 'tool_call': {
        const subagent = tallySubagentCard(subagentTally, m);
        const tool = subagent ? opencodeV2SubagentCall(m) : opencodeV2ToolCall(m);
        if (!tool) break; // toolKind:'think' → 整条跳过
        const done = m.status === 'completed' || m.status === 'failed';
        const body = toolResultBody(m);
        const output = subagent
          ? subagentResultText(m, { unfinished: UNFINISHED_MARK, empty: '（无输出）' })
          : done
            ? body || '（无输出）'
            : body
              ? `${UNFINISHED_MARK}\n\n${body}`
              : UNFINISHED_MARK;
        if (m.status !== 'completed') toolErrorsAsCompleted++;
        const ran = at();
        emitAssistant([
          {
            type: 'tool',
            id: ocCallId(),
            name: tool.name,
            executed: false,
            state: {
              status: 'completed',
              input: tool.input,
              content: [{ type: 'text', text: output }],
              metadata: {},
            },
            time: { created: ran, ran, completed: at() },
          },
        ]);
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
      case 'turn_end': {
        // v2 用 `idle` 标记「自上一个 marker 起的 step 属于同一回合」——
        // **随行写入**而不是丢弃：它是引擎划分 turn 的权威信号，丢了会让所有历史
        // 回合黏成一个巨型 turn（模型可能因此误判「一件事还没做完」）。
        out.push({
          id: ocMsgId(at()),
          time: { created: at() },
          type: 'idle',
          outcome: m.stopReason === 'error' ? 'failed' : 'succeeded',
        });
        stats.skipped.turnEnd++;
        break;
      }
      case 'system': {
        stats.skipped.system++; // 本应用的 UI chrome（切换分割线/公告）
        break;
      }
    }
  }

  stats.extra = {
    messages: out.length,
    // 注入体量（payload 串字符数）：协议级没有「产物文件」，不报这个数的话
    // 用户/排障看不到这次到底灌了多少内容（含 base64 图片时可比文本种子大一个量级）。
    payloadChars: JSON.stringify(out).length,
    model: `${model.providerID}/${model.id}`,
    ...(explicit ? {} : { modelSource: 'fallback' }),
    ...(toolErrorsAsCompleted ? { toolErrorsAsCompleted } : {}),
    ...(documentsInlined ? { documents: documentsInlined } : {}),
    ...(subagentTally.cards
      ? {
          subagentCards: subagentTally.cards,
          subagentPromptMissing: subagentTally.promptMissing,
          subagentPromptTruncated: subagentTally.promptTruncated,
        }
      : {}),
  };
  return {
    payload: {
      info: {
        id: ctx.sessionId,
        projectID: ctx.projectID ?? 'global',
        agent: OC_AGENT,
        model,
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: now, updated: ts, idle: ts },
        outcome: 'succeeded',
        location: { directory: ctx.cwd },
      },
      messages: out,
      location: { directory: ctx.cwd },
    },
    stats,
  };
}

// ─────────────────────────── 传输层契约 ───────────────────────────

/** 一次导入/删除的结果。失败时 `error` 是**服务端原文**（排障要看它）。 */
export interface OpencodeInjectHttpResult {
  ok: boolean;
  status: number;
  error?: string;
}

/**
 * 协议级注入的**不透明**通道（由 `OpencodeAdapter.nativeInjectTransport()` 提供）。
 * 通用层（SessionManager）只把它当 `unknown` 搬运，不解释内容。
 *
 * 三个动作都是纯 HTTP 调用；实现方负责 v2 基路径、鉴权、`x-opencode-directory`、
 * 超时与「HTML 假成功」防御。
 */
export interface OpencodeV2InjectTransport {
  /** 导入一份会话（**会建会话**）。`info.id` 必须尚不存在，否则服务端 409。 */
  importSession(payload: OpencodeImportPayload): Promise<OpencodeInjectHttpResult>;
  /** 删除一个**已存在**的会话（清掉适配器建会话时留下的占位）。
   *  不存在（404）视为成功 —— 调用方的意图是「这个 id 必须是空的」。 */
  deleteSession(sessionID: string): Promise<OpencodeInjectHttpResult>;
  /** 读回校验：返回该会话当前的消息 id 列表（**按时间升序**）。
   *  用 id 集合核对「导入的每条消息都物化了」—— 200 ≠ 生效。 */
  readMessageIds(sessionID: string): Promise<string[]>;
}

// ─────────────────────────── 注入编排 ───────────────────────────

/** 回读校验的重试节奏：导入是**同步落库**的（真机实测返回即可读回），
 *  故只需要一个短窗口吸收偶发滞后。首个 `0` = 返回后立刻读一次。 */
const READBACK_DELAYS_MS = [0, 250, 500, 1000];

/** 导入的整体重试预算（409 = id 被占时先再删一次）。 */
const MAX_IMPORT_ATTEMPTS = 2;

/**
 * 把历史注入**已存在的**引擎会话（协议级）。
 *
 * 流程（顺序不可换）：
 *   ① 适配器 `start()` 已用**同一个 id** 建了占位会话；
 *   ② **先 DELETE** 它（不清则 import 必 409）；
 *   ③ `importSession(payload)` 导入全量历史；
 *   ④ **回读校验**（`readMessageIds` 覆盖 `payload.messages` 的全部 id）——
 *      「200 ≠ 生效」，校验不过按失败处理（调用方回落文本种子）。
 *
 * 失败一律**抛出可读错误**（调用方 compatAudit + log.warn + 回落文本种子）。
 */
export async function injectOpencodeV2History(
  transport: OpencodeV2InjectTransport,
  messages: UnifiedMessage[],
  ctx: OpencodeV2EncodeContext,
): Promise<NativeCodecStats> {
  const { payload, stats } = encodeOpencodeImport(messages, ctx);
  if (!payload.messages.length) {
    // 无消息可注入：不算失败，但也别假装注入了（调用方据 turns 如实披露）。
    log.info('session', 'opencode v2 injection skipped: no encodable messages', { sessionId: ctx.sessionId });
    return stats;
  }

  // ② 先清占位会话（不存在 = 已经干净，按成功处理）。
  // 网络层抛出与 HTTP 失败同义：注入尚未开始（阶段 pre-import）。
  let del: { ok: boolean; status: number; error?: string } | undefined;
  try {
    del = await transport.deleteSession(ctx.sessionId);
  } catch (err) {
    throw new NativeInjectFailure(
      'pre-import',
      `opencode v2 injection: clear placeholder threw: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!del || !del.ok) {
    throw new NativeInjectFailure(
      'pre-import',
      `opencode v2 injection: failed to clear placeholder session ${ctx.sessionId} (HTTP ${del?.status ?? '?'})${del?.error ? `: ${del.error}` : ''}`,
    );
  }

  // ③ 导入（重试点是「整体重试」：import 是幂等的**建**操作，失败后 id 仍为空）。
  let lastError = '';
  for (let attempt = 1; attempt <= MAX_IMPORT_ATTEMPTS; attempt++) {
    let res: { ok: boolean; status: number; error?: string } | undefined;
    try {
      res = await transport.importSession(payload);
    } catch (err) {
      // 网络层抛出（连接被拒/超时）与 HTTP 失败同义：占位已删、导入未生效。
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (res?.ok) {
      lastError = '';
      break;
    }
    if (res) {
      lastError = `HTTP ${res.status}${res.error ? `: ${res.error}` : ''}`;
      // 409 = id 已被占（半途成功 / 并发）：再删一次重试。
      if (res.status === 409 && attempt < MAX_IMPORT_ATTEMPTS) {
        try {
          await transport.deleteSession(ctx.sessionId);
        } catch {
          // 清占位抛错：占位可能已被删/响应丢失。下一轮 import 仍 409 的话会走到
          // 循环末尾的 session-destroyed 收尾（清 id + 关闭会话），不在这里猜阶段。
        }
        continue;
      }
    }
    if (attempt >= MAX_IMPORT_ATTEMPTS) break;
    await sleep(150);
  }
  if (lastError) throw new NativeInjectFailure('session-destroyed', `opencode v2 injection: import failed (${lastError})`);

  // ④ 回读校验：**200 ≠ 生效**。
  const expected = new Set(payload.messages.map((m) => String(m.id)));
  let missing = expected.size;
  for (const delay of READBACK_DELAYS_MS) {
    if (delay) await sleep(delay);
    let ids: string[];
    try {
      ids = await transport.readMessageIds(ctx.sessionId);
    } catch (err) {
      throw new NativeInjectFailure(
        'imported-unverified',
        `opencode v2 injection: readback failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const got = new Set(ids);
    missing = 0;
    for (const id of expected) if (!got.has(id)) missing++;
    if (missing === 0) break;
  }
  if (missing > 0) {
    throw new NativeInjectFailure(
      'imported-unverified',
      `opencode v2 injection: readback verification failed — ${missing}/${expected.size} messages did not materialize`,
    );
  }

  log.info('session', 'opencode v2 history injected', {
    sessionId: ctx.sessionId,
    messages: payload.messages.length,
    turns: stats.turns,
    toolCalls: stats.toolCalls,
    images: stats.images,
  });
  return stats;
}

// ─────────────────────────── NativeCodec 实现 ───────────────────────────

/**
 * opencode v2 的原生交接 codec（**协议级**：只有 `inject`，没有 `encode`/`materialize`）。
 *
 * `available()` 恒 true，理由与 v1 版一致：可用性闸门不在 codec 里 —— 它取决于
 * 适配器有没有实现 `nativeInjectTransport()`，而 `available()` 签名上拿不到适配器。
 * 真正的闸门在调用方：`injectPendingNativeHandover` 拿到 `undefined` transport 时按
 * 失败处理（compatAudit 的 rejected-method + 回落文本种子 + 告警）。
 */
export const opencodeNativeCodec: NativeCodec = {
  engine: 'opencode',
  capability: {
    images: true,
    toolTurns: true,
    note: '协议级 POST /api/experimental/session/import（交一份 {info,messages} 让服务端**建**会话）；会话 id 由客户端给（info.id）；导入到已存在 id 会 409 → 注入前先 DELETE 适配器建的占位会话；导入后回读消息 id 校验（200 ≠ 生效）；**正文/推理链/工具调用与结果全文/图片 base64 全部随行**（推理链是 v2 相对 v1 replay 的净增益）；tool 名与入参为 v2 形状（shell/subagent、路径键 path）；失败的工具写 completed + 正文标记',
  },
  available: () => true,
  inject: async (messages: UnifiedMessage[], ctx: NativeCodecContext & { transport: unknown }) => {
    const transport = ctx.transport as OpencodeV2InjectTransport | undefined;
    // 形状不对的 transport（undefined / 缺方法）= 适配器没接这条通道 —— 抛可读错误
    // （调用方按失败处理并回落文本种子，绝不静默）。
    if (!transport || typeof transport.importSession !== 'function') {
      throw new NativeInjectFailure(
        'pre-import',
        'opencode v2 注入通道缺失或形状不符（期望 nativeInjectTransport 返回 OpencodeV2InjectTransport）',
      );
    }
    if (typeof transport.deleteSession !== 'function' || typeof transport.readMessageIds !== 'function') {
      throw new NativeInjectFailure(
        'pre-import',
        'opencode v2 注入通道缺少 deleteSession()/readMessageIds()（契约见 opencodeCodec 头部）',
      );
    }
    return injectOpencodeV2History(transport, messages, ctx);
  },
};
