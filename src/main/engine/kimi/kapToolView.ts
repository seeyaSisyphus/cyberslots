/**
 * legacy（KAP 2.3.x）工具卡展示纯函数 — 从 KimiKapAdapter 原样下沉。
 *
 * 这里的 4000 字截断只服务 legacy 路径；v2 数据层全文走 kapCommon.stringifyOutputFull。
 * `displayView` 刻意留在 adapter：它是 `captureTaskPrompt` 的唯一真实调用点，
 * 搬走会丢掉子代理任务卡的源码证据（契约 189 / capability parity）。
 */

import type { PlanEntry, ToolCallContent } from '@shared/types';
import { cleanGoalObjective } from '@shared/goal';
import { L } from '../../i18n';
import { asRecord } from './kapCommon';

type Json = Record<string, unknown>;

/** legacy 工具输出摘录：字符串/JSON 均 4000 字符封顶（v2 禁用本函数）。 */
export function stringifyOutput(output: unknown): string | undefined {
  if (output == null) return undefined;
  if (typeof output === 'string') return output.length > 4000 ? `${output.slice(0, 4000)}…` : output;
  try {
    const s = JSON.stringify(output);
    return s.length > 4000 ? `${s.slice(0, 4000)}…` : s;
  } catch {
    return String(output);
  }
}

/** TodoList display → 计划面板条目（done→completed，未知状态安全回落 pending）。 */
export function mapTodoEntries(raw: unknown): PlanEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return (raw as Json[]).map((item) => {
    const status = String(item.status ?? 'pending');
    return {
      content: String(item.title ?? ''),
      status: status === 'done' ? 'completed' : status === 'in_progress' ? 'in_progress' : 'pending',
    };
  });
}

/** 各 display.kind 的单行摘要；Map 而非普通对象，避免 kind 命中原型键。 */
const SUMMARY_BY_KIND = new Map<string, (d: Json) => string>([
  ['command', (d) => String(d.command ?? '')],
  ['file_io', (d) => `${String(d.operation ?? '')} ${String(d.path ?? '')}`.trim()],
  ['diff', (d) => `edit ${String(d.path ?? '')}`],
  ['search', (d) => `search ${String(d.query ?? '')}`],
  ['url_fetch', (d) => String(d.url ?? '')],
  ['agent_call', (d) => `${L('子代理', 'Subagent')} ${String(d.agent_name ?? '')}`],
  ['skill_call', (d) => `skill ${String(d.skill_name ?? '')}`],
  ['plan_review', () => L('退出计划评审', 'Exit plan review')],
  ['goal_start', (d) => `${L('启动 Goal：', 'Start Goal: ')}${cleanGoalObjective(String(d.objective ?? ''))}`],
]);

/** display 块的单行摘要（审批卡标题用）。 */
export function displaySummary(raw: unknown): string {
  if (raw == null) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw !== 'object') return String(raw);
  const d = asRecord(raw);
  if (!d) return '';
  const kind = String(d.kind ?? '');
  return SUMMARY_BY_KIND.get(kind)?.(d) ?? kind;
}


/** 工具卡投影（displayView 的非 agent_call 分支）。agent_call 留在 adapter：
 *  它是 `captureTaskPrompt` 的唯一真实调用点（契约 189 / capability parity）。 */
export interface KapToolView {
  title?: string;
  toolKind?: string;
  content?: ToolCallContent;
  locations?: string[];
}

/** 结构化 ToolInputDisplay → 工具卡投影（标题/diff/位置）；agent_call 由 adapter 处理。 */
export function displayViewCore(display: Record<string, unknown> | undefined): KapToolView {
  if (!display) return {};
  const kind = String(display.kind ?? '');
  switch (kind) {
    case 'command':
      // title 走展示标签（调用侧再清洗）；command 留引擎上报的原始命令行供展开区查。
      return { title: String(display.command ?? ''), toolKind: 'execute', content: { command: String(display.command ?? '') } };
    case 'file_io': {
      const path = String(display.path ?? '');
      const op = String(display.operation ?? '');
      const view: KapToolView = {
        title: `${op} ${path}`.trim(),
        toolKind: op === 'read' ? 'read' : op === 'glob' || op === 'grep' ? 'search' : 'edit',
        locations: path ? [path] : undefined,
      };
      if (display.before != null || display.after != null) {
        // 行数补算（+N/−N）不在此做：本 content 经 buildToolContent 下发，由 builder
        // 在 diff 两侧有正文时统一 fillEditCounts（口径与 claude/omp/dsh 同一处）。
        view.content = {
          diff: {
            path,
            oldText: display.before == null ? undefined : String(display.before),
            newText: display.after == null ? undefined : String(display.after),
          },
        };
      }
      return view;
    }
    case 'diff': {
      const path = String(display.path ?? '');
      // 同上：行数补算交给下游 buildToolContent。
      const content: ToolCallContent = {
        diff: { path, oldText: String(display.before ?? ''), newText: String(display.after ?? '') },
      };
      return {
        title: `edit ${path}`,
        toolKind: 'edit',
        locations: path ? [path] : undefined,
        content,
      };
    }
    case 'search':
      return { title: `search ${String(display.query ?? '')}`, toolKind: 'search' };
    case 'url_fetch':
      return { title: String(display.url ?? ''), toolKind: 'fetch' };
    case 'skill_call':
      return { title: `skill ${String(display.skill_name ?? '')}` };
    case 'plan_review':
      return { title: L('计划评审', 'Plan review'), content: { text: String(display.plan ?? '') } };
    case 'goal_start':
      return { title: `${L('Goal 启动确认：', 'Goal start confirmation: ')}${cleanGoalObjective(String(display.objective ?? ''))}` };
    default:
      return {};
  }
}
