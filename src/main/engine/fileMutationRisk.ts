import type { EngineEvent } from '@shared/types';

/** tool.upsert 事件的窄类型 — 只读取判断「工具是否可能改动工作区文件」所需字段。 */
export type ToolUpsertEvent = Extract<EngineEvent, { type: 'tool.upsert' }>;

/** 一次编辑工具的内容回执（E2「预测-实际」校验的唯一内容证据）。
 *
 *  只由 `content.diff.path` 绑定：`event.locations` 里的其它路径可能只是工具
 *  读取/提及的文件，不能拿来当写盘证据。`full` = Write/Create（newText 即完整
 *  文件内容）；`replace` = Edit（oldText 在文件里必须恰好出现一次）。 */
export interface EditReceipt {
  /** 引擎上报的 diff 路径原文（绑定前由调用方规范化后比较）。 */
  path: string;
  /** 产出该回执的工具调用 id（必须与 noteEdit 的 toolCallId 一致）。 */
  toolCallId: string;
  kind: 'full' | 'replace';
  oldText?: string;
  newText: string;
}

/** 明确是「整文件写入」的工具名（小写比较）。 */
const WRITE_TOOL_NAMES = new Set([
  'write',
  'write_file',
  'writefile',
  'create_file',
  'createfile',
  'create',
  'new_file',
  'newfile',
]);

/** 只有 toolKind 与 toolName 都缺失时才允许用标题兜底判 Write/Create。 */
const WRITE_TITLE_RE = /^(?:writing|creating|写入|创建)/i;

/**
 * 从 tool.upsert 构造内容回执（null = 该工具没有可重放的内容证据）。
 *
 * 判定顺序（宁可 no-receipt，不可把 Edit 当 Write）：
 *  1. toolName 命中 Write/Create 家族 → full；
 *  2. toolName 是已识别的 Edit/MultiEdit → 永不被 toolKind/title 改判
 *     （MultiEdit 聚合多段编辑，无法链式重放 → no-receipt）；
 *  3. toolKind === 'write' → full；
 *  4. toolKind 与 toolName 都缺失时，title 以 writing/creating/写入/创建 开头 → full；
 *  5. 否则只有 oldText（非空）+ newText 同时存在才算 replace。
 */
export function editReceiptFor(event: ToolUpsertEvent): EditReceipt | undefined {
  const toolCallId = (event.toolCallId ?? '').trim();
  if (!toolCallId) return undefined;
  const diff = event.content?.diff;
  if (!diff || typeof diff.path !== 'string' || !diff.path) return undefined;
  if (typeof diff.newText !== 'string') return undefined;
  const name = (event.toolName ?? '').trim().toLowerCase();
  const kind = (event.toolKind ?? '').trim().toLowerCase();
  // MultiEdit 的 diff 是多段编辑的聚合（或仅最终片段），无法按事件顺序重放。
  if (name === 'multiedit' || name === 'multi_edit') return undefined;
  // 已识别 Edit：只有 old+new 才能构成 replace；缺 old 时不得靠 kind/title 升级成 Write。
  const namedEdit = name === 'edit';
  let full = WRITE_TOOL_NAMES.has(name);
  if (!full && !namedEdit && kind === 'write') full = true;
  if (!full && !name && !kind && WRITE_TITLE_RE.test(event.title ?? '')) full = true;
  if (full) return { path: diff.path, toolCallId, kind: 'full', newText: diff.newText };
  const oldText = typeof diff.oldText === 'string' ? diff.oldText : '';
  if (oldText.length === 0) return undefined;
  return { path: diff.path, toolCallId, kind: 'replace', oldText, newText: diff.newText };
}

/** 统一定义的「会写文件/可能间接写文件」的 toolKind。 */
const MUTATING_KINDS = new Set(['edit', 'write', 'delete', 'move', 'execute', 'shell', 'bash', 'command', 'task']);

