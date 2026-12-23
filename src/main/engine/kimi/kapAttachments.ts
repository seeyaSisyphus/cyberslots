/**
 * KAP 附件装配 — 从 KimiKapAdapter 下沉的 multipart 上传 + 内联预算 + 超长正文落盘。
 *
 * 预算事实：kap-server 走 fastify 默认 1MiB JSON body 上限，超限 50001 整回合拒收。
 * 图片默认内联 base64；撑破 KAP_INLINE_BUDGET 的图片改走 POST /files + file_id 引用
 *（服务端对 file 引用与内联走同一条 compressImageForModel 管线，像素零损失）。
 * 其余文件同样上传进模型附件通道；上传/读取失败退化为 `[附件] 路径` 附注。
 * 依赖全部注入（server/upload/log/audit/l）—— 不反向依赖 adapter/electron。
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { inlineImageMime } from '../attachments';
import { type KapAuditSummary, type KapLeafLogger, errorMessage, mimeOf } from './kapCommon';

type Json = Record<string, unknown>;

export interface FileMeta {
  id: string;
  name: string;
  media_type: string;
  size: number;
}

export interface KapAttachmentHost {
  server(): { origin: string; token: string };
  /** 可选的真实上传实现（测试/旁路注入）；缺省走内置 multipart fetch。 */
  upload?(path: string, server: { origin: string; token: string }): Promise<FileMeta>;
  log: KapLeafLogger;
  audit(kind: string, summary: KapAuditSummary): void;
  l(zh: string, en: string): string;
}

/** kap-server JSON body 预算（1MiB fastify 默认上限，预留 ~12% 给信封/块语法）。 */
export const KAP_INLINE_BUDGET = 900 * 1024;
/** 单个内容块 JSON 语法开销（键名/引号/逗号）的保守估计。 */
export const BLOCK_OVERHEAD = 160;
/** 超长正文落盘目录的保留期；文件名内嵌时间戳，清扫不依赖 stat。 */
export const PAYLOAD_RETENTION_MS = 7 * 24 * 3600 * 1000;

const PAYLOAD_DIR = join(tmpdir(), 'cyberslots-kap-payloads');

/** 上传 Blob 的 MIME — 先过 provider 图片白名单，再走通用扩展名表。 */
function guessMime(path: string): string {
  return inlineImageMime(path) ?? mimeOf(path);
}

export class KapAttachmentAssembler {
  private payloadSwept = false;
  private readonly spilledFiles = new Map<string, string>();

  constructor(private readonly host: KapAttachmentHost) {}

  clearSpillCache(): void {
    this.spilledFiles.clear();
  }

  /**
   * 装配 KAP content 块。`uploadOverride` 优先于 host.upload 与内置上传
   *（adapter 的旧 `this.uploadFile` 覆写经 shim 从这里穿透，保持旧测试注入点）。
   * 可选 `spillCacheKey` 用于 steer 超长文本在同回合结果未知重试时复用落盘路径，保证请求体指纹稳定。
   */
  async build(
    text: string,
    attachments?: string[],
    uploadOverride?: (path: string) => Promise<FileMeta>,
    spillCacheKey?: string,
  ): Promise<Json[]> {
    const blocks: Json[] = [];
    const notes: string[] = [];
    const bodyText = await this.spillOversizedText(text, spillCacheKey);
    let remaining = KAP_INLINE_BUDGET - Buffer.byteLength(bodyText, 'utf8') - BLOCK_OVERHEAD;
    for (const path of attachments ?? []) {
      const mime = inlineImageMime(path);
      if (mime) {
        let bytes: Buffer | undefined;
        try {
          bytes = readFileSync(path);
        } catch {
          /* 读失败 → 退化路径附注 */
        }
        if (bytes) {
          const inlineCost = Math.ceil((bytes.length * 4) / 3) + BLOCK_OVERHEAD;
          if (inlineCost <= remaining) {
            blocks.push({
              type: 'image',
              source: { kind: 'base64', media_type: mime, data: bytes.toString('base64') },
            });
            remaining -= inlineCost;
            continue;
          }
          try {
            const meta = await this.uploadWith(path, uploadOverride);
            const block: Json = { type: 'image', source: { kind: 'file', file_id: meta.id } };
            blocks.push(block);
            remaining -= JSON.stringify(block).length;
            this.host.log.debug('image over KAP inline budget — sent as uploaded file ref', {
              bytes: bytes.length,
            });
            continue;
          } catch (err) {
            this.failUpload(err);
          }
        }
      } else {
        try {
          const meta = await this.uploadWith(path, uploadOverride);
          const block: Json = {
            type: 'file',
            file_id: meta.id,
            name: meta.name,
            media_type: meta.media_type,
            size: meta.size,
          };
          blocks.push(block);
          remaining -= JSON.stringify(block).length;
          continue;
        } catch (err) {
          this.failUpload(err);
        }
      }
      notes.push(`${this.host.l('[附件]', '[Attachment]')} ${path}`);
    }
    const fullText = notes.length ? `${bodyText}\n\n${notes.join('\n')}` : bodyText;
    // KAP content 有 min(1) 校验：无附件时即使正文为空也保留 text 块。
    if (fullText.trim() || blocks.length === 0) blocks.unshift({ type: 'text', text: fullText });
    return blocks;
  }

