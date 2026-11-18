/**
 * Claude Code Workflow 子代理转录读取（主进程）。
 *
 * 数据源：Workflow 工具 `async_launched` 回执里的 `transcriptDir`（引擎下发的绝对路径），
 * 目录下每个子代理一份 `agent-<agentId>.jsonl`（agentId 与 `workflow_agent` 事件的 agentId
 * 逐字相同）。行结构见 `parseWorkflowAgentTranscript` 注释。
 *
 * **安全模型（评审收敛：不做路径重建）**：不信任 `transcriptDir` 指向任意路径 ——
 * ① agentId 走严格字符集白名单（无分隔符、无 `..`）；② 只读**固定文件名** `agent-<id>.jsonl`；
 * ③ `realpath` 后校验 basename 形态且必须是文件。三者合取即足以杜绝 `../` 逃逸，
 * 无需（且刻意不做）cwd→slug 路径重建 —— 重建对 worktree / 迁移会话会失配，反而制造误判。
 */
import { realpath, stat, readFile, open } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { isBuiltinMcpTool } from '@shared/mcpToolName';
import type { SubagentTranscriptEntry, WorkflowAgentTranscript } from '@shared/types';
import { parseClaudeWireLine } from './dialect/wireParse';

/** agentId 严格白名单：实测 76/76 全为 `[A-Za-z0-9-]+`；任何分隔符 / 点号一律拒绝。 */
const AGENT_ID_RE = /^[A-Za-z0-9-]+$/;
/** 单份转录字节上限（超出只读尾部窗口，防 12MB 级文件阻塞主进程）。 */
const MAX_READ_BYTES = 4 * 1024 * 1024;
/** 尾部窗口条目数（与渲染层 `SUBAGENT_TRANSCRIPT_WINDOW` 同量级；避免整份经 IPC/RPC 下发）。 */
const TAIL_ENTRIES = 400;

/** 纯函数：把 `agent-<id>.jsonl` 全文解析成转录条目（可单测，无 IO）。 */
export function parseWorkflowAgentTranscript(text: string): {
  taskPrompt?: string;
  entries: SubagentTranscriptEntry[];
} {
  const entries: SubagentTranscriptEntry[] = [];
  let taskPrompt: string | undefined;
  let seq = 0;
  let lastTs = 0;
  const tsOf = (v: unknown): number => {
    const s = typeof v === 'string' ? v : '';
    const t = s ? Date.parse(s) : NaN;
    return Number.isFinite(t) ? t : lastTs;
  };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec: Record<string, unknown>;
    try {
      rec = parseClaudeWireLine(line);
    } catch {
      // 运行中半行 / 坏行：静默跳过（文件是流式追加的，末尾常有不完整行）。
      continue;
    }
    const type = String(rec.type ?? '');
    if (type === 'attachment') continue; // 附件行与对话过程无关
    const ts = tsOf(rec.timestamp);
    lastTs = ts;
    const message = rec.message as Record<string, unknown> | undefined;
    const content = message?.content;
    const role = String(message?.role ?? '');
    // 首条 user 文本（string 形态）= 派发任务书，不产条目（由卡面「任务」段承载）。
    // 判据只认 `role === 'user'`（**不叠加顶层 `type` 全等** —— 顶层 type 是信封字段，
    // 引擎改版去掉它会让任务书静默丢失且该行被 continue 吞掉；role 才是语义权威）。
    if (role === 'user' && typeof content === 'string') {
      if (taskPrompt == null) taskPrompt = content;
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<Record<string, unknown>>) {
      const bt = String(block?.type ?? '');
      if (bt === 'text' && role === 'assistant') {
        const t = String(block.text ?? '');
        if (t) entries.push({ seq: seq++, kind: 'text', text: t, ts });
      } else if (bt === 'thinking' && role === 'assistant') {
        const t = String(block.thinking ?? '');
        if (t) entries.push({ seq: seq++, kind: 'think', text: t, ts });
      } else if (bt === 'tool_use') {
        entries.push({
          seq: seq++,
          kind: 'tool_call',
          text: String(block.name ?? ''),
          input: block.input == null ? undefined : safeJson(block.input),
          toolCallId: str(block.id),
          toolKind: mapToolKind(String(block.name ?? '')),
          ts,
        });
      } else if (bt === 'tool_result') {
        entries.push({
          seq: seq++,
          kind: 'tool_result',
          output: blockContentText(block.content),
          toolCallId: str(block.tool_use_id),
          ok: block.is_error === true ? false : true,
          ts,
        });
      }
    }
  }
  return { taskPrompt, entries };
}

/** 读一份子代理转录。任何失败都降级为 `{entries:[]}` + 明确标记，绝不抛。 */
export async function readWorkflowAgentTranscript(
  transcriptDir: string,
  agentId: string,
): Promise<WorkflowAgentTranscript> {
  if (!AGENT_ID_RE.test(agentId)) return { entries: [], unavailable: true };
  const file = join(transcriptDir, `agent-${agentId}.jsonl`);
  try {
    const real = await realpath(file);
    if (basename(real) !== `agent-${agentId}.jsonl`) return { entries: [], unavailable: true };
    const st = await stat(real);
    if (!st.isFile()) return { entries: [], unavailable: true };
    if (st.size > MAX_READ_BYTES) {
      // 超限：**真正只读尾部**（此前实现整份 readFile 再 slice，字节上限形同虚设 ——
      // 12MB 级文件仍会整份进内存阻塞主进程）。丢首行（可能被截断）后解析，如实标 tooLarge。
      const fh = await open(real, 'r');
      try {
        const start = st.size - MAX_READ_BYTES;
        const buf = Buffer.allocUnsafe(MAX_READ_BYTES);
        await fh.read(buf, 0, MAX_READ_BYTES, start);
        const text = buf.toString('utf8');
        const nl = text.indexOf('\n');
        const parsed = parseWorkflowAgentTranscript(nl >= 0 ? text.slice(nl + 1) : text);
        return { ...parsed, entries: parsed.entries.slice(-TAIL_ENTRIES), tooLarge: true };
      } finally {
        await fh.close();
      }
    }
    return parseWorkflowAgentTranscript(await readFile(real, 'utf8'));
  } catch {
    return { entries: [], missing: true };
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}
function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
/** tool_result 的 content 可能是 string 或 block 数组，统一抽成正文。 */
function blockContentText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return (c as Array<Record<string, unknown>>)
      .map((b) => (typeof b?.text === 'string' ? b.text : ''))
      .join('');
  }
  return '';
}
/** 工具名 → 统一 toolKind（与主对话 ShellCard/ToolLine 分派同口径）。 */
export function mapToolKind(name: string): string {
  if (isBuiltinMcpTool(name)) return 'other';
  const n = name.toLowerCase();
  if (n === 'bash' || n === 'shell' || n.includes('command')) return 'execute';
  if (n === 'edit' || n === 'write' || n === 'str_replace_editor' || n.includes('edit') || n.includes('write')) return 'edit';
  if (n === 'read' || n.includes('read')) return 'read';
  if (n === 'grep' || n === 'glob' || n.includes('search') || n.includes('find')) return 'search';
  if (n === 'webfetch' || n === 'websearch' || n.includes('fetch')) return 'fetch';
  return 'other';
}
