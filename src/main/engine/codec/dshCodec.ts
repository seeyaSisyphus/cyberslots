/**
 * dshCodec — 跨引擎交接「原生格式 codec」v4（dsh / deepseek-harness 目标）。
 *
 * 「第四个」的**口径**（别混）：按**文件级**（有 `encode` + `materialize`）计数 = 第 4 个
 * （claude → codex → omp → dsh）。全仓还有第 5 个 codec —— opencode 是**协议级**
 * （只有 `inject`、没有产物），它的存在让「第 N 个」这类说法失去了唯一的计数口径，
 * 故此后一律以「文件级 / 协议级」描述路线，不再用序号。
 *
 * 背景与 claudeCodec / codexCodec / ompCodec 同一诉求：切引擎不再把历史压成一段纯
 * 文本种子，而是合成**目标引擎自己的会话文件**，让引擎把历史当自己的真回合读。
 *
 * 格式事实来源（逐条标注出处，**先读真实样本再写，不照抄别的引擎的形状**）：
 *   ① 探针 `.dev/probe-dsh-synth.mjs`（文件级合成 + 暗号回忆 PASS）—— **可直接依赖**；
 *   ② 真实 `~/.dsh/sessions/**` 的**只读**采样（本机 dsh 0.1.6-alpha.1 会话，含
 *      1424 帧 / 2389 事件的完整工具回合日志）—— 用于复核 slug（projectKey）规则
 *      与工具事件形状；
 *   ③ dsh 源码（`D:\work\demo-dsh`）—— 用于解释「为什么」，逐条引用：
 *      · `packages/session/session-persistence-jsonl/src/format.ts`（`projectKey` /
 *        `encodeSegment` / `isHeaderLine` / `scanZstdFrames`）；
 *      · `packages/session/session-format-v2-to-v3/src/payload.ts`（`SURFACE_TYPES` /
 *        `assertV3Event` / 内容块白名单）；
 *      · `packages/session/session-format-v1-to-v2/src/dispositions.ts` 与
 *        `packages/session/session-format-v0-to-v1/src/dispositions.ts`（每个事件
 *        data 的**精确字段清单**）；
 *      · `packages/core/session/src/index.ts`（`assertMessageEventShape` /
 *        `assertAssistantSettlementShape`）与 `.../invariant.ts`（turn/step 关系）。
 *
 * 实测坐实的事实（本文件全部依赖它们）：
 *   1. 存储 = `<DSH_HOME>/sessions/<projectKey(cwd)>/<encodeSegment(id)>/session.v3.jsonl.zstd`；
 *      **代次与版本依赖**：本程序写 **v3**（`DSH_SESSION_FORMAT_VERSION`），因此只对
 *      `SESSION_FORMAT_VERSION ≥ 3` 的引擎（0.1.5-alpha.1 起）写原生档；对 0.1.7+
 *      依赖引擎的 **v3→v4 迁入边**（`session-format-v3-to-v4`：把 tool/result 从
 *      `role:'user'` 的 `tool-result` 包装抬升为一级 `role:'tool'`，本文件写的正是
 *      该迁移边唯一接受的规范形态，含 turn1/step1 那条受保护的空 system 头）。
 *      0.1.3 / 0.1.4 只认 v2，写 v3 会被**硬拒**且该
 *      会话在 `session/list` 里整体不可见 —— 故闸门按**存储下限**（比协议下限严）
 *      拒绝，见 `resolveDsh` 的 `MIN_DSH_VERSION_FOR_NATIVE_HANDOVER`。
 *      要直出 v4 必须先做**按版本分支**（探测引擎的 `SESSION_FORMAT_VERSION` 再选
 *      形态 + 同步改 `tool/result` 为一级 tool-role），不能无条件升；
 *   2. **物理层 = 一串独立 zstd 帧拼接**（不是整文件压缩）：第 1 帧 = 物理 header 行，
 *      其后每帧是一批事件行。读侧按 magic `28 B5 2F FD` 切帧逐帧解（源码
 *      `zstd.ts#scanZstdFrames`）；
 *   3. header **字段集封闭**（`isHeaderLine`：`Object.keys(value).every(k => HEADER_KEYS.has(k))`）
 *      —— 必填 `type/version/id/createdAt/isSeeded/delegationDepth`，可选
 *      `cwd/parentSession/origin/agentPreset`，**多一个字段即判 corrupt**。`cwd` 必须
 *      是**绝对路径**（`path.isAbsolute`）；
 *   4. 事件信封 = `{type, seq, time, data}`（+ 仅面事件可带的 `surfaceOp`/`sourceEventSeqs`）；
 *      `seq` 必须从 0 **连续递增**；
 *   5. **面事件（surface）= 恰好四种**：`system/message`、`user/message`、
 *      `assistant/message`、`tool/result`。它们**必须**带 `surfaceOp: 'append'`；其余
 *      事件带 `surfaceOp` 会被判「not surface-eligible and cannot carry surfaceOp」；
 *   6. 消息事件的身份要求（`assertMessageEventShape`）：`user/message` 的 data 本身
 *      就是消息，`assistant/message`/`tool/result` 是 `data.message`；三者都必须有
 *      **非空 string `id`**、正确的 `role`、`source.kind` 与数组 `content`；
 *      `assistant/message` 还必须有 `turn`/`step`（非负安全整数）与数组 `stream`；
 *   7. 工具回合（真实样本实证，非推断）：`tool/call`（**非面事件**，无 surfaceOp）
 *      `{turn, step, callId, name, arguments}`，其中 `arguments` 是 **JSON 字符串**；
 *      随即 `tool/result`（**面事件**）`{turn, step, message}`，message =
 *      `{id, role:'user', source:{kind:'tool', callId}, content:[{type:'tool-result',
 *      toolCallId, content:[...], isError}]}`，且 `toolCallId` 必须 === `source.callId`。
 *      关系不变量（`invariant.ts`）：`tool/result` 必须**同一 step 内**存在同 callId
 *      的 `tool/call`（`fail('tool/result for X with no prior tool/call in this step')`）；
 *   8. 回合骨架不变量（`invariant.ts`）：`turn` 从 1 连续、`step` 每回合从 1 连续、
 *      `turn/end` 时不得有未闭合 step；`assistant/message`/`tool/call`/`tool/result`/
 *      `system/message` 都**要求 step 已开**；
 *   9. **`system/message` 只在受保护头位置可用** —— 必须写**恰好一条空头**，注记仍不得
 *      走它（两条独立论证，缺一不可）：
 *      · **形态（必须写头）**：released 校验器只在「surface 为空」或「首个面事件恰为
 *        `system/message`」时准入任何 `system/message`（`session-format-v2-to-v3/src/
 *        validation.ts:43-46`、`session-format-v3-to-v4/src/relationships.ts:124-130`）。
 *        没有头的日志本身能读，但引擎恢复后的首个 live step 会**追加它自己的**系统提示
 *        （`core/agent-loop/src/runtime-context.ts` 的 `SystemPromptProjection.project`）——
 *        那条 append 落在已非空 surface 上，校验器判非法 → 日志从此永久 corrupt：冷读
 *        （`sessionQuery` → `assertReleasedV4Relationships`）报 `system/message requires a
 *        protected first surface head`，`session/projections` 返回 `gateway/internal`，
 *        会话再也起不来（2026-10-21 实机事故）。故本 codec 在 turn 1 / step 1 的
 *        `step/start` 之后写一条**空 content** 的头，形态与引擎自己 v2→v3 迁移写出的
 *        完全一致：source 为 `{kind:'plugin', plugin:'@deepseek-ai/dsh-system-prompt'}`，
 *        v3→v4 再改写成 `{kind:'system-prompt'}`。有了头，引擎的 append 转为合法的
 *        in-history 追加（真实提示词仍由引擎决定，本 codec 不编造文案）。
 *      · **投递（注记不得用 system/message）**：引擎把历史里的 system 消息按 system
 *        update 送上游，只允许它出现在 user / tool-result **之后**（`llm/llm-deepseek/src/
 *        protocols/messages/serialize.ts:74-80`：注记先入缓冲，遇到 assistant 才冲刷，
 *        此时 `messages.at(-1)?.role !== 'user'` 即 `unsupported(...)`）。注记天然落在
 *        「某个助手动作之后、下一条用户发言之前」→ 请求被判死：真机实测（隔离 DSH_HOME +
 *        合成历史 + 一次 `session/prompt`）拿到 `turn/end reason=error`
 *        `DeepSeek Messages cannot represent system update without a preceding user or
 *        tool-result turn`，把注记改走 `user/message` 后同一条历史正常回复 `OK`。
 *      ⇒ 结论：**头 = 恰好一条空 `system/message`；注记搭 `user/message` 的车**（正文前缀
 *      `【计划】/【权限】/【AI 提问】/【错误】/【子代理】`）。空系统节点投影为 null
 *      （`core/session/src/surface.ts#deriveEventMessage`），不进上游 wire，因此不触发
 *      上面那条投递限制。
 *   10. 恢复通路 = 冷启动 `session/create {request:{sessionId, cwd}}`：显式 id →
 *      `checkPersistedIdentity=true` → 读盘恢复（适配器侧 `resumeSessionId` 优先，
 *      见 `DshAdapter.start`）。**协议级注入面不存在**（`seed/import/replay/append`
 *      全 404，探针实测）；
 *  11. **危险点（务必防）**：`sessions/` 下出现任何非法/残缺分片目录会让 `session/list`
 *      整体失败（`session persistence listing failed: corrupt session log "<path>"`，
 *      症状是「列表 500、其它会话也读不到」）—— 故本 codec 的写盘**原子**（temp + rename）
 *      且异常路径**不留残骸**（见 `writeDshSessionLog` 对「被杀/掉电」边界的如实描述）。
 *  12. **图片附件（内容寻址，探针 `.dev/_img-accept-dsh.mjs` 实证 + 源码逐条复核）**：
 *      · 引用写在 `user/message` 的 content 里、与 text 并列：
 *        `{"type":"image","attachment":{attachmentId,mediaType,bytes,width,height,name?}}`
 *        —— 键集**恰好**如此（`session-format-v0-to-v1/src/payload-validation.ts:440-475`：
 *        块键集恰好 `{type,attachment}`，attachment 恰好这五键 + 可选 `name`/
 *        `originalDimensions`；`mediaType` 只准入 png/jpeg/webp/gif，`bytes` 非负计数、
 *        width/height 正整数）；
 *      · 实体 = `<DSH_HOME>/attachments/v1/objects/<sha[:2]>/<sha>`（`sha = sha256(原始字节)`
 *        小写 hex；源码 `attachment-local/src/store.ts` 的 `normalizedImagePath`），
 *        提交走「暂存 → 落位 → **摘要校验的 EEXIST 去重**」（我们复刻这条语义，见
 *        `imagePayload.publishContentAddressedFile`）；
 *      · **硬约束（本 codec 最严重的一条）**：引用里的 `bytes`/`width`/`height` 必须与
 *        实体**逐项精确相等**，否则该会话**此后每一回合都失败**（含与图无关的纯文本提问），
 *        而 `session/list`、`session/create` 都照常 ok —— **静默砖化**，且错误被伪装成
 *        `TRANSPORT`（实测：`.dev/_img-E.json` E3 臂「缺实体」→ 第 2 回合
 *        `turn/end reason=error`）。故三处数字**同源**（都从实体字节与同一次头部解析取），
 *        且写盘前有自检（见 `imageAttachment`）；
 *      · **归一路径上限**（源码默认值：`maxPixels 2048²` / `maxDimension 8192` /
 *        `maxBytes 4MiB`）：不触发归一化 ⇒ 逐字节透传（我们写的 == 引擎自己会写的）；
 *        触发归一化 ⇒ 引擎降采样重编码，字形清晰度下降且引用数字必须跟着变 →
 *        我们**跳过并如实计数**（不写会被引擎重编码的图）；
 *      · 附件根解析序 `settings.config.dshHome` > `DSH_HOME` > `~/.dsh`
 *        （源码 `resolveDshHome`）。默认 bundle 不给 attachment-local 配 `dshHome`
 *        （`packages/bundle/base/cordis.patch.yml`），故前两档与我们的 `dshHome()` 同源；
 *        为防「实体写在 A、引擎读 B」这类**砖化**，会话目录/实体目录/幂等判断三处共用
 *        同一个 home 值，且与本进程 env 不一致时**拒绝走原生档**（见
 *        `assertDshHomeConsistent`）。
 *
 * v1 刻意不做的事（各有注释）：
 *   · **不写 `usage` 之外的历史真值**：历史回合的请求从未真实发生 → usage 恒 0
 *     （与另三个 codec 同一取舍：0 是**最少声明**，不编造 token 数）；
 *   · **不写 `session/attachment` RPC / `agent/inbox/spliced`**：那是读 RPC 与协议级
 *     投递面；文件级只需要「实体 + 引用」两样（探针实证，多写的都是噪音）；
 *   · **不写 `request/header` / `request/context` / `model/selection`**：那是**上游路由
 *     事实**（provider/model/工具清单），resume 时引擎按**它自己当前**的配置跑下一条；
 *     抄一份历史快照只会制造漂移面（与 codexCodec 不写 `model_provider` 同一理由）。
 *     `assistant/message.source` 里的 provider/model 是**消息身份必需字段**（缺它判
 *     `lacks an identified message`），按调用方给的模型标签如实写。
 *
 * 职责边界与另三个 codec 完全一致：纯编码 + 薄写盘，不认识会话、不做回落决策，
 * 失败一律抛出（调用方回落文本种子 + compatAudit + log）。
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import type { UnifiedMessage } from '@shared/types';

import { dshHome, dshNativeHandoverAvailable, dshNativeHandoverRefusal, peekDshVersion, MIN_DSH_VERSION_FOR_NATIVE_HANDOVER } from '../dsh/resolveDsh';
import { collectNativeImages, parseRasterImage, publishContentAddressedFile, type NativeImagePayload } from './imagePayload';
import { DEFAULT_MAX_IMAGES } from './inlineImages';
// 子代理卡的**判据与随行文案**（跨引擎单一真源，见该文件头）。dsh 的落位是**降级
// 形态**（无子代理工具 → 注记 + 命令文本 + 配对回执），见 dshSubagentCommand 与
// dshSubagentNoteText 的注释；判据与目标/结果的标注口径仍与其余四个引擎共用一份。
import {
  subagentGoalText,
  subagentResultText,
  tallySubagentCard,
  type SubagentCardMsg,
  type SubagentTally,
} from './subagentCard';
import { newToolCallId } from './toolCallId';
import type { NativeCodec, NativeCodecContext, NativeCodecStats } from './types';
import { ensureZstdReady, zstdBackend, zstdBackendNote, zstdCompressFrame, zstdDecompressFrame } from './zstdFrames';

/** 未完成工具的 toolResult 正文标记（与 claudeCodec / codexCodec / ompCodec 的
 *  UNFINISHED_MARK **同口径**：四个引擎对同一件事必须说同一句话）。 */
