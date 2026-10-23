/**
 * ompCodec — 跨引擎交接「原生格式 codec」v3（oh-my-pi / omp 目标，第三个原生迁移引擎）。
 *
 * 背景与 claudeCodec / codexCodec 同一诉求：切引擎不再把历史压成一段纯文本种子，
 * 而是合成**目标引擎自己的会话文件**，让引擎把历史当自己的真回合读。
 *
 * 格式事实来源（三条独立证据，逐条标注出处）：
 *   ① 探针 `.dev/probe-omp-synth.mjs`（omp 18.1.18，五臂全 PASS：dump / control /
 *      synth / synth-tools / minimal）—— **可直接依赖，不重复探**；
 *   ② 本机真实 store 的只读采样（`~/.omp/agent/sessions/**`：110 个 slug / 1132 份
 *      会话 / 4000+ toolCall 块）—— 用于复核 slug 规则与工具名/入参形状；
 *   ③ oh-my-pi 18.1.18 源码（`session-paths.ts` 的 `computeDefaultSessionDir`、
 *      `session-manager.ts` 的文件命名、`session-loader.ts` 的表头校验、
 *      `tools/builtin-names.ts` 的工具名清单）—— 用于解释「为什么」。
 *
 * 实测坐实的事实（本文件全部依赖它们）：
 *   1. 存储 = **每会话一个 JSONL**：`<agentdir>/sessions/<slug>/<stamp>_<id>.jsonl`
 *      （agentdir 见 `../ompShared/ompHome`）。**不是 sqlite**（agent.db 里没有会话表）；
 *   2. slug 规则**不是**「非字母数字一律换 -」（那是 claude 的规则）：omp 按
 *      cwd 相对 home / 临时目录 / 绝对的**三分支**编码，且**点与空格原样保留**。
 *      **ground truth 覆盖度如实说明**：真实 store 的 110 个 slug 里，**home 支与
 *      绝对支**逐条吻合（`D:\\ai-agent\\cyberslots` → `--D--ai-agent-cyberslots--`，
 *      `C:\\Users\\me\\.claude` → `-.claude`）；**tmp 支 0 样本** —— 那一支只有源码
 *      依据（`session-paths.ts` 的 `getDefaultSessionDirName`），**未经实测**。
 *      见 `ompSessionSlug`（**单一实现**，与 `../ompShared/ompHome` 同源推导）；
 *   3. 文件名 = `<ISO 去冒号点>_<会话 id>.jsonl`，会话 id = **UUIDv7**，其前 48 bit
 *      与文件名里的毫秒时间戳同源（本 codec 守恒这条不变量，见 `uuidv7At`）；
 *   4. **最小 3 行即可 resume**（探针 minimal 臂 PASS）：`session` 头 + 一条 user +
 *      一条 assistant。表头必须是**第一行**（`session-loader.parseSessionContent`
 *      以首条 entry 判 `invalidHeader`，表头缺失 → 引擎直接拒绝 resume 且不改文件）；
 *   5. 工具回合：assistant 的 `content` 里 `{"type":"toolCall",id,name,arguments}` +
 *      `stopReason:"toolUse"`，随后一行 `{"role":"toolResult",toolCallId,toolName,
 *      content,details,isError,timestamp}`（探针 synth-tools 臂 PASS：工具输出暗号
 *      被回忆 ⇒ 块确实进了上下文）；
 *   6. resume 通路 = `omp -r <id 前缀>` / ACP `session/resume`。**绝不要用
 *      `-r <文件路径>`**（实测引擎把它当「在此处新建会话」并**重写文件**，原历史
 *      丢失）—— 本 codec 只产出「引擎按 id 自己能找到」的文件，不碰 resume 参数；
 *   7. **图片**（探针 `.dev/probe-omp-image.mjs` 六臂全 PASS + 判定留痕
 *      `.dev/_omp-image-verdict.log`，本 codec 的图片档即照它实现）：
 *      · 块恒**三键** `{type:'image',data:'blob:sha256:<64hex>',mimeType:'image/<x>'}`
 *        —— **不加** width/height/detail/path（真实样本里也没有）；
 *      · 实体 = `<agentdir>/blobs/<sha256-hex>`（**无扩展名**，读取只用规范名；
 *        `sha256` 作用在**原始字节**上，非 base64 文本）。`<hex>.<ext>` 那个硬链接
 *        sidecar **可省**（`--synth-noside` 臂 PASS）→ 本 codec 不写；
 *      · 位置：user 消息 content 与 toolResult content 都可（`--synth-toolresult` PASS），
 *        多图顺序与块顺序一致（双向实测）；
 *      · **硬约束**：`mimeType` 必须与真实字节一致（引擎不嗅探）—— 填错则图**未送达**
 *        且模型答 "undecodable"（反例三臂）。故本 codec 的 mime **从字节嗅探**，不信扩展名；
 *      · **张数上限 = 5**：引擎按 provider 钳制单请求图片数（源码
 *        `PROVIDER_IMAGE_BUDGETS`：anthropic/bedrock/openrouter 90、openai/google 200、
 *        **未知 provider（含 trae/workbuddy）= 5**），超限时引擎**按顺序静默丢最旧的**
 *        —— 交接时我们不知道这条历史会被谁重放，故按最小非零预算截（见 OMP_MAX_IMAGES）；
 *      · 单图 20MB 上限、超 2048² 引擎自己降采样（对我们只意味着「别写超大图」，见
 *        共享的单张字节上限）。
 *
 * v1 刻意不做的事（各有注释）：
 *   · **不写 `title` 行**：它的 pad 长度不变量（`pad = 174 - title.length`，整行
 *     255 字节）是个没必要现在就踩的坑 —— 会话标题是 UI 事实，缺了照样 resume
 *     （探针 minimal 臂 PASS）；写入 `title` 需另做实证；
 *   · 不写 `model_change` / `thinking_level_change`：非必需（同上），且会与
 *     「历史模型标签」抢真源（引擎 resume 后用它**自己当前**的模型跑下一条）；
 *   · **toolResult 图片不产出**：块形状已实证（见事实 7），但 IR 的 `tool_call` 消息
 *     **不带附件路径**（`UnifiedMessage` 里只有 `content.text/patch`，见 ToolCallContent）
 *     —— 源数据里没有图，写不出图（不是拒绝实现；将来 IR 若给 tool_call 加 attachments，
 *     落位照探针 `--synth-toolresult` 的 `[text, image…]` 即可）；
 *   · 不写 `usage` 真值：历史回合的请求**从未真实发生**，usage 恒 0（与
 *     claudeCodec 同一取舍：0 是**最少声明**，不编造 token 数）。
 *
 * 职责边界与另两个 codec 完全一致：纯编码 + 薄写盘，不认识会话、不做回落决策，
 * 失败一律抛出（调用方回落文本种子 + compatAudit + log）。
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';

import type { UnifiedMessage } from '@shared/types';

import { ompSessionStorage } from '../ompShared/ompHome';
import { collectNativeImages, publishContentAddressedFile, type NativeImagePayload } from './imagePayload';
import { DEFAULT_MAX_IMAGE_BYTES } from './inlineImages';
// 子代理卡的**判据与随行文案**（跨引擎单一真源）：判据五处共用一份（见该文件头），
// 目标/结果的如实拼装（缺失/截断/回执标注）也走同一实现 —— 五个引擎对同一张卡
// 必须说同一句话。
import {
  subagentGoalText,
  subagentResultText,
  tallySubagentCard,
  type SubagentCardMsg,
  type SubagentTally,
} from './subagentCard';
import type { NativeCodec, NativeCodecContext, NativeCodecStats } from './types';

/** 未完成工具的 toolResult 正文标记（与 claudeCodec / codexCodec 的
 *  UNFINISHED_MARK **同口径**：三个引擎对同一件事必须说同一句话）。 */
