/**
 * approvalTitle — omp RPC 审批帧（`extension_ui_request{method:"select"}`）的 `title` 解析。
 *
 * 协议事实（32 报告 §A3 / 12 号探针真机实测；18.14 真机复录补充选项族）：
 *   · 审批 select **恒 5 键** `{type,id,method,title,options}`；**无**
 *     `body`/`message`/`toolCallId` —— 正文全部内嵌在 `title` 多行字符串里，
 *     所以「解析 title」是审批卡保真的唯一通道。
 *   · `options` 历史上恒为 `["Approve","Deny"]`；omp 18.14 起可为**审批选项族**
 *     （如 `["Approve","Approve bash for this session","Deny"]`，工具名会进入变体）
 *     —— 判定见 `isToolApprovalOptions`，session 变体必须原样呈现/回传，不得吞成两项。
 *   · title 首行恒为 `Allow tool: <toolName>`（omp `formatApprovalPrompt`，
 *     `tools/approval.ts:366`）；其后按工具追加：
 *       - `Origin: MCP server tool`（**仅** `mcp__` 前缀的宿主/MCP 工具，approval.ts:369）；
 *       - `Reason: …`（bash 关键模式 / 策略命中时）；
 *       - 各工具的 `formatApprovalDetails`：bash `Command: <cmd>`（bash.ts:585）、
 *         write `Path: …` + `Content:\n<content>`（write.ts:473）、
 *         edit 多行 `File: …` / `Move: <src> → <dst>`（edit/index.ts:392）。
 *   · 正文经 `truncateForPrompt` 截断（>2000 字符追加 `[…Nch elided…]`，approval.ts:357）
 *     —— 截断**必须如实透出**（别让用户以为审批卡里是完整命令）。
 *
 * 与 Paseo（`rpc-ui-permission-mapper.ts`）的**刻意差异**（逐条写明，见同目录测试）：
 *   ① edit 取**全部** `File:` / `Move:` 行（Paseo 只取首个 `File:`）—— omp edit 可多文件；
 *   ② edit 的 `Move:` 行也解析（Paseo 纯 move 时解析为 null → 漏卡）；真机
 *      `formatApprovalDetails` 在 paths 为空时给 `File: (unknown)`，故两者都收；
 *   ③ 未知工具名**不 passthrough**（Paseo 返回 null 会被上层当普通 select）——仍出审批卡，
 *      只是正文原样透传（红线 1：宁可显示得糙，不可把审批吞成无声）。
 *   ④ 本文件是**纯函数**（无日志/无 IO），判定行全部可单测。
 */

/** 审批 select 的合法 approve/deny 取值（引擎侧的 option 文本本身）。 */
export const TOOL_APPROVAL_APPROVE = 'Approve';
export const TOOL_APPROVAL_DENY = 'Deny';
/** 18.14 前的基线形态（恰好两项）；保留常量供旧语义/快照引用。 */
export const TOOL_APPROVAL_OPTIONS: readonly string[] = [TOOL_APPROVAL_APPROVE, TOOL_APPROVAL_DENY];

/** session 级变体的固定前缀（omp 18.14：`Approve Shell for this session`）。 */
const TOOL_APPROVAL_VARIANT_PREFIX = `${TOOL_APPROVAL_APPROVE} `;

/** title 首行前缀（approval.ts:367 的 `Allow tool: ${tool.name}`，区分大小写）。 */
const TOOL_TITLE_PREFIX = 'Allow tool: ';

/** `truncateForPrompt` 的截断标记（approval.ts:360）。 */
const TRUNCATION_RE = /\[…\d+ch elided…\]/;

export interface ToolApprovalDescriptor {
  /** 引擎侧工具名（已知三类 = bash/edit/write；其余原样保留，如 `mcp__…` 宿主工具）。 */
  toolName: string;
  /** true = 三类已知工具，正文已结构化解析（args 可用）；false = 原文透传。 */
  known: boolean;
  /** 结构化入参（bash `{command}`；write `{path,content}`；edit `{path,paths,moveTo?}`）。 */
  args: Record<string, unknown>;
  /** 人类可读正文（供审批卡 body）；缺省 = 引擎未给正文。 */
  body?: string;
  /** title 被引擎截断（展示侧必须如实透出「已截断」）。 */
  truncated: boolean;
}

/** `options` 是否恰为 `["Approve","Deny"]`（18.14 前的基线形态；保留旧语义导出）。 */
export function hasExactApprovalOptions(options: unknown): options is string[] {
  return (
    Array.isArray(options) &&
    options.length === TOOL_APPROVAL_OPTIONS.length &&
    options.every((option, index) => option === TOOL_APPROVAL_OPTIONS[index])
  );
}

/**
 * 审批选项族判定（omp 18.14 起审批 select 可带 session 变体）：
 *   · 数组且每项都是**非空字符串**；
 *   · 同时含确切 `Approve` 与 `Deny`；
 *   · 其余项只能是 `Approve ` 开头的非空变体（如 `Approve Shell for this session`）。
 *
 * 提问 select 的 `Other (type your own)` 不以 `Approve ` 开头 → 不算审批；
 * 缺项/空项/非字符串一律 fail-closed（走提问路由或显式取消，绝不臆测成审批）。
 */