const UNFINISHED_MARK = '（未完成/被中断）';

/** 单条消息的图片张数上限：沿用共享默认（8）。
 *  依据：dsh 侧的硬上限是「单条消息 20 张」（源码 `DEFAULT_MAX_IMAGES_PER_MESSAGE`），
 *  8 远在其下；**provider 侧**的图片预算我们没有实证 → 不编造数字，沿用共享预算；
 *  调用方给了 `ctx.maxImages` 就用它的（只能更小或相等，语义与另三个 codec 一致）。 */
export const DSH_MAX_IMAGES = DEFAULT_MAX_IMAGES;

/** 附件准入的图片类型（源码 `ImageMediaType` / `attachment-local` 的 `mediaTypes`）：
 *  只有这四种能被引用 —— 别的（bmp/avif/svg…）写了也不会被解析。 */
export const DSH_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/**
 * 图片**预算**（三条都取自 dsh 源码 `attachment-local` 的**归一化**默认值：
 * `DEFAULT_NORMALIZED_IMAGE_MAX_PIXELS = 2048*2048`、
 * `DEFAULT_NORMALIZED_IMAGE_MAX_DIMENSION = 8192`、
 * `DEFAULT_NORMALIZED_IMAGE_MAX_BYTES = 4MiB`）。
 *
 * 为什么正是这三条：它们是「引擎会不会**重编码**这张图」的判据 —— 不触发归一化时
 * 实体逐字节透传（我们写的 == 引擎自己会写的），引用的 bytes/width/height 与实体精确
 * 相等；一旦触发，引擎会降采样重编码，于是「引用里的数字」与「实体里的字节」开始
 * 说两件事（那正是**砖化**的触发面）。故超预算的图**跳过 + 如实计数**，不写。
 */
export const DSH_MAX_IMAGE_PIXELS = 2048 * 2048;
export const DSH_MAX_IMAGE_DIMENSION = 8192;
export const DSH_MAX_IMAGE_BYTES = 4 * 1024 * 1024;

// 本 codec **写恰好一条空的 `system/message` 头**（turn 1 / step 1，紧跟首个
// `step/start`、早于首个面事件），注记仍走 `user/message`。两条独立理由，缺一不可
//（真实样本 + dsh 源码 + 真机实验都指向同一结论）：
//   ① 形态：released 校验器只在 surface 为空或已有受保护 system 头时准入 system 节点
//      （`session-format-v2-to-v3/src/validation.ts:43-45`）。没有头的日志在引擎恢复后
//      会被它自己的系统提示 append 写坏（非法 → 冷读判 corrupt，会话永久起不来），
//      所以头**必须由我们写**；空 content 的头与引擎 v2→v3 迁移产物同形。
//   ② 投递（针对**注记**）：引擎把历史里的 system 消息按「system update」送上游，且
//      只允许它出现在 user / tool-result 之后 —— 缓冲的注记在**遇到 assistant 时**才
//      冲刷，此时若前一条 wire 消息是 assistant 就直接判死
//      （`llm/llm-deepseek/src/protocols/messages/serialize.ts:74-80`
//      `flushSystemUpdates`：`messages.at(-1)?.role !== 'user'` →
//      `system update without a preceding user or tool-result turn`）。
//      我们的注记天然落在「某个助手动作之后、下一条用户发言之前」——**必死**。
//      真机实测（隔离 DSH_HOME + 我们的合成历史 + 一次 session/prompt）：注记
//      system/message 的历史 → `turn/end reason=error`（上面那条消息），
//      注记改走 user/message 的历史 → 正常回复 `OK`。
// 结论：头 = 恰好一条空 system/message（不携带提示词文本，空节点投影为 null，不进
// wire）；注记只能搭 `user/message` 的车（正文前缀 `【计划】/【权限】/【AI 提问】/【错误】`
// /`【子代理】`，与文本种子的口径**一致**），如实标注来源靠前缀，不靠事件类型。

/** 物理 header 的格式代次（`DSH_SESSION_FORMAT_VERSION`，真实样本恒为 3）。
 *
 * **本常量是写侧存储形态的唯一真源**：`resolveDsh` 的存储下限
 *（`MIN_DSH_VERSION_FOR_NATIVE_HANDOVER`，0.1.5-alpha.1 = 首个 v3 发布代）
 * 与文件名/header 都从它派生 —— 改这里必须同步核对该下限（v4 见下）。
 *
 * 为什么仍是 v3 而非 0.1.7 的 v4：0.1.7 的引擎把 v3 当**已发布前代**迁移读出
 *（`session-format-v3-to-v4`），而 0.1.5 / 0.1.6 只认 v3 —— 写 v3 同时覆盖
 * 0.1.5 ~ 0.1.7+，写 v4 会让 0.1.5 / 0.1.6 **硬拒**（`SessionFormatUnsupportedError`，
 * 且该会话在 `session/list` 里整体不可见）。要升 v4 必须先做**按版本分支**
 *（探测 `DSH_SESSION_FORMAT_VERSION` 再选形态），不能无条件升。 */
export const DSH_SESSION_FORMAT_VERSION = 3;

/** 会话日志文件名（源码 `generationLogFilename(<版本>, 'zstd')`，随版本号派生）。 */
const LOG_FILENAME = `session.v${DSH_SESSION_FORMAT_VERSION}.jsonl.zstd`;

/** zstd 帧 magic（小端 `0xFD2FB528`）：切帧与自检用（源码 `zstd.ts#ZSTD_MAGIC`）。 */
export const DSH_ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** 会话 id 查重/占用重试上限：全新 UUIDv4 撞上已有目录的概率约等于 0，
 *  重试只为覆盖「同一毫秒批量生成」这类人为场景。 */
const ID_RETRY_LIMIT = 8;

/** `agentPreset` 缺省值：`ctx.agentPreset` 未提供时回落 `minimal`。
 *
 *  **为什么必须有缺省**：产物 header 的 `agentPreset` 是**创建事实**，dsh 的
 *  agentPreset 投影 `init: header => header.agentPreset ?? null` —— 即引擎恢复该
 *  会话时按 header 认它的 preset。若 header 写的值与适配器 `session/create` 请求
 *  的值不一致，引擎会按 header 收编（`requested !== existing` 抛
 *  agent-preset/conflict）→ 用户配置在交接路径**静默失效**。
 *
 *  故调用方（`SessionManager.forkToEngineInner`）必须传入与请求**同源**的 preset
 *  （`resolveSwitchTarget` 的 `targetPreset`）。缺省保持 `minimal` 只为向后兼容
 *  既有产物与测试（那时本程序确实固定 minimal）。 */
