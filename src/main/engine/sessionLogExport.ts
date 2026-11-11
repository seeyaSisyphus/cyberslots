/**
 * sessionLogExport — 会话诊断日志包导出（问题反馈用，只读不写引擎状态）。
 *
 * 与「导出为 Markdown」互补：那份给人读，这份给开发者定位问题用。单文件
 * JSON 打包：会话元数据 + 全量消息 + 本会话相关程序日志（main/renderer
 * JSONL 分片按 sessionId/engineSessionId/parentId 过滤，另收全部 warn/error
 * 兜底 —— 引擎适配器部分日志只带引擎侧 id）+ compat-audit 审计尾部 +
 * 运行环境 + 脱敏设置快照。
 * 机密红线：设置快照递归脱敏（同 logger 的 SENSITIVE_KEY 口径），
 * mcpServers/skills 只留 id 级摘要 —— 绝不带 apiKey/env/headers/args 出门。
 */

import { app, BrowserWindow, dialog } from 'electron';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import { DialogDirKey, rememberDirFrom, withRememberedDir } from '../dialogDir';
import type { SessionExportResult } from '@shared/ipc';
import type { AppSettings, SessionMeta, UnifiedMessage } from '@shared/types';

import { log, logDir } from '../log/logger';
import { safeFileName } from './sessionExport';

const SCHEMA = 'cyberslots-session-logs/1';
/** compat-audit 只带尾部样本（每指纹本就只落前几条，全量也不会大，仍设上限防意外）。 */
const COMPAT_AUDIT_TAIL = 500;
/** 单分片保留行数上限：超出丢弃最旧的（最近的上下文最有价值），头部留截断标记。 */
const MAX_LINES_PER_FILE = 4000;
/** 单行字符上限：日志本应只存摘要，超长说明调用侧违规，截断自保。 */
const MAX_LINE_CHARS = 16_384;
const SENSITIVE_KEY = /key|token|secret|password|authorization|credential/i;
const REDACTED = '<redacted>';
/** JSONL 行内 level 字段判定（本系统 buildLine 固定 JSON.stringify，无空格）。 */
const WARN_OR_ERROR = /"level":"(warn|error)"/;
const SHARD_NAME = /^(main|renderer)-\d{4}-\d{2}-\d{2}\.jsonl$/;

export interface SessionLogAppInfo {
  name: string;
  version: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  arch: string;
  locale: string;
  timezone: string;
  osType: string;
  osRelease: string;
  userData: string;
  /** 日志落盘级别：debug 开启时日志才含 debug 行，影响日志包的信息量解读。 */
  logFileLevel: 'debug' | 'info';
}

export interface SessionLogBundle {
  /** 运行期 wire 采集（默认关；开启时才有）—— 候选夹具，source=runtime-capture。 */
  engineWire?: { wire: string; snapshot: Record<string, unknown> };
  schema: typeof SCHEMA;
  exportedAt: string;
  app: SessionLogAppInfo;
  session: SessionMeta;
  messages: UnifiedMessage[];
  settings: Record<string, unknown>;
  /** 过滤口径 + 各分片命中的原始行（保留文件名便于对时间线）。 */
  logs: { matchIds: string[]; files: Record<string, string[]> };
  compatAudit: string[];
}

/** 收集运行环境摘要（electron app 依赖收拢在此，纯函数测试可注入假值）。 */
export function collectAppInfo(): SessionLogAppInfo {
  return {
    name: 'CyberSlots',
    version: app.getVersion(),
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    node: process.versions.node ?? '',
    platform: process.platform,
    arch: process.arch,
    locale: app.getLocale(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? '',
    osType: os.type(),
    osRelease: os.release(),
    userData: app.getPath('userData'),
    logFileLevel: process.env.CS_LOG_LEVEL === 'debug' ? 'debug' : 'info',
  };
}

/**
 * 设置快照脱敏：递归打码敏感字段名（apiKey/titleGen.apiKey 等
 * 全部命中 /key/i）；mcpServers 的 transport（command/args/env/url/headers）
 * 可能夹带密钥，整块不带走只留 id 级摘要。
 */
export function redactSettingsSnapshot(settings: AppSettings): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(settings)) as Record<string, unknown>;
  if (Array.isArray(clone.mcpServers)) {
    clone.mcpServers = (clone.mcpServers as Array<Record<string, unknown>>).map((s) => ({
      id: s.id,
      name: s.name,
      builtin: s.builtin,
      engines: s.engines,
    }));
  }
  if (Array.isArray(clone.skills)) {
    clone.skills = (clone.skills as Array<Record<string, unknown>>).map((s) => ({ id: s.id, name: s.name }));
  }
  return redactDeep(clone) as Record<string, unknown>;
}

function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redactDeep(v, depth + 1);
  }
  return out;
}

