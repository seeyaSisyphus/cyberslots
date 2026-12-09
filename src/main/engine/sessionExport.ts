/**
 * sessionExport — 单会话 Markdown 导出（只读，不写任何引擎状态）。
 *
 * 设计目标与 ws-b 的 conversation export 相同：用户能把完整对话带走。
 * 这里按 cyberslots 自己的 UnifiedMessage 模型原生重写，不搬上游代码。
 */

import { app, BrowserWindow, dialog } from 'electron';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { DialogDirKey, rememberDirFrom, withRememberedDir } from '../dialogDir';
import { mainLang } from '../i18n';
import { serializeSelections } from '@shared/selectionChips';
import { formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import { formatSessionLinkReturnPlainText, parseSessionLinkReturnEnvelope } from '@shared/sessionLinkReturn';
import type { SessionMeta, UnifiedMessage } from '@shared/types';

export interface SessionExportResult {
  canceled: boolean;
  path?: string;
  bytes?: number;
  error?: string;
}

export interface SessionExportOptions {
  format?: 'markdown' | 'json' | 'text';
  includeThinking?: boolean;
  includeTools?: boolean;
}

export function exportFormatExtension(format?: string): string {
  if (format === 'json') return 'json';
  if (format === 'text') return 'txt';
  return 'md';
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
  // 工具正文**全文导出**（2026-09-23 去截断；旧口径 slice(0, 4000) 已删）——
  // 「用户能把完整对话带走」是导出的设计目标，截断与目标直接冲突。
  const text = m.content?.text ? `\n\n${String(m.content.text)}` : '';
  return `${TOOL_KIND_LABEL[m.toolKind] ?? 'Tool'}: ${name}${title}${status}${text}`;
}

function permissionSummary(m: Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }>): string {
  const answered = m.answeredOptionId !== undefined || (m.kind === 'ask_user' && m.answeredOptionIds !== undefined) ? ' (answered)' : ' (pending)';
  if (m.kind === 'permission') return `Permission: ${m.title}${answered}`;
  return `Question: ${m.question}${answered}`;
}

