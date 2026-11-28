/**
 * turnFoldLabels — 工具行标签（toolLabel）、代理间消息（SendMessage/ListAgents）人话化、
 * 终态花名册快照签名折叠与工具组摘要提取（双端唯一实现，纯函数零平台依赖）。
 */

import { finalizeToolLabel, resolveDirectToolLabel, resolveToolFileTarget } from './ompTool';
import { asRecord } from './jsonNarrow';
import { isAgentToolName, splitReadSelector, unwrapReadTitle } from './toolPresentation';
import type { ToolCallView } from './turnFold';
import { formatXAgentMessageView } from './xagentMessageView';

/** 原始工具名 → 英文过去式动词（qoder/claude code 风格明细行）。 */
const TOOL_VERBS: Array<[RegExp, string]> = [
  // kimi 塔模式（Tower* 工具族）必须**排在表头**：下面 `/todo|plan/` 会匹配
  // `TowerPlan`（含 "plan" 子串）→ 若不抢先，塔的规划动作会被读成普通「Planned」，
  // 丢掉「这是塔在编排」的语义。全部用 `^` 锚定工具名开头，杜绝误伤。
  [/^towerinit/, 'Initialized'],
  [/^towerplan|^towermission/, 'Planned'],
  [/^towerspawn/, 'Delegated'],
  [/^towermerge/, 'Merged'],
  [/^towerreview/, 'Reviewed'],
  [/^towerteardown/, 'Tore down'],
  [/^towersend|^towerinbox/, 'Coordinated'],
  [/^towerfinding/, 'Filed'],
  [/^towerstatus/, 'Checked'],
  // 代码评审结论（claude ReportFindings）：必须在任何包含 "find" 的规则之前。
  [/^report_?findings/, 'Reviewed'],
  [/grep/, 'Grepped'],
  [/glob/, 'Globbed'],
  [/read/, 'Read'],
  [/list|^ls$/, 'Listed'],
  [/web_search/, 'Searched web'],
  [/search/, 'Searched'],
  [/fetch/, 'Fetched'],
  [/todo|plan/, 'Planned'],
  // agy 的 manage_task 是后台任务管理（status/kill/list），不是子代理派发；
  // 必须先于下面的 `/task|agent/` 命中，否则会被读成「Delegated」。
  [/manage_?task/, 'Managed'],
  [/task|agent/, 'Delegated'],
  // omp 扩展工具面（lsp/debug/browser/eval/hub/ast）。
  [/^lsp$/, 'Inspected'],
  [/debug/, 'Debugged'],
  [/browser/, 'Browsed'],
  [/eval|python|notebook/, 'Evaluated'],
  [/^hub$/, 'Coordinated'],
  [/ast_grep/, 'Matched'],
  [/inspect_image|vision/, 'Inspected'],
  [/generate_image/, 'Generated'],
  [/edit|patch/, 'Edited'],
  [/write/, 'Wrote'],
];

