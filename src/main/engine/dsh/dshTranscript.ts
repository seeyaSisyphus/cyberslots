/**
 * DSH 子代理转录构建（主进程，纯函数：无 IO、无订阅、无超时）。
 *
 * 数据源 = 子会话自己的 follow 快照（DshServerHost.readSubagentSnapshot 取回、已由
 * protocol.ts 归一化的事件数组）。与 claude 侧的 workflowTranscript.ts 同构：那边把
 * `agent-<id>.jsonl` 的行翻成转录 IR，这边把归一化事件翻成同一套 IR；「怎么拿到数据」
 * 留在各自调用方，本模块只负责翻译。
 *
 * ts 取事件的 `time`（`normalizeWireEvent` 已与 seq 同处盖章）：它经
 * `buildTranscriptMessages` 变成 `createdAt`，进而决定折叠行的耗时与思考行的
 * 「for Ns」。事件缺 time（旧服务端 / 构造方未带）时回退 0 —— 不伪造，
 * 编出来的耗时是假事实。
 *
 * `seq` 取**事件的持久 seq**（而非窗口内自增计数）：渲染层的 React key 由它派生
 * （`buildTranscriptMessages` 的 `st-${seq}`），而快照是**滑动尾部窗口** ——
 * 自增计数会随窗口平移整体错位，导致运行中的卡每 3s 轮询就整片重挂载（展开的正文
 * 与工具组被强制收起）。同一事件可能产两条条目（思考 + 正文），故用 `seq*2` /
 * `seq*2+1` 分槽，既唯一又保持单调。
 */
import { isBuiltinMcpTool } from '@shared/mcpToolName';
import { pickStructuredEditPayload } from '@shared/subagentEditExtract';
import type { SubagentTranscriptEntry } from '@shared/types';
import { parseJsonObject } from './dshFileEdit';
import { dshPatchCardParts } from './dshPatchCard';

import type { DshNormalizedEvent } from './protocol';

/** 转录构建结果。`taskPrompt` 缺省 = 这批事件里没有可认的用户消息（快照只截到尾部时会如此）。 */
export interface DshTranscriptReadResult {
  taskPrompt?: string;
  entries: SubagentTranscriptEntry[];
}

/** 归一化事件 → 转录 IR。与「子代理干了什么」无关的事件一律忽略（各 case 注明了取舍理由）。 */
export function buildDshTranscript(
  events: readonly DshNormalizedEvent[],
  opts?: { parentSessionId?: string; truncated?: boolean },
): DshTranscriptReadResult {
  const entries: SubagentTranscriptEntry[] = [];
  let taskPrompt: string | undefined;
  /** 本波是否已看到 turnEnd —— 只在跨回合续跑的后续用户消息上切波（产 kind:'user'），
   *  回合内 steer 仍不拆回合（保持单波次语义与既有单测，契约 150）。 */
  let sawTurnEnd = false;
  /** 已见过的工具调用 id：结果按它配对，孤儿结果据此剔除（见 toolResult 分支）。 */
  const seenCalls = new Set<string>();
  /** 事件无持久 seq 时的兜底计数（正常路径不会走到：服务端事件恒带 seq）。 */
  let fallbackSeq = 0;
  for (const evt of events) {
    // 本条事件的**基准号**：同一事件可能产两条条目（思考 + 正文），两者共用基准、
    // 用低位分槽 —— 逐条自增会让同一事件的两条落在不同基准上，既非单调也非稳定。
    const base = ('seq' in evt && typeof evt.seq === 'number' ? evt.seq : fallbackSeq++) * 2;
    switch (evt.kind) {
      case 'turnEnd':
        sawTurnEnd = true;
        break;
      case 'userMessage': {
        // 首条派发任务书：旧版/部分场景标 `sourceKind` 缺省或 `'user'`；实录 subagent 快照
        // （归档 `0.2.2-rc.1` 与现行 `0.3.0-rc.4` 的 `test/snapshots/dsh/subagent/wire.jsonl`）
        // 均以 `'agent-message'` 投递。传了 `parentSessionId` 时必须核对 `senderSessionId`，
        // 防止把非父会话消息误认为任务书；快照截断（`truncated: true`）时原始派发消息可能
        // 已滚出窗口，不得把窗口内首条父会话续跑/steer 冒充任务书（契约 189）。
        // 其余归因（goal 续跑轮次、宿主注入上下文块 agent-instructions / runtime-context /
        // skill-catalog / time-context 与子代理汇报）一律排除，避免顶掉或污染任务书。
        if (evt.sourceKind === 'agent-message') {
          if (opts?.parentSessionId !== undefined && evt.senderSessionId !== opts.parentSessionId) break;
        } else if (evt.sourceKind !== undefined && evt.sourceKind !== 'user') {
          break;
        }
        const text = evt.text ?? '';
        if (!text) break;
        if (taskPrompt === undefined && opts?.truncated !== true) {
          // 首个即派发任务书：由卡面「任务」段承载，故**不产条目**（镜像 claude 侧口径）。
          taskPrompt = text;
          break;
        }
        // 跨回合续跑（已见 turnEnd）：产出 kind:'user' 作为波次边界（契约 150），
        // 供 buildTranscriptMessages 切 turnId 及 extractStructuredOutputResult 隔离旧波次结果。
        if (sawTurnEnd) {
          entries.push({ seq: base, kind: 'user', text, ts: evt.time ?? 0 });
          sawTurnEnd = false;
        }
        break;
      }
      case 'assistantSettled': {
        // 先思考后正文：实测 reasoning 恒排在 text 之前（10089/10089），顺序写死即可与
        // 渲染层的折叠分组一致（思考归思考段、正文归气泡）。空块不产条目。
        // ts 与条目内容同源同事件：两槽共用该事件的 time（缺 time 回退 0，见模块头注释）。
        if (evt.thinking) entries.push({ seq: base, kind: 'think', text: evt.thinking, ts: evt.time ?? 0 });
        if (evt.text) entries.push({ seq: base + 1, kind: 'text', text: evt.text, ts: evt.time ?? 0 });
        break;
      }
      case 'toolCall':
        // callId 是调用与结果唯一的对账键：转录里工具卡靠它配对（缺了结果卡会另起一张）。
        seenCalls.add(evt.callId);
        entries.push({
          seq: base,
          kind: 'tool_call',
          text: evt.name,
          input: evt.argumentsText,
          toolCallId: evt.callId,
          ...dshSubagentToolCallMeta(evt.name, evt.argumentsText),
          ts: evt.time ?? 0,
        });
        break;
      case 'toolResult':
        // **孤儿结果剔除**：窗口里没有对应 toolCall 的结果，只可能来自两处 ——
        // ① 压缩器写的 surface 替换副本（`surfaceOp:{op:'replace'}`，原事件在窗口外）；
        // ② 窗口切在调用与结果之间。两者都没有工具名可显示，落到渲染层就是一张
        // 标题为 `tool` 的幽灵卡（实测某成员一次轮询里出现 27 张）。窗口已按 maxMessages
        // 抬高，② 基本不再发生；宁可少一张无名的卡，也不给用户看错标的工具行。
        if (!seenCalls.has(evt.callId)) break;
        // 已配对的结果即使正文为空也保留：它是「成功 / 失败但没有输出」的唯一终态
        // 信号（空 output 会经 buildTranscriptMessages 收口成 completed / failed），
        // 丢掉它会让工具卡永远停在 in_progress。
        // ok 取 isError 的反：转录 IR 用「成功」语义，免得每个消费端各翻一次。
        entries.push({
          seq: base,
          kind: 'tool_result',
          output: evt.text,
          toolCallId: evt.callId,
          ok: !evt.isError,
          ...pickStructuredEditPayload(dshPatchCardParts(evt.meta)),
          ts: evt.time ?? 0,
        });
        break;
      default:
        // 其余事件（turn/usage/投影/subagent 目录/审计类）与过程流无关。
        break;
    }
  }
  return { taskPrompt, entries };
}