const UNFINISHED_MARK = '（未完成/被中断）';

/**
 * 图片张数上限 = **5**（**不是**共享的 8）：omp 按 provider 钳制单请求图片数
 * （18.1.18 源码 `PROVIDER_IMAGE_BUDGETS`：anthropic/bedrock/openrouter 90、
 * openai/google 200、**未知 provider（含 trae/workbuddy）= 5**），超限时引擎
 * **按顺序静默丢最旧的**（`[image omitted: provider image limit]`，我们收不到任何回执）。
 * 交接时我们不知道这条历史会被哪个 provider 重放 → 按**最小非零预算**截。
 * 写满 8 张的后果不是「多带 3 张」，而是「最旧的 3 张被静默丢掉」—— 与「如实披露」
 * 的契约直接冲突，故宁可自己截（超出的照常计 `imagesSkipped`）。
 */
export const OMP_MAX_IMAGES = 5;

/** 单张图片字节上限：沿用共享默认（4MB）。引擎自己允许 20MB（超出会降采样重编码），
 *  我们更严 —— 这是产物体积闸，不是引擎能力闸；超限只意味着「退化为路径文本并计数」。 */
export const OMP_MAX_IMAGE_BYTES = DEFAULT_MAX_IMAGE_BYTES;

/** transcript schema 版本：真实会话表头恒为 `version: 3`（**不是** CLI 版本串，
 *  故 `ctx.version` 本 codec 不使用 —— 引擎把 CLI 版本记在别处，会话头里没有）。 */
const TRANSCRIPT_VERSION = 3;

/** assistant 行的 `api` 标签：真实样本里随 provider 而异（实测值：
 *  `openai-completions` / `google-gemini-cli` …）。历史回合不是真实请求，本 codec
 *  统一写探针实证可加载的 `openai-completions`（**不按 provider 猜协议名**：猜错
 *  比写一个通用值更误导）。 */
const OMP_API_LABEL = 'openai-completions';

/** 历史 assistant 行的模型兜底占位（仅当调用方给的模型为空时用）：真实会话里
 *  这两个字段恒为真值（`provider` / `bareModel`），但我们**不编造**一个真实
 *  provider 名（会让排障把历史误判成某个真上游）。`unknown` 是明确的「未知」。 */
const OMP_MODEL_PLACEHOLDER = 'unknown';

/** `title` 行的 pad 不变量（**本 v1 不写 title**；记在这里是为了把「为什么不能随手
 *  加一行 title」写进代码）：`pad` 必须 = 174 - title.length，整行恰好 255 字节 ——
 *  将来要写标题必须重跑探针，不是加一行 JSON 那么简单。
 *  （原先这里有个 `OMP_TITLE_PAD_BASE = 174` 的常量，全仓库无人引用（含测试）→
 *  删除：死常量会让「已经实现了 title 行」看起来像真的。） */

// ─────────────────────────── slug（三分支，单一实现） ───────────────────────────