/** 动词位 + 对象位（文件类提取纯文件名，防止全路径撑爆排版）。 */
export function toolLabel(msg: ToolCallView): { verb: string; object?: string } {
  // 代理间消息类（SendMessage / ListAgents）的行标签由它们的**结果字段**决定
  // （动词区分「唤醒已在跑的代理」与「发消息」，对象取 CLI 自报的短引用）——
  // 走通用动词表只会得到 'Messaged' + 工具原名当对象，读不出对谁做了什么。
  const agentMsg = agentMessageView(msg);
  if (agentMsg) return { verb: agentMsg.verb, object: agentMsg.object };
  const name = (msg.toolName ?? '').toLowerCase();
  // 命令与搜索行的对象是**主体原文**（命令行 / pattern），不是路径片段：
  // 搜索根与 pattern 里的 `/` 会被 `cleanFile` 截成末段（`src/**/*.ts` → `*.ts`、
  // `grep {pattern, path}` → 目录名），行内读不出「搜了什么 / 跑了什么」
  //（2026-10-18 真机 `Grepped grep` 同族报障）。
  if (msg.toolKind === 'execute') return resolveDirectToolLabel(msg, 'Ran', 'execute', name);
  if (msg.toolKind === 'search') {
    const hit = TOOL_VERBS.find(([re]) => name && re.test(name));
    return resolveDirectToolLabel(msg, hit?.[1] ?? 'Searched', 'search', name);
  }
  const strippedTitle = (msg.title ?? '').replace(/^(?:edit(?:ed)?|write|wrote|written|patch(?:ed)?|modif(?:y|ied)|read)(?:\s*:\s*|\s+)/i, '').trim();
  // 缺 toolName 的编辑条目（如 ACP 首帧未报工具名）会把 title/路径抄进 toolName；禁止文件名里的 eval/test/grep 等子串误触 TOOL_VERBS（例如 Evaluated engine-candidate-eval.mjs），
  // 同时也不能让 `finalizeToolLabel` / `resolveToolFileTarget` 把抄进 toolName 的文件名当成「重复工具名」剥掉对象位（如 `eval.ts:10-20`）。
  // 注意区分裸工具名（如 toolName: 'write' / 'fs.write'）——含路径分隔符、空白字符（动作+目标）或非工具动词的文件扩展名时视为退化标题兜底。
  const isEditKind = msg.toolKind === 'edit' || msg.toolKind === 'write';
  const isFallbackTitleName =
    isEditKind &&
    (name.includes('/') ||
      name.includes('\\') ||
      /\s/.test(name) ||
      (/\.[a-z0-9]{1,16}(?::\d+(?:-\d+)?)?$/i.test(name) && !/\.(?:edit|patch|write)$/.test(name)));
  const effectiveName = isFallbackTitleName ? '' : name;
  const isRead = msg.toolKind === 'read' || /read/.test(effectiveName);
  const rawTarget = resolveToolFileTarget(msg, strippedTitle, isRead, effectiveName);
  // read：剥 `[path#hash]` 信封 + 拆尾部内联选择器（`:raw` / `:N+K` / 多区间…），
  // 行内对象 = 文件名 + 选择器（同一文件全文 + 区间不再显示成两行同名）。
  const titleTarget = isRead ? unwrapReadTitle(strippedTitle) : '';
  const target = isRead ? unwrapReadTitle(rawTarget) : rawTarget;
  const targetSplit = isRead ? splitReadSelector(target) : { path: target };
  const titleSplit = isRead ? splitReadSelector(titleTarget) : { path: titleTarget };
  const cleanFile = targetSplit.path.split(/[\\/]/).pop() || targetSplit.path;
  const selector = targetSplit.selector ?? titleSplit.selector;
  const object = isRead && selector ? `${cleanFile}:${selector}` : cleanFile;
  // toolKind === 'read' 时不得被工具名中的 `edit` 子串（如 DSH `str_replace_editor view`）误命中 Edited。
  const skipEditVerbsOnRead =
    msg.toolKind === 'read' && /edit|patch|write/.test(effectiveName) && !/read|list|^ls$|inspect_image|vision/.test(effectiveName);
  if (effectiveName && !skipEditVerbsOnRead) {
    for (const [re, verb] of TOOL_VERBS) if (re.test(effectiveName)) return finalizeToolLabel(verb, object, effectiveName);
  }
  switch (msg.toolKind) {
    case 'read':
      return finalizeToolLabel('Read', object, effectiveName);
    case 'edit':
      return finalizeToolLabel('Edited', cleanFile, effectiveName);
    case 'write':
      return finalizeToolLabel('Wrote', cleanFile, effectiveName);
    case 'search':
      return finalizeToolLabel('Searched', msg.title, effectiveName);
    case 'fetch':
      return resolveDirectToolLabel(msg, 'Fetched', 'fetch', effectiveName);
    default: {
      const verbMatch = msg.title.match(/^(\w+)\s+(.+)$/);
      if (verbMatch && verbMatch[2] && (verbMatch[2].includes('/') || verbMatch[2].includes('\\'))) {
        const obj = verbMatch[2].split(/[\\/]/).pop() || verbMatch[2];
        return { verb: verbMatch[1]!, object: obj };
      }
      return { verb: msg.title };
    }
  }
}