const DSH_AGENT_PRESET_DEFAULT = 'minimal';

// ──────────────── zstd 帧后端（原生优先、依赖兜底；接缝在 zstdFrames） ────────────────

/**
 * 帧的压缩/解压**全部**经 `./zstdFrames`（唯一后端接缝），本文件不认识任何 zstd API。
 *
 * **为什么是「原生优先、依赖兜底」**：Node ≥ 22.15 / 24 的 `node:zlib` 内置
 * `zstdCompressSync`/`zstdDecompressSync` —— 零依赖、零装载成本的正解；而**今日的
 * 生产运行时是 Electron 33（自带 Node 20.18），没有内置 zstd**，故实际落到随包发布
 * 的第三方 `zstd-codec`（wasm 以 base64 内嵌在单个 JS 文件里，打包成 asar 后不存在
 * 「独立 `.wasm` 按路径加载不到」这类路径问题；已实测：asar 内 require 后往返正常）。
 * 原生档是为将来 Electron 升级预留的：届时自动切换，第三方一行都不再装载。
 *
 * 与改造前的差别（本次改造的全部收益点）：**不再在模块导入期无条件装载 wasm**。
 * 那笔 728KB wasm 的初始化成本，只在该后端真的被选中时才付（`zstdFrames` 内幂等缓存）；
 * 原生档下连 `createRequire` 都不会被调用。
 *
 * **同步契约不变**：`encode`/`materialize` 是同步的，而 wasm 装载是异步的 —— 故这里在
 * 导入期起一次装载（原生档下是空操作），用时同步取；万一未就绪，取用时抛错 → 调用方
 * 回落文本种子 + compatAudit + log.warn（**不静默**，与「闸门不放行」同一条披露路径）。
 */
export const dshZstdReady: Promise<void> = ensureZstdReady().then(
  () => undefined,
  // 后端缺失 / 装载失败在此吞掉：模块导入期的一个未处理拒绝会拖垮整个主进程启动。
  // 真正的错误不丢 —— 取用时的 zstdCompressFrame/zstdDecompressFrame 会抛可读错
  // （含原因：无可用后端 / 强制档落空 / 装载失败原文）。
  () => undefined,
);

/** 压一帧（独立可解、**不带 checksum flag** —— 探针实证 dsh 读侧接受：
 *  `scanZstdFrames` 从帧描述符读 checksum 位，未置位即不校验）。 */
function compressFrame(text: string): Buffer {
  return zstdCompressFrame(Buffer.from(text, 'utf8'));
}

/**
 * 把「这次到底走的是哪条后端」透出给**诊断与真机验收**（只读探测，不增加 codec 的
 * 能力面）：验收要分别证明两条后端都跑得通，而「本次实际走了哪条」只有探测本身答得了
 * —— 真机验收脚本必须在动手之前就断言「强制的后端真的生效了」，否则 native 那一轮可能
 * 悄悄走了 wasm，几十行 PASS 全是假的（`.dev/_accept-dsh.mjs` 的 bundle 入口就是本文件，
 * 故这里复出这两个函数）。
 */
export { zstdBackend, zstdBackendNote } from './zstdFrames';

/** 一次结构化切帧的结果。 */
export interface DshFrameScan {
  /** 结构完整的帧（按文件顺序）。 */
  frames: Buffer[];
  /** 末尾被撕裂的半截帧起点（进程被杀在写帧中间时会出现）；无则 undefined。 */
  tornStart?: number;
}

/**
 * **结构化**切帧：移植 dsh 源码 `zstd.ts#scanZstdFrames`（逐帧读帧头 + 块链，而不是
 * 在字节流里搜 magic）。
 *
 * 为什么不能用「搜 magic」的土办法：压缩后的负载字节里**完全可能**出现
 * `28 B5 2F FD` 这四字节，搜出来就是一个假帧边界 —— 真机验收里已被实测踩到
 *（引擎追加写过的日志上直接解崩）。引擎自己就是按帧结构扫的，我们照抄才叫「同一种读法」。
 *
 * 与源码同款的三条拒绝：magic 不符、帧头保留位非 0、保留块类型（0x03）→ 抛错；
 * 末尾不完整的帧 → 记 `tornStart` 并**不抛出**（那是引擎自己会修复的「写到一半」）。
 *
 * 生产链路**只写不读**（引擎自己读）；本函数与下面的解压助手服务于**回读校验** ——
 * 证明「我们写下去的字节确实是一串 dsh 能逐帧解开的帧」，这是本 codec 唯一无法
 * 靠纯函数断言的性质（单测与真机验收都用它）。
 */