/**
 * cwd → 会话子目录名。**规则来源 = omp 源码 `session-paths.ts`
 * `getDefaultSessionDirName`**（本机 18.1.18 复读）；真实 store 的 110 个 slug 用于
 * 复核 **home / 绝对** 两支（逐条吻合），**tmp 支在真实 store 里 0 样本** —— 那一支
 * 只有源码依据，未经实测：
 *
 *   1. cwd 在 **home 下** → `'-' + rel(home, cwd).replace(/[/\\:]/g,'-')`
 *      （空格与点**原样保留**：`~/.claude` → `-.claude`）；
 *   2. 否则在 **临时目录下** → `'-tmp' + 同款编码`（`-tmp-<rel>`）；
 *   3. 否则（跨盘/工作区） → `'--' + 绝对路径去首斜杠 + 同款编码 + '--'`
 *      （`D:\\ai-agent\\cyberslots` → `--D--ai-agent-cyberslots--`）。
 *
 * 为什么不能照抄 claude 的 `replace(/[^a-zA-Z0-9]/g,'-')`：真实 store 里
 * `D:\\ai-agent\\cyberslots\\.dev\\omp-async-probe` 的目录名是
 * `--D--ai-agent-cyberslots-.dev-omp-async-probe--`（点保留、`\\.` 不退化成 `--`），
 * 照抄 claude 会算出 `--...-cyberslots--dev-omp-async-probe--` —— **两处不同就是
 * resume 找不到文件、历史凭空丢**（引擎对 resume 目标缺失只 log.warn + 建新会话）。
 *
 * **路径归一（realpath）**：引擎侧对 home 与 cwd **都**做 realpath —— 同一目录的
 * symlink / junction / Windows 8.3 短名在它眼里是同一个路径。我们不归一就会算出
 * 另一个 slug → 合成的会话文件落在引擎不会去看的目录 → resume 找不到 → **静默开
 * 新会话（历史凭空丢）**。故本函数对三个入参一起 realpath；**全有或全无**：
 * 任一解析失败（路径不存在 / 权限 / 短名解析异常）就三个都用原值 —— 混用（根已
 * 解析、目标未解析）会算出 `..\\..` 之类的假相对路径，比不归一更糟。回落原值也
 * 保证「合成路径」场景（单测里的临时构造路径）行为与归一前完全一致。
 *
 * `path.relative` 在 Windows 下大小写不敏感（与本机 omp 的判定同款）。
 */
export function ompSessionSlug(cwd: string, homeDir: string, tempDir: string): string {
  const [cwdPath, homePath, tempPath] = realpathAll(cwd, homeDir, tempDir) ?? [cwd, homeDir, tempDir];
  const encode = (s: string): string => s.replace(/[/\\:]/g, '-');
  const rel = (root: string): string | undefined => {
    const r = safeRelative(root, cwdPath);
    // 两个否决条件缺一不可（与 omp 源码同款）：① `..` 开头 = 在 root 之外；
    // ② 仍然绝对 = **跨盘符**（Windows 上 `path.relative('C:\\x','D:\\y')` 不抛，
    //   而是原样返回 `D:\y` —— 只判 `..` 会把跨盘路径当成「在 home 下」）。
    return r === undefined || r.startsWith('..') || isAbsolute(r) ? undefined : r;
  };
  const homeRel = rel(homePath);
  if (homeRel !== undefined) return encodeRelative('-', homeRel);
  const tempRel = rel(tempPath);
  if (tempRel !== undefined) return encodeRelative('-tmp', tempRel);
  return `--${encode(cwdPath.replace(/^[/\\]/, ''))}--`;
}

/** 三个路径一起 `realpathSync`（引擎同款语义）；**任一失败即整体放弃**（返回
 *  undefined → 调用方三个都用原值）—— 混着用「已解析的根 + 未解析的目标」会算出
 *  假相对路径（见 ompSessionSlug 注释）。归一失败不该反过来弄挂 slug 计算。 */
function realpathAll(a: string, b: string, c: string): [string, string, string] | undefined {
  try {
    return [realpathSync(a), realpathSync(b), realpathSync(c)];
  } catch {
    return undefined;
  }
}

function encodeRelative(prefix: string, relative: string): string {
  const encoded = relative.replace(/[/\\:]/g, '-');
  return encoded ? (prefix.endsWith('-') ? `${prefix}${encoded}` : `${prefix}-${encoded}`) : prefix;
}

/** `path.relative` 的宽松包装：不可比（不同盘符）时返回 undefined 而**不抛**
 *  （Windows 上跨盘符会让 `path.relative` 抛错 —— 那种情况本就该落到「绝对路径」
 *  分支，绝不能把异常冒到调用方）。 */
function safeRelative(root: string, target: string): string | undefined {
  try {
    return relative(root, target);
  } catch {
    return undefined;
  }
}

// ─────────────────────────────── id 原语 ───────────────────────────────

/** 8-hex 行 id（实测 `id`/`parentId` 都是 8 位十六进制，如 `c131cbac`）。 */
export function ompLineId(): string {
  return randomBytes(4).toString('hex');
}

/**
 * 毫秒时间戳 → UUIDv7 字符串。**前 48 bit = 该毫秒时间戳**（omp 的会话 id
 * 就是这个形状：真实样本 `01a08be0-5e45-76a1-…`）。
 *
 * 不变量：产物文件名里的时间戳与本 id 前 48 bit **同源**（同一个 `ctx.now`）。
 * 「必须同源」的依据是探针实测的合成范式（minimal 臂 PASS）；引擎侧**并不强校验**
 * （其源码里文件名时间戳与 id 各自独立生成，可跨毫秒）—— 维持它的成本为 0，而万一
 * 将来引擎按 id 排序/解析时间戳，破坏它会让我们的会话静默排到错误位置。
 */