// ------------------------------------------- 代理间消息类工具（claude 专属工具名）

/**
 * 代理间消息类工具（claude CLI 内建的 `SendMessage` / `ListAgents`）的**人话化** ——
 * 双端唯一实现：行标签（`toolLabel`）与明细正文（`agentMessageDetail`）都从这里出。
 *
 * 为什么需要：这两条工具的结果是**一行 JSON**。实测一条 SendMessage（2026-09-21，
 * 真实会话落盘 `messages/<id>.json`）：
 *   `{"success":true,"message":"Resuming agent a32c245",
 *     "resumedAgentId":"a32c245ddeaa58fd4","pin":{"id":"a32c245ddeaa58fd4",
 *     "name":"a32c245ddeaa58fd4","ref":"737d2d"}}`
 * 旧口径下卡面只有工具原名 + 原始 JSON，用户读到的是「SendMessage {…gibberish…}」：
 * 既看不出**对谁**做了**什么**（唤醒一个已在跑的代理，还是派发新代理？），
 * 也容易把它误当 Task/Agent 的**子代理派发卡** —— 它其实是给**已存在**的代理递消息。
 *
 * 口径（全部取自引擎自报字段，不臆造）：
 *   · 动词：结果带 `resumedAgentId`（或 message 以 `Resuming` 开头）→ `Resumed`；
 *     否则 `Messaged`；`ListAgents` → `Listed`。与其余工具动词同为英文过去式；
 *   · 对象：**短引用优先** —— `pin.ref`（CLI 自己的 6 位别名）→ `pin.name` →
 *     `resumedAgentId`。完整 uuid 会撑爆细行，故 ref 在场就用 ref；
 *   · 明细：引擎自报的 `message`（或 `error`）一行 + `→ 名称 (ref)` 一行；其余顶层
 *     字段按 `k: v` 尾巴兜住（引擎将来加字段也不会被静默吞掉）。
 *
 * **结果缺席或解析不出时只给动词**（行读作「Messaged」，明细交调用方回退原始文本）——
 * 没数据就不编对象与明细，与「有值才建键」同一纪律。`ListAgents` 的结果是**纯文本
 * 花名册**（2026-10-03 本机 112 会话实测，旧注释「无实测样本」已证伪），故其计数走
 * `parseAgentRoster`；解析不出时才回落 `agents`。
 *
 * 动词分流：`resumedAgentId` / `Resuming…` → `Resumed`；`Message queued…` → `Queued`；
 * 其余 → `Messaged`。
 *
 * 引擎归属：这两个工具名只出现在 claude（CLI 内建 agent-team 工具），其它引擎没有
 * 对应物；匹配按**工具名**，不认识的名字自然落到既有兜底路径，无需逐引擎登记。
 */
export interface AgentMessageView {
  /** 行动词（英文过去式，与 `TOOL_VERBS` 同风格）。 */
  verb: string;
  /** 行对象（短引用优先；取不到则不带对象位）。 */
  object?: string;
  /** 明细正文（人话化）；`undefined` = 解析不出来，调用方回退原始文本。 */
  detail?: string;
}

/** 已被明细消费的顶层键（不再重复出现在 `k: v` 尾巴里）。 */
const AGENT_MESSAGE_CONSUMED = new Set(['success', 'message', 'error', 'resumedAgentId', 'pin']);

function trimmedString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** 解析结果文本为 JSON（对象 / 数组皆可）；非 JSON 或解析失败 → `undefined`。 */
function parseResultJson(text: string | undefined): unknown {
  const s = (text ?? '').trim();
  if (!s.startsWith('{') && !s.startsWith('[')) return undefined;
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return undefined;
  }
}

