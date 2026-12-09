/**
 * compactionReadersAsync — 全异步原生压缩摘要读取器（零 `fs.*Sync`，零反向依赖 `engine/`）。
 *
 * 读取策略：
 * 1. 先检查主进程消息流首条 user 消息中内嵌的 `<compaction_summary>`（跨引擎交接生成）；
 * 2. 若目标会话持有 `engineSessionId`，按引擎异步读取原生转录末尾的压缩边界条目，
 *    并使用 `BoundedLruCache`（按 `sessionId + mtimeMs + size` 作键）缓存结果避免重复解析。
 */

import { promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BoundedLruCache } from '@shared/boundedCache';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import type { SessionLinkCompactionPort } from './ports';

const SUMMARY_OPEN = '<compaction_summary>';
const SUMMARY_CLOSE = '</compaction_summary>';

interface CachedSummary {
  stamp: string;
  summary?: string;
}

const summaryCache = new BoundedLruCache<string, CachedSummary>({
  maxEntries: 64,
  maxBytes: 512 * 1024,
  sizeOf: (key, value) => key.length + (value.summary?.length ?? 0) + 64,
});

function extractEmbeddedSummary(messages: readonly UnifiedMessage[]): string | undefined {
  for (const m of messages) {
    if (m.kind !== 'user' || !m.text) continue;
    const open = m.text.indexOf(SUMMARY_OPEN);
    if (open < 0) continue;
    const close = m.text.indexOf(SUMMARY_CLOSE, open + SUMMARY_OPEN.length);
    if (close < 0) continue;
    const body = m.text.slice(open + SUMMARY_OPEN.length, close).trim();
    if (body) return body;
  }
  return undefined;
}

function extractBlocksText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (
      (rec.type === 'text' || rec.type === 'input_text' || rec.type === 'output_text') &&
      typeof rec.text === 'string' &&
      rec.text.trim()
    ) {
      parts.push(rec.text.trim());
    }
  }
  return parts.join('\n\n').trim();
}

function parseJsonlCompactSummary(raw: string): string | undefined {
  const lines = raw.split(/\r?\n/);
  let latest: string | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (obj.isCompactSummary === true) {
      const msg = obj.message as Record<string, unknown> | undefined;
      const t = extractBlocksText(msg?.content);
      if (t) latest = t;
      continue;
    }
    if (obj.type === 'compaction' && typeof obj.summary === 'string' && obj.summary.trim()) {
      latest = obj.summary.trim();
      continue;
    }
    if (obj.type === 'compacted' && obj.payload && typeof obj.payload === 'object') {
      const payload = obj.payload as Record<string, unknown>;
      const direct = typeof payload.message === 'string' ? payload.message.trim() : '';
      const fromHist =
        !direct && Array.isArray(payload.replacement_history)
          ? payload.replacement_history
              .map((it) =>
                it && typeof it === 'object'
                  ? extractBlocksText((it as Record<string, unknown>).content)
                  : '',
              )
              .filter(Boolean)
              .join('\n\n')
              .trim()
          : '';
      if (direct || fromHist) latest = direct || fromHist;
    }
  }
  return latest;
}

async function readIfExists(file: string): Promise<{ stamp: string; raw: string } | undefined> {
  try {
    const st = await fsp.stat(file);
    const stamp = `${st.mtimeMs}:${st.size}`;
    const cached = summaryCache.get(file);
    if (cached && cached.stamp === stamp) {
      return { stamp, raw: '' };
    }
    // 超过 16MB 的巨型原生转录不盲目整文件读入内存（回落尾部 256KB）
    if (st.size > 16 * 1024 * 1024) {
      const fh = await fsp.open(file, 'r');
      try {
        const len = Math.min(256 * 1024, st.size);
        const buf = Buffer.allocUnsafe(len);
        await fh.read(buf, 0, len, Math.max(0, st.size - len));
        return { stamp, raw: buf.toString('utf8') };
      } finally {
        await fh.close();
      }
    }
    const raw = await fsp.readFile(file, 'utf8');
    return { stamp, raw };
  } catch {
    return undefined;
  }
}

async function locateTranscriptFile(meta: SessionMeta): Promise<string | undefined> {
  const sid = meta.engineSessionId;
  if (!sid || !/^[A-Za-z0-9_-]+$/.test(sid)) return undefined;
  const home = homedir();

  // Claude transcript: $CLAUDE_CONFIG_DIR/projects/<slug>/<sid>.jsonl
  const claudeRoot = join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude'), 'projects');
  if (meta.cwd) {
    const slug = meta.cwd.replace(/[^a-zA-Z0-9]/g, '-');
    const direct = join(claudeRoot, slug, `${sid}.jsonl`);
    try {
      await fsp.access(direct);
      return direct;
    } catch {
      /* fallback scan */
    }
  }
  try {
    const dirs = await fsp.readdir(claudeRoot);
    for (const d of dirs.slice(0, 80)) {
      const cand = join(claudeRoot, d, `${sid}.jsonl`);
      try {
        await fsp.access(cand);
        return cand;
      } catch {
        /* continue */
      }
    }
  } catch {
    /* ignore */
  }

  // OMP session logs: ~/.omp/agent/sessions/<slug>/*_<sid>.jsonl
  const ompRoot = join(home, '.omp', 'agent', 'sessions');
  try {
    const dirs = await fsp.readdir(ompRoot);
    const suffix = `_${sid}.jsonl`;
    for (const d of dirs.slice(0, 60)) {
      const files = await fsp.readdir(join(ompRoot, d)).catch(() => []);
      const hit = files.find((f) => f === `${sid}.jsonl` || f.endsWith(suffix));
      if (hit) return join(ompRoot, d, hit);
    }
  } catch {
    /* ignore */
  }

  // Codex rollout logs: $CODEX_HOME/sessions/**/rollout-...-<threadId>.jsonl (bounded walk)
  const codexRoot = join(process.env.CODEX_HOME?.trim() || join(home, '.codex'), 'sessions');
  try {
    const stack: string[] = [codexRoot];
    let scanned = 0;
    const suffix = `-${sid}.jsonl`;
    const exact = `${sid}.jsonl`;
    while (stack.length > 0 && scanned < 256) {
      const dir = stack.pop()!;
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        const full = join(dir, ent.name);
        if (ent.isDirectory()) {
          stack.push(full);
        } else if (ent.isFile()) {
          scanned += 1;
          if (ent.name === exact || ent.name.endsWith(suffix)) return full;
        }
      }
    }
  } catch {
    /* ignore */
  }

  return undefined;
}

export class AsyncCompactionReader implements SessionLinkCompactionPort {
  async readSummaryAsync(
    meta: SessionMeta,
    fallbackMessages?: readonly UnifiedMessage[],
  ): Promise<string | undefined> {
    if (fallbackMessages?.length) {
      const embedded = extractEmbeddedSummary(fallbackMessages);
      if (embedded) return embedded;
    }
    const file = await locateTranscriptFile(meta);
    if (!file) return undefined;
    const hit = summaryCache.get(file);
    const loaded = await readIfExists(file);
    if (!loaded) return undefined;
    if (hit && hit.stamp === loaded.stamp && loaded.raw === '') {
      return hit.summary;
    }
    const summary = parseJsonlCompactSummary(loaded.raw);
    summaryCache.set(file, { stamp: loaded.stamp, summary });
    return summary;
  }
}