/** 把统一消息流序列化为可读 Markdown（含工具/审批/计划/思考摘要）。 */
export function buildSessionMarkdown(
  meta: SessionMeta,
  messages: UnifiedMessage[],
  options?: SessionExportOptions,
): string {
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
        const parsedReturn = parseSessionLinkReturnEnvelope(m.text);
        if (parsedReturn) {
          lines.push('### Cross-session Return');
          lines.push('');
          lines.push(formatSessionLinkReturnPlainText(parsedReturn, { prefix: 'Returned from' }));
          lines.push('');
          break;
        }
        lines.push('## User');
        if (m.steer) lines.push('> _steered while the turn was running_');
        lines.push('');
        const expanded = formatSessionLinkPlainText(m.text, m.sessionLinks);
        const body = expanded
          ? expanded
          : m.selections?.length
            ? serializeSelections(m.selections, mainLang()).trim()
            : '(attachments only)';
        lines.push(body);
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
        if (options?.includeThinking === false) break;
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
        if (options?.includeTools === false) break;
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

/** 把统一消息流序列化为格式化 JSON。 */
export function buildSessionJson(
  meta: SessionMeta,
  messages: UnifiedMessage[],
  options?: SessionExportOptions,
): string {
  const filtered = messages.filter((m) => {
    if (options?.includeThinking === false && m.kind === 'thinking') return false;
    if (options?.includeTools === false && m.kind === 'tool_call') return false;
    return true;
  });
  return JSON.stringify(
    {
      version: 1,
      exportedAt: new Date().toISOString(),
      session: {
        id: meta.id,
        title: meta.title,
        engine: meta.engine,
        chatMode: meta.chatMode,
        cwd: meta.cwd,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
      },
      messages: filtered,
    },
    null,
    2,
  );
}

/** 把统一消息流序列化为结构清晰的纯文本聊天记录。 */
export function buildSessionPlainText(
  meta: SessionMeta,
  messages: UnifiedMessage[],
  options?: SessionExportOptions,
): string {
  const lines: string[] = [];
  lines.push('================================================================');
  lines.push(meta.title || 'CyberSlots chat');
  lines.push(`Session: ${meta.id} | Engine: ${meta.engine} | ${new Date().toISOString()}`);
  lines.push('================================================================');
  lines.push('');
  for (const m of messages) {
    switch (m.kind) {
      case 'user': {
        const parsedReturn = parseSessionLinkReturnEnvelope(m.text);
        if (parsedReturn) {
          lines.push('[Cross-session Return]');
          lines.push(formatSessionLinkReturnPlainText(parsedReturn, { prefix: 'Returned from' }));
          lines.push('');
          break;
        }
        lines.push('[User]');
        if (m.steer) lines.push('(steered while the turn was running)');
        const expanded = formatSessionLinkPlainText(m.text, m.sessionLinks);
        const body = expanded
          ? expanded
          : m.selections?.length
            ? serializeSelections(m.selections, mainLang()).trim()
            : '';
        if (body) lines.push(body);
        if (m.attachments?.length) lines.push(`Attachments: ${m.attachments.join(', ')}`);
        lines.push('');
        break;
      }
      case 'text':
        lines.push(m.planDoc ? '[Plan]' : '[Assistant]');
        lines.push(m.text);
        lines.push('');
        break;
      case 'thinking':
        if (options?.includeThinking === false) break;
        lines.push('[Thinking]');
        lines.push(m.text);
        lines.push('');
        break;
      case 'tool_call':
        if (options?.includeTools === false) break;
        lines.push(`[Tool: ${m.toolName ?? m.toolKind ?? 'tool'}${m.title ? ` · ${m.title}` : ''}]`);
        if (m.content?.text) {
          // 全文（旧口径 slice(0, 1000) 已删，2026-09-23 去截断）。
          lines.push(String(m.content.text));
        }
        lines.push('');
        break;
      case 'plan':
        lines.push('[Plan]');
        for (const entry of m.entries) {
          lines.push(`- [${entry.status}] ${entry.content}${entry.priority ? ` · ${entry.priority}` : ''}`);
        }
        lines.push('');
        break;
      case 'permission':
      case 'ask_user':
        lines.push(`[Approval: ${permissionSummary(m)}]`);
        lines.push('');
        break;
      case 'error':
        lines.push(`[Error: ${m.message}]`);
        lines.push('');
        break;
      case 'system':
        if (m.text.trim()) {
          lines.push(`[System: ${m.text}]`);
          lines.push('');
        }
        break;
      default:
        break;
    }
  }
  return lines.join('\n').trimEnd() + '\n';
}

/** 统一导出派发：根据 format 输出对应字符串内容。 */
export function buildSessionExportContent(
  meta: SessionMeta,
  messages: UnifiedMessage[],
  options?: SessionExportOptions,
): string {
  const format = options?.format ?? 'markdown';
  if (format === 'json') {
    return buildSessionJson(meta, messages, options);
  }
  if (format === 'text') {
    return buildSessionPlainText(meta, messages, options);
  }
  return buildSessionMarkdown(meta, messages, options);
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
      // Electron 43 起不传 defaultPath 会强制从「下载」目录起且不再记忆上次目录；
      // 这里默认给「文档」并回填上次导出目录（见 dialogDir 模块注释）。
      ...withRememberedDir(DialogDirKey.ExportSessionMarkdown, join(app.getPath('documents'), `${safeFileName(meta.title)}.md`)),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    };
    const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return { canceled: true };
    rememberDirFrom(DialogDirKey.ExportSessionMarkdown, result);
    const markdown = buildSessionMarkdown(meta, messages);
    writeFileSync(result.filePath, markdown, 'utf8');
    return { canceled: false, path: result.filePath, bytes: Buffer.byteLength(markdown, 'utf8') };
  } catch (err) {
    return { canceled: false, error: err instanceof Error ? err.message : String(err) };
  }
}