/** 短引用：`pin.ref` → `pin.name` → `resumedAgentId` → `pin.id`（取到第一个有值的）。 */
function agentMessageRef(rec: Record<string, unknown> | undefined): string | undefined {
  const pin = asRecord(rec?.pin);
  return trimmedString(pin?.ref) ?? trimmedString(pin?.name) ?? trimmedString(rec?.resumedAgentId) ?? trimmedString(pin?.id);
}

/** 值 → 明细尾巴里的一行（对象 / 数组压成单行 JSON，长值截断）。 */
function compactValue(v: unknown): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  const one = (s ?? '').replace(/\s+/g, ' ').trim();
  return one.length > 200 ? `${one.slice(0, 200)}…` : one;
}

// ---------------------------------------------------- 花名册（ListAgents 纯文本）

/**
 * 花名册成员（子代理或对等会话）。
 *
 * 字段全部取自引擎原文，**不译不猜**：`state` 是引擎自己的状态词（running /
 * idle / busy / interactive…），`age` 是原文年龄串（`"6m"`）—— 刻意不转成数字，
 * 避免误算与「精确到秒」的假象。缺字段即 `undefined`（「有值才建键」纪律）。
 */
export interface RosterMember {
  kind: 'subagent' | 'peer';
  /** 主名：subagent → 角色名（无角色则回落引擎 id）；peer → 会话名。 */
  name: string;
  /** 引用：subagent → 引擎 id；peer → 6 位短引用（无则 undefined）。 */
  ref?: string;
  /** peer 专属：会话模式词（interactive…），展示时与 state 并置。 */
  mode?: string;
  /** 状态词原文（running / idle / busy / interactive…）。 */
  state?: string;
  /** 原文年龄（`"6m"`，取自 `started <age> ago`）—— 不转数字。 */
  age?: string;
  /** 引擎原文描述（dsh `list_agents` 的 `— <description>` 尾巴；Claude 花名册无此字段）。 */
  description?: string;
}

/**
 * ListAgents 花名册的结构化视图。
 *
 * 真实样本（本机 112 个会话落盘实测）：
 * ```
 * This session is cyberslots-f9 [42ba04] — the name other sessions use to message it (...)
 *
 * Subagents (1):
 *   a6315e02e249b1966  ·  racer-opus  ·  running  ·  started 6m ago
 *
 * Peer sessions (3):
 *   cyberslots-ab [c863fd]  ·  interactive  ·  busy  ·  started 7m ago
 * ```
 * 注意这是**纯文本**、不是 JSON —— 旧口径（`parseResultJson`）必然解析失败，
 * 花名册信息整块被丢弃（用户只看到「Listed agents」一行）。
 *
 * **dsh `list_agents`（0.2.2-alpha.3 起）是另一种纯文本形态**：没有 header / 小节，
 * 逐行 `name [status] — description`（根恒为 `lead`，后代是 `reviewer/checker`
 * 路径）。两种形态互斥，解析器先试 Claude header/小节，未命中再试 dsh 逐行。
 */
export interface AgentRoster {
  /** 本会话名（`cyberslots-f9`；仅 Claude 花名册有 header）。 */
  sessionName?: string;
  /** 本会话短引用（`42ba04`；仅 Claude 花名册有 header）。 */
  sessionRef?: string;
  /** 花名册形态：claude = header/小节/· 分隔；dsh = 逐行 `name [status] — description`。
   *  缺省按 claude 处理（历史数据）。 */
  format?: 'claude' | 'dsh';
  /** dsh 花名册的根成员（`lead [status] — root agent`）：它不是子代理，单列。 */
  root?: RosterMember;
  subagents: RosterMember[];
  peers: RosterMember[];
  /** 未识别的小节（引擎将来加 section 不被静默吞）。 */
  extras: { title: string; lines: string[] }[];
  /** 小节内无法解析的行（段数不足等）—— 不丢内容。 */
  rawLines: string[];
}

