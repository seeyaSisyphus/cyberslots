/**
 * claudeCodec — 跨引擎交接「原生格式 codec」v1（claude 目标，最高保真档）。
 *
 * 背景：切引擎过去把历史压成一段**纯文本种子**（`historySeed.serializeHistoryWithStats`）——
 * 信息无损但**结构有损**：没有真 tool_use/tool_result 配对、图片只能带视觉转写文本、
 * 模型把它当一份「文档」读。本模块把统一消息日志（IR = `UnifiedMessage[]`）**合成
 * claude 自己的会话文件**（`~/.claude/projects/<slug>/<sid>.jsonl`），让目标引擎把
 * 历史当**自己的真回合**读：真工具配对、真图片块。
 *
 * 格式事实全部来自探针 `scripts/probe-claude-transcript-synth.mjs`（CLI 2.1.274，
 * 全部 PASS —— 可直接依赖）：
 *   1. 合成 transcript 被引擎接受：写好 `~/.claude/projects/<slug>/<新id>.jsonl` 后
 *      `claude --resume <新id> -p "…"`（cwd = 该 slug 对应目录）能读到合成历史
 *      （暗号回忆法 PASS）；
 *   2. slug 规则 = `cwd.replace(/[^a-zA-Z0-9]/g, '-')`（`D:\ai-agent\cyberslots`
 *      → `D--ai-agent-cyberslots`；探针写入后 CLI 按该目录成功定位 → 规则已证实）；
 *   3. tool_use / tool_result 回合并被接受：assistant 行 `message.content:[{type:'tool_use',
 *      id,name,input}]` + 紧随的 **user 行** `message.content:[{type:'tool_result',
 *      tool_use_id,content}]`，该行另带顶层 `toolUseResult:{stdout,stderr,interrupted,isImage}`
 *      与 `sourceToolAssistantUUID`（PASS）；
 *   4. 图片块范式 `{type:'image',source:{type:'base64',media_type,data}}`（真实
 *      transcript 实读确认）；
 *   5. 行范式 `{parentUuid,isSidechain:false,type,cwd,sessionId,version,gitBranch:'',
 *      userType:'external',message,uuid,timestamp}`；首行 `parentUuid:null` 其后串联；
 *      assistant 的 `message` 还需 `{id:'msg_<hex>',type:'message',role,model,content,
 *      stop_reason,stop_sequence:null,usage:{input_tokens,output_tokens}}`。
 *
 * v1 刻意不做的事（各自在映射点有注释）：
 *   · **子代理只带目标 + 结果，不带内部过程** —— 子代理卡写成真 `Task` 工具调用：
 *     目标 = `content.taskPrompt` → `input.prompt`，结果 = `content.text` →
 *     配对 tool_result（全文）。子代理自己的逐条转录（`progress.transcript`）
 *     **刻意不写**：用户明确说过程不需要，且 IR 里那部分本就是截断的（见单测与
 *     nativeSubagentCall 注释）；
 *   · **不写 thinking 块** —— 该块未探针验证（跨引擎重放内部推理本来也无意义，
 *     与文本种子既有取舍一致）→ `kind:'thinking'` 与 `toolKind:'think'` 一律跳过；
 *   · 不写 `type:'system'` 行：真实 transcript 的 system 行是 CLI 自己的记账
 *     （队列操作 / hook 结果…），把我们的 UI 分割线/公告塞进去只会污染模型上下文
 *     —— 但**最后一版计划快照 / 错误 / 权限决策 / AI 提问**例外（见 encode 内注释）。
 *
 * 职责边界：本模块是**纯编码 + 薄写盘**。它不认识会话、不知道交接档位、不做
 * 回落决策 —— 失败一律抛出，由调用方（SessionManager.forkToEngineInner）决定
 * 回落到文本种子并留痕（compatAudit + log）。能力闸门见 claudeTranscriptSupported。
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { UnifiedMessage } from '@shared/types';

import { DEFAULT_MAX_IMAGE_BYTES, DEFAULT_MAX_IMAGES, inlineImages } from './inlineImages';
// 子代理卡判据：**唯一实现在 `./subagentCard`**（原先 claude / codex 各持一份逐字相同的
// 副本，注释里写着「两处必须逐字同源」—— 本轮把子代理接进 omp/opencode/dsh 后复用点
// 变五处，故抽成共享件，五处一律从那里导入）。判据本身的论证（三条各命中什么、第三条
// 为何不可省）随实现一起搬进了 `subagentCard.ts`。本轮**只**换导入，其余逻辑未动。
import { isSubagentCard, subagentResultText } from './subagentCard';
import type { NativeCodec, NativeCodecContext, NativeCodecStats } from './types';

/** 内联图片的**夹取策略**（张数上限 / 单张字节上限 / 读盘兜底）是 claude 与
 *  codex 共用的**单一实现**，见 `./inlineImages`；此处原样转出以保持既有导入面
 *  （单测与调用方都不必改）。 */