export function scanDshFrames(packed: Buffer | Uint8Array, maxFrames = Number.POSITIVE_INFINITY): DshFrameScan {
  const buf = Buffer.isBuffer(packed) ? packed : Buffer.from(packed);
  const frames: Buffer[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const start = offset;
    if (buf.length - offset < 4) return { frames, tornStart: start };
    if (buf.readUInt32LE(offset) !== 0xfd2fb528) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`);
    }
    offset += 4;
    if (offset === buf.length) return { frames, tornStart: start };
    const descriptor = buf.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`);
    }
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buf.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;
    for (;;) {
      if (buf.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buf.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) {
        throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`);
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buf.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buf.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push(buf.subarray(start, offset));
    if (frames.length === maxFrames) return { frames };
  }
  return { frames };
}

/** 结构化切帧的便捷包装（只要完整帧）。 */
export function splitDshFrames(packed: Buffer | Uint8Array): Buffer[] {
  return scanDshFrames(packed).frames;
}

/**
 * 解一帧为 UTF-8 文本（回读校验用）。解不出（非完整帧）→ 抛错，绝不返回空串。
 *
 * **必须能吃「帧头未嵌内容长度」的流式帧**（dsh 自己写的那套），两条后端如何各自
 * 办到这件事（第三方侧**必须** `Streaming.decompress`，`Simple.decompress` 会返回
 * null —— 附实测依据）见 `./zstdFrames` 的 `zstdDecompressFrame` 注释。
 */
export function decodeDshFrame(frame: Buffer | Uint8Array): string {
  return zstdDecompressFrame(Buffer.isBuffer(frame) ? frame : Buffer.from(frame)).toString('utf8');
}

/** 切帧并逐帧解 → 行数组（回读校验用；空行丢弃）。 */
export function decodeDshFrames(packed: Buffer | Uint8Array): string[] {
  const out: string[] = [];
  for (const f of splitDshFrames(packed)) {
    if (f.length) out.push(...decodeDshFrame(f).split('\n'));
  }
  return out.filter(Boolean);
}

// ─────────────────────── slug / 路径段（与 dsh 源码逐字同款） ───────────────────────

/**
 * cwd → 会话子目录名。**规则直接移植 dsh 源码**
 * `packages/session/session-persistence-jsonl/src/format.ts#projectKey`（本机
 * 0.1.6-alpha.1 复读），并用真实 `~/.dsh/sessions` 的目录名逐条复核：
 *
 *   1. `/` `\` `:` 的**连续串**折叠成单个 `-`（`D:\ai-agent\cyberslots` →
 *      `D-ai-agent-cyberslots`）；
 *   2. 安全码元（`[A-Za-z0-9._-]`，且 `~` **除外**）原样保留 —— 点与横线保留
 *      （`D:\a\.dev\x` → `D-a-.dev-x`，**不是** claude 那种「非字母数字一律换 -」）；
 *   3. 其余码元（含 `~`、中文、空格）逐码元转义成 `~XXXX`（**大写** 4 位十六进制
 *      UTF-16 码元，`/开发/~agent` → `~5F00~53D1-~007Eagent`）；
 *   4. 去掉**前导**全部 `-`；结果为空则取 `root`（`/` → `root`）；
 *   5. 截断到 251 码元，整体前后各包 `--`（总长 ≤255，文件系统组件上限）。
 *
 * 真实样本复核（`~/.dsh/sessions` 目录名逐条吻合）：
 *   `C:\Users\user\.codex` → `--C-Users-user-.codex--`；
 *   `D:\ai-agent\cyberslots` → `--D-ai-agent-cyberslots--`；
 *   `D:\ai-agent\cyberslots\.dev\_dsh-lab\ws` → `--D-ai-agent-cyberslots-.dev-_dsh-lab-ws--`。
 *
 * 为什么不能照抄 claude 的 `replace(/[^a-zA-Z0-9]/g,'-')`：两处算出的目录名不同 =
 * 引擎去别的目录找文件 → resume 找不到 → **静默开新会话（历史凭空丢）**。
 *
 * **不做 realpath 归一**（与 ompCodec 不同）：dsh 自己就是拿 `session/create` 传入的
 * **原样字符串**算目录，适配器传的也是 `meta.cwd` 原值 —— 我们归一反而会与适配器分叉。
 */
export function dshProjectKey(cwd: string): string {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path');
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
      separatorRun = false;
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root';
  return `--${slug.slice(0, 251)}--`;
}

/**
 * 会话 id → 单个安全路径段。**移植 dsh 源码 `format.ts#encodeSegment`**：会话目录名
 * 走的正是这个函数，故不移植会让「id 里有特殊字符」时写到引擎不会读的目录去。
 *
 * 我们的 id 是 UUID（`[0-9a-f-]` 全在安全集里）→ 恒为恒等映射；`. → ~002E`、
 * `.. → ~002E~002E` 两条特判是源码里的路径穿越防护，一并保留（成本为 0，
 * 而漏掉它意味着 `id='..'` 会把文件写到父目录）。
 */
export function dshEncodeSegment(raw: string): string {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment');
  if (raw === '.') return '~002E';
  if (raw === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return out;
}

// ─────────────────────────── 工具名 / 入参映射 ───────────────────────────

/**
 * dsh 的 minimal preset 里**只有**一个工具：持久 shell（真实 `request/header` 实证，
 * win32 = `pwsh`、POSIX = `bash`，参数 schema 仅一个必填 `command`）。
 * 故所有 IR 工具类别都经它承载（与 codexCodec 把一切交给 `exec_command`、
 * ompCodec 交给 `bash` 同一取舍）。
 */
export function dshShellTool(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'pwsh' : 'bash';
}

/** 平台原生的「读一个文件全文」命令。 */
function readCommand(path: string, win: boolean): string {
  return win ? `Get-Content -Raw "${path}"` : `cat "${path}"`;
}

/**
 * IR 的 `toolKind` → dsh shell 工具的一条命令。
 *
 * 入参按 IR 残余信息**尽力合成**（IR 没有引擎原始入参的完整存档）：路径取
 * `locations[0]`（缺则退回标题），命令取 `content.command`（缺则退回标题），
 * 搜索词取标题。**形状对（字段名与真工具一致）比值全更重要** —— 模型据此知道
 * 「当时用 shell 跑过什么」，值不全时它自己会再读一次。
 *
 * `think` 返回 undefined = 整条跳过（与另三个 codec 同一取舍：跨引擎重放内部推理
 * 无意义，且 dsh 侧本 codec 不写 reasoning 块）。
 *
 * **`edit` 的正文全文保留**（不截断）：dsh 的 minimal preset 没有编辑工具，
 * 这里用一条**真能表达写入语义**的 shell 命令承载补丁/正文原文（win = here-string +
 * `Set-Content`，posix = heredoc + `cat >`），而不是编造一个不存在的工具名。
 * 这是本档相对文本种子的核心增益，丢了 patch 就等于把「当时改了什么」丢掉。
 */
export function dshToolCommand(
  m: Extract<UnifiedMessage, { kind: 'tool_call' }>,
  shell: string,
): string | undefined {
  const win = shell === 'pwsh';
  const firstPath = m.locations?.[0] ?? m.title;
  switch (m.toolKind) {
    case 'read':
      return readCommand(firstPath, win);
    case 'edit': {
      const body = m.content?.patch?.trim() ?? m.content?.text?.trim();
      // 补丁/正文缺省（IR 只留了「这次编辑」的残余）时给一条**明确是注记**的命令，
      // 而不是编一条我们并不确知的写入语句。
      if (!body) return `# edit "${firstPath}"`;
      // here-string（win）/ heredoc（posix）都**不转义正文**，补丁原文一字不改。
      return win
        ? `@'\n${body}\n'@ | Set-Content -Path "${firstPath}" -Encoding utf8`
        : `cat > "${firstPath}" <<'DSH_PATCH'\n${body}\nDSH_PATCH`;
    }
    case 'search':
      return win
        ? `Select-String -Path . -Pattern "${m.title}" -Recurse`
        : `grep -rn "${m.title}" .`;
    case 'execute':
      return m.content?.command ?? m.title;
    case 'fetch': {
      const url = m.locations?.[0] ?? m.title;
      return win ? `Invoke-WebRequest -Uri "${url}"` : `curl -sL "${url}"`;
    }
    case 'think':
    case 'compact':
      return undefined;
    default:
      // 兜底：把标题当命令 —— 模型至少知道「当时跑过一条命令」这个事实；
      // 编造更具体的工具名/命令反而会误导。
      return m.title;
  }
}

/**
 * 子代理卡 → dsh 的一条**真能表达**的 shell 命令（**降级形态**，见文件头与
 * `capability.note`）：任务书原文经 here-string（win）/ heredoc（posix）**原样打印**
 * —— 与 `edit` 分支同一先例（`dshToolCommand` 的 here-string/heredoc），区别只在
 * 「不落盘」：这条命令没有任何要写的目标（把它写成 `Set-Content`/`cat >` 会凭空造出
 * 一个我们并不确知要写的文件），打印是唯一不制造副作用的表达。
 *
 * **绝不编造 `task` 工具名**：minimal preset 里只有持久 shell 一个工具
 * （真实 `request/header` 实证 —— 见 `dshShellTool` 的注释），写一个引擎里不存在的
 * 工具名会让历史看起来来自另一个引擎。
 *
 * 目标之外的其它事实（结果、缺失/截断/回执标注）**不由这条命令承载**：结果走紧随的
 * `tool/result`（与其余工具卡同一配对范式，全文不截断），降级事实由前面那条
 * `【子代理】` 注记**显式声明**（防模型误以为真跑过命令 —— 见 `dshSubagentNoteText`）。
 */
export function dshSubagentCommand(m: SubagentCardMsg, shell: string): string {
  const goal = subagentGoalText(m);
  return shell === 'pwsh'
    ? `@'\n${goal}\n'@ | Write-Output`
    : `cat <<'DSH_SUBAGENT'\n${goal}\nDSH_SUBAGENT`;
}

/**
 * 子代理卡的**显式注记**正文（搭 `user/message` 的车，前缀 `【子代理】`，与
 * 计划/权限/提问/错误同一机制、同一理由）。
 *
 * 为什么必须有它：dsh 侧子代理被降级成「一条打印任务书的 shell 命令 + 一条结果回执」
 * —— 单看那一对，模型会以为「我当时跑了这么一条命令」。这条注记把三件事实一次说清：
 * 这是一张**子代理卡**、本引擎**没有子代理工具**（派发已降级为命令文本、命令未被真实
 * 执行）、以及**目标是什么**（缺失/截断照样如实标注，绝不伪造任务书）。
 * 结果**不在这里重复**（见 `dshSubagentCommand` 的注释）：它落在紧随的命令回执里，
 * 本注记只指路 —— 一份 20k+ 的结果复制两遍是纯浪费上下文。
 */
function dshSubagentNoteText(m: SubagentCardMsg): string {
  const firstLine = (m.title ?? '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  return [
    `【子代理】${firstLine || '（无标题）'}`,
    '（本引擎无子代理工具：本次派发降级为命令文本，该命令未被真实执行）',
    `目标：\n${subagentGoalText(m)}`,
    '结果：见紧随其后的命令回执',
  ].join('\n');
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

/** 权限/提问的作答标签（与另三个 codec 的 answeredLabel **同口径**、各自独立：
 *  几处若分叉，以「各引擎对同一次决策给同一句话」为准）。 */
function answeredLabel(options: { optionId: string; name: string }[], id?: string): string {
  if (!id) return '未回答';
  if (id === '__cancelled__') return '未回答（已取消）';
  return options.find((o) => o.optionId === id)?.name ?? id;
}

// ─────────────────────────────── id 仲裁 ───────────────────────────────

/** 会话目录（与 dsh 源码 `sessionDir(root, cwd, id)` 同构）。 */
export function dshSessionDir(home: string, cwd: string, id: string): string {
  return join(home, 'sessions', dshProjectKey(cwd), dshEncodeSegment(id));
}

/**
 * 仲裁一个**全新且未占用**的引擎侧会话 id（目标目录已存在则重生成）。
 *
 * 为什么必须查重：产物目录就是「该 id 在本 cwd 下的会话」。若这个 id 已有会话
 * 文件，我们写下去不是「恢复」而是**覆盖别人的历史**；而 `writeDshSessionLog`
 * 也会因目录已存在直接抛错（最后一道闸）。全新 UUIDv4 撞上的概率约等于 0，
 * 这一步是安全网而非主路径。
 *
 * 形状取 UUIDv4（真实样本逐条验证：dsh 自建的会话 id 就是 v4，如
 * `f83660c8-4fd6-46ae-b0b9-16b86b629e76`）。
 */
export function freshDshSessionId(
  home: string,
  cwd: string,
  /** id 生成器；缺省 UUIDv4。**仅供测试注入**（没有这个缝就无法构造
   *  「第一个候选恰被占用」的用例 —— 随机 id 撞不上任何东西）。 */
  makeId: () => string = randomUUID,
): string {
  for (let i = 0; i < ID_RETRY_LIMIT; i++) {
    const id = makeId();
    if (!existsSync(dshSessionDir(home, cwd, id))) return id;
  }
  throw new Error(`dsh session id space exhausted after ${ID_RETRY_LIMIT} attempts`);
}

// ─────────────────────────── 附件实体（内容寻址） ───────────────────────────

/** 附件根（`<DSH_HOME>/attachments/v1`）—— 与 dsh 源码 `attachment-local` 的
 *  `join(resolveDshHome(config.dshHome), 'attachments', 'v1')` 同构。 */
export function dshAttachmentRoot(home: string): string {
  return join(home, 'attachments', 'v1');
}

/** 一张图片实体的绝对路径（与源码 `normalizedImagePath(root, ref)` 同构）。 */
export function dshAttachmentObjectPath(home: string, sha256: string): string {
  return join(dshAttachmentRoot(home), 'objects', sha256.slice(0, 2), sha256);
}

/** 附件 id 的**唯一**格式（源码 `attachment-local/src/store.ts` 的 `ID_PATTERN`）。 */
const DSH_ATTACHMENT_ID_PATTERN = /^sha256:([a-f0-9]{64})$/;

/**
 * 工具卡图片的**单张字节上限**（3 × 引擎归一路上限 `DSH_MAX_IMAGE_BYTES` = 12 MiB）。
 *
 * 数字**绑真源**（不再写死 12MiB 字面量）：引擎的附件准入/归一化目标上限就是
 * `DSH_MAX_IMAGE_BYTES`（4 MiB，见本文件顶部那三条预算）；卡面这条是**我们自己的内存与
 * IPC 开销**上界（卡面图片以 data URL 随帧下发，渲染层 `ToolImages` 只接 data URL /
 * 路径字符串，base64 膨胀 4/3），故取真源的固定倍数、随真源一起漂移（契约 202）。
 *
 * 为什么不是 1×（= 归一路上限）：归一化在「质量阶梯全部超限」时**保留最小的那一份**
 * （`attachment-local/src/normalization.ts` → `encodeFirstWithinLimit` →
 * `isExhaustedEncoding.smallest`），即引擎**真会**发布略超 maxBytes 的实体；取等值会
 * 误伤这类合法附件。3× 是留量，同时把单帧规模封在 ~16 MiB 字符串。
 *
 * 可达性如实说明：真实 dsh 附件（过归一路径写出的）除上述穷尽路径外都 ≤ 4 MiB，故本
 * 闸门实测只能靠**人为造的大实体**触发（用例即如此）—— 它挡的不是「引擎会不会重编码」，
 * 而是「别把超过预算的实体整份读进内存再 base64 一遍」；超限如实丢弃并计数（不静默：
 * 调用方记账，卡照常出文字）。
 */
export const DSH_CARD_IMAGE_MAX_BYTES = 3 * DSH_MAX_IMAGE_BYTES;

/**
 * 卡面图片台账的累计**载荷字节**上界（8 × `DSH_MAX_IMAGE_BYTES` = 32 MiB）。
 *
 * 为什么按字节而不是条目数封顶：台账是纯内存缓存，单条最大约 16 MiB data URL
 * （12 MiB × 4/3），「64 条」的名义上界 ≈1 GiB 常驻，与真实用量无关。超出的条目本代
 * 不再缓存 —— 只是重投帧多读一次盘（内容寻址 ⇒ 同一 id 字节不变），不改变任何行为
 * 正确性。计入口径 = data URL 字符串长度（纯 ASCII，V8 按单字节串驻留，length ≈ 驻留
 * 字节数）。
 *
 * **边界（如实声明）**：本上界只管**常驻**载荷字节，**不管**两件事 ——
 * ① 单帧瞬时构造（`DSH_MAX_IMAGES` × 单张上限的 data URL 会在一次投递里同时存在于内存，
 *    与台账是否命中无关）；② 失败条目的**条目数**（失败载荷为 0，仍入 `cardImages`，
 *    故 Map 条目数没有字节意义上的上界）。要硬上界就得再加一层「失败条目数上限 / 单帧
 *    预算」，本实现刻意不做（那会把「读盘结果不抖」换掉）。
 */
export const DSH_CARD_IMAGE_CACHE_MAX_BYTES = 8 * DSH_MAX_IMAGE_BYTES;

/** 读盘落卡的失败口径（调用方按它如实降级 + 记账；**绝不**抛出去打死回合）。 */
export type DshCardImageFailure = 'invalid-id' | 'missing' | 'too-large' | 'read-failed' | 'not-image' | 'corrupt';

export interface DshCardImageRef {
  attachmentId: string;
  /** 引用里声明的 mediaType（**不采信**为输出类型 —— 见返回值说明）。 */
  mediaType: string;
}

/**
 * 工具结果里的图片引用 → 卡面用的 data URL（工具卡 `content.images` 的既有载荷形态）。
 *
 * 三件事都在这里一次做完，调用方（dsh 适配器）不再拼路径、不再嗅探：
 *   · **读盘**：`<DSH_HOME>/attachments/v1/objects/<sha[:2]>/<sha>`（与源码
 *     `normalizedImagePath` 同构，只走内容寻址的规范名，绝不按引用里的展示名找文件）；
 *   · **类型以字节为准**：`imagePayload.parseRasterImage` 是四条内联通道共用的**单一**
 *     嗅探实现（png/gif/webp/jpeg）—— 引用里的 mediaType 只用来决定「像不像图」，
 *     输出 URL 的类型取嗅探结果（声明与字节不符时绝不撒谎）；
 *   · **预算闸门**：先 `statSync` 后读，超 `DSH_CARD_IMAGE_MAX_BYTES` 直接判 too-large，
 *     不把大实体整份读进内存；
 *   · **摘要校验**：读完先核 `sha256(字节) === 引用里的 sha`（与引擎权威读
 *     `attachment-local/src/store.ts` 的 `readImageFile` 同一条 `ATTACHMENT_CORRUPT`
 *     口径）—— 内容寻址的目录名即摘要，摘要不符说明实体被截断/篡改，此时**不能**把
 *     坏字节当图下发。**如实标注分叉**：引擎随后还会逐项核对引用里的
 *     mediaType/bytes/width/height，我们**刻意不核**（读侧只认实体字节与嗅探结果，
 *     写侧才是那些声明值的守卫点；见 `DshAdapter.images.test.ts` 的同名用例）。
 *
 * 失败一律返回 reason（**不抛**）：工具结果里的一张坏图不该打死整个回合 —— 调用方
 * 如实降级（卡照常出文字）并记账。
 */
export function dshImageRefToDataUrl(
  home: string,
  ref: DshCardImageRef,
): { ok: true; dataUrl: string } | { ok: false; reason: DshCardImageFailure } {
  const sha256 = DSH_ATTACHMENT_ID_PATTERN.exec(ref.attachmentId)?.[1];
  if (!sha256) return { ok: false, reason: 'invalid-id' };
  const path = dshAttachmentObjectPath(home, sha256);
  let size: number;
  try {
    size = statSync(path).size;
  } catch (err) {
    // 「读不到」与「确实没有」的二分（对抗审核 minor 收口）：只有 `ENOENT` 才是「引擎
    // 没有这个实体」，`EACCES`/`ELOOP`/`ENOTDIR` 等属**读失败** —— 两者都如实降级并
    // 记账，但审计口径不许混（另两处二分：命令目录 `parseCommandList`、插件清单
    // `parseBundleList`）。
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return { ok: false, reason: code === 'ENOENT' ? 'missing' : 'read-failed' };
  }
  if (size > DSH_CARD_IMAGE_MAX_BYTES) return { ok: false, reason: 'too-large' };
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    // 与 `statSync` 同源分流（对抗审核 nit 收口）：`stat` 之后实体被删 → `ENOENT`，
    // 语义同样是「确实没有」；其余 errno 才是读失败。两者都不入台账缓存。
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return { ok: false, reason: code === 'ENOENT' ? 'missing' : 'read-failed' };
  }
  // `stat` 与 `read` 之间实体仍可能被替换/增长（TOCTOU，对抗审核 nit）：按**真实读到的
  // 字节数**再判一次闸门，否则「先 stat 判大小」只挡住了 stat 那一刻的小实体。
  if (bytes.byteLength > DSH_CARD_IMAGE_MAX_BYTES) return { ok: false, reason: 'too-large' };
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) return { ok: false, reason: 'corrupt' };
  const info = parseRasterImage(bytes);
  if (!info) return { ok: false, reason: 'not-image' };
  return { ok: true, dataUrl: `data:${info.mediaType};base64,${bytes.toString('base64')}` };
}

/** home 归一（Windows 大小写不敏感 + 相对路径先解析）—— 只用于**比较**，不用于拼接。 */
function normalizeHome(path: string): string {
  const abs = resolve(path);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/**
 * **home 一致性闸门**：会话目录 / 实体目录 / 幂等判断三处**必须**看同一个 home，
 * 且该 home 必须与引擎进程将要解析的那一个相同 —— 不一致就**拒绝走原生档**
 * （抛错 → 调用方回落文本种子 + compatAudit + log.warn，**不静默**）。
 *
 * 为什么是硬闸门（而不是「尽力而为」）：实体写在 A、引擎按 B 解析时，引用指向一个
 * 引擎眼里**不存在**的实体。实测后果不是「图看不到」，而是该会话**此后每一回合都失败**
 * （`.dev/_img-E.json` E3 臂：第 2 回合 `turn/end reason=error`，报错还被伪装成
 * `TRANSPORT`），而 `session/list`/`session/create` 照常 ok —— **静默砖化**。
 *
 * 引擎那一边的真值：宿主 spawn dsh 时 `env: spec.env ?? process.env`（`DshServerHost`），
 * 故引擎继承**本进程**的 `DSH_HOME`（缺省才落 `~/.dsh`）—— 可比对的真值就是 `dshHome()`。
 * 调用方显式给 `ctx.dshHome` 时必须**同时**把 env 指过去（隔离验收/测试就是这么做的），
 * 否则我们无从知道引擎会读哪边 → 拒绝。
 *
 * 残留风险（版本漂移点）：dsh 的 profile 叠加层可以给 attachment-local 配一个显式
 * `dshHome`（源码 `resolveDshHome(config.dshHome)` 优先级最高，高于 `$DSH_HOME`），
 * 那条配置我们读不到；默认 bundle 不设它（`packages/bundle/base/cordis.patch.yml` 的
 * attachment-local 无 config）。将来默认 bundle 若引入该键，本闸门要跟着读。
 *
 * 为什么不在 `available()` 里：那是**无参**契约，拿不到 `ctx.dshHome`；
 * 闸门必须能看见「本次要用哪个 home」。
 */
export function assertDshHomeConsistent(ctx: DshCodecContext): string {
  const home = ctx.dshHome ?? dshHome();
  if (normalizeHome(home) !== normalizeHome(dshHome())) {
    throw new Error(
      `dsh home mismatch: this codec would write under ${home} but the engine resolves ${dshHome()} — refusing the native handover path (fall back to the text seed)`,
    );
  }
  return home;
}

// ─────────────────────────────── 编码 ───────────────────────────────

/** dsh codec 的上下文：多一个**可注入的 DSH_HOME**（测试与真机验收把产物落临时
 *  目录用；生产恒缺省 = `dshHome()`：env `DSH_HOME` > `~/.dsh`）。
 *  **注入时必须同时把 env `DSH_HOME` 指到同一处**（否则 `assertDshHomeConsistent`
 *  会拒绝 —— 那是刻意的：单边注入会让实体与会话分家 → 砖化）。 */
export interface DshCodecContext extends NativeCodecContext {
  /** DSH_HOME 覆盖；缺省 = `dshHome()`。 */
  dshHome?: string;
}

/** 一条 wire 事件（信封字段集与 `assertV3Event` 允许的键**一一对应**）。 */
interface DshWireEvent {
  type: string;
  seq: number;
  time: number;
  data: unknown;
  /** **仅面事件**（system/user/assistant/tool-result message）可带，且必须带。 */
  surfaceOp?: 'append';
}

/**
 * IR → dsh 会话日志（**一串 zstd 帧**）。纯函数：只**读**图片附件的扩展名（判断哪些
 * 附件是图片、用于如实计数），不写盘（写盘走 `writeDshSessionLog`）。
 *
 * 返回的 `frames` 是**整份二进制帧序列的 base64**：`NativeCodec.encode` 的
 * `artifact` 契约是 `string`（claude/codex 的产物本身就是 JSONL 文本），而 dsh 的
 * 产物是**二进制**（zstd 帧拼接）。用 base64 承载是唯一无损且不破坏契约的做法
 * —— 不这么做就得为「二进制产物」改通用层接口，那正是本层刻意避免的引擎泄漏。
 * 真实的**落盘字节数**在 `stats.extra.diskBytes` 里如实披露（base64 长度会虚高 1/3，
 * 调用方看到的是那个，故必须另报真值）。
 *
 * ⚠ **单位警告（消费方必读）**：调用方回执里的 `seedChars` 对 dsh 取的就是**这个
 * base64 串的字符数**（SessionManager 的 `carriedChars = artifact.length`）—— 它
 * **不是** JSONL 的字符数（我们没有 JSONL 文本产物），更**不能**按「1 token/字符」
 * 换算成 token（base64 把 3 字节涨成 4 字符，还先经了压缩）。真值只有两个：
 * `stats.extra.diskBytes`（真字节数）与 `stats.extra.frames`（帧数）。回执已带
 * `native:true` 声明该值不可用于 token 换算（消费方见 native 即跳过 estTokens）。
 *
 * 回合结构（与真实日志同形：用户消息与**该回合首个**助手动作共用 step 1，其后每个
 * 助手动作各占一个新 step；逐条满足 invariant.ts 的关系约束）：
 * ```
 * turn/start {turn:N}
 * step/start {turn:N, step:1}
 *   system/message …                                ← **仅 turn1/step1**：受保护的空系统头
 *                                                     （content:[]，理由见第 9 条；整份日志恰好一条）
 *   user/message …                                  ← 该回合的用户回合（surfaceOp append）
 *   [user/message …]                                ← 计划/权限/提问/错误注记（本条子句：
 *                                                     正文以 【…】 标明来源，理由见第 9 条）
 *   assistant/message …                             ← 首个助手动作（正文或 tool-call 块）
 *   [tool/call + tool/result]                       ← 若是工具动作，紧随其助手消息
 * step/end {turn:N, step:1}
 * step/start {turn:N, step:2} … step/end           ← 该回合其余每个助手动作各一段
 * turn/end {turn:N, reason:{kind:'completed'}}
 * ```
 *
 * **副作用如实说明（本 codec 唯一的越界处，务必知情）**：图片附件的**实体**必须在
 * `<DSH_HOME>/attachments/v1/objects/…` 里，否则引用指向一个引擎解析不到的附件 ——
 * 实测后果是整条会话**此后每回合都失败**（砖化，见 `assertDshHomeConsistent`）。
 * 而 `materialize` 只拿到**字符串 artifact**（图片字节传不进去，`NativeCodec.encode`
 * 的契约就是 `{artifact, stats}`）→ 实体只能在这里落盘。落盘性质被收窄到「可重入、
 * 幂等、内容寻址」（同 hash 不覆盖既有实体、失败抛错回落），除该目录外不碰任何路径。
 * 除此之外本函数仍是纯的（只读 IR 与附件文件）。
 */
export function encodeDshSessionLog(
  messages: UnifiedMessage[],
  ctx: DshCodecContext,
): { frames: string; stats: NativeCodecStats } {
  const now = ctx.now ?? Date.now();
  const stats: NativeCodecStats = {
    turns: 0,
    toolCalls: 0,
    images: 0,
    imagesSkipped: 0,
    skipped: { thinking: 0, turnEnd: 0, system: 0 },
  };

  // header 写盘前的**形状自检**：`cwd` 非绝对路径会被 `isHeaderLine` 判 corrupt
  // （整个分片目录变非法 → 拖垮 session/list）。与其写一份引擎读不了的文件，
  // 不如现在抛错让调用方回落文本种子（**不静默**：compatAudit + log.warn）。
  if (!isAbsolute(ctx.cwd)) {
    throw new Error(`dsh session cwd must be an absolute path: ${ctx.cwd}`);
  }
  // 附件实体目录与会话目录**同源**（同一个 home 值；不一致直接抛错，见闸门注释）。
  const home = assertDshHomeConsistent(ctx);

  const shell = dshShellTool();
  const modelLabel = dshModelSource(ctx.model);
  const events: DshWireEvent[] = [];
  let seq = 0;

  /** 追加一条事件（`seq` 从 0 连续；`time` 以 `now` 为基准单调 +1ms）。 */
  const emit = (type: string, data: unknown, surfaceOp?: 'append'): void => {
    events.push({ type, seq, time: now + seq, data, ...(surfaceOp ? { surfaceOp } : {}) });
    seq++;
  };

  // ── 回合/步骤状态机（关系不变量在此闭环，见文件头第 8 条）
  let turn = 0;
  let step = 0;
  let turnOpen = false;
  let stepOpen = false;
  /** 本回合是否已产出过「模型侧」事件（助手消息 / 注记）。真实 dsh 的**用户消息与
   *  该回合首个助手消息共用 step 1**（实测样本：`step/start(step1)` → `user/message`
   *  → `assistant/message` → `tool/call` → `tool/result` → `step/end`），其后每个
   *  助手动作才各占一个新 step —— 本字段就是为复刻这条粒度。 */
  let turnHasModelOutput = false;
  /** 受保护的系统提示头是否已写（见文件头第 9 条：整份日志**恰好一条**、且在首个
   *  面事件位置）。惰性发出：没有面事件的历史（空历史 / 全被跳过）不产头，产物仍是
   *  空串 → 调用方按「无内容」回落文本种子。 */
  let systemHeadWritten = false;

  const openTurn = (): void => {
    turn += 1;
    step = 0;
    turnOpen = true;
    turnHasModelOutput = false;
    emit('turn/start', { turn });
  };
  const openStep = (): void => {
    step += 1;
    stepOpen = true;
    emit('step/start', { turn, step });
    // 首个 step/start 之后、首个面事件之前落一条**空** system/message 头：
    //  · 形态：v3 只认 `source.kind:'plugin'`（payload.ts `assertSystem`），v3→v4
    //    按 `@deepseek-ai/dsh-system-prompt` + role:'system' 改写成 `system-prompt`；
    //    这是引擎自己 v2→v3 迁移写出的同形空头（`content: []`）。
    //  · 为什么必须有：引擎恢复后在首个 live step 会往日志里追加它自己的系统提示
    //    （`SystemPromptProjection.project`）；没有受保护头时那条 append 在 released
    //    校验器下非法 → 日志永久 corrupt（`system/message requires a protected first
    //    surface head`），此后每次冷读 `session/projections` 都失败。
    //  · 为什么不写真实提示词：空 content 的 system 节点投影为 null（不进上游 wire），
    //    引擎随后按自己的能力把真实提示词替换到该头或追加在缓存历史之后 —— 文案由
    //    引擎决定，不归本 codec 编造。
    if (!systemHeadWritten) {
      systemHeadWritten = true;
      emit(
        'system/message',
        {
          turn,
          step,
          message: {
            id: randomUUID(),
            role: 'system',
            source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' },
            content: [],
          },
        },
        'append',
      );
    }
  };
  const closeStep = (): void => {
    if (!stepOpen) return;
    emit('step/end', { turn, step });
    stepOpen = false;
  };
  const closeTurn = (): void => {
    closeStep();
    emit('turn/end', { turn, reason: { kind: 'completed' } });
    turnOpen = false;
  };
  /** 保证有已开的回合（历史以助手内容打头时也要有 turn，否则面事件无 step 可依）。 */
  const ensureTurn = (): void => {
    if (!turnOpen) {
      openTurn();
      openStep();
    }
  };
  /** 模型侧事件（助手消息 / 注记）落位：回合首个复用当前 step，其后的各占一个新 step。 */
  const ensureStepForModel = (): void => {
    ensureTurn();
    if (!stepOpen) openStep();
    else if (turnHasModelOutput) {
      closeStep();
      openStep();
    }
    turnHasModelOutput = true;
  };

  /**
   * 一张图片 → 内容寻址实体 + dsh 的图片引用块。
   *
   * **三处数字（bytes/width/height）同源**（这是本 codec 最关键的硬约束）：全部取自
   * 「同一个 `NativeImagePayload`」—— 它是 `imagePayload.collectNativeImages` 一次性
   * 从**同一份字节**上派生的（sha256、尺寸解析都在那里做），此处不再二次读盘、不重算，
   * 因此引用与实体在构造上不可能不一致。写盘前的自检只是最后一道防线（防将来有人
   * 手改这几个字段 / 防对象已存在而内容不符）。
   */
  const imageAttachment = (img: NativeImagePayload): unknown => {
    const target = dshAttachmentObjectPath(home, img.sha256);
    publishContentAddressedFile(target, img.bytes, img.sha256);
    // 写盘后的**引用↔实体自检**（砖化的代价太高：整条会话此后每回合都失败，且错误
    // 被伪装成 TRANSPORT —— 宁可这次交接回落文本种子并记账）：
    //   · 实体在盘上的**字节数**必须等于引用里的 `bytes`（内容已在 publish 的去重分支
    //     里按摘要校验过，这里补的是「尺寸」这一维，且不必再读一遍全文）；
    //   · width/height 必须是正整数（引用校验器的 `positiveIntegerValue`）；
    //   · mediaType 必须是准入四型（`literalValue(png|jpeg|webp|gif)`）。
    if (statSync(target).size !== img.bytes.byteLength) {
      throw new Error(`dsh attachment entity size mismatch for ${img.sha256}`);
    }
    if (!(img.width > 0) || !(img.height > 0)) {
      throw new Error(`dsh attachment dimensions must be positive integers (${img.width}x${img.height})`);
    }
    if (!DSH_IMAGE_MEDIA_TYPES.has(img.mediaType)) {
      throw new Error(`dsh attachment media type not admitted: ${img.mediaType}`);
    }
    return {
      type: 'image',
      attachment: {
        attachmentId: `sha256:${img.sha256}`,
        mediaType: img.mediaType,
        bytes: img.bytes.byteLength,
        width: img.width,
        height: img.height,
        name: img.name,
      },
    };
  };

  /** 用户消息的正文与图片引用：图片走内容寻址附件（探针实证）；**没能内联**的附件
   *  （超张数 / 超字节 / 超像素 / 坏字节 / 非图片格式）仍以路径文本随行（信息不丢）+
   *  如实计数；选区引用**不另附**（发送时已序列化进 `text`）。 */
  const userContent = (m: Extract<UnifiedMessage, { kind: 'user' }>): { text: string; images: unknown[] } => {
    // 读盘/类型/尺寸/四道闸走 codec/imagePayload 的**单一实现**；像素与维度预算用
    // dsh 自己的归一路径上限（见 DSH_MAX_IMAGE_* —— 超了引擎会重编码，就不该写）。
    const { images, plain, skippedImages } = collectNativeImages(m.attachments ?? [], {
      maxImages: ctx.maxImages ?? DSH_MAX_IMAGES,
      maxImageBytes: ctx.maxImageBytes ?? DSH_MAX_IMAGE_BYTES,
      maxImagePixels: DSH_MAX_IMAGE_PIXELS,
      maxImageDimension: DSH_MAX_IMAGE_DIMENSION,
      used: stats.images,
    });
    stats.images += images.length;
    stats.imagesSkipped += skippedImages;
    return {
      text: plain.length ? `${m.text}\n（附件: ${plain.join(', ')}）` : m.text,
      images: images.map(imageAttachment),
    };
  };

  /** 助手消息的 message 体（身份字段缺一不可，见文件头第 6 条）。 */
  const assistantMessage = (content: unknown[]): unknown => ({
    role: 'assistant',
    content,
    // source.kind 必须是 'model'，且 provider/model 都要**非空**（源码
    // `hasProviderModel`）—— 缺了判 "lacks an identified message"。
    source: { kind: 'model', provider: modelLabel.provider, model: modelLabel.model },
    id: randomUUID(),
  });

  /** 历史助手回合的 usage：请求从未真实发生 → **恒 0**（与另三个 codec 同一取舍：
   *  0 是**最少声明**，不编造 token 数）。键集取**真实日志实测**的那五个
   *  （`inputTokens/outputTokens/totalTokens/cacheReadTokens/reasoningTokens`）。 */
  const zeroUsage = (): unknown => ({
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    reasoningTokens: 0,
  });

  /**
   * 机器侧注记（计划/权限/提问/错误）：**搭 `user/message` 的车**，正文以
   * `【计划】/【权限】/【AI 提问】/【错误】` 前缀标明来源（与文本种子的口径一致）。
   *
   * 为什么注记不用「更对」的 `system/message`（文件头有完整论证，这里给结论）：本引擎把
   * 历史里的 system 消息按 system update 送上游，只允许它出现在 user / tool-result
   * 之后；注记天然落在「助手动作之后」→ 该请求必被判死（真机实测复现）。故事件类型这
   * 条路对**注记**不通，只能靠正文前缀如实标注来源。（受保护的空系统头是另一件事：
   * 它不携带文本、投影为 null，由 `openStep` 写恰好一条，见第 9 条。）
   *
   * 形状与真实 `user/message` 完全同款（`role`/`content`/`source.kind='user'`/非空 `id`，
   * 见文件头第 6 条）：`source.rpcId` 用新 UUID 占位（历史注记没有真实 rpc，这是身份
   * 字段而非伪造的历史事实）。
   */
  let notes = 0;
  const note = (text: string): void => {
    ensureStepForModel();
    emit(
      'user/message',
      {
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: randomUUID() },
        id: randomUUID(),
      },
      'append',
    );
    notes += 1;
  };

  // 只保留**最后一版**计划快照（中间态被后续快照取代，与文本种子/另三个 codec 同口径）。
  const lastPlanId = [...messages].reverse().find((m) => m.kind === 'plan')?.id;

  /** 子代理卡的计数（进 stats.extra 如实披露，键名与 claude/codex 一致）。 */
  const subagentTally: SubagentTally = { cards: 0, promptMissing: 0, promptTruncated: 0 };

  for (const m of messages) {
    switch (m.kind) {
      case 'user': {
        const { text, images } = userContent(m);
        // 空消息/空文本不产生事件（空 content 的消息过不了 `content` 数组语义）；
        // 但**只有图没有字**的提问必须照样产出（图就是全部内容）。
        if (!text.trim() && !images.length) break;
        // 每个用户回合**开一个新 turn**（dsh 的真实回合结构：一个 turn = 一次用户提问
        // + 它的全部 step）。
        if (turnOpen) closeTurn();
        openTurn();
        openStep();
        emit(
          'user/message',
          {
            role: 'user',
            content: text.trim() ? [{ type: 'text', text }, ...images] : images,
            // `rpcId` 是真实样本里 user/message 的 source 形状；历史回合没有真实 rpc，
            // 用新 UUID 占位（身份字段，不是伪造的历史事实）。
            source: { kind: 'user', rpcId: randomUUID() },
            id: randomUUID(),
          },
          'append',
        );
        stats.turns++;
        break;
      }
      case 'text': {
        // 助手正文；`streaming` 与历史交接无关（历史里的流式标记早已定格）→ 忽略。
        if (!m.text.trim()) break;
        // step 粒度 = 一次模型执行：回合首个助手消息与用户消息同 step（真实日志同形），
        // 其后每个助手动作各占一个新 step。
        // `stream: []` 是必需字段（缺它判 "invalid settlement fields"），空数组
        // 表示「历史回合没有可回放的增量帧」—— 不编造帧。
        ensureStepForModel();
        emit(
          'assistant/message',
          {
            turn,
            step,
            message: assistantMessage([{ type: 'text', text: m.text }]),
            stream: [],
            usage: zeroUsage(),
          },
          'append',
        );
        break;
      }
      case 'tool_call': {
        // 子代理卡走**降级形态**（minimal preset 无子代理工具）：先落一条
        // `【子代理】` 显式注记（说清「本引擎无子代理工具、派发降级为命令文本、
        // 命令未被真实执行」+ 目标），再把任务书交给一条真能表达它的 shell 命令，
        // 结果走紧随的配对 tool/result —— 非子代理卡的行为**完全不变**。
        const subagent = tallySubagentCard(subagentTally, m);
        if (subagent) note(dshSubagentNoteText(m));
        const command = subagent ? dshSubagentCommand(m, shell) : dshToolCommand(m, shell);
        if (command === undefined) break; // toolKind:'think' → 整条跳过
        ensureStepForModel();
        const callId = newToolCallId();
        const args = JSON.stringify({ command });
        // ① assistant/message 承载 **tool-call 内容块**（真实日志同形：模型输出里就有
        //    这一块），② 再用 `tool/call` 事件记录调用 —— 两者都写才是 dsh 的真实形态。
        emit(
          'assistant/message',
          {
            turn,
            step,
            message: assistantMessage([{ type: 'tool-call', id: callId, name: shell, arguments: args }]),
            stream: [],
            usage: zeroUsage(),
          },
          'append',
        );
        stats.toolCalls++;
        emit('tool/call', { turn, step, callId, name: shell, arguments: args });
        // ③ tool/result：**必须**同 step 内紧跟其 tool/call（关系不变量），且
        //    message.content 恰好一个 tool-result 块、其 toolCallId === source.callId。
        const done = m.status === 'completed' || m.status === 'failed';
        const body = toolResultBody(m);
        // 子代理卡走共享口径（结果全文 + 未完成标记 + 「派发回执 ≠ 结果」标注）
        // —— 结果**只落这一处**（注记里只指路，不复制正文，见 dshSubagentNoteText）。
        const text = subagent
          ? subagentResultText(m, { unfinished: UNFINISHED_MARK, empty: '（无输出）' })
          : done
            ? body || '（无输出）'
            : body
              ? `${UNFINISHED_MARK}\n\n${body}` // 未完成但有部分输出：标记 + 已落下的原文
              : UNFINISHED_MARK;
        emit(
          'tool/result',
          {
            turn,
            step,
            message: {
              role: 'user',
              id: randomUUID(),
              source: { kind: 'tool', callId },
              content: [
                {
                  type: 'tool-result',
                  toolCallId: callId,
                  content: [{ type: 'text', text }],
                  isError: m.status === 'failed',
                },
              ],
            },
          },
          'append',
        );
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
  if (turnOpen) closeTurn();

  // ── 物理层：第 1 帧 = header 行，其后**每事件一帧**（帧边界与事件一一对应，
  //    排障时可逐帧定位；读侧 `scanZstdFrames` 只要求「帧序列 = 行流」，不关心分批）。
  //    header 字段集**恰好**是 isHeaderLine 允许的那 8 个键 —— 多一个即判 corrupt。
  const header = {
    type: 'session',
    version: DSH_SESSION_FORMAT_VERSION,
    id: ctx.sessionId,
    createdAt: now,
    cwd: ctx.cwd,
    isSeeded: false,
    delegationDepth: 0,
    // 与适配器 session/create 请求同源（见 DSH_AGENT_PRESET_DEFAULT 注释）。
    agentPreset: ctx.agentPreset ?? DSH_AGENT_PRESET_DEFAULT,
  };
  const frames: Buffer[] = [compressFrame(`${JSON.stringify(header)}\n`)];
  for (const ev of events) frames.push(compressFrame(`${JSON.stringify(ev)}\n`));
  const packed = Buffer.concat(frames);

  stats.extra = {
    // 如实披露落盘布局与物理编码（排障先看这两个）。
    layout: 'sessions/<projectKey(cwd)>/<sessionId>/session.v3.jsonl.zstd',
    framing: 'concatenated-zstd-frames',
    frames: frames.length,
    diskBytes: packed.byteLength,
    // 注记条数（计划/权限/提问/错误/**子代理** → 带 【…】 前缀的 user/message，
    // 见文件头第 9 条）：通用字段装不下的补充披露。
    notes,
    // 子代理卡的如实披露（只在真有子代理卡时才建键）。**同一批卡有两个键名，故意**：
    //   · `subagentCards*` 与 claude/codex/omp/opencode **同名同口径**（跨引擎对账
    //     时五个引擎的键可以直接比）；
    //   · `subagentCardsAsShellText` 是本引擎**独有**的降级声明 —— dsh 没有子代理
    //     工具，一张卡 = 一条 【子代理】注记（目标）+ 一条打印任务书的 shell 命令 +
    //     一条结果回执；调用方/排障据此一眼看到「这些子代理不是以原生工具形态过境的」。
    ...(subagentTally.cards
      ? {
          subagentCardsAsShellText: subagentTally.cards,
          subagentCards: subagentTally.cards,
          subagentPromptMissing: subagentTally.promptMissing,
          subagentPromptTruncated: subagentTally.promptTruncated,
        }
      : {}),
    // 工具一律经 minimal preset 的持久 shell 承载（真实 request/header 实证的工具名）。
    shellTool: shell,
    // 这些帧是**哪个 zstd 后端**压出来的（原生 node:zlib / 第三方 wasm / 无）——
    // 交接回执带它进 log.info（SessionManager 把 stats.extra 原样透传），排障时
    // 「产物字节与预期不符」第一个要看的就是它（两个后端的产物字节不完全相同）。
    zstdBackend: zstdBackendNote(),
    // 图片附件的落盘根（排障时「实体写到哪一边」一眼可答：与实际写盘**同一处**
    // home，见 assertDshHomeConsistent）。绝对路径进日志是刻意的 —— 这正是
    // 「实体与会话分家」这类砖化的第一现场。
    attachmentRoot: dshAttachmentRoot(home),
  };
  // 无任何事件 = 没有可交接的内容：不产帧（调用方据空产物回落文本种子）。
  return { frames: events.length ? packed.toString('base64') : '', stats };
}

/** 模型标签拆分：dsh 的 `assistant/message.source` 需要**非空** provider 与 model
 *  （源码 `hasProviderModel`）。历史模型标签形如 `deepseek/deepseek-flash`
 *  （provider/model）时按首个 `/` 拆；无 `/` 时两处同写该值。空串 = 明确占位
 *  `unknown`（**不编造**一个真实 provider 名 —— 那会让排障把历史误判成某个真上游）。 */
function dshModelSource(model: string): { provider: string; model: string } {
  const s = model.trim();
  if (!s) return { provider: 'unknown', model: 'unknown' };
  const i = s.indexOf('/');
  if (i <= 0 || i === s.length - 1) return { provider: s, model: s };
  return { provider: s.slice(0, i), model: s.slice(i + 1) };
}

// ─────────────────────────────── 写盘 ───────────────────────────────

/**
 * 把合成好的帧序列写到
 * `<DSH_HOME>/sessions/<projectKey(cwd)>/<encodeSegment(id)>/session.v3.jsonl.zstd`，
 * 返回文件路径。
 *
 * `dshHome` 由调用方给（缺省 = `dshHome()`：env `DSH_HOME` > `~/.dsh`）：
 * **测试与真机验收必须能把它指到临时目录** —— 绝不往用户真实 `~/.dsh` 里写测试产物。
 *
 * 原子性 + **异常路径不留残骸**（本 codec 最关键的安全性质）：
 *   · 先写 `<target>.tmp-<pid>` 再 rename（同目录原子替换）；
 *   · **目录已存在即拒绝**（同 id 同 cwd 的会话已存在 = 那是别人的历史，绝不覆盖）；
 *   · 任何**可捕获的**失败都把**我们创建的那一层会话目录整个删掉**（连空目录也不留）
 *     —— 探针实证：`sessions/` 下带**非法/残缺分片**（存在 `session.v*.jsonl.<ext>`
 *     但内容不合法）会让 `session/list` 整体报 `corrupt session log`，**其它会话一起
 *     读不到**。半个分片目录比不写更糟。
 *
 * **边界如实说明（不夸大）**：上面这条保证只覆盖「进程还活着、错误能走到 `catch`」。
 * 被 SIGKILL / 掉电打断在 `writeFileSync` 与 `renameSync` 之间时，磁盘上**会**留下
 * `.tmp-<pid>` 临时文件（甚至我们刚 mkdir 出来的空会话目录）。这类残骸是**引擎列表
 * 忽略**的，不会拖垮 `session/list`：`session-persistence-jsonl/src/index.ts#listArtifacts`
 * 对每个会话目录调 `resolveGenerationInDirectory`（同文件 `:1369-1405`），它按文件名
 * `session.v<version>.jsonl.<ext>` 挑最高代次、**认不出任何**（空目录 / 只有
 * `.tmp-<pid>`）就返回 `undefined` → `if (selected === undefined) continue`（`:985-986`）
 * 整条跳过。真正会让列表 500 的只有「文件名合法但内容坏的**正统代次文件**」，而那正是
 * 本函数的「先写临时名、最后一步才 rename」所排除的。
 * 代价是重试会撞上「目录已存在」——那是**有意的**：宁可这次交接回落文本种子（可感知、
 * 可重试），也不去猜一个残缺目录能不能覆盖。
 */
export function writeDshSessionLog(artifact: string, ctx: DshCodecContext): string {
  // 空产物**不落盘**：没有可分片内容时写一个只有 header 的空会话，等于往
  // sessions/ 里塞一个「什么都没带的会话」（用户点进去是空的）—— 空产物是
  // 「没有可交接的内容」，不是「写个空文件」。（与另三个 codec 的 materialize* 同一取舍。）
  if (!artifact) throw new Error('empty dsh session artifact (no encodable history)');
  const packed = Buffer.from(artifact, 'base64');
  if (!packed.length) throw new Error('empty dsh session artifact (no encodable history)');
  if (!isAbsolute(ctx.cwd)) throw new Error(`dsh session cwd must be an absolute path: ${ctx.cwd}`);
  // 与 encode 走**同一个** home（含同一道一致性闸门）—— 会话目录、附件实体目录、
  // 幂等判断三处一旦分家，引用就指向引擎解析不到的实体（砖化，见闸门注释）。
  const home = assertDshHomeConsistent(ctx);
  const projectDir = join(home, 'sessions', dshProjectKey(ctx.cwd));
  const dir = join(projectDir, dshEncodeSegment(ctx.sessionId));
  if (existsSync(dir)) throw new Error(`dsh session directory already exists: ${dir}`);

  // 记下「哪些目录是我们这次建的」—— 失败时只删自己建的，绝不动既有目录。
  const madeProjectDir = !existsSync(projectDir);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, LOG_FILENAME);
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, packed);
    renameSync(tmp, target);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清理尽力而为：原错才是要抛的那个 */
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 同上 */
    }
    if (madeProjectDir) {
      try {
        // **非递归**：仅当它确实空着才会成功（别的会话若已落进来就留着）。
        rmSync(projectDir, { force: true });
      } catch {
        /* 非空 = 有别的会话在用，留着是对的 */
      }
    }
    throw err;
  }
  return target;
}

/**
 * 写侧存储格式结论（进 `capability.note`）—— 与 `zstdBackendNote` 同一诉求：
 * 闸门因**版本**关掉时，调用方在 `log.warn` 里只看得到 note，把原因放这里才查得动。
 *
 * 为什么必须说清楚：协议版本够、存储版本不够的 dsh（0.1.3 / 0.1.4）在**协议面上
 * 完全正常**，用户会觉得「明明能用为什么没走原生档」；而真实原因是本程序写 v3 日志、
 * 那些引擎只认 v2 并硬拒（且该会话在 `session/list` 里整体不可见）。
 */
function dshSessionFormatNote(version: string | undefined): string {
  const refusal = dshNativeHandoverRefusal(version);
  const floor = `本程序写 v${DSH_SESSION_FORMAT_VERSION} 会话日志，存储下限 ${MIN_DSH_VERSION_FOR_NATIVE_HANDOVER}`;
  return refusal === undefined
    ? `原生交接可用（探测版本 ${version}；${floor}）`
    : `原生交接不可用：${refusal}（${floor}）`;
}

/**
 * `NativeCodec` 的 dsh 实现。
 *
 * 能力边界（`capability.note` 同步声明）：文件级产物（zstd 帧拼接的
 * `session.v3.jsonl.zstd`）；**真工具回合**（`tool/call` + `tool/result` +
 * assistant 的 tool-call 内容块，形状全部来自真实会话日志实测）；**子代理降级形态**
 * （无子代理工具 → 【子代理】注记 + 打印任务书的 shell 命令 + 结果回执，见
 * `dshSubagentCommand` / `dshSubagentNoteText`）；**写恰好一条空的受保护
 * `system/message` 头**（turn1/step1；注记仍搭 `user/message`，见文件头第 9 条）；
 * **图片内联**（内容寻址附件实体 + `user/message` 里的引用块，探针实证；超预算的图
 * 退化为路径文本并如实计数）；thinking / turn_end / system(chrome) 不写；不写
 * request/header 与 model/selection。
 */
export const dshNativeCodec: NativeCodec = {
  engine: 'dsh',
  capability: {
    images: true,
    toolTurns: true,
    // 末尾挂两句**运行时的结论**：闸门关掉时调用方只能看到本字段（SessionManager 的
    // log.warn 带 note），把原因放这里才查得动 —— 否则「为什么没走原生档」在日志里
    // 查无实据（encode 那条路根本不会被执行）。getter 而非静态串：版本探测是异步的，
    // 模块初始化那一刻还没探到，静态串会永久冻结成「未探测」。
    get note(): string {
      return `文件级（<DSH_HOME>/sessions/<projectKey>/<sessionId>/session.v${DSH_SESSION_FORMAT_VERSION}.jsonl.zstd，一串独立 zstd 帧）；真 tool/call + tool/result + assistant 的 tool-call 内容块（形状取自真实会话日志）；**子代理目标+结果全文随行、内部过程不带；dsh 侧子代理降级为命令文本**（minimal preset 无子代理工具 → 【子代理】注记（目标）+ 一条打印任务书的 shell 命令 + 配对的结果回执；绝不编造 task 工具名；extra 报 subagentCardsAsShellText）；写恰好一条空的受保护 system 头（turn1/step1；注记仍走 user/message 正文，前缀 【…】）；图片内联（内容寻址附件实体 <DSH_HOME>/attachments/v1/objects/<sha[:2]>/<sha> + user/message 的 image 引用块，探针实证；引用里的 bytes/width/height 与实体逐项同源，超归一路径预算 2048²/4MiB 的图退化为路径文本并计数）；thinking/turn_end/system 不写；不写 request/header 与 model/selection；${zstdBackendNote()}；${dshSessionFormatNote(peekDshVersion())}`;
    },
  },
  // 可用性闸门：**两道版本闸门**（协议 ≥0.1.3-alpha.1 **且** 存储 ≥0.1.5-alpha.1，
  // 见 `dshNativeHandoverRefusal`）+ dsh 可定位性（显式 CLI / 源码树 / PATH）
  // **且**有一个可用的 zstd 后端。**任一不满足 → false** → 调用方回落文本种子
  // 并记账，绝不往一个我们没把握的存储面写文件。
  // 为什么把 zstd 也塞进闸门（而不是让 encode 抛错兜底）：没有后端就**产不出**帧，
  // 更**校验不了**（回读自检 / 真机验收都靠它）。闸门放行 = 调用方以为这条链路能跑，
  // 实际在 encode 里炸成「交接失败」—— 那是把「本机不支持」误报成「交接出了故障」；
  // 闸门关掉才是如实的「本引擎在当前运行时不可用，回落文本种子」。
  available: () => dshNativeHandoverAvailable() && zstdBackend() !== 'none',
  // 闸门关闭的**具体原因**：多条件合取，必须逐条报（否则「引擎明明能用却没走原生档」
  // 在审计里查不动）。顺序与 `available` 的合取同序，报第一个不满足的。
  unavailableReason: () => {
    const version = peekDshVersion();
    const versionRefusal = dshNativeHandoverRefusal(version);
    if (versionRefusal !== undefined) return versionRefusal;
    if (zstdBackend() === 'none') return `no usable zstd backend: ${zstdBackendNote()}`;
    return `native handover unavailable (dsh ${version ?? 'unknown'})`;
  },
  // 会话 id 由本 codec 仲裁（UUIDv4，与 dsh 自建会话同形）：dsh 服务端把
  // id↔cwd 焊死，同 cwd 下复用已占用的 id 会**覆盖**既有历史，故生成后要查目录占用。
  // home 走**同一个**解析器（`assertDshHomeConsistent`，与 encode/materialize 逐字同源）
  // ——「查重查 A、产物写 B、实体写 C」是三个静默分叉面，只留一条路径可走。
  newSessionId: (ctx) => freshDshSessionId(assertDshHomeConsistent(ctx as DshCodecContext), ctx.cwd),
  // 产物契约（`encode.artifact: string`）由 base64 承载：dsh 的产物是**二进制**
  // zstd 帧，而通用层只认字符串（claude/codex 的产物本身就是 JSONL 文本）。
  // 真正的落盘字节数在 `stats.extra.diskBytes` 里另报（base64 长度虚高 1/3）。
  encode: (messages: UnifiedMessage[], ctx: NativeCodecContext) => {
    const { frames, stats } = encodeDshSessionLog(messages, ctx as DshCodecContext);
    return { artifact: frames, stats };
  },
  materialize: (artifact: string, ctx: NativeCodecContext) =>
    writeDshSessionLog(artifact, ctx as DshCodecContext),
};