/** 解析一行成员：`\s+·\s+`（U+00B7）切 4 段；段 4 = `started <age> ago`。 */
function parseRosterMemberLine(line: string, kind: 'subagent' | 'peer'): RosterMember | undefined {
  const parts = line.split(/\s+·\s+/).map((p) => p.trim());
  if (parts.length !== 4) return undefined;
  const [a, b, c, d] = parts as [string, string, string, string];
  const ageM = d.match(/^started\s+(.+?)\s+ago$/);
  const age = ageM ? ageM[1] : undefined;
  if (kind === 'subagent') {
    // [id, role, state, started …]
    if (!a) return undefined;
    return { kind, name: b || a, ref: a, state: c || undefined, age };
  }
  // peer：[name [ref], mode, state, started …]
  const nm = a.match(/^(\S+)\s*\[(\w+)\]$/);
  return { kind, name: nm ? nm[1]! : a, ref: nm ? nm[2] : undefined, mode: b || undefined, state: c || undefined, age };
}

/**
 * dsh `list_agents`（0.2.2-alpha.3 起）的逐行花名册：
 *   `<name> [<status>]` 或 `<name> [<status>] — <description>`
 * 根名恒为 `lead`，后代名是 `reviewer/checker` 路径；状态词取引擎原文
 * （running / inactive / corrupt / unsupported / unavailable），**不译不猜**。
 * 名字里可以含 `/`，故按「首个空白 + `[...]`」切，不按 token 数量猜。
 */
function parseDshRosterLine(line: string): RosterMember | undefined {
  // 状态词取 dsh `list_agents` 的协议枚举（running / inactive / corrupt /
  // unsupported / unavailable）—— 收紧到枚举值，避免把任意 `x [y]` 文本误报成成员；
  // 未来新增状态会落 rawLines（不丢内容），而不是被猜成成员。
  const m = /^(\S+)\s+\[(running|inactive|corrupt|unsupported|unavailable)\](?:\s+—\s+(.*))?$/.exec(line);
  if (!m) return undefined;
  const name = m[1]!.trim();
  const state = m[2]!.trim();
  if (!name) return undefined;
  const description = m[3]?.trim();
  return { kind: 'subagent', name, state, ...(description ? { description } : {}) };
}

/**
 * 解析 dsh 花名册：至少一行命中 `name [status]` 才认（避免把任意 `x [y]` 文本
 * 误报成成员）；`lead` 根单列到 `root`，其余进 `subagents`。未命中行落 `rawLines`。
 */
function parseDshRoster(lines: readonly string[]): AgentRoster | undefined {
  const roster: AgentRoster = { format: 'dsh', subagents: [], peers: [], extras: [], rawLines: [] };
  let matched = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const member = parseDshRosterLine(line);
    if (!member) {
      roster.rawLines.push(line);
      continue;
    }
    matched += 1;
    if (roster.root === undefined && member.name === 'lead') roster.root = member;
    else roster.subagents.push(member);
  }
  return matched > 0 ? roster : undefined;
}

/**
 * 解析 ListAgents 的纯文本花名册 → 结构化视图。**双端唯一实现**（契约 24）。
 *
 * 零启发式逐行解析：header 行 → 小节头（`Subagents (N):` / `Peer sessions (N):`）
 * → 成员行。任何解析不出的行都进 `rawLines` / `extras`，**绝不丢内容**。
 *
 * 判定：**header 命中即返回 roster**（即使 0 小节，未识别文本落 `rawLines`）——
 * 空团队的真实回包是 `This session is …` + `No reachable agents…`，旧口径因
 * 「无小节」把它整块判成解析失败，用户只看到「Listed」而看不到原因。有可识别
 * 小节但没有 header 仍返回 roster（保持既有容错）；无 header 且无小节时**再试
 * dsh 的逐行形态**（`name [status] — description`），两者都不命中才返回
 * `undefined`（不把错误页 / 日志误报成空花名册，调用方回退 ToolLine 原文）。
 */