export { DEFAULT_MAX_IMAGES, DEFAULT_MAX_IMAGE_BYTES };

/** 历史 assistant 行的 model 标签占位：claude 会话的 meta.modelId 存的是**别名**
 *  （sonnet/opus/default…）甚至为空（用引擎默认），而真实生效模型只有 CLI 自己
 *  知道。此字段仅是历史标签（CLI 会用**它自己的**模型名写后续行），故取一个合法
 *  claude 模型名占位，不伪造真实上游模型名。 */
const MODEL_PLACEHOLDER = 'claude-sonnet-4-5';

/** 未完成工具的 tool_result 正文标记（中文与文本种子同口径：种子里的标记
 *  恒为中文，不随界面语言变 —— 见 historySeed 的【用户】/【计划】）。 */
const UNFINISHED_MARK = '（未完成/被中断）';

/** 子代理任务书**缺失** / **已截断**的如实标注（写进 Task 的 `input.prompt` 正文里）。
 *  绝不伪造一本不存在的任务书：引擎没下发就写明没下发，采集侧截断过就写明截断过
 *  （IR 侧的 `taskPromptMissing` / `taskPromptTruncated` 是显式布尔，不靠省略号反推，
 *  见 @shared/types 的 ToolCallContent 与 @shared/subagentTranscript）。 */
const SUBAGENT_PROMPT_MISSING = '（任务书缺失）';
const SUBAGENT_PROMPT_TRUNCATED = '（任务书已截断）';

export interface ClaudeCodecOpts {
  /** 新会话的**引擎侧** id（= 目标 `engineSessionId`，也是文件名 `<sid>.jsonl`）。 */
  sessionId: string;
  /** 目标会话的工作目录（`claude --resume` 时进程的 cwd，必须与 slug 同源）。 */
  cwd: string;
  /** 历史 assistant 行的模型标签；空串 → 占位常量（见 MODEL_PLACEHOLDER）。 */
  model: string;
  /** 行里的 `version` 字段（CLI 版本串，如 `2.1.274`）。缺省不写该键：真实
   *  transcript 里的 `queue-operation` 行本就没有 version，加载器容忍缺键。 */
  version?: string;
  /** 时间基准（毫秒）；缺省 `Date.now()`。测试注入以便断言稳定。 */
  now?: number;
  /** 内联图片张数上限；缺省 DEFAULT_MAX_IMAGES。 */
  maxImages?: number;
  /** 单张图片字节上限；缺省 DEFAULT_MAX_IMAGE_BYTES。 */
  maxImageBytes?: number;
}

/** 本次编码的**如实统计**（供分割线/日志/回执披露；不含任何估算）。
 *  继承通用统计（`NativeCodecStats`）：前者是本 codec 的**超集**，多出的是
 *  claude 专属的行数披露（userTurns/assistantTurns），通用消费方按基类读即可。 */