/**
 * DSH 实测工具名 → 卡面 toolKind（词表与 claude/workflowTranscript.ts#mapToolKind 同口径）。
 *
 * 先按精确名判：`todo_write` / `job_output` 这类名字若落到下面的子串兜底，会被 `write`
 * 误判成 `edit` —— 把「写待办清单」画成文件改动。表外的名字（引擎新增工具、MCP 工具）
 * 才走子串族兜底，宁可粗分也不要整片落进 `other`。
 */
const DSH_TOOL_KINDS: Record<string, string> = {
  read: 'read',
  grep: 'search',
  glob: 'search',
  bash: 'execute',
  pwsh: 'execute',
  edit: 'edit',
  write: 'edit',
  apply_patch: 'edit',
  str_replace_editor: 'edit',
  web_search: 'fetch',
  web_fetch: 'fetch',
  // 编排 / 后台作业类：词表只有文件与检索语义，它们不落在任何一档，归 other。
  workflow: 'other',
  subagent: 'other',
  todo_write: 'other',
  job_output: 'other',
  job_kill: 'other',
};

/** 工具名 → 统一 toolKind（与主对话工具卡分派同口径，供渲染层折叠分组；`str_replace_editor view` 视为只读）。 */
export function mapDshToolKind(name: string, argumentsText?: string): string {
  if (isBuiltinMcpTool(name)) return 'other';
  const n = name.toLowerCase();
  if (n === 'str_replace_editor' && argumentsText && parseJsonObject(argumentsText)?.command === 'view') {
    return 'read';
  }
  const exact = DSH_TOOL_KINDS[n];
  if (exact !== undefined) return exact;
  if (n.includes('bash') || n.includes('shell') || n.includes('pwsh') || n.includes('command')) return 'execute';
  if (n.includes('edit') || n.includes('write')) return 'edit';
  if (n.includes('read')) return 'read';
  if (n.includes('grep') || n.includes('glob') || n.includes('search') || n.includes('find')) return 'search';
  if (n.includes('web') || n.includes('fetch')) return 'fetch';
  return 'other';
}

/** 抽取 DSH 子代理 `toolCall` 所需的 `toolKind` 与 `str_replace_editor view` 的文件路径。 */
export function dshSubagentToolCallMeta(
  name: string,
  argumentsText?: string,
): { toolKind: string; locations?: string[] } {
  const toolKind = mapDshToolKind(name, argumentsText);
  if (name.toLowerCase() === 'str_replace_editor' && toolKind === 'read' && argumentsText) {
    const p = parseJsonObject(argumentsText)?.path;
    if (typeof p === 'string' && p.trim()) return { toolKind, locations: [p.trim()] };
  }
  return { toolKind };
}