export function parseAgentRoster(text: string | undefined): AgentRoster | undefined {
  const src = (text ?? '').trim();
  if (!src) return undefined;
  const lines = src.split(/\r?\n/);
  const roster: AgentRoster = { subagents: [], peers: [], extras: [], rawLines: [] };
  const header = lines[0]?.match(/^This session is (\S+)\s*\[(\w+)\]/);
  if (header) {
    roster.sessionName = header[1];
    roster.sessionRef = header[2];
  }
  let section: 'subagents' | 'peers' | { extra: { title: string; lines: string[] } } | null = null;
  let sawSection = false;
  for (let i = header ? 1 : 0; i < lines.length; i++) {
    const t = (lines[i] ?? '').trim();
    if (!t) continue;
    const sec = t.match(/^(Subagents|Peer sessions)\s*\((\d+)\):\s*$/);
    if (sec) {
      sawSection = true;
      section = sec[1] === 'Subagents' ? 'subagents' : 'peers';
      continue;
    }
    const ext = t.match(/^([A-Z][\w ]*?)\s*\((\d+)\):\s*$/);
    if (ext) {
      sawSection = true;
      const extra = { title: ext[1]!.trim(), lines: [] as string[] };
      roster.extras.push(extra);
      section = { extra };
      continue;
    }
    if (section === 'subagents') {
      const m = parseRosterMemberLine(t, 'subagent');
      if (m) roster.subagents.push(m);
      else roster.rawLines.push(t);
    } else if (section === 'peers') {
      const m = parseRosterMemberLine(t, 'peer');
      if (m) roster.peers.push(m);
      else roster.rawLines.push(t);
    } else if (section && typeof section === 'object') {
      section.extra.lines.push(t);
    } else {
      roster.rawLines.push(t);
    }
  }
  if (header !== null || sawSection) return { ...roster, format: 'claude' };
  // 无 Claude header / 小节：再试 dsh 的逐行 `name [status] — description` 形态。
  // 两种引擎的形态互斥（dsh 没有 header/section），故顺序探测不会互相误判。
  return parseDshRoster(lines);
}

// ------------------------------------------------ 终态快照重复压缩（相邻折叠）

/** 快照折叠只认终态；`proposed` 不是终态（在途提案不能被当成「同一快照」折叠）。 */
const SNAPSHOT_TERMINAL_STATUSES = new Set(['completed', 'failed', 'canceled']);

/** 第一个非空正文（`content.text` 桌面 / `detail` 手机）：空串与纯空白视为缺失。 */
function firstNonEmptyText(...values: Array<string | undefined>): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

/**
 * 终态 ListAgents 快照的稳定签名（`undefined` = 不参与折叠）。
 *
 * 只认 `toolName ∈ {listagents, list_agents}`（小写）且 status ∈ 终态集合
 * `{completed, failed, canceled}`；`pending / in_progress / proposed` 一律 undefined。
 *
 * 正文取 `content.text` 与 `detail` 中**第一个非空者**（空串视为缺失，不能因为
 * 桌面 `content.text === ''` 就丢掉手机 `detail`）。两者都缺失时返回 undefined：
 * 手机端 `detailDeferred` 未取回时，绝不能把不同快照误判成同一签名（宁可少折）。
 *
 * 签名区分状态与原因：
 *  · 花名册解析成功 → 结构化签名，**只忽略 `age`**；`rawLines/extras` 必须进签名
 *    （不同失败原因 / 告警不能被当成同一快照）；
 *  · 解析失败 → `{v, toolName, status, text}`，状态不同不折叠。
 * `age` 随时间自然增长（`started 6m ago` → `started 9m ago`），把它算进签名会让
 * 同一份花名册永远折不起来；其余字段都是引擎快照的稳定内容。
 */
