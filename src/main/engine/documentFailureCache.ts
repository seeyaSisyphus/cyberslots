/**
 * documentFailureCache — 原生文档发送失败的负缓存。
 *
 * 原生附件发送后如果出现明确的「模型/服务端不支持该文档类型」错误，
 * 就把 engine + model + extension 记入负缓存；之后同一组合的文档附件
 * 自动改走本地文本提取，不再反复撞同一个错误。
 *
 * 落盘 userData/document-native-failures.json，7 天过期。这是「能力判定」
 * 的最后一道自动纠偏：引擎/模型元数据缺失或过时时由真实失败反馈兜底。
 */

import { app } from 'electron';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

import { writeFileAtomicSync } from '../util/atomicFile';
import { extname, join } from 'node:path';
import { LEGACY_ENGINE_ID_OMP_RPC } from '@shared/types';

const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;

interface FailureEntry {
  engine: string;
  modelId: string;
  ext: string;
  at: number;
}

type FailureMap = Record<string, FailureEntry>;

/** 只匹配「明确是文档类型不支持」的错误，不把网络/权限/超时误记成能力失败。 */
const UNSUPPORTED_DOCUMENT_RE =
  /(?:unsupported|does not support|not support|cannot (?:read|process|handle|parse)|unable to (?:read|process|handle)).{0,80}(?:document|media|file|attachment|pdf|docx?|xlsx?|office)/i;
const DOC_EXT_RE = /\.(pdf|docx?|xlsx?)\b/gi;

export class DocumentFailureCache {
  private entries: FailureMap | undefined;
  private dirty = false;

  private get file(): string {
    return join(app.getPath('userData'), 'document-native-failures.json');
  }

  private key(engine: string, modelId: string, ext: string): string {
    return `${engine}\u0000${modelId}\u0000${ext}`;
  }

  private load(): FailureMap {
    if (this.entries) return this.entries;
    this.entries = {};
    try {
      if (!existsSync(this.file)) return this.entries;
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, unknown>;
      const cutoff = Date.now() - TTL_MS;
      for (const [k, v] of Object.entries(raw)) {
        if (!v || typeof v !== 'object') continue;
        const e = v as Partial<FailureEntry>;
        if (typeof e.engine !== 'string' || typeof e.modelId !== 'string' || typeof e.ext !== 'string') continue;
        if (typeof e.at !== 'number' || e.at < cutoff) continue;
        // 退役引擎 id 归一（`omp-rpc` → `omp`）：键里也带 engine，必须重算键，
        // 否则旧记录既命不中新查询、又白占缓存位。
        const engine = e.engine === LEGACY_ENGINE_ID_OMP_RPC ? 'omp' : e.engine;
        this.entries[this.key(engine, e.modelId, e.ext)] = { engine, modelId: e.modelId, ext: e.ext, at: e.at };
      }
    } catch {
      this.entries = {};
    }
    return this.entries;
  }

  private save(): void {
    if (!this.dirty) return;
    try {
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.entries, null, 2), 'utf8');
      renameSync(tmp, this.file);
      this.dirty = false;
    } catch {
      /* 失败缓存写盘失败不阻断发送 */
    }
  }

  /** 该 engine+model+extension 是否已确认无法原生消费，应改本地提取。 */
  shouldExtract(engine: string, modelId: string, ext: string): boolean {
    const entries = this.load();
    const hit = entries[this.key(engine, modelId, ext)];
    if (!hit || hit.at < Date.now() - TTL_MS) return false;
    return true;
  }

  /** 显式记入负缓存（extensions 为空 = 附件里出现的全部文档扩展名）。 */
  remember(engine: string, modelId: string, extensions: string[]): void {
    const entries = this.load();
    const now = Date.now();
    for (const ext of extensions) {
      const key = this.key(engine, modelId, ext);
      if (entries[key]) entries[key].at = now;
      else if (Object.keys(entries).length < MAX_ENTRIES) entries[key] = { engine, modelId, ext, at: now };
    }
    this.dirty = true;
    this.save();
  }

  /** 从发送错误中自动识别「文档类型不支持」并记录；返回是否记录了负缓存。 */
  rememberFromError(
    engine: string,
    modelId: string,
    attachments: string[] | undefined,
    err: unknown,
  ): boolean {
    const message = err instanceof Error ? `${err.message} ${err.cause instanceof Error ? err.cause.message : ''}` : String(err ?? '');
    if (!UNSUPPORTED_DOCUMENT_RE.test(message)) return false;
    const mentioned = new Set<string>();
    for (const m of message.matchAll(DOC_EXT_RE)) {
      mentioned.add(`.${m[1]!.toLowerCase()}`);
    }
    const exts = mentioned.size
      ? [...mentioned]
      : (attachments ?? [])
          .map((p) => extname(p).toLowerCase())
          .filter((ext) => ['.pdf', '.doc', '.docx', '.xls', '.xlsx'].includes(ext));
    if (!exts.length) return false;
    this.remember(engine, modelId || 'engine-default', [...new Set(exts)]);
    return true;
  }

  /** 测试/设置页手动清理。 */
  clear(): void {
    this.entries = {};
    this.dirty = false;
    try {
      if (existsSync(this.file)) writeFileAtomicSync(this.file, '{}');
    } catch {
      /* ignore */
    }
  }
}

export const documentFailureCache = new DocumentFailureCache();