export interface ClaudeCodecStats extends NativeCodecStats {
  /** 对话轮数 = 产出 user 行的用户消息条数（与 historySeed 的 turns 同口径，
   *  差别仅在：不以「首条 user 之前的引导消息」另计一轮）。 */
  turns: number;
  /** 写出的 user 行总数（含 isMeta 的【计划】/【错误】/【权限】/【提问】行与
   *  tool_result 配对行）—— 即 JSONL 里 `type:'user'` 的行数。 */
  userTurns: number;
  /** 写出的 assistant 行总数（= `type:'assistant'` 的行数）。 */
  assistantTurns: number;
  /** 写出的 tool_use 次数（只数真写出的；`toolKind:'think'` 跳过不计）。 */
  toolCalls: number;
  /** 内联进 transcript 的图片块数。 */
  images: number;
  /** **未内联**的图片数（超张数上限 / 超单张字节上限 / 读盘失败）—— 这些图片
   *  退化为路径文本（信息不丢），但必须计数以便调用方如实披露，不能静默蒸发。 */
  imagesSkipped: number;
  skipped: {
    /** 跳过的 thinking 消息数（v1 不写思考链）。 */
    thinking: number;
    /** 跳过的 turn_end 统计行数（纯记账，对模型无信息量）。 */
    turnEnd: number;
    /** 跳过的 system 消息数（我们的 UI 分割线/公告等 chrome）。 */
    system: number;
  };
}

/** claude 的 project slug 规则 —— **单一实现**（探针 --synth 实测：
 *  `D:\ai-agent\cyberslots` → `D--ai-agent-cyberslots`；写入后 CLI 按该目录
 *  成功定位到合成 transcript，规则已证实）。非字母数字一律换成 `-`（含盘符
 *  冒号与两种路径分隔符），大小写**保留**。 */
export function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/** 原生 transcript 交接的能力闸门。v1 **恒 true**（探针已 PASS），收成单点是为了
 *  将来按 CLI 版本/平台收口时只改这里（例如某版本改了行 schema 就不放行，调用方
 *  自动回落到文本种子）。真值以探针实测为准 —— 改这里必须附新的探针证据。 */
export function claudeTranscriptSupported(): boolean {
  return true;
}

/** 把合成好的 JSONL 写到 `projectRoot/<sessionId>.jsonl`，返回文件路径。
 *
 *  `projectRoot` 是**该 slug 的项目目录**（不是 `~/.claude/projects` 根）—— 调用方
 *  用 `join(homedir(), '.claude', 'projects', claudeProjectSlug(cwd))` 算出来，
 *  与既有的同引擎 fork（`SessionManager.forkClaudeTranscript`）同源。
 *
 *  原子性：先写 `<target>.tmp-<pid>` 再 rename（rename 是同目录原子替换，Windows 上
 *  Node 的 rename 带 MOVEFILE_REPLACE_EXISTING 语义）—— CLI 在 resume 时读这份文件，
 *  半个文件就是「历史丢了半截」，绝不允许。失败时清掉临时文件再抛（调用方回落）。 */
export function writeClaudeTranscript(projectRoot: string, sessionId: string, jsonl: string): string {
  // 空产物**不落盘**：0 字节的 transcript 首行不是合法记录，CLI 判 invalidHeader →
  // resume 静默降级成新会话（用户看到历史凭空丢）。空产物是「没有可交接的内容」，
  // 不是「写个空文件」—— 抛错由调用方记账（compatAudit）+ 回落文本种子。
  //（与 codexCodec / ompCodec 的 materialize* 同一取舍。）
  if (!jsonl) throw new Error('empty claude transcript artifact (no encodable history)');
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error(`invalid claude session id: ${sessionId}`);
  mkdirSync(projectRoot, { recursive: true });
  const target = join(projectRoot, `${sessionId}.jsonl`);
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, jsonl, 'utf8');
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

type UserMsg = Extract<UnifiedMessage, { kind: 'user' }>;
type ToolCallMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

/** IR 工具卡 → claude 原生工具名 + 入参（尽量给出该工具的**真实入参形状**）。
 *  `think` 返回 undefined = 整条跳过（无信息量，且 thinking 不写 —— 见文件头）。
 *
 *  入参来源：IR 里没有引擎原始入参的完整存档（`ToolCallContent.command` 是唯一的
 *  原始入参残留），故按各工具的主参数位置尽力给：路径取 `locations[0]`（缺则退回
 *  标题 —— claude 的 Read 标题就是文件路径），命令取 `content.command`（缺则退回
 *  标题），搜索词取标题，URL 取 `locations[0]`（claude 的 WebFetch 标题可能是
 *  提示词而非 URL，locations 更可靠）。**形状对（字段名与真工具一致）比值全更重要**：
 *  模型据此知道「当时用的是 Read 还是 Bash」，值不全时它自己会再读一次文件。 */