export function isToolApprovalOptions(options: unknown): options is string[] {
  if (!Array.isArray(options)) return false;
  let hasApprove = false;
  let hasDeny = false;
  for (const option of options) {
    if (typeof option !== 'string' || option.trim().length === 0) return false;
    if (option === TOOL_APPROVAL_APPROVE) {
      hasApprove = true;
      continue;
    }
    if (option === TOOL_APPROVAL_DENY) {
      hasDeny = true;
      continue;
    }
    const variant = option.startsWith(TOOL_APPROVAL_VARIANT_PREFIX)
      ? option.slice(TOOL_APPROVAL_VARIANT_PREFIX.length)
      : undefined;
    if (variant === undefined || variant.trim().length === 0) return false;
  }
  return hasApprove && hasDeny;
}

/** 首行是否 `Allow tool: <name>`（不含选项判定；调用方按需组合）。 */
export function isToolApprovalTitle(title: string | undefined): boolean {
  if (!title) return false;
  return splitTitle(title).firstLine.startsWith(TOOL_TITLE_PREFIX);
}

/**
 * 解析审批 title。**只要首行是 `Allow tool: `** 就返回描述符（未知工具也返回，见文件头 ③）；
 * 否则返回 undefined（调用方按普通 select/提问处理）。
 */
export function parseToolApprovalTitle(title: string | undefined): ToolApprovalDescriptor | undefined {
  if (!title) return undefined;
  const { firstLine, body } = splitTitle(title);
  if (!firstLine.startsWith(TOOL_TITLE_PREFIX)) return undefined;
  const toolName = firstLine.slice(TOOL_TITLE_PREFIX.length).trim();
  if (!toolName) return undefined;
  const truncated = TRUNCATION_RE.test(title);
  const text = body.trim();
  // 正文一律**原样**透传（含 `Origin:` / `Reason:` 前置行）—— 解析只为补结构化 args，
  // 不改写用户看到的内容（红线 1：宁可正文糙，不可吞信息）。
  const base = { toolName, ...(text ? { body: text } : {}), truncated };

  switch (toolName) {
    case 'bash':
      return { ...base, ...parseBashApproval(body) };
    case 'edit':
      return { ...base, ...parseEditApproval(body) };
    case 'write':
      return { ...base, ...parseWriteApproval(body) };
    default:
      return { ...base, known: false, args: {} };
  }
}

/** `Allow tool: bash\nCommand: <cmd>` —— `Command:` 起到字符串末尾（含多行命令）。 */
function parseBashApproval(body: string): { known: boolean; args: Record<string, unknown> } {
  const match = /(?:^|\r?\n)[\t ]*Command:[\t ]?([\s\S]*)$/.exec(body);
  const command = match?.[1];
  // 无 `Command:` 行 = 协议漂移：已知工具降级为未知（正文仍原样透传），不伪造命令。
  return command === undefined ? { known: false, args: {} } : { known: true, args: { command } };
}

/**
 * `Allow tool: edit` 的正文——**全部** `File:` 与 `Move:` 行。
 * `File: (unknown)`（引擎在无已知路径时的占位，edit/index.ts:401）视为无路径。
 */
function parseEditApproval(body: string): { known: boolean; args: Record<string, unknown> } {
  const paths: string[] = [];
  const moves: Array<{ from: string; to: string }> = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    const file = prefixValue(trimmed, 'File:')?.trim() ?? null;
    if (file !== null) {
      if (file && file !== '(unknown)' && !paths.includes(file)) paths.push(file);
      continue;
    }
    const move = prefixValue(trimmed, 'Move:')?.trim() ?? null;
    if (move !== null) {
      const [from, to] = move.split('→').map((part) => part.trim());
      if (from && to) moves.push({ from, to });
    }
  }
  const args: Record<string, unknown> = {};
  if (paths.length > 0) args.path = paths[0];
  if (paths.length > 1) args.paths = paths;
  if (moves.length > 0) {
    args.moveFrom = moves[0]!.from;
    args.moveTo = moves[0]!.to;
  }
  return { known: paths.length > 0 || moves.length > 0, args };
}

/** `Allow tool: write` 的正文 —— `Path: <p>` 行 + `Content:` 行起的**全部**后续文本。 */
function parseWriteApproval(body: string): { known: boolean; args: Record<string, unknown> } {
  const lines = body.split(/\r?\n/);
  const pathIndex = lines.findIndex((line) => line.trim().startsWith('Path:'));
  const filePath = pathIndex >= 0 ? prefixValue(lines[pathIndex]!.trim(), 'Path:')?.trim() : undefined;
  if (!filePath) return { known: false, args: {} };
  const contentIndex = lines.findIndex((line, index) => index > pathIndex && line.trim() === 'Content:');
  const content = contentIndex >= 0 ? lines.slice(contentIndex + 1).join('\n') : undefined;
  return {
    known: true,
    args: content === undefined ? { path: filePath } : { path: filePath, content },
  };
}

function splitTitle(title: string): { firstLine: string; body: string } {
  const breakIndex = title.search(/\r?\n/);
  if (breakIndex < 0) return { firstLine: title.trim(), body: '' };
  return {
    firstLine: title.slice(0, breakIndex).trim(),
    body: title.slice(breakIndex).replace(/^\r?\n/, ''),
  };
}

function prefixValue(line: string, prefix: string): string | null {
  return line.startsWith(prefix) ? line.slice(prefix.length) : null;
}