/** 与 SessionManager 的 editish 判定同口径：适配器可能不给 toolKind，只给标题。 */
const EDITISH_TITLE_RE = /^(?:writing|editing|creating|deleting|moving|修改|创建|删除|写入)/i;

/** shell/脚本类工具名（bash、shell、python、node、terminal 等）。 */
const SHELLISH_NAME_RE =
  /(?:^|[_\s\-/:.])(?:bash|shell|sh|cmd|command|terminal|powershell|pwsh|exec|execute|python|node)(?:$|[_\s\-/:.])/i;

/** 直接写文件的工具名（write_file、edit_file、apply_patch 等）。 */
const FILE_MUTATOR_NAME_RE =
  /(?:^|[_\s\-/:.])(?:edit_file|write_file|write|create_file|delete_file|move_file|remove_file|apply_patch|patch)(?:$|[_\s\-/:.])/i;

/**
 * 判断一个工具调用是否「有能力」改动工作区文件。
 *
 * 用途：ChangeTracker 在回合结束时会把「没有 fileChange 事件、也未被其他
 * 会话认领」的树间 diff 归因给本会话（用于捕获 shell 写文件）。但纯读回合
 * （浏览器导航、搜索、任务清单等）磁盘上若有并发改动，也会被误挂到本对话。
 * 只有本回合出现过这里判定为 true 的工具时，才允许这种无事件兜底归因。
 *
 * 注意：宁可在这里对「可能写」的工具放行（假阳性只影响归因），也不能漏掉
 * shell / 子代理等没有文件路径直报的工具（漏判会丢真实变更）。
 */
export function mayMutateWorkspaceFiles(event: Pick<ToolUpsertEvent, 'toolKind' | 'toolName' | 'title'>): boolean {
  const kind = (event.toolKind ?? '').toLowerCase();
  if (MUTATING_KINDS.has(kind)) return true;
  const name = (event.toolName ?? '').toLowerCase();
  if (SHELLISH_NAME_RE.test(name) || FILE_MUTATOR_NAME_RE.test(name)) return true;
  return EDITISH_TITLE_RE.test(event.title ?? '');
}

/**
 * 是否允许为一次工具调用打开「无事件归因」窗口（SessionManager → noteFileCapable）。
 *
 * 与 mayMutateWorkspaceFiles 的分工：后者回答「这个工具有没有写文件能力」，
 * 前者回答「**要不要按工具执行窗口去兜底归因**」。编辑类工具自带路径直报
 * （noteEdit = E2 铁证），子代理任务由自己的会话台账归因，两者都不需要窗口；
 * 只有 shell/execute（以及未知 toolKind，可能经工具名/标题识别为 shell）才需
 * 要按时间窗兜底。避免编辑/子代理工具把窗口内别人的并发写入误挂到本会话。
 */
export function mayOpenAttributionWindow(
  event: Pick<ToolUpsertEvent, 'toolKind' | 'toolName' | 'title'>,
): boolean {
  const kind = (event.toolKind ?? '').toLowerCase();
  if (kind === 'task' || kind === 'edit' || kind === 'write' || kind === 'delete' || kind === 'move') return false;
  return mayMutateWorkspaceFiles(event);
}

/**
 * 一次工具调用应传给 ChangeTracker.noteFileCapable 的窗口类型（null = 不开窗口）。
 *
 * 单一真源：`mayOpenAttributionWindow` 与「kind 映射」必须同源判定。旧实现
 * 在调用侧把「未知 toolKind、靠 toolName/标题识别出的写类 MCP」映射成
 * `other`，而 `other` 分支只记 toolStatus、不开窗口 —— 于是这些工具（如
 * `mcp__shell__bash`、`apply_patch`）的写入既进不了清单也进不了审计轨
 * （归因丢失回归）。窗口语义本质上只有一种：无路径证据、按时间窗兜底，
 * 与 shell 完全一致，因此这里一律归到 `shell`。
 */
