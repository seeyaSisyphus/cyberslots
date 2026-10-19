/**
 * skillProposal — 技能提案（Claude Code `ProposeSkills`）的**共享数据面**。
 *
 * 职责（主进程适配层 / 主进程保存链路 / 双端审核 UI 共用，禁止各写一份）：
 *  · 线网上游入参的归一化与校验（`normalizeProposal` / `validateProposal`）；
 *  · SKILL.md 的 frontmatter 拆分与**规范化重建**（`splitSkillFrontmatter` / `rebuildSkillMd`）；
 *  · 提案稳定键（`proposalKey`，FNV-1a）。
 *
 * 协议事实（Claude Code 2.1.296，`sdk-tools.d.ts` 的 `ProposeSkillsInput`）：
 *  `{ proposals: Array<{ name, kind: 'new'|'improvement', target?, description, evidence?, skillMd }> }`，
 *  一次 1–3 条；`skillMd` 是「完整 SKILL.md 原文」，保存时只有 frontmatter 之下的正文
 *  + 本结构的 name/description 被采用（**其它 frontmatter 键不保留**）——`rebuildSkillMd`
 *  即按这一语义产出 canonical SKILL.md。
 *
 * 依赖边界：shared 纯逻辑，**禁止 import node:\* / 第三方库**（守门脚本 R2）。
 * 因此 frontmatter 解析走无依赖 regex（兼容 CRLF / UTF-8 BOM），哈希走纯 JS FNV-1a。
 */

/** 提案类型：新建技能 / 改进既有技能。 */
export type SkillProposalKind = 'new' | 'improvement';

/** 单条技能提案（字段名与引擎 SDK 对齐；`skillMd` 为完整原文，不截断 —— 契约 225）。 */
export interface SkillProposalItem {
  /** `new`：kebab-case slug（≤64 字符，不含 claude / anthropic）；
   *  `improvement`：**仅展示名**（上游 schema 只要求非空，保存身份由 target 决定）。 */
  name: string;
  kind: SkillProposalKind;
  /** improvement 的既有技能名（保存/替换的唯一身份；name 不参与匹配）。 */
  target?: string;
  /** 一句话用途说明（≤1024 字符；保存后成为 skill 的 description）。 */
  description: string;
  /** 观察到该做法的 memory 文件路径（仅展示，不参与保存）。 */
  evidence?: string[];
  /** 完整 SKILL.md（frontmatter + 正文），全文保留。 */
  skillMd: string;
}

/** `ToolCallContent.skillProposals` 的结构化视图（按引擎上报顺序）。 */
export interface SkillProposalsView {
  items: SkillProposalItem[];
}

/** 一次工具调用最多 3 条（SDK `maxItems: 3`；多余条目丢弃并如实截断）。 */
export const MAX_SKILL_PROPOSALS = 3;
/** 新技能名长度上限（SDK：at most 64 characters for a new skill）。 */
export const MAX_SKILL_NAME_LENGTH = 64;
/** 用途说明长度上限（SDK：never more than 1024）。 */
export const MAX_SKILL_DESCRIPTION_LENGTH = 1024;

/** kebab-case slug（小写字母/数字，连字符分隔）。 */
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** 保留厂商词（SDK 明确禁止出现在技能名里）。 */
const RESERVED_NAME_RE = /claude|anthropic/i;

/** 技能名是否可保存（新技能与 improvement target 共用同一判据）。 */
export function isValidSkillName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= MAX_SKILL_NAME_LENGTH &&
    SKILL_NAME_RE.test(name) &&
    !RESERVED_NAME_RE.test(name)
  );
}

/** frontmatter 拆分结果：`frontmatter` = 两个 `---` 之间的原文；`body` = 之后的正文。 */
export interface SkillFrontmatterSplit {
  frontmatter?: string;
  body: string;
}

/**
 * 拆分 SKILL.md 的 YAML frontmatter。
 *
 * 兼容：UTF-8 BOM、CRLF、`---` 后带尾随空白、文件只有 frontmatter（无正文）。
 * 无 frontmatter 时 `frontmatter` 缺省，`body` 为原文。
 */