function nativeToolCall(m: ToolCallMsg): { name: string; input: Record<string, unknown> } | undefined {
  const firstPath = m.locations?.[0] ?? m.title;
  switch (m.toolKind) {
    case 'read':
      return { name: 'Read', input: { file_path: firstPath } };
    case 'edit':
      return { name: 'Edit', input: { file_path: firstPath } };
    case 'search':
      return { name: 'Grep', input: { pattern: m.title } };
    case 'execute':
      return { name: 'Bash', input: { command: m.content?.command ?? m.title } };
    case 'fetch':
      return { name: 'WebFetch', input: { url: m.locations?.[0] ?? m.title } };
    case 'think':
    case 'compact':
      return undefined;
    default:
      // 兜底：claude 侧一定存在的工具名（用标题当命令，模型至少知道「执行过一条
      // 命令」这个事实；编造更具体的工具名反而会误导）。
      return { name: 'Bash', input: { command: m.title } };
  }
}

/**
 * 子代理卡 → claude 原生 `Task` 工具调用：**目标（任务书）随行**。
 *
 * 形状实证（本机真实 transcript，CLI 2.1.274，`~/.claude/projects/` 下的 4/4 样本）：
 *   `{type:'tool_use', name:'Agent', input:{description, prompt, subagent_type, run_in_background}}`
 * —— 2.1.274 线网上的工具名是 `Agent`；`ClaudeAdapter.ts:2586` 的注释记载 2.1.220 起
 * `Task` / `Agent` 两名并存（取决于模型/代理翻译），**init 工具表里的 canonical 名是
 * `Task`**，引擎两者都认。此处写版本稳定的 canonical `Task`。
 *
 * 任务书取 IR 的 `content.taskPrompt`（采集侧唯一真源，claude = `input.prompt`；
 * 采集侧**不计大小全文**，旧的 64KB 上限常量已随 2026-09-23 去截断删除）。
 * 缺失 / 已截断**如实标注在 prompt 正文里**，绝不编一本假任务书（见常量注释）；
 * 两个标记同时按 `stats.extra` 计数。
 *
 * 刻意**不**写子代理的内部过程（逐条转录）：本档不带 `progress.transcript`，
 * 用户在需求里也明确不要（且那部分在 IR 里本就是截断的）。
 */
function nativeSubagentCall(m: ToolCallMsg): { name: string; input: Record<string, unknown> } {
  const captured = m.content?.taskPrompt?.trim();
  const prompt = captured
    ? m.content?.taskPromptTruncated === true
      ? `${captured}\n\n${SUBAGENT_PROMPT_TRUNCATED}`
      : captured
    : SUBAGENT_PROMPT_MISSING;
  const description = m.title?.trim();
  const agentType = m.content?.subagent?.agentType?.trim();
  return {
    name: 'Task',
    input: {
      ...(description ? { description } : {}),
      prompt,
      ...(agentType ? { subagent_type: agentType } : {}),
    },
  };
}

/** 工具结果正文：IR 的 `content.text` / `content.patch` **全文，不截断** —— 这正是
 *  本档相对文本种子（工具输出 700 字符预览）的核心增益。两者都在时并列（text 常是
 *  「已编辑」这类短标签，patch 才是真 diff），都不在时返回空串（调用方给占位）。 */
function toolResultBody(m: ToolCallMsg): string {
  const parts: string[] = [];
  const text = m.content?.text?.trim();
  const patch = m.content?.patch?.trim();
  if (text) parts.push(text);
  if (patch && patch !== text) parts.push(patch);
  return parts.join('\n\n');
}

/** 权限/提问的作答标签。**刻意与 historySeed 的私有 formatter 同口径但各自独立**：
 *  该函数（`historySeed.ts` 的 `optionName`）是模块私有、未导出，本任务不改该文件；
 *  两处口径若将来分叉，以「文本种子与原生 codec 对同一决策给同一句话」为准。
 *  id 缺省 → 未回答；`__cancelled__` → 未回答（已取消）。 */