export function attributionWindowKind(
  event: Pick<ToolUpsertEvent, 'toolKind' | 'toolName' | 'title'>,
): 'shell' | null {
  return mayOpenAttributionWindow(event) ? 'shell' : null;
}

// ---------------------------------------------------------------------------
// shell 命令的「是否可能写盘」与「具名路径」解析
//
// 窗口归因只看 shell/execute 命令，而大多数 shell 调用是纯读查询（ls/cat/git
// status）。若仍然为它们开窗口，回合内并发的外部写入会被误挂到本对话。下面
// 按「明确只读白名单 → 否则保守视为可能写」判定；路径解析只取真正被命令点名
// 的文件（重定向目标、tee/文件命令参数、格式化器尾随路径），**绝不臆造**。
// ---------------------------------------------------------------------------

/** 明确只读、无写信号时返回 false 的基础命令。 */
const READ_ONLY_BASE_COMMANDS = new Set([
  'ls', 'dir', 'cat', 'type', 'head', 'tail', 'grep', 'rg', 'find', 'pwd',
  'which', 'where', 'whoami', 'echo', 'printf', 'wc', 'sort', 'uniq', 'diff',
  'stat', 'file', 'du', 'df',
]);

/** 只要出现即视为可能写盘的基础命令（未知命令同样保守视为可能写）。 */
const WRITE_BASE_COMMANDS = new Set([
  'rm', 'mv', 'cp', 'install', 'ln', 'touch', 'mkdir', 'truncate', 'dd',
  'chmod', 'chown', 'tee', 'npm', 'pnpm', 'yarn', 'bun', 'npx', 'cargo',
  'make', 'python', 'python3', 'node', 'deno', 'prettier', 'eslint', 'biome',
  'rustfmt', 'gofmt', 'black', 'ruff', 'clang-format', 'dotnet', 'swiftformat',
]);

/** git 的只读子命令（其余子命令 + 无子命令 = 保守视为可能写）。 */
const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'ls-files', 'blame',
  'describe', 'remote',
]);

/** find 的「会执行外部命令/删除」参数：出现即视为可能写盘。 */
const FIND_EXEC_FLAGS = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir']);

/** sed/perl 的原地改写参数（-i / -i.bak / -pi / --in-place）。 */
const IN_PLACE_FLAG_RE = /^(?:-[A-Za-z]*i[A-Za-z.]*|--in-place(?:=.*)?)$/;

/** shell 串联符（同时也是片段分隔符）。 */
const SEGMENT_OPERATORS = new Set(['|', ';', '&']);

/** 词法切分：剥引号，把重定向/管道/串联符切成独立 token（不做变量展开）。 */
function tokenizeShell(command: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  const flush = (): void => {
    if (cur.length > 0) {
      out.push(cur);
      cur = '';
    }
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      flush();
      continue;
    }
    if (ch === '>') {
      flush();
      if (command[i + 1] === '>') {
        out.push('>>');
        i += 1;
      } else {
        out.push('>');
      }
      continue;
    }
    if (ch === '|' || ch === ';' || ch === '&') {
      flush();
      // `&&` / `||` 折叠为一个片段分隔符（语义上仍是「下一条命令」）。
      if (command[i + 1] === ch) i += 1;
      out.push(ch);
      continue;
    }
    cur += ch;
  }
  flush();
  return out;
}

/** token → 以串联符为界的命令片段。 */
function shellSegments(tokens: string[]): string[][] {
  const segments: string[][] = [];
  let cur: string[] = [];
  for (const token of tokens) {
    if (SEGMENT_OPERATORS.has(token)) {
      if (cur.length > 0) segments.push(cur);
      cur = [];
      continue;
    }
    cur.push(token);
  }
  if (cur.length > 0) segments.push(cur);
  return segments;
}

