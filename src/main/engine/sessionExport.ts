/**
 * sessionExport — 单会话 Markdown 导出（只读，不写任何引擎状态）。
 *
 * 设计目标与 ws-b 的 conversation export 相同：用户能把完整对话带走。
 * 这里按 cyberslots 自己的 UnifiedMessage 模型原生重写，不搬上游代码。
 */

import { app, BrowserWindow, dialog } from 'electron';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { SessionMeta, UnifiedMessage } from '@shared/types';

export interface SessionExportResult {
  canceled: boolean;
  path?: string;
  bytes?: number;
  error?: string;
}

const TOOL_KIND_LABEL: Record<string, string> = {
  read: 'Read',
  edit: 'Edit',
  search: 'Search',
  execute: 'Execute',
  fetch: 'Fetch',
  think: 'Think',
  other: 'Tool',
};

export function safeFileName(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim();
  return (cleaned || 'cyberslots-chat').slice(0, 80);
}

function isoTime(ms: number): string {
  return new Date(ms).toISOString();
}

function attachmentsBlock(paths?: string[]): string {
  if (!paths || paths.length === 0) return '';
  return paths.map((p) => `- 📎 ${p}`).join('\n');
}

function toolSummary(m: Extract<UnifiedMessage, { kind: 'tool_call' }>): string {
  const name = m.toolName ?? m.toolKind ?? 'tool';
  const title = m.title ? ` · ${m.title}` : '';
  const status = m.status === 'completed' ? '' : ` [${m.status}]`;
  const text = m.content?.text ? `\n\n${String(m.content.text).slice(0, 4000)}` : '';
  return `${TOOL_KIND_LABEL[m.toolKind] ?? 'Tool'}: ${name}${title}${status}${text}`;
}

function permissionSummary(m: Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }>): string {
  const answered = m.answeredOptionId !== undefined || (m.kind === 'ask_user' && m.answeredOptionIds !== undefined) ? ' (answered)' : ' (pending)';
  if (m.kind === 'permission') return `Permission: ${m.title}${answered}`;
  return `Question: ${m.question}${answered}`;
}

/** 把统一消息流序列化为可读 Markdown（含工具/审批/计划/思考摘要）。 */
export function buildSessionMarkdown(meta: SessionMeta, messages: UnifiedMessage[]): string {
  const lines: string[] = [];
  lines.push(`# ${meta.title || 'CyberSlots chat'}`);
  lines.push('');
  lines.push(`- Session: \`${meta.id}\``);
  lines.push(`- Engine: ${meta.engine}`);
  lines.push(`- Mode: ${meta.chatMode === 'work' ? `work (${meta.cwd || 'n/a'})` : 'chat'}`);
  lines.push(`- Exported: ${new Date().toISOString()}`);
  lines.push('');
  for (const m of messages) {
    switch (m.kind) {
      case 'user': {
        lines.push('## User');
        if (m.steer) lines.push('> _steered while the turn was running_');
        lines.push('');
        lines.push(m.text || '(attachments only)');
        const att = attachmentsBlock(m.attachments);
        if (att) {
          lines.push('');
          lines.push(att);
        }
        lines.push('');
        break;
      }
      case 'text':
        if (m.planDoc) lines.push('### Plan');
        else lines.push('## Assistant');
        lines.push('');
        lines.push(m.text);
        lines.push('');
        break;
      case 'thinking':
        lines.push('<details>');
        lines.push('<summary>Thinking</summary>');
        lines.push('');
        lines.push(m.text);
        lines.push('');
        lines.push('</details>');
        lines.push('');
        break;
      case 'plan':
        lines.push('### Plan');
        lines.push('');
        for (const entry of m.entries) {
          lines.push(`- [${entry.status}] ${entry.content}${entry.priority ? ` · ${entry.priority}` : ''}`);
        }
        lines.push('');
        break;
      case 'tool_call':
        lines.push('### Tool');
        lines.push('');
        lines.push('```');
        lines.push(toolSummary(m));
        lines.push('```');
        lines.push('');
        break;
      case 'permission':
      case 'ask_user':
        lines.push('### Approval');
        lines.push('');
        lines.push(permissionSummary(m));
        lines.push('');
        break;
      case 'error':
        lines.push('### Error');
        lines.push('');
        lines.push(m.message);
        lines.push('');
        break;
      case 'system':
        if (m.text.trim()) {
          lines.push('### System');
          lines.push('');
          lines.push(m.text);
          lines.push('');
        }
        break;
      default:
        break;
    }
  }
  return lines.join('\n').trimEnd() + '\n';
}

/** 弹保存对话框并写入 Markdown；canceled/错误均结构化返回。 */
export async function exportSessionToMarkdown(
  parent: BrowserWindow | undefined,
  meta: SessionMeta,
  messages: UnifiedMessage[],
): Promise<SessionExportResult> {
  try {
    const options = {
      title: 'Export chat',
      defaultPath: join(app.getPath('documents'), `${safeFileName(meta.title)}.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    };
    const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return { canceled: true };
    const markdown = buildSessionMarkdown(meta, messages);
    writeFileSync(result.filePath, markdown, 'utf8');
    return { canceled: false, path: result.filePath, bytes: Buffer.byteLength(markdown, 'utf8') };
  } catch (err) {
    return { canceled: false, error: err instanceof Error ? err.message : String(err) };
  }
}