function answeredLabel(options: { optionId: string; name: string }[], id?: string): string {
  if (!id) return '未回答';
  if (id === '__cancelled__') return '未回答（已取消）';
  return options.find((o) => o.optionId === id)?.name ?? id;
}

/**
 * IR → claude 原生 transcript（JSONL）。纯函数：只**读**图片附件，不写盘
 * （写盘走 writeClaudeTranscript，路径由调用方给）。读盘失败不抛（图片退化为
 * 路径文本并计数），其余任何异常（非法 IR 等）一律抛出由调用方回落。
 *
 * 每条行的 `uuid` 新生成、`parentUuid` 串联上一条（首行 null），`timestamp`
 * 以 `now` 为基准逐行 +1ms —— 行的**顺序**是唯一语义，时间戳只需单调。
 */
export function encodeClaudeTranscript(
  messages: UnifiedMessage[],
  opts: ClaudeCodecOpts,
): { jsonl: string; stats: ClaudeCodecStats } {
  const now = opts.now ?? Date.now();
  const maxImages = opts.maxImages ?? DEFAULT_MAX_IMAGES;
  const maxImageBytes = opts.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const model = opts.model.trim() || MODEL_PLACEHOLDER;
  const stats: ClaudeCodecStats = {
    turns: 0,
    userTurns: 0,
    assistantTurns: 0,
    toolCalls: 0,
    images: 0,
    imagesSkipped: 0,
    skipped: { thinking: 0, turnEnd: 0, system: 0 },
  };

  const lines: string[] = [];
  let parentUuid: string | null = null;
  let seq = 0;

  /** 追加一行并串联链。返回本行 uuid（tool_result 行要引用 assistant 行的 uuid）。 */
  const emit = (type: 'user' | 'assistant', extra: Record<string, unknown>): string => {
    const uuid = randomUUID();
    lines.push(
      JSON.stringify({
        parentUuid,
        isSidechain: false,
        type,
        cwd: opts.cwd,
        sessionId: opts.sessionId,
        version: opts.version, // undefined 时 JSON.stringify 自然丢键
        gitBranch: '',
        userType: 'external',
        ...extra,
        uuid,
        timestamp: new Date(now + seq++).toISOString(),
      }),
    );
    if (type === 'user') stats.userTurns++;
    else stats.assistantTurns++;
    parentUuid = uuid;
    return uuid;
  };

  const userTextMsg = (text: string) => ({ role: 'user' as const, content: [{ type: 'text', text }] });
  const assistantMsg = (content: unknown[], stopReason: string) => ({
    id: `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    // usage 恒 0：这些「请求」从未真实发生，0 是**最少声明**的值（不编造 token
    // 数）。CLI 自己的后续回合会用真实 usage 覆盖它。
    usage: { input_tokens: 0, output_tokens: 0 },
  });

  /** 用户消息的正文与图片块：正文里附未内联附件的路径文本（与文本种子同口径
   *  「附件: a, b」）—— 选区引用**不另附**：发送时已序列化进 `text`（见
   *  ChatSelection 注释），再附一遍是重复。 */
  const userContent = (m: UserMsg): { text: string; images: unknown[] } => {
    // 夹取（张数上限 → 单张字节上限 → 读盘兜底）与计数口径走 codec/inlineImages
    // 的**单一实现**（claude / codex 同款策略）；这里只负责把读到的字节包成
    // claude 的图片块形状。`used` 传已内联张数 = 整份 transcript 的全局预算。
    const { images: inlined, plain, skippedImages } = inlineImages(m.attachments ?? [], {
      maxImages,
      maxImageBytes,
      used: stats.images,
    });
    const images: unknown[] = inlined.map((img) => ({
      type: 'image',
      source: { type: 'base64', media_type: img.mediaType, data: img.data },
    }));
    stats.images += inlined.length;
    stats.imagesSkipped += skippedImages;
    const extras: string[] = [];
    if (plain.length) extras.push(`附件: ${plain.join(', ')}`);
    const text = extras.length ? `${m.text}\n（${extras.join('；')}）` : m.text;
    return { text, images };
  };

  // 只保留**最后一版**计划快照（中间态被后续快照取代，与文本种子同口径）。
  const lastPlanId = [...messages].reverse().find((m) => m.kind === 'plan')?.id;

  /** 子代理卡的计数（进 stats.extra 如实披露，见文件末的赋值点）。 */
  let subagentCards = 0;
  let subagentPromptMissing = 0;
  let subagentPromptTruncated = 0;

  for (const m of messages) {
    switch (m.kind) {
      case 'user': {
        const { text, images } = userContent(m);
        // 空消息/空文本不产生空行（非法行会污染整份 transcript）。
        if (!text.trim() && !images.length) break;
        const content: unknown[] = text.trim() ? [{ type: 'text', text }, ...images] : images;
        emit('user', { message: { role: 'user', content } });
        stats.turns++;
        break;
      }
      case 'text': {
        // 助手正文；`streaming` 与历史交接无关（历史里的流式标记早已定格）→ 忽略。
        if (!m.text.trim()) break;
        emit('assistant', { message: assistantMsg([{ type: 'text', text: m.text }], 'end_turn') });
        break;
      }
      case 'tool_call': {
        // 子代理卡走 Task 工具（**目标 + 结果随行**，见 nativeSubagentCall）；其余工具卡
        // 照旧走 nativeToolCall —— 非子代理卡的行为**完全不变**（回归锚点见单测）。
        const subagent = isSubagentCard(m);
        const tool = subagent ? nativeSubagentCall(m) : nativeToolCall(m);
        if (!tool) break; // toolKind:'think' → 整条跳过（见文件头 v1 取舍）
        if (subagent) {
          subagentCards++;
          if (m.content?.taskPromptMissing === true) subagentPromptMissing++;
          if (m.content?.taskPromptTruncated === true) subagentPromptTruncated++;
        }
        const callUuid = emit('assistant', {
          message: assistantMsg([{ type: 'tool_use', id: m.toolCallId, name: tool.name, input: tool.input }], 'tool_use'),
        });
        stats.toolCalls++;
        // tool_result 必须紧跟在**同一条** tool_use 之后（探针实测的配对范式）。
        // 子代理卡的结果同样落在这里（`content.text` = 子代理的产出摘要）：本档**不再
        // 额外截断**（IR 侧的上限在各适配器收卡点，如 claude 的 4000 字符——那是采集
        // 侧口径，codec 不重复施加第二刀）。
        const done = m.status === 'completed' || m.status === 'failed';
        const body = toolResultBody(m);
        // 子代理卡的结果口径走共享件（含「派发回执 ≠ 结果」守卫，五引擎同源）；其余
        // 工具卡仍按「完成给正文 / 未完成加标记」的通用口径。
        const content = subagent
          ? subagentResultText(m, { unfinished: UNFINISHED_MARK, empty: '（无输出）' })
          : done
            ? body || '（无输出）'
            : body
              ? `${UNFINISHED_MARK}\n\n${body}` // 未完成但有部分输出：标记 + 已落下的原文
              : UNFINISHED_MARK;
        emit('user', {
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: m.toolCallId, content }] },
          toolUseResult: { stdout: content, stderr: '', interrupted: !done, isImage: false },
          sourceToolAssistantUUID: callUuid,
        });
        break;
      }
      case 'plan': {
        if (m.id !== lastPlanId) break; // 中间态计划快照：被取代，跳过
        const box = { pending: '[ ]', in_progress: '[~]', completed: '[x]' } as const;
        // 框形与文本种子同口径（该 formatter 同样是 historySeed 私有未导出；
        // 两处必须说同一件事，见 answeredLabel 的注释）。
        const text = `【计划】\n${m.entries.map((e) => `  ${box[e.status]} ${e.content}`).join('\n')}`;
        emit('user', { isMeta: true, message: userTextMsg(text) });
        break;
      }
      case 'permission': {
        emit('user', {
          isMeta: true,
          message: userTextMsg(`【权限】${m.title} → ${answeredLabel(m.options, m.answeredOptionId)}`),
        });
        break;
      }
      case 'ask_user': {
        emit('user', {
          isMeta: true,
          message: userTextMsg(
            `【AI 提问】${m.question} → 用户回答: ${m.answeredNote ?? answeredLabel(m.options, m.answeredOptionId)}`,
          ),
        });
        break;
      }
      case 'error': {
        emit('user', { isMeta: true, message: userTextMsg(`【错误】${m.message}`) });
        break;
      }
      case 'thinking': {
        stats.skipped.thinking++; // v1 不写思考链（见文件头）
        break;
      }
      case 'turn_end': {
        stats.skipped.turnEnd++; // 纯记账统计行，对模型无信息量
        break;
      }
      case 'system': {
        // 我们的 UI chrome（切换分割线 / 公告 / 后台完成通知）：真实 transcript 的
        // system 行是 CLI 自己的记账，塞我们的文案进去只会污染模型上下文 → 跳过。
        stats.skipped.system++;
        break;
      }
    }
  }

  // 子代理卡的**如实披露**（沿用 `NativeCodecStats.extra`，调用方只透传进日志/台账）：
  // 只在真有子代理卡时才建键，不给每个会话都挂一组恒 0 的噪声。任务书缺失/截断的**卡数**
  // 在这里计数 —— 对应的正文标注已在 nativeSubagentCall 里就地写下，计数只为让调用方
  // 在分割线/日志里如实说话（绝不静默）。
  if (subagentCards) {
    stats.extra = { subagentCards, subagentPromptMissing, subagentPromptTruncated };
  }

  // 逐行 JSON.stringify：正文里的换行/引号天然被转义，**绝不**在行内插裸换行
  // （JSONL 一行 = 一条记录，裸换行会把一条记录劈成两条非法行）。末行也带换行：
  // 真实 transcript 是 newline 结尾的。
  return { jsonl: lines.length ? `${lines.join('\n')}\n` : '', stats };
}

// ─────────────────────────── 通用接口实现（v2 薄包装） ───────────────────────────

/** 目标 project 目录：`homedir()/.claude/projects/<slug(cwd)>`。与同引擎 fork
 *  （`SessionManager.forkClaudeTranscript`）**同源** —— 两处若分叉，resume 会
 *  找不到文件而静默开新会话，历史看着像凭空丢了。**单一实现**：只在这里算。 */
function claudeProjectRoot(cwd: string): string {
  return join(homedir(), '.claude', 'projects', claudeProjectSlug(cwd));
}

/**
 * `NativeCodec` 的 claude 实现 —— **薄包装**：编码仍走 `encodeClaudeTranscript`、
 * 落盘仍走 `writeClaudeTranscript`，本文件既有的导出函数与其单测原样保留
 * （既有调用方一行不用改）。SessionManager 只认接口，不认 claude。
 *
 * 能力边界（`capability.note` 同步声明）：文件级产物；真 tool_use/tool_result
 * 配对与图片 base64 内联都支持；子代理卡写 `Task` 的**目标**（`taskPrompt` →
 * `input.prompt`）与**结果**（`content.text` → tool_result 全文），子代理的内部过程
 * 不带（IR 里那部分本就是截断的）；thinking / turn_end / system 一律不写。
 */
export const claudeNativeCodec: NativeCodec = {
  engine: 'claude',
  capability: {
    images: true,
    toolTurns: true,
    note: '文件级（~/.claude/projects/<slug>/<sid>.jsonl）；真 tool_use/tool_result 配对；图片 base64 内联；子代理目标+结果随行（Task 的 input.prompt 与 tool_result 全文），内部过程不带；thinking/turn_end/system 不写',
  },
  available: claudeTranscriptSupported,
  encode: (messages: UnifiedMessage[], ctx: NativeCodecContext) => {
    const { jsonl, stats } = encodeClaudeTranscript(messages, {
      sessionId: ctx.sessionId,
      cwd: ctx.cwd,
      model: ctx.model,
      version: ctx.version,
      now: ctx.now,
      maxImages: ctx.maxImages,
      maxImageBytes: ctx.maxImageBytes,
    });
    return { artifact: jsonl, stats };
  },
  // 空产物的拒绝在 writeClaudeTranscript 里（**单一实现**：它是本 codec 唯一的写盘
  // 出口，见那里的注释）—— materialize 只是个薄包装。
  materialize: (artifact: string, ctx: NativeCodecContext): string =>
    writeClaudeTranscript(claudeProjectRoot(ctx.cwd), ctx.sessionId, artifact),
};