  /** 正文超配额：整体落盘临时文件、正文换读取指引（kimi 读文件工具支持分页，
   *  信息零损失）；写盘失败按原文发，让服务端错误如实暴露。 */
  private async spillOversizedText(text: string, spillCacheKey?: string): Promise<string> {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes <= KAP_INLINE_BUDGET - BLOCK_OVERHEAD) return text;
    let file: string;
    const cached = spillCacheKey ? this.spilledFiles.get(spillCacheKey) : undefined;
    if (cached && existsSync(cached)) {
      file = cached;
    } else {
      try {
        await mkdir(PAYLOAD_DIR, { recursive: true });
        this.sweepPayloadDir();
        file = join(PAYLOAD_DIR, `prompt-${Date.now()}-${randomUUID().slice(0, 8)}.txt`);
        await writeFile(file, text, 'utf8');
        if (spillCacheKey) {
          if (!this.spilledFiles.has(spillCacheKey) && this.spilledFiles.size >= 64) {
            const oldest = this.spilledFiles.keys().next().value as string | undefined;
            if (oldest) this.spilledFiles.delete(oldest);
          }
          this.spilledFiles.set(spillCacheKey, file);
        }
      } catch {
        return text;
      }
    }
    const kb = Math.ceil(bytes / 1024);
    this.host.log.info('prompt text over KAP inline budget — spilled to file', { bytes });
    return this.host.l(
      `【完整消息已写入本地文件】本条消息约 ${kb}KB，超出 kimi 单条消息上限。请先用读取文件工具完整阅读 ${file}（内容较长时务必分页读完），再严格按其中的要求执行。`,
      `[Full message written to a local file] This message (~${kb}KB) exceeds kimi's per-message limit. Read ${file} in full with the file-read tool first (page through to the end), then follow its instructions.`,
    );
  }

  /** payload 临时目录过期清扫（每实例一次，fire-and-forget）。 */
  private sweepPayloadDir(): void {
    if (this.payloadSwept) return;
    this.payloadSwept = true;
    const cutoff = Date.now() - PAYLOAD_RETENTION_MS;
    void (async () => {
      for (const name of await readdir(PAYLOAD_DIR).catch(() => [] as string[])) {
        const ts = Number(/^prompt-(\d+)-/.exec(name)?.[1]);
        if (ts && ts < cutoff) await rm(join(PAYLOAD_DIR, name), { force: true }).catch(() => undefined);
      }
    })().catch(() => undefined);
  }

  /** multipart 上传（字段名 file，@fastify/multipart 单文件）→ FileMeta；不走 JSON api()。 */
  async uploadFile(path: string): Promise<FileMeta> {
    const server = this.host.server();
    if (this.host.upload) return this.host.upload(path, server);
    const bytes = readFileSync(path);
    const fd = new FormData();
    fd.append('file', new Blob([bytes], { type: guessMime(path) }), basename(path));
    const res = await fetch(`${server.origin}/api/v1/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${server.token}` },
      body: fd,
    });
    const env = (await res.json()) as { code?: number; msg?: string; data?: Json };
    if (env.code !== 0 || !env.data) {
      throw new Error(`KAP POST /files → ${env.msg ?? `HTTP ${res.status}`} (code ${env.code ?? res.status})`);
    }
    const d = env.data;
    return {
      id: String(d.id ?? ''),
      name: String(d.name ?? basename(path)),
      media_type: String(d.media_type ?? 'application/octet-stream'),
      size: Number(d.size ?? bytes.length),
    };
  }

  private uploadWith(
    path: string,
    override?: (path: string) => Promise<FileMeta>,
  ): Promise<FileMeta> {
    return override ? override(path) : this.uploadFile(path);
  }

  private failUpload(err: unknown): void {
    this.host.audit('rejected-method', { phase: 'kap files upload', code: errorMessage(err) });
  }
}
