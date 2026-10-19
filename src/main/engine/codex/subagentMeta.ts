/**
 * codex 子代理元数据取证 —— **纯函数**（无 electron / 无 fs / 无 rpc 依赖，可直测）。
 *
 * 为什么需要它：multi-agent **v2** 下三项卡面元数据在父连接上全不可得（2026-10-04 实证）：
 *   · v2 的 `spawn_agent` **不发公开 item**，只写私有 analytics 通道
 *     （`core/src/tools/handlers/multi_agents_v2/spawn.rs:77-94`）—— 卡面模型徽标
 *     原依赖的 `collabAgentToolCall.model` 永远不来；
 *   · 角色只在子线程 `thread/started.agentRole`，而该通知不发给父连接；
 *   · 任务书走 `InterAgentCommunication`，history 投影显式排除它
 *     （`app-server-protocol/src/protocol/thread_history.rs:429-437`）。
 *
 * 本模块负责其中**可离线取证**的两件：从 `thread/list` 响应里取「生效模型 / 角色 / rollout 路径」，
 * 以及从子线程 rollout 头部取「派发任务书原文」。
 */

/** `thread/list` 单条 thread（只取本模块消费的字段；协议为 camelCase）。 */
export interface CodexThreadMeta {
  /** 子线程 id（`subagent:<id>` 卡的认领键）。 */
  threadId: string;
  /** 引擎**生效**模型（含继承 / 角色覆盖后的实际值）。
   *  ⚠ fork 型（`fork_turns: all`）下该值可能是**父历史残留**：引擎保留父 `TurnContext`
   *  重放（`core/src/agent/control/spawn.rs` 的 `preserve_context_baselines`），子线程
   *  自己还没落 turn_context 时 `threads.model` 就是父模型。故 fork 型不标权威档。 */
  model?: string;
  /** 引擎侧角色（卡面类别徽标数据源）。 */
  role?: string;
  /** 子线程 rollout 绝对路径 —— 任务书取证入口（同时是 fork 判定入口）。 */
  rolloutPath?: string;
  /** 代理路径（`/root/xxx`），任务书信封 `Task name` 的认领键。 */
  agentPath?: string;
}

/**
 * fork 型派发判定 —— **从 rollout 首行**判定（`thread/list` 判不出来）。
 *
 * 实测否证过两条「免费」猜想：`forkedFromId` 在 `thread/list` 响应里**恒为 null**；
 * `sessionId !== id` 也不成立（fork 线程 `01a10227-7a52` 的 `sessionId` 就是它自己）。
 * 唯一可靠信号在 rollout 文件里：fork 型子线程的首行 `session_meta` 带
 * `forked_from_id`（= 父会话 id），且紧随其后还有**第二条**被重放的父 `session_meta`。
 *
 * 为什么必须区分：fork 型保留父 `TurnContext` 重放（`spawn.rs` 的
 * `preserve_context_baselines`），子线程尚未产生自己的 turn_context 时
 * `threads.model` 是**父模型** —— 标成 `engine` 权威档就是对用户说谎。
 * 取舍遵循「宁可少标权威，不可多标权威」：fork 型降为 `inherited` 推断档。
 */
export function isForkedRolloutHead(rolloutText: string): boolean {
  const first = rolloutText.slice(0, rolloutText.indexOf('\n') + 1 || undefined);
  if (!first) return false;
  let rec: Json;
  try {
    rec = JSON.parse(first) as Json;
  } catch {
    return false;
  }
  if (rec.type !== 'session_meta') return false;
  const payload = asJson(rec.payload);
  return !!(payload && str(payload.forked_from_id));
}

type Json = Record<string, unknown>;

function str(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t ? t : undefined;
}

function asJson(v: unknown): Json | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined;
}

/**
 * `thread/list` 响应 → 子代理线程元数据索引。
 *
 * 只收 `parentThreadId` 非空的条目（关系过滤已由请求侧保证，这里再兜一层：
 * 防旧版引擎忽略未知参数而把**全部**线程倒回来 —— 那时不设防会把主线程自己
 * 当成子代理）。缺 id 的条目直接丢弃。
 */
export function parseThreadListMeta(result: unknown): CodexThreadMeta[] {
  const root = asJson(result);
  const data = root?.data;
  if (!Array.isArray(data)) return [];
  const out: CodexThreadMeta[] = [];
  for (const raw of data) {
    const t = asJson(raw);
    if (!t) continue;
    const threadId = str(t.id);
    if (!threadId) continue;
    if (!str(t.parentThreadId)) continue;
    // Guardian 审查线程（source.subAgent.other === "guardian"）剔除：内部审批回放，
    // 不成卡也不取证（与 codex 自身口径一致 —— TUI 拒绝 resume 该类线程、state DB
    // 的 recent 列表按同一 source 字面量排除，state/src/runtime/threads.rs）。
    const subAgent = asJson(asJson(t.source)?.subAgent);
    if (str(subAgent?.other) === 'guardian') continue;
    // agent_path 在 source.subAgent.thread_spawn.agent_path（snake_case 子对象，
    // 与协议里其余 camelCase 字段不同源 —— 实测 0.160.0）。
    const spawn = asJson(subAgent?.thread_spawn);
    out.push({
      threadId,
      model: str(t.model),
      role: str(t.agentRole),
      rolloutPath: str(t.path),
      agentPath: str(spawn?.agent_path),
    });
  }
  return out;
}