export function snapshotSignature(msg: ToolCallView): string | undefined {
  const toolName = (msg.toolName ?? '').toLowerCase();
  if (toolName !== 'listagents' && toolName !== 'list_agents') return undefined;
  const status = msg.status;
  if (!status || !SNAPSHOT_TERMINAL_STATUSES.has(status)) return undefined;
  const text = firstNonEmptyText(msg.content?.text, msg.detail);
  if (!text) return undefined;
  const roster = parseAgentRoster(text);
  if (!roster) return JSON.stringify({ v: 1, toolName, status, text: text.trim() });
  const member = (m: RosterMember): { name: string; ref?: string; mode?: string; state?: string; description?: string } => ({
    name: m.name,
    ref: m.ref,
    mode: m.mode,
    state: m.state,
    description: m.description,
  });
  return JSON.stringify({
    v: 1,
    toolName,
    status,
    format: roster.format,
    sessionName: roster.sessionName,
    sessionRef: roster.sessionRef,
    root: roster.root ? member(roster.root) : undefined,
    subagents: roster.subagents.map(member),
    peers: roster.peers.map(member),
    extras: roster.extras,
    rawLines: roster.rawLines,
  });
}

/** 折叠后的一行：`entries` 保留被折叠的全部条目（供 `×N` 逐条展开），`repeat` ≥ 1。 */
export interface CollapsedRow<T> {
  entries: T[];
  repeat: number;
}

/**
 * 只折叠**相邻**同签名行：思考或其它工具（签名为 undefined）会打断；`repeat` 初值 1，
 * `repeat === entries.length`。返回的每一行都携带全部被折叠条目（不是只留代表条目）。
 */
export function collapseSnapshotRuns<T extends { kind: string }>(entries: readonly T[]): Array<CollapsedRow<T>> {
  const rows: Array<CollapsedRow<T>> = [];
  let lastSignature: string | undefined;
  for (const e of entries) {
    const signature = e.kind === 'tool_call' ? snapshotSignature(e as unknown as ToolCallView) : undefined;
    const last = rows[rows.length - 1];
    if (signature !== undefined && signature === lastSignature && last) {
      last.entries.push(e);
      last.repeat += 1;
      continue;
    }
    rows.push({ entries: [e], repeat: 1 });
    lastSignature = signature;
  }
  return rows;
}

/**
 * 代理间消息工具 → 行标签 + 人话明细；非该类工具返回 `undefined`。
 *
 * 结果正文的**承载字段两端不同**：桌面消息保留 `content.text`，手机端投影时把它
 * 压平成了 `detail`（见 `remote/protocol.ts` 的 tool_call 视图）。此处两者都认 ——
 * 双端共用这一份实现，谁也不必在自己的投影里再抄一遍解析。
 */