export function splitSkillFrontmatter(skillMd: string): SkillFrontmatterSplit {
  const raw = typeof skillMd === 'string' ? skillMd : '';
  // UTF-8 BOM（U+FEFF）先剥掉：Windows 侧写出的文件常见，JSON/YAML 解析会直接报错。
  const src = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const open = /^---[ \t]*\r?\n/.exec(src);
  if (!open) return { body: src };
  const rest = src.slice(open[0].length);
  const close = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!close) return { body: src };
  const frontmatter = rest.slice(0, close.index).replace(/\r?\n$/, '');
  // 只有两线之间**至少出现一个 YAML 键行**时才视为 frontmatter。否则开头的 `---`
  // 与后面的 `---` 是正文里的水平分隔线：若按 frontmatter 消费，`rebuildSkillMd`
  // 会把两线之间的段落静默丢弃（无告警、不可恢复）。
  if (!/^[ \t]*[A-Za-z0-9_.-]+[ \t]*:/m.test(frontmatter)) return { body: src };
  return { frontmatter, body: rest.slice(close.index + close[0].length) };
}

/** YAML 双引号标量（JSON 字符串是合法的 YAML 双引号标量，换行/引号/反斜杠全部安全）。 */
function yamlQuoted(value: string): string {
  return JSON.stringify(value);
}

/**
 * 按引擎保存语义产出 **canonical SKILL.md**：只保留 `name` / `description` 两个
 * frontmatter 键，正文取原 `skillMd` 中 frontmatter 之下的全部内容（不截断、不改写）。
 *
 * 幂等：对 canonical 产物再次调用结果相同（正文首尾空行归一）。
 */
export function rebuildSkillMd(name: string, description: string, skillMd: string): string {
  const { body } = splitSkillFrontmatter(skillMd);
  // frontmatter 与正文之间的分隔空行不作为正文内容（重复保存不会越积越多）。
  const trimmed = body.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/\s+$/, '');
  const head = `---\nname: ${name}\ndescription: ${yamlQuoted(description)}\n---\n`;
  return trimmed ? `${head}\n${trimmed}\n` : `${head}\n`;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function trimmedString(v: unknown): string | undefined {
  return typeof v === 'string' ? v.trim() || undefined : undefined;
}

/**
 * 上游入参 → 归一化提案（字段别名 / 缺省 kind / 空白清理）。
 *
 * 只做**形态归一**，合法性仍由 `validateProposal` 决定；无法归一 → `undefined`。
 */
export function normalizeProposal(raw: unknown): SkillProposalItem | undefined {
  const r = asRecord(raw);
  if (!r) return undefined;
  const name = trimmedString(r.name);
  const description = trimmedString(r.description)?.replace(/\s+/g, ' ');
  const target = trimmedString(r.target);
  const kindRaw = typeof r.kind === 'string' ? r.kind.trim().toLowerCase() : undefined;
  // 老/异形 wire：缺 kind 时按「有 target = 改进，否则新建」推断（保存前仍会严格校验）。
  const kind: SkillProposalKind | undefined =
    kindRaw === 'new' || kindRaw === 'improvement' ? kindRaw : target ? 'improvement' : r.kind === undefined ? 'new' : undefined;
  const skillMdRaw = r.skillMd ?? r.skill_md;
  const skillMd = typeof skillMdRaw === 'string' ? skillMdRaw : undefined;
  const evidence = normalizeEvidence(r.evidence);
  return validateProposal({
    name,
    kind,
    ...(target ? { target } : {}),
    description,
    ...(evidence ? { evidence } : {}),
    skillMd,
  });
}

function normalizeEvidence(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    const s = trimmedString(v);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out.length ? out : undefined;
}