/** 任务书信封首行（codex 子代理派发消息的固定信封，见 `agent/control/delivery.rs`）。 */
const NEW_TASK_HEAD = /^\s*Message Type:\s*NEW_TASK\b/;
/** 信封里的 `Task name:` 行 —— 与线程 `agent_path` 全等（实测 173/173）。 */
const TASK_NAME_LINE = /^[^\S\r\n]*Task name:[^\S\r\n]*(.+?)[^\S\r\n]*$/m;
/** `Payload:` 行之后的全部内容即任务书正文。 */
const PAYLOAD_LINE = /^[^\S\r\n]*Payload:[^\S\r\n]?/m;

/**
 * 从子线程 rollout 文本里取**本次派发**的任务书原文。
 *
 * 判据（全部为实证钉死，缺一即 `undefined` —— 宁缺勿假）：
 *  ① 记录须是 `type === 'response_item'` **且** `payload.type === 'agent_message'`：
 *     只认 `Message Type: NEW_TASK` 子串会假命中 —— 子线程 developer 指令模板里
 *     就写着这个格式说明（实测 `rollout-…-7a52` 第 40 行，`type: 'message'`）。
 *  ② 正文须**以** `Message Type: NEW_TASK` 开头（模板里的说明在正文中段，不匹配 `^`）。
 *  ③ 信封 `Task name:` 须**全等** `agentPath`：fork 型（`fork_turns: all`）rollout
 *     头部有父历史重放，**第一条 agent_message 不是本次派发书**（实测第 31 行是父历史、
 *     第 47 行才是 NEW_TASK）；同一 agent_path 被 followup 复用时还会有多条 NEW_TASK，
 *     只有 `Task name` 能认领「本次」。`agentPath` 缺失时不猜（直接 undefined）。
 *  ④ 取 `Payload:` 之后的**全文**（不计大小、不截断；契约 225「数据层去截断」）。
 */
export function extractSubagentTaskPrompt(rolloutText: string, agentPath: string): string | undefined {
  const want = agentPath.trim();
  if (!want) return undefined;
  for (const line of rolloutText.split('\n')) {
    if (!line || line.charCodeAt(0) !== 0x7b /* '{' */) continue;
    let rec: Json;
    try {
      rec = JSON.parse(line) as Json;
    } catch {
      continue; // 残行 / 非 JSON 行（流式读取的尾部截断）一律跳过
    }
    if (rec.type !== 'response_item') continue;
    const payload = asJson(rec.payload);
    if (!payload || payload.type !== 'agent_message') continue;
    const text = agentMessageText(payload.content);
    if (!text || !NEW_TASK_HEAD.test(text)) continue;
    const name = TASK_NAME_LINE.exec(text)?.[1]?.trim();
    if (!name || name !== want) continue;
    const at = PAYLOAD_LINE.exec(text);
    if (!at) continue;
    const body = text.slice(at.index + at[0].length).trim();
    if (body) return body;
  }
  return undefined;
}

/** `agent_message` 的 content 块数组 → 拼接文本（只取 input_text/text 两种已知形态）。 */
function agentMessageText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    const b = asJson(block);
    if (!b) continue;
    const t = typeof b.text === 'string' ? b.text : undefined;
    if (t) parts.push(t);
  }
  const joined = parts.join('');
  return joined.trim() ? joined : undefined;
}

/**
 * rollout 路径守卫：必须落在 codex home 之下才允许读。
 *
 * 路径来自引擎（`thread/list` 的 `path`），本程序只应读 codex 自己的会话档；
 * 越界即拒（防「引擎回报一个任意路径 → 本程序读任意文件」的越权面）。
 * 比较按 Windows 口径归一（反斜杠、盘符与大小写不敏感），并拒 `..` 逃逸。
 */
export function isInsideCodexHome(candidate: string, codexHome: string): boolean {
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const home = norm(codexHome);
  if (!home) return false;
  const target = norm(candidate);
  if (!target) return false;
  // 归一后再折叠 `..`（norm 只做分隔符/大小写，不解析相对段）。
  const parts: string[] = [];
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return false; // 逃出根 → 拒
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  // POSIX 绝对路径的**前导 `/` 必须保留**：折叠循环会把空段（前导斜杠）丢掉，若不复位，
  // `/home/u/.codex/x` 会归一成 `home/u/.codex/x`，永远匹配不上带前导斜杠的 home ——
  // Linux/macOS 下守卫恒 false，子代理任务书取证整条死掉（Windows 盘符形态无此问题，
  // 既有用例全在盘符形态上，故长期未暴露；2026-10-16 于 Linux 实测钉出）。
  const resolved = (target.startsWith('/') ? '/' : '') + parts.join('/');
  return resolved === home || resolved.startsWith(`${home}/`);
}