export function uuidv7At(ms: number): string {
  const b = randomBytes(16);
  let t = BigInt(Math.max(0, Math.floor(ms)));
  for (let i = 5; i >= 0; i--) {
    b[i] = Number(t & 0xffn);
    t >>= 8n;
  }
  b[6] = (b[6]! & 0x0f) | 0x70; // version 7
  b[8] = (b[8]! & 0x3f) | 0x80; // variant
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** UUIDv7 → 它前 48 bit 里的毫秒时间戳；非 v7/非法形状返回 undefined
 *  （自校验与单测用：断言「id 与文件名时间戳同源」）。 */
export function uuidv7Timestamp(id: string): number | undefined {
  const hex = id.replace(/-/g, '');
  if (hex.length !== 32 || !/^[0-9a-fA-F]{32}$/.test(hex)) return undefined;
  if (hex[12] !== '7') return undefined;
  return Number(BigInt(`0x${hex.slice(0, 12)}`));
}

/** 文件名时间戳（实测形态）：ISO 里 `:` 与 `.` 全换成 `-`（`2026-08-24T14-00-37-554Z`）。 */
export function ompFileStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[:.]/g, '-');
}

/** 产物文件名 `<stamp>_<id>.jsonl`（引擎按「最后一个 `_` 之前是时间戳」反解 id）。 */
export function ompSessionFileName(sessionId: string, ms: number): string {
  return `${ompFileStamp(ms)}_${sessionId}.jsonl`;
}

// ─────────────────────────── 工具名 / 入参映射 ───────────────────────────

/** omp 内置工具名清单（来源：源码 `tools/builtin-names.ts`，并用真实 store 的
 *  toolCall 名普查复核：read/bash/edit/grep/write/glob/todo/hub/eval/web_search…）。
 *  本 codec 只映射到这份清单里的名字 —— 编造清单外的工具名会让历史看起来来自
 *  某个不存在的工具。 */
export const OMP_TOOL_NAMES = ['read', 'write', 'edit', 'bash', 'grep', 'glob', 'web_search'] as const;

/**
 * IR 的 `toolKind` → omp 原生工具名 + 入参。
 *
 * **依据（真实 store 4000+ toolCall 块的入参键普查）**：
 *   · `read`  最常用（798 次），入参 `{path}`（另有 `i`=intent，可缺省）；
 *   · `bash`  入参 `{command[, cwd][, timeout]}`（681 次）；
 *   · `grep`  入参 `{pattern, path[, case, gitignore, skip]}`（291 次）；
 *   · `edit`  入参 `{input}`（**自由文本补丁**，非结构化字段；453 次）；
 *   · `write` 入参 `{path, content}`；`glob` 入参 `{path, …}`；
 *   · **没有** `fetch` 这个内置工具名（源码清单里没有）→ fetch 走 `bash`（omp 世界
 *     里抓取就是跑命令，与 codexCodec 把 fetch 交给 `exec_command` 同一取舍）。
 *
 * `think` 返回 undefined = 整条跳过（与另两个 codec 同一取舍：跨引擎重放内部推理
 * 无意义，且 omp 的 thinking 块本 codec 不写 —— 见文件头）。
 *
 * 入参值按 IR 残余信息**尽力合成**（IR 没有引擎原始入参的完整存档）：路径取
 * `locations[0]`（缺则退回标题），命令取 `content.command`（缺则退回标题），
 * 搜索词取标题。**形状对（字段名与真工具一致）比值全更重要** —— 模型据此知道
 * 「当时用 read 看了 X」，值不全时它自己会再读一次。
 */