/**
 * 严格校验一条提案（适配层归一化与主进程保存前复核共用）。
 *
 * 规则（与 SDK 约束同源）：
 *  · new：name 为 kebab-case、≤64、不含 claude / anthropic；
 *  · improvement：target 必须是合法技能名（保存身份）；name 仅展示，上游只要求非空，
 *    因此不做 kebab/长度/保留词限制（否则 schema-valid 的提案会被静默丢弃）；
 *  · kind：`new` | `improvement`；new 不得携带 target；
 *  · description：非空、≤1024；
 *  · skillMd：非空字符串，**全文保留**（不做任何截断/改写）。
 *
 * 返回**新对象**（只含已知字段），调用方拿到的数据可直接信任其形态。
 */
export function validateProposal(raw: unknown): SkillProposalItem | undefined {
  const r = asRecord(raw);
  if (!r) return undefined;
  const name = typeof r.name === 'string' ? r.name.trim() : '';
  if (!name) return undefined;
  const kind = r.kind;
  if (kind !== 'new' && kind !== 'improvement') return undefined;
  const description = typeof r.description === 'string' ? r.description.trim() : '';
  if (!description || description.length > MAX_SKILL_DESCRIPTION_LENGTH) return undefined;
  const skillMd = typeof r.skillMd === 'string' ? r.skillMd : '';
  if (!skillMd.trim()) return undefined;
  const evidence = normalizeEvidence(r.evidence);
  if (kind === 'improvement') {
    // target 是写入身份：必须可以安全映射为托管目录名。
    const target = typeof r.target === 'string' ? r.target.trim() : '';
    if (!isValidSkillName(target)) return undefined;
    return { name, kind, target, description, ...(evidence ? { evidence } : {}), skillMd };
  }
  if (!isValidSkillName(name)) return undefined;
  // new：携带 target 的输入形态矛盾，直接拒绝（不静默改写语义）。
  if (r.target !== undefined && r.target !== null && String(r.target).trim() !== '') return undefined;
  return { name, kind, description, ...(evidence ? { evidence } : {}), skillMd };
}

/**
 * 工具入参 → 结构化视图（`{proposals: [...]}` 或裸数组皆认）。
 *
 * 逐条归一化并丢弃非法条目；全空 → `undefined`（调用方据此不建 `skillProposals` 键）。
 * 超过 3 条时**只取前 3 条**（SDK maxItems），不做任何正文截断。
 */
export function normalizeSkillProposals(input: unknown): SkillProposalsView | undefined {
  const rawList = Array.isArray(input) ? input : Array.isArray(asRecord(input)?.proposals) ? (asRecord(input)!.proposals as unknown[]) : [];
  const items: SkillProposalItem[] = [];
  const seen = new Set<string>();
  for (const raw of rawList.slice(0, MAX_SKILL_PROPOSALS)) {
    const item = normalizeProposal(raw);
    if (!item) continue;
    const key = proposalKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  return items.length ? { items } : undefined;
}

/** 32-bit FNV-1a（纯 JS，跨 Node / 浏览器 / 测试环境确定）。 */
function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * 提案稳定键：同一 `kind + target + name + description + skillMd` → 同一键。
 *
 * 用途：归一化时去重、UI/保存链路标识（**不是**安全哈希，也**不做**内容寻址）。
 */
export function proposalKey(
  proposal: Pick<SkillProposalItem, 'kind' | 'name' | 'description' | 'skillMd'> & { target?: string },
): string {
  return fnv1a32Hex(
    [proposal.kind, proposal.target ?? '', proposal.name, proposal.description, proposal.skillMd].join('\u0000'),
  );
}

/** tool_result 正文的错误前缀判据（桌面 IPC 与远程 RPC 的保存准入**单一真源**）。
 *
 * 引擎可能以 `completed` 收卡但正文仍是错误（旧版 / 异常 CLI）；这种提案不能写盘。
 * 收口在 shared（纯函数、无 node/三方依赖），两端共同 import —— 契约 202。 */
const TOOL_ERROR_TEXT_RE = /^(?:error|failed|failure|tool execution failed|permission denied)\b/i;

export function isErrorToolResultText(text: string | undefined): boolean {
  return typeof text === 'string' && TOOL_ERROR_TEXT_RE.test(text.trim());
}