/**
 * 分片日志过滤：保留含任一 matchId（app sessionId / 引擎侧 sessionId /
 * fork 父会话 id）的行 + 全部 warn/error 行（部分故障日志不带会话 id，兜底
 * 上下文）。每分片超出上限丢最旧的，头部留截断标记；单行超长截断。
 */
export function filterSessionLogLines(
  files: Record<string, string[]>,
  matchIds: string[],
  maxLinesPerFile = MAX_LINES_PER_FILE,
  maxLineChars = MAX_LINE_CHARS,
): Record<string, string[]> {
  const ids = matchIds.filter(Boolean);
  const out: Record<string, string[]> = {};
  for (const [name, lines] of Object.entries(files)) {
    const kept = lines
      .filter((line) => ids.some((id) => line.includes(id)) || WARN_OR_ERROR.test(line))
      .map((line) => (line.length > maxLineChars ? `${line.slice(0, maxLineChars)}…` : line));
    if (kept.length > maxLinesPerFile) {
      const dropped = kept.length - maxLinesPerFile;
      out[name] = [`"${dropped} earlier line(s) truncated"`, ...kept.slice(-maxLinesPerFile)];
    } else {
      out[name] = kept;
    }
  }
  return out;
}

/** 组装诊断日志包（纯函数；IO 由 exportSessionLogBundle 负责）。 */
export function buildSessionLogBundle(input: {
  appInfo: SessionLogAppInfo;
  meta: SessionMeta;
  messages: UnifiedMessage[];
  settings: AppSettings;
  logFiles: Record<string, string[]>;
  compatAudit: string[];
  engineWire?: { wire: string; snapshot: Record<string, unknown> };
}): SessionLogBundle {
  const matchIds = [input.meta.id, input.meta.engineSessionId, input.meta.parentId].filter(
    (x): x is string => typeof x === 'string' && x.length > 0,
  );
  return {
    schema: SCHEMA,
    exportedAt: new Date().toISOString(),
    app: input.appInfo,
    session: input.meta,
    messages: input.messages,
    settings: redactSettingsSnapshot(input.settings),
    logs: { matchIds, files: filterSessionLogLines(input.logFiles, matchIds) },
    compatAudit: input.compatAudit.slice(-COMPAT_AUDIT_TAIL),
    ...(input.engineWire === undefined ? {} : { engineWire: input.engineWire }),
  };
}

/** 读 logDir 下全部 main-/renderer- 分片，按文件名排序（时间线可读）。 */
function readLogShards(): Record<string, string[]> {
  const dir = logDir();
  const files = readdirSync(dir)
    .filter((f) => SHARD_NAME.test(f))
    .sort();
  const out: Record<string, string[]> = {};
  for (const f of files) {
    try {
      out[f] = readFileSync(join(dir, f), 'utf8').split('\n').filter((line) => line.trim().length > 0);
    } catch {
      /* 单分片读失败跳过，不阻塞导出 */
    }
  }
  return out;
}

function readCompatAuditTail(): string[] {
  try {
    return readFileSync(join(logDir(), 'compat-audit.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);
  } catch {
    return [];
  }
}

/** 弹保存对话框并写入诊断日志包；canceled/错误均结构化返回。 */
export async function exportSessionLogBundle(
  parent: BrowserWindow | undefined,
  meta: SessionMeta,
  messages: UnifiedMessage[],
  settings: AppSettings,
  engineWire?: { wire: string; snapshot: Record<string, unknown> },
): Promise<SessionExportResult> {
  try {
    const bundle = buildSessionLogBundle({
      appInfo: collectAppInfo(),
      meta,
      messages,
      settings,
      logFiles: readLogShards(),
      compatAudit: readCompatAuditTail(),
      ...(engineWire === undefined ? {} : { engineWire }),
    });
    const json = JSON.stringify(bundle, null, 2);
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const options = {
      title: 'Export session logs',
      // 同 sessionExport：Electron 43 起需自记目录（见 dialogDir 模块注释）。
      ...withRememberedDir(DialogDirKey.ExportSessionLogs, join(app.getPath('documents'), `${safeFileName(meta.title)}-logs-${stamp}.json`)),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    };
    const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return { canceled: true };
    rememberDirFrom(DialogDirKey.ExportSessionLogs, result);
    writeFileSync(result.filePath, json, 'utf8');
    const bytes = Buffer.byteLength(json, 'utf8');
    log.info('session', 'session log bundle exported', { sessionId: meta.id, path: result.filePath, bytes });
    return { canceled: false, path: result.filePath, bytes };
  } catch (err) {
    log.warn('session', 'session log bundle export failed', { sessionId: meta.id }, err);
    return { canceled: false, error: err instanceof Error ? err.message : String(err) };
  }
}