export function ompToolCall(
  m: Extract<UnifiedMessage, { kind: 'tool_call' }>,
  cwd: string,
): { name: string; args: Record<string, unknown> } | undefined {
  const firstPath = m.locations?.[0] ?? m.title;
  switch (m.toolKind) {
    case 'read':
      return { name: 'read', args: { path: firstPath } };
    case 'edit':
      // `edit` 的入参是自由文本补丁（`input`）。IR 里最接近的是 patch / text 残余；
      // 都没有时只能放路径本身（**不伪造补丁内容**：模型至少知道「当时用 edit 改了
      // 这个文件」）。
      return { name: 'edit', args: { input: m.content?.patch ?? m.content?.text ?? firstPath } };
    case 'search': {
      const args: Record<string, unknown> = { pattern: m.title };
      if (m.locations?.length) args.path = m.locations[0];
      return { name: 'grep', args };
    }
    case 'execute':
      return { name: 'bash', args: { command: m.content?.command ?? m.title, cwd } };
    case 'fetch':
      // 无 fetch 工具：走 bash（真实 store 里没有 fetch 名，写它会「看起来来自一个
      // 不存在的工具」）。
      return { name: 'bash', args: { command: `curl -sL "${m.locations?.[0] ?? m.title}"`, cwd } };
    case 'think':
    case 'compact':
      return undefined;
    default:
      // 兜底：一定存在的工具名 + 标题当命令（模型至少知道「执行过一条命令」这个
      // 事实；编造更具体的工具名反而会误导）。
      return { name: 'bash', args: { command: m.title, cwd } };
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

/** 权限/提问的作答标签（与 claudeCodec / codexCodec 的 answeredLabel **同口径**、
 *  各自独立：几处若分叉，以「各引擎对同一次决策给同一句话」为准）。 */
function answeredLabel(options: { optionId: string; name: string }[], id?: string): string {
  if (!id) return '未回答';
  if (id === '__cancelled__') return '未回答（已取消）';
  return options.find((o) => o.optionId === id)?.name ?? id;
}

// ─────────────────────────── 子代理卡 → omp `task` 工具 ───────────────────────────

/**
 * 子代理卡 → omp 自家 `task` 工具的调用：**目标（任务书）随行**。
 *
 * 依据（两条独立证据，均已实测）：
 *   ① **真实 store 样本**（`~/.omp/agent/sessions/**` 只读普查：1132 份会话里
 *      11+3+7+1255+16 条 `name:"task"` 的 toolCall 块，全部是 **batch 形态**）
 *      —— 入参 `{context?, i?, tasks:[{agent?, name, task}]}`，块形状
 *      `{type:'toolCall', id, name:'task', arguments, …}`（另有 partialArgs /
 *      streamIndex / intent / thoughtSignature 等**流式与渲染**用键，历史重放不需要）；
 *   ② **omp 18.1.18 工具 schema 源码**（`src/task/types.ts`）：`taskSchema`（单发）=
 *      `{name?, agent = 'task', task, …}`、`taskSchemaBatch` = `{context, tasks:[…]}`。
 *      两者都是引擎承认的原生形态，**字段名一致**：`task` = 任务书正文、
 *      `agent` = 子代理类型、`name` = 槽位名。
 *
 * 本 codec 取**单发形态** `{name?, agent?, task}`：一张 IR 卡 = 一次派发（batch 形态
 * 的语义是「一次 fanout 多个子代理」，IR 里没有「同一次 fanout」这个事实，编一个
 * `context` 就是伪造）。`name` 是**名字槽**（引擎自起，真实样本恒带；IR 没有那个
 * 名字 → 取标题的单行化短截，角色名兜底；两者都缺就**整个键省掉** —— schema 里它
 * 是可选键且引擎会自动生成，省掉比编一个假名字诚实）。
 *
 * 结果**不在入参里**：它走紧随的 `toolResult`（与其余工具卡同一配对范式），
 * 全文不截断 —— 见 `./subagentCard` 的 `subagentResultText`（含「派发回执 ≠ 结果」
 * 的标注）。
 *
 * 刻意**不**写子代理的内部过程（IR 的 `progress.transcript`）：用户明确不要，
 * 且那部分本就是截断的。
 */
export function ompSubagentTaskCall(m: SubagentCardMsg): { name: string; args: Record<string, unknown> } {
  const firstLine = (m.title ?? '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  const agentType = m.content?.subagent?.agentType?.trim();
  // 名字槽：标题首行（真实样本里就是「这次派发的短名」）> 角色名 > 省掉该键。
  const slotName = (firstLine || agentType || '').slice(0, 60);
  return {
    name: 'task',
    args: {
      ...(slotName ? { name: slotName } : {}),
      // `agent` 的 schema 默认值是 'task'（引擎自己的缺省子代理）—— 缺省时省掉该键，
      // 不写一个我们并不确知的角色名。
      ...(agentType ? { agent: agentType } : {}),
      task: subagentGoalText(m),
    },
  };
}

// ─────────────────────────────── 编码 ───────────────────────────────

/** omp codec 的上下文：多一个**可注入的 agent 目录**（测试把产物落临时目录用；
 *  生产恒缺省 = `ompSessionStorage().agentDir`）。 */
export interface OmpCodecContext extends NativeCodecContext {
  /** agent 目录覆盖；缺省 = `ompSessionStorage().agentDir`（`PI_CODING_AGENT_DIR` 或 `~/.omp/agent`）。 */
  agentDir?: string;
}

/** 模型标签拆分（实测规则：slug 的**首段**是 provider，其余是模型名，
 *  `openrouter/google/gemini-2.5-flash-lite` → provider `openrouter` +
 *  model `google/gemini-2.5-flash-lite`）。无 `/` 时两处同写该值（这是唯一有
 *  依据的推导：探针合成器就是 `const [provider, ...rest] = model.split('/')`）。 */
function modelParts(model: string): { provider: string; model: string } {
  const s = model.trim();
  if (!s) return { provider: OMP_MODEL_PLACEHOLDER, model: OMP_MODEL_PLACEHOLDER };
  const i = s.indexOf('/');
  if (i <= 0 || i === s.length - 1) return { provider: s, model: s };
  return { provider: s.slice(0, i), model: s.slice(i + 1) };
}

/**
 * IR → omp transcript（JSONL）。
 *
 * **副作用如实说明（本 codec 唯一的越界处，务必知情）**：图片不是「写进 JSONL 就完事」
 * ——omp 的图片块只引用 `blob:sha256:<hex>`，真正的字节必须在 `<agentdir>/blobs/<hex>`
 * 这个**实体**里，否则模型答 "undecodable"（缺 blob 反例实测）。而 `materialize` 只拿到
 * **字符串 artifact**（图片字节无法经由它传递，`NativeCodec.encode` 的契约就是
 * `{artifact, stats}`，本层不为单个引擎扩签名）→ 实体只能在这里落盘。落盘性质被刻意
 * 收窄到「可重入、幂等、内容寻址」：同一 hash 重复写**不覆盖**既有实体，失败抛错
 * （调用方回落文本种子 + 记账），除 `<agentdir>/blobs/` 外不碰任何路径。
 * 除此之外本函数仍是纯的（只读 IR 与附件文件）。
 *
 * 行序：`session` 头（必须首行）→ 每条消息一行，`parentId` 串**追加式链**
 *（首条 `parentId: null`，其后指向上一条的 8-hex id）；时间戳以 `now` 为基准逐行
 * +1ms（行的**顺序**是唯一语义，时间戳只需单调）。
 */
export function encodeOmpTranscript(
  messages: UnifiedMessage[],
  ctx: OmpCodecContext,
): { artifact: string; stats: NativeCodecStats } {
  const now = ctx.now ?? Date.now();
  const stats: NativeCodecStats = {
    turns: 0,
    toolCalls: 0,
    images: 0,
    imagesSkipped: 0,
    skipped: { thinking: 0, turnEnd: 0, system: 0 },
  };
  const { provider, model } = modelParts(ctx.model);
  const lines: string[] = [];
  // 图片实体目录：与 `materializeOmpTranscript` 的 sessions 根**同源**
  //（同一个 `ctx.agentDir ?? ompSessionStorage().agentDir`）—— 两处若分叉，
  // blob 会写到引擎不会去读的位置（图静默不送达）。
  const agentDir = ctx.agentDir ?? ompSessionStorage().agentDir;
  const blobsDir = join(agentDir, 'blobs');

  // ── 第 1 行：session 头（**必须首行**：加载器以首条 entry 判 invalidHeader，
  //    缺表头 → 引擎拒绝 resume 且不改文件）
  lines.push(
    JSON.stringify({
      type: 'session',
      version: TRANSCRIPT_VERSION,
      id: ctx.sessionId,
      timestamp: new Date(now).toISOString(),
      cwd: ctx.cwd,
    }),
  );

  let ts = now;
  let parentId: string | null = null;
  /** 追加一条 message entry（行信封 + 追加式链）；`build(ms)` 拿到本条的时间戳
   *（行信封与消息体**同源同毫秒**，与真实样本一致）。返回本行 8-hex id。 */
  const emitMessage = (build: (ms: number) => unknown): string => {
    const id = ompLineId();
    ts += 1;
    lines.push(JSON.stringify({ type: 'message', id, parentId, timestamp: new Date(ts).toISOString(), message: build(ts) }));
    parentId = id;
    return id;
  };

  const assistantMsg = (ms: number, content: unknown[], stopReason: 'stop' | 'toolUse'): unknown => ({
    role: 'assistant',
    content,
    api: OMP_API_LABEL,
    provider,
    model,
    // usage 恒 0：这些「请求」从未真实发生，0 是**最少声明**的值（不编造 token 数）。
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: ms,
    // 探针实证可加载的时序占位（真实值不可知 —— 这些请求从未发生，不编造更像真的
    // 数字）。真实会话另有 responseId / upstreamProvider / contextSnapshot 等字段，
    // 是**上游路由事实**，我们既不知道也不该伪造 → 不写。
    completedAt: ms + 1,
    duration: 1,
    ttft: 1,
  });

  /** 机器注入的 user 侧注记（计划/权限/提问/错误）：omp 的真实做法是
   *  `<user 消息> + attribution:'agent' + synthetic:true`（源码证据：advisor/
   *  transcript-recorder.ts 与 main.ts 的 `promptCustomMessage` 分支 —— synthetic
   *  标记让统计口径跳过它、attribution 表明不是用户说的）。**不伪装成用户发言**。 */
  const noteLine = (text: string): void => {
    emitMessage((ms) => ({ role: 'user', content: [{ type: 'text', text }], attribution: 'agent', synthetic: true, timestamp: ms }));
  };

  /** 一张图片 → blob 实体 + omp 的图片块（**恒三键**，见文件头事实 7）。
   *  `mimeType` 用**嗅探**所得的真实类型（引擎不嗅探，声明错即静默不送达）。 */
  const imageBlock = (img: NativeImagePayload): unknown => {
    publishContentAddressedFile(join(blobsDir, img.sha256), img.bytes, img.sha256);
    // 不写 `<hex>.<ext>` 硬链接 sidecar：实测（--synth-noside 臂）读取只用规范名，
    // sidecar 仅给 OS 打开器认类型 —— 省掉它 = 少一份我们自己维护的 mime→ext 映射。
    return { type: 'image', data: `blob:sha256:${img.sha256}`, mimeType: img.mediaType };
  };

  /** 用户消息的正文与图片块：图片走 blob 实体（探针六臂实证），**没能内联**的附件
   * （超张数 / 超字节 / 坏字节 / 非图片格式）仍以路径文本随行（信息不丢）+ 如实计数；
   *  选区引用**不另附**（发送时已序列化进 `text`）。 */
  const userContent = (m: Extract<UnifiedMessage, { kind: 'user' }>): { text: string; images: unknown[] } => {
    // 读盘/类型/尺寸与四道闸走 codec/imagePayload 的**单一实现**；这里只负责
    // 把载荷包成 omp 的块形状并落 blob 实体。张数按**未知 provider 预算**截到 5
    //（`ctx.maxImages` 只能更小 —— provider 硬预算不允许被调用方放大，见 OMP_MAX_IMAGES）。
    const { images, plain, skippedImages } = collectNativeImages(m.attachments ?? [], {
      maxImages: Math.min(ctx.maxImages ?? OMP_MAX_IMAGES, OMP_MAX_IMAGES),
      maxImageBytes: ctx.maxImageBytes ?? OMP_MAX_IMAGE_BYTES,
      used: stats.images,
    });
    stats.images += images.length;
    stats.imagesSkipped += skippedImages;
    const extras: string[] = [];
    if (plain.length) extras.push(`附件: ${plain.join(', ')}`);
    return {
      text: extras.length ? `${m.text}\n（${extras.join('；')}）` : m.text,
      images: images.map(imageBlock),
    };
  };

  // 只保留**最后一版**计划快照（中间态被后续快照取代，与文本种子/另两个 codec 同口径）。
  const lastPlanId = [...messages].reverse().find((m) => m.kind === 'plan')?.id;

  /** 子代理卡的计数（进 stats.extra 如实披露，键名与 claude/codex 一致）。 */
  const subagentTally: SubagentTally = { cards: 0, promptMissing: 0, promptTruncated: 0 };

  for (const m of messages) {
    switch (m.kind) {
      case 'user': {
        const { text, images } = userContent(m);
        // 空消息/空文本不产生空行（空行会让 JSONL 解析出空 entry）；但**只有图没有字**
        // 的提问必须照样产出（图本身就是全部内容 —— 与 claudeCodec 同款判定）。
        if (!text.trim() && !images.length) break;
        const content: unknown[] = text.trim() ? [{ type: 'text', text }, ...images] : images;
        emitMessage((ms) => ({ role: 'user', content, attribution: 'user', timestamp: ms }));
        stats.turns++;
        break;
      }
      case 'text': {
        // 助手正文；`streaming` 与历史交接无关（历史里的流式标记早已定格）→ 忽略。
        if (!m.text.trim()) break;
        emitMessage((ms) => assistantMsg(ms, [{ type: 'text', text: m.text }], 'stop'));
        break;
      }
      case 'tool_call': {
        // 子代理卡走 omp 自家 `task` 工具（**目标 + 结果随行**，见 ompSubagentTaskCall）；
        // 其余工具卡照旧走 ompToolCall —— 非子代理卡的行为**完全不变**（回归锚点见单测）。
        const subagent = tallySubagentCard(subagentTally, m);
        const tool = subagent ? ompSubagentTaskCall(m) : ompToolCall(m, ctx.cwd);
        if (!tool) break; // toolKind:'think' → 整条跳过
        // 工具调用 id 形状实测 = `call_<数字>`（真实样本 `call_369129`）。
        // **刻意不沿用 IR 的 toolCallId**：那是源引擎的 id 形状（claude 的 `toolu_…`），
        // 写进 omp 会话只会让格式自相矛盾；这里只要求 toolCall 与 toolResult **成对**
        // （配对键 = 本 id）。
        const callId = `call_${100000 + stats.toolCalls}`;
        emitMessage((ms) => assistantMsg(ms, [{ type: 'toolCall', id: callId, name: tool.name, arguments: tool.args }], 'toolUse'));
        stats.toolCalls++;
        const done = m.status === 'completed' || m.status === 'failed';
        const body = toolResultBody(m);
        const text = subagent
          ? // 子代理卡：共享口径（结果全文 + 未完成标记 + 「派发回执 ≠ 结果」标注），
            // 三个新接入引擎说同一句话。
            subagentResultText(m, { unfinished: UNFINISHED_MARK, empty: '（无输出）' })
          : done
            ? body || '（无输出）'
            : body
              ? `${UNFINISHED_MARK}\n\n${body}` // 未完成但有部分输出：标记 + 已落下的原文
              : UNFINISHED_MARK;
        // 工具结果必须**紧随**其 toolCall 之后（探针实测的配对范式）；`details` 是
        // 工具专属的附加信息袋，我们没有原始值 → 空对象（**不伪造**耗时/超时数字）。
        // toolResult 的图片位置（探针 --synth-toolresult 实证可行）本档**不用**：
        // IR 的 `tool_call` 不带附件路径（ToolCallContent 只有 text/diff/patch…），
        // 源数据里没有图 —— 写不出就是写不出，不编造（见文件头「刻意不做的事」）。
        emitMessage((ms) => ({
          role: 'toolResult',
          toolCallId: callId,
          toolName: tool.name,
          content: [{ type: 'text', text }],
          details: {},
          isError: m.status === 'failed',
          timestamp: ms,
        }));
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
        stats.skipped.thinking++; // 不写思考链（与另两个 codec 同取舍）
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

  // 逐行 JSON.stringify（正文里的换行/引号天然被转义，**绝不**在行内插裸换行）；
  // 末行带换行 —— 真实会话文件是 newline 结尾的。
  stats.extra = {
    // 如实披露落盘布局分支（slug 规则有三分支，排障时先看这个）。调用方显式给了
    // agentDir（测试/自定义存储）时按覆盖档报 —— 不能只报进程环境的布局：那会
    // 把「实际写到了哪」说成另一回事。
    layout: ctx.agentDir ? 'agentDirOverride' : ompSessionStorage().layout,
    titleLine: 'omitted',
    // 图片张数预算如实披露（依据：未知 provider = 5，见 OMP_MAX_IMAGES）—— 排障时
    // 「为什么只带了 5 张」一眼可答，不必回读源码。
    imageBudget: OMP_MAX_IMAGES,
    // 子代理卡的如实披露（键名与 claude/codex 一致；只在真有子代理卡时才建键，
    // 不给每个会话挂一组恒 0 的噪声）。目标/结果的标注已就地写在产物里，计数只为
    // 让调用方在分割线/日志里如实说话（绝不静默）。
    ...(subagentTally.cards
      ? {
          subagentCards: subagentTally.cards,
          subagentPromptMissing: subagentTally.promptMissing,
          subagentPromptTruncated: subagentTally.promptTruncated,
        }
      : {}),
  };
  return { artifact: lines.length > 1 ? `${lines.join('\n')}\n` : '', stats };
}

// ─────────────────────────────── 写盘 ───────────────────────────────

/**
 * 把合成好的 transcript 写到
 * `<agentDir>/sessions/<slug(cwd)>/<stamp>_<id>.jsonl`，返回文件路径。
 *
 * `agentDir` 由调用方给（缺省 = `ompSessionStorage().agentDir`）：**测试必须能把它指到临时目录**
 * —— 绝不往用户真实 `~/.omp/agent/sessions` 里写测试产物。
 *
 * 原子性：先写 `<target>.tmp-<pid>` 再 rename（同目录原子替换）—— 引擎 resume 时读
 * 这份文件，半个文件就是「历史丢了半截」。失败清掉临时文件再抛（调用方回落）。
 *
 * **图片实体不在这里写**：它由 `encodeOmpTranscript` 落到 `<agentDir>/blobs/`（理由
 * 见那里的「副作用如实说明」—— 本函数的入参只有字符串 artifact，图片字节传不进来）。
 */
export function materializeOmpTranscript(artifact: string, ctx: OmpCodecContext): string {
  // 空产物**不落盘**：0 字节的 .jsonl 缺表头，引擎判 invalidHeader → resume 静默
  // 降级成新会话（用户看到历史凭空丢）。空产物是「没有可交接的内容」，不是「写个
  // 空文件」—— 抛错由调用方记账（compatAudit）+ 回落文本种子。
  // （与 claudeCodec / codexCodec 的 materialize* 同一取舍。）
  if (!artifact) throw new Error('empty omp transcript artifact (no encodable history)');
  // id 直接进文件名：只允许 UUID 形状（含路径分隔符的 id 会写到别处去）。
  if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(ctx.sessionId)) {
    throw new Error(`invalid omp session id: ${ctx.sessionId}`);
  }
  const ms = ctx.now ?? Date.now();
  const sessionsRoot = join(ctx.agentDir ?? ompSessionStorage().agentDir, 'sessions');
  const dir = join(sessionsRoot, ompSessionSlug(ctx.cwd, homedir(), tmpdir()));
  const target = join(dir, ompSessionFileName(ctx.sessionId, ms));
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
 * `NativeCodec` 的 oh-my-pi（omp）实现。
 *
 * 能力边界（`capability.note` 同步声明）：文件级产物；真 toolCall/toolResult 块
 * 配对（**结构保真度部分证实**：块确实进了上下文（探针暗号回忆 PASS），但引擎是否
 * 把它重建成 provider 侧真 tool_calls **未证**）；**图片内联**（blob 实体，探针
 * 六臂 PASS；张数按未知 provider 预算截到 5，超出的如实计 imagesSkipped）；图片
 * 退化为路径文本的那部分仍照实披露；title/model_change/thinking_level_change 不写。
 */
export const ompNativeCodec: NativeCodec = {
  engine: 'omp',
  capability: {
    images: true,
    toolTurns: true,
    note: `文件级（<agentdir>/sessions/<slug>/<ISO>_<id>.jsonl）；真 toolCall/toolResult 块配对（进上下文已证实，重建为 provider tool_calls 未证）；**子代理目标+结果全文随行、内部过程不带**（子代理卡写自家 task 工具调用 + 配对 toolResult；单发形态，真实 store 只采样到 batch 形态，字段名按 18.1.18 的 taskSchema 核对。**边界**：omp 上游对异步任务的注入只给 ~5KB 的 preview 头部（FULL_OUTPUT_THRESHOLD = 5000），故 omp **作源**时结果本就可能只有预览 —— 那不是本档截的，本档只保证「到手的字节一个不丢」）；图片内联（blob:sha256:<hex> 块 + <agentdir>/blobs 实体，探针实证；单请求张数按未知 provider 预算截到 ${OMP_MAX_IMAGES}，超出的退化为路径文本并计数）；title/model_change/thinking_level_change 与 thinking/turn_end/system 不写`,
  },
  // 可用性闸门：只放行「我们确知引擎读哪里」的布局（见 ompHome 的 verified）。
  // 未实证布局（XDG 展平 / 非法 profile）→ false → 调用方回落文本种子并记账，
  // **不往可能读不到的位置写**。
  available: () => ompSessionStorage().verified,
  // 会话 id 由本 codec 仲裁（UUIDv7，前 48bit 与文件名时间戳同源）。omp 没有像
  // codex 那样的线程索引（history.db 只存 prompt 历史与标题），故**无需查重**：
  // v7 的毫秒前缀 + 随机尾撞上已有 id 的概率约等于 0，且撞了也只是多一个文件。
  newSessionId: (ctx) => uuidv7At(ctx.now ?? Date.now()),
  encode: (messages: UnifiedMessage[], ctx: NativeCodecContext) => encodeOmpTranscript(messages, ctx),
  materialize: (artifact: string, ctx: NativeCodecContext) => materializeOmpTranscript(artifact, ctx),
};