/** 片段的基础命令 + 其后的 token（跳过 `FOO=bar` 环境变量前缀）。 */
function baseCommand(segment: string[]): { base: string; rest: string[] } | null {
  let i = 0;
  while (i < segment.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[i]!)) i += 1;
  if (i >= segment.length) return null;
  return { base: segment[i]!.toLowerCase(), rest: segment.slice(i + 1) };
}

/** git 子命令（跳过 `-C <path>` / `-c <kv>` 等带参全局选项）。 */
function gitSubcommand(rest: string[]): string | null {
  const takesArg = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (SEGMENT_OPERATORS.has(token) || token === '>' || token === '>>') return null;
    if (takesArg.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    return token.toLowerCase();
  }
  return null;
}

/**
 * 该 shell 命令是否可能写工作区文件。
 *
 * 判定顺序：出现重定向（`>` / `>>`）→ 可能写；逐片段看基础命令：
 * 明确只读白名单（find 额外检查 -delete/-exec；sed/perl 额外检查 -i）→ 只读；
 * 写类命令/未知命令 → 可能写。整条命令都只读才返回 false。
 */
export function commandMayWrite(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  const tokens = tokenizeShell(trimmed);
  if (tokens.some((token) => token === '>' || token === '>>')) return true;
  for (const segment of shellSegments(tokens)) {
    const parsed = baseCommand(segment);
    if (!parsed) continue;
    const { base, rest } = parsed;
    if (base === 'git') {
      const sub = gitSubcommand(rest);
      if (sub === null) return true;
      if (sub === 'config') {
        const idx = rest.findIndex((token) => token.toLowerCase() === 'config');
        const after = idx >= 0 ? rest.slice(idx + 1) : [];
        if (!after.includes('--get')) return true;
        continue;
      }
      if (!GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return true;
      continue;
    }
    if (WRITE_BASE_COMMANDS.has(base)) return true;
    if (base === 'sed' || base === 'perl') {
      if (rest.some((token) => IN_PLACE_FLAG_RE.test(token))) return true;
      continue; // 无 -i = 输出到 stdout，只读
    }
    if (base === 'find') {
      if (rest.some((token) => FIND_EXEC_FLAGS.has(token))) return true;
      continue;
    }
    if (!READ_ONLY_BASE_COMMANDS.has(base)) return true; // 未知命令保守按可能写
  }
  return false;
}

/** 会以「尾随参数即路径」形态出现的基础命令（tee 在前置分支单独处理）。 */
const FILE_ARG_COMMANDS = new Set(['rm', 'mv', 'cp', 'install', 'ln', 'touch', 'mkdir', 'truncate']);

/** 这些命令的带参选项：跳过其后一个 token（它不是路径）。 */
const OPTION_ARG_FLAGS: Record<string, Set<string>> = {
  touch: new Set(['-d', '-t', '-r', '--date', '--reference']),
  install: new Set(['-m', '-o', '-g', '-t', '--mode', '--owner', '--group', '--target-directory']),
  mkdir: new Set(['-m', '--mode']),
  truncate: new Set(['-s', '--size']),
  cp: new Set(['-t', '--target-directory', '-S', '--suffix']),
  mv: new Set(['-t', '--target-directory', '-S', '--suffix']),
  ln: new Set(['-t', '--target-directory', '-S', '--suffix']),
};

/** 格式化/检查工具（尾随的「像路径」参数才是被写的文件）。 */
const FORMATTER_COMMANDS = new Set([
  'prettier', 'eslint', 'biome', 'rustfmt', 'gofmt', 'black', 'ruff',
  'clang-format', 'swiftformat', 'dotnet',
]);

/** 格式化器自身的子命令（不是路径）。 */
const FORMATTER_SUBCOMMANDS = new Set(['check', 'format', 'lint', 'ci', 'fix', 'analyze', 'rule', 'config', 'clean', 'version']);

function isOperatorToken(token: string): boolean {
  return token === '>' || token === '>>' || SEGMENT_OPERATORS.has(token);
}

function isFlagToken(token: string): boolean {
  return token.startsWith('-') && token !== '-';
}

/** 形如 fd 编号的 token（`2` / `&1`）：`2>file` 里的 `2` 不是路径。 */
function isFdToken(token: string): boolean {
  return /^\d+$/.test(token) || /^&\d+$/.test(token);
}

/** 路径形态判定。allowBare = 文件命令的参数即使没有分隔符/扩展名也当路径（`rm foo`）。 */
function isPathLikeToken(token: string, allowBare: boolean): boolean {
  if (!token || token === '-' || isOperatorToken(token) || isFlagToken(token) || isFdToken(token)) return false;
  if (token.startsWith('&')) return false;
  if (allowBare) return true;
  return (
    token === '.' ||
    token === '..' ||
    token.startsWith('/') ||
    token.startsWith('./') ||
    token.startsWith('../') ||
    token.startsWith('~/') ||
    /^[A-Za-z]:[\\/]/.test(token) ||
    token.includes('/') ||
    token.includes('\\') ||
    token.includes('.')
  );
}

/**
 * 从 shell 命令里提取「被点名的路径」（相对/绝对原样返回，引号已剥）。
 *
 * 覆盖：`>` / `>>` 目标、tee 参数、`sed -i` / `perl -i` 的文件参数、
 * rm/mv/cp/install/ln/touch/mkdir/truncate 的尾随参数、格式化器尾随路径。
 * 没有路径形态的 token 时返回 []（不臆造路径）。
 */
export function shellNamedPaths(command: string): string[] {
  const tokens = tokenizeShell(command);
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (token: string | undefined, allowBare: boolean): void => {
    if (token === undefined || !isPathLikeToken(token, allowBare) || seen.has(token)) return;
    seen.add(token);
    out.push(token);
  };
  for (const segment of shellSegments(tokens)) {
    // 重定向目标：`>` / `>>` 后的第一个 token。
    for (let i = 0; i < segment.length - 1; i++) {
      if (segment[i] === '>' || segment[i] === '>>') add(segment[i + 1], true);
    }
    const parsed = baseCommand(segment);
    if (!parsed) continue;
    const { base, rest } = parsed;
    if (base === 'tee') {
      for (const token of rest) add(token, true);
      continue;
    }
    if (base === 'sed' || base === 'perl') {
      if (!rest.some((token) => IN_PLACE_FLAG_RE.test(token))) continue;
      // 第一个位置参数是脚本/表达式（`s/a/b/`），其余才是文件。
      let skippedScript = false;
      for (const token of rest) {
        if (isOperatorToken(token) || isFlagToken(token) || isFdToken(token)) continue;
        if (!skippedScript) {
          skippedScript = true;
          continue;
        }
        add(token, true);
      }
      continue;
    }
    if (FILE_ARG_COMMANDS.has(base)) {
      const optionArgs = OPTION_ARG_FLAGS[base];
      for (let i = 0; i < rest.length; i++) {
        const token = rest[i]!;
        if (isOperatorToken(token)) continue;
        if (optionArgs?.has(token)) {
          i += 1; // 跳过该选项的参数（模式/日期/目录等，不是被写文件）
          continue;
        }
        add(token, true);
      }
      continue;
    }
    if (FORMATTER_COMMANDS.has(base)) {
      // ruff/biome 有 check/format 等子命令，dotnet 只有 `dotnet format` 形态；
      // 子命令本身不是路径，其余只收「像路径」的 token（避免把 --write 的值臆造成路径）。
      const hasSubcommands = base === 'ruff' || base === 'biome' || base === 'dotnet';
      for (const token of rest) {
        if (hasSubcommands && FORMATTER_SUBCOMMANDS.has(token.toLowerCase())) continue;
        add(token, false);
      }
    }
  }
  return out;
}