export function agentMessageView(call: { toolName?: string; title?: string; content?: { text?: string }; detail?: string }): AgentMessageView | undefined {
  const raw = call.content?.text ?? call.detail;
  const xagentView = formatXAgentMessageView(
    call.toolName,
    raw,
    {
      asRecord,
      trimmedString,
      parseResultJson,
    },
    call.title,
  );
  if (xagentView) return xagentView;
  const name = (call.toolName ?? '').toLowerCase();
  if (!isAgentToolName(name)) return undefined;
  if (name === 'listagents' || name === 'list_agents') {
    // ListAgents 的结果是**纯文本花名册**（不是 JSON）—— 走 parseAgentRoster 取计数，
    // 解析成功才带数量；解析不出（在途 / 旧格式）只给动词（调用方回退原文）。
    const roster = parseAgentRoster(raw);
    if (roster) {
      // 与验收文案逐字一致：`Listed 0 agents · 0 peers` / `Listed 1 agent · 3 peers`。
      const count = (v: number, one: string, many: string): string => `${v} ${v === 1 ? one : many}`;
      // dsh 的花名册是**单树**（根 lead + 后代），没有 peer 小节 —— 只报 agent 计数，
      // 不硬凑一个恒 0 的 `· 0 peers`（那会被读成「查过对等会话」）。
      if (roster.format === 'dsh') {
        return { verb: 'Listed', object: count(roster.subagents.length, 'agent', 'agents') };
      }
      return {
        verb: 'Listed',
        object: `${count(roster.subagents.length, 'agent', 'agents')} · ${count(roster.peers.length, 'peer', 'peers')}`,
      };
    }
    const parsed0 = parseResultJson(raw);
    const rec0 = asRecord(parsed0);
    const list0 = Array.isArray(parsed0) ? parsed0 : Array.isArray(rec0?.agents) ? (rec0!.agents as unknown[]) : undefined;
    // 既非 roster 也非 JSON 列表（headerless 裸原因句）：只给动词，不带计数。
    return list0 ? { verb: 'Listed', object: `agents (${list0.length})` } : { verb: 'Listed' };
  }
  const parsed = parseResultJson(raw);
  const rec = asRecord(parsed);
  // 结果还没到（在途）或解析不出：**动词仍按工具名给**（行读作「Messaged」总比
  // 「SendMessage」好读，且这不是编数据 —— 动词来自工具语义），但不带对象与明细
  // （明细由调用方回退原文，绝不吞引擎输出）。
  if (!rec) return { verb: 'Messaged' };
  const line = trimmedString(rec.message) ?? trimmedString(rec.error);
  const resumed = !!trimmedString(rec.resumedAgentId) || /^resuming\b/i.test(line ?? '');
  // 「排队投递」形态（真实样本 90 次）：`Message queued for delivery to <id> at its
  // next tool round.` —— 与「唤醒已在跑的代理」（Resumed）区分开，读作 Queued。
  const queued = /^message queued\b/i.test(line ?? '');
  const ref = agentMessageRef(rec);
  const lines: string[] = [];
  if (line) lines.push(line);
  if (ref) {
    const pin = asRecord(rec.pin);
    const full = trimmedString(pin?.name);
    lines.push(full && full !== ref ? `→ ${full} (${ref})` : `→ ${ref}`);
  }
  for (const [k, v] of Object.entries(rec)) {
    if (AGENT_MESSAGE_CONSUMED.has(k) || v == null) continue;
    lines.push(`${k}: ${compactValue(v)}`);
  }
  return { verb: resumed ? 'Resumed' : queued ? 'Queued' : 'Messaged', object: ref, detail: lines.length ? lines.join('\n') : undefined };
}

/** 明细正文（双端 `ToolLine` 的展开区用）：人话化结果，`undefined` = 回退原始文本。
 *
 * ListAgents 例外：其花名册原文**比「Listed」有用**，但仅在 `parseAgentRoster`
 * **解析成功**时返回原文（真实花名册形态）；非花名册输入（如 JSON 数组）仍返回
 * `undefined`，保住既有「不猜格式」语义。 */
export function agentMessageDetail(call: { toolName?: string; title?: string; content?: { text?: string }; detail?: string }): string | undefined {
  const name = (call.toolName ?? '').toLowerCase();
  if (name === 'listagents' || name === 'list_agents') {
    const raw = call.content?.text ?? call.detail;
    return parseAgentRoster(raw) ? raw : undefined;
  }
  return agentMessageView(call)?.detail;
}

// ---------------------------------------------------------------- 工具组摘要

/**
 * 取工具组的一行引擎摘要（claude `tool_use_summary.summary`）—— 双端唯一实现。
 *
 * 为什么挂在**最后一条带摘要的条目**上而不是组对象：摘要在 wire 上是独立帧，
 * 携带 `preceding_tool_use_ids`；它到达时组可能已收口。按「组内最后一个非空
 * `groupSummary`」取值，既不受到达顺序影响，也能在历史回放（消息库）里原样复原。
 *
 * 只读 `groupSummary`（`content.text` 是工具结果正文，任何摘要都不得覆盖它）。
 * **两种载体都要认**：桌面 `UnifiedMessage(tool_call)` 放在 `content.groupSummary`，
 * 手机端的 `RemoteMessage` 投影把它提到**顶层** `groupSummary` —— 只认前者会让
 * 手机端整条摘要通道静默失效（两端同源调用本函数）。
 */
export function toolGroupSummary<
  T extends { kind: string; content?: { groupSummary?: string }; groupSummary?: string },
>(entries: readonly T[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    if (e.kind !== 'tool_call') continue;
    const text = (e.content?.groupSummary ?? e.groupSummary)?.trim();
    if (text) return text;
  }
  return undefined;
}
