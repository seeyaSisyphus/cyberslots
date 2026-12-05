/**
 * documents.ts — 本地文档文本提取：把 PDF / Word(.docx) / Excel(.xlsx)
 * 附件在进入引擎前转成文本并注入消息正文。
 *
 * 设计目标：不依赖各引擎/模型对二进制文档的原生支持。无论最终走
 * codex / kimi / claude / opencode / omp 哪条通道，模型至少
 * 能读到文档文字内容；原附件路径仍保留给引擎自己的文件工具（可进一步
 * 查看公式、格式或重新解析）。
 *
 * 策略：
 *  - 识别 .pdf/.docx/.xlsx/.doc/.xls，其余附件原样透传（旧 .doc/.xls
 *    本地不解析，但会给模型显式路径附注）；
 *  - `nativeDocumentExtensions`（适配器能力快照）中的扩展名直接交给引擎
 *    原生附件通道，不重复做本地提取；
 *  - 单文件超过大小上限或解析失败时降级为路径附注，消息照发；
 *  - 提取文本超长时只内联前 N 字符并显式标记，避免撑爆模型上下文；
 *  - 解析在发送侧顺序执行（大 PDF 解文本是 CPU 密集操作，并发解析
 *    多份大文档会卡 UI 主进程）。
 */

import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { L } from '../i18n';
import { log } from '../log/logger';

/** 解析库全部按需加载：SessionManager 启动路径静态 import 本模块，但 PDF.js /
 *  mammoth / xlsx 都不小，只有真正发文档附件时才动态加载，避免拖慢主进程启动。 */

interface PdfTextItem {
  str?: string;
  hasEOL?: boolean;
}

interface PdfPageProxy {
  getTextContent(): Promise<{ items: PdfTextItem[] }>;
  cleanup(): void;
}

interface PdfDocumentProxy {
  numPages: number;
  getPage(pageNo: number): Promise<PdfPageProxy>;
  destroy(): Promise<void>;
}

interface PdfLoadingTask {
  promise: Promise<PdfDocumentProxy>;
  destroy(): Promise<void>;
}

interface PdfjsApi {
  getDocument(params: {
    data: Uint8Array;
    disableFontFace: boolean;
    isEvalSupported: boolean;
    verbosity: number;
  }): PdfLoadingTask;
}

interface MammothApi {
  extractRawText(input: { buffer: Buffer }): Promise<{ value: string }>;
}

interface ExcelSheet {
  sheet: string;
  data: unknown[][];
}

interface ReadExcelApi {
  (input: Buffer | string): Promise<ExcelSheet[]>;
}

let pdfjsPromise: Promise<PdfjsApi> | undefined;
let mammothPromise: Promise<MammothApi> | undefined;
let readExcelPromise: Promise<ReadExcelApi> | undefined;

export function ensurePdfjsGlobals(): void {
  // pdfjs-dist legacy build 顶层 `new DOMMatrix()` 在缺少 @napi-rs/canvas 时会抛 ReferenceError；
  // 打包已剔除 @napi-rs/canvas（仅画布渲染需要），纯文本提取仅需占位构造器完成模块初始化。
  const g = globalThis as Record<string, unknown>;
  g.DOMMatrix ??= class DOMMatrix {};
  g.ImageData ??= class ImageData {};
  g.Path2D ??= class Path2D {};
}

function loadPdfjs(): Promise<PdfjsApi> {
  // v5 的 Node 入口要求 DOMMatrix，legacy build 才是 Node 环境该用的构建；
  // legacy ESM 把 getDocument 作为顶层具名导出，CJS 互操作形态则包在 default 里。
  ensurePdfjsGlobals();
  pdfjsPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs').then((mod) => {
    const top = (mod as { getDocument?: unknown }).getDocument;
    const nested = (mod as { default?: { getDocument?: unknown } }).default?.getDocument;
    const getDocument = typeof top === 'function'
      ? top
      : typeof nested === 'function'
        ? nested
        : undefined;
    if (!getDocument) throw new Error(L('pdfjs-dist legacy build 未导出 getDocument', 'pdfjs-dist legacy build does not export getDocument'));
    return { getDocument } as PdfjsApi;
  });
  return pdfjsPromise;
}

function loadMammoth(): Promise<MammothApi> {
  mammothPromise ??= import('mammoth').then((mod) => mod as unknown as MammothApi);
  return mammothPromise;
}

function loadReadExcel(): Promise<ReadExcelApi> {
  readExcelPromise ??= import('read-excel-file/node').then((mod) => {
    const api = (mod as { default?: unknown }).default;
    if (typeof api !== 'function') throw new Error(L('read-excel-file/node 未导出 default', 'read-excel-file/node does not export default'));
    return api as ReadExcelApi;
  });
  return readExcelPromise;
}

/** 允许自动提取的最大附件字节数（64MB）。更大的文件保留路径交给引擎工具。 */
export const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;
/** 内联进消息的最大提取字符数。超长部分截断并提示模型读取原文件。 */
export const MAX_DOCUMENT_CHARS = 120_000;

/** 提取上限覆盖（缺省 `MAX_DOCUMENT_CHARS`）。压缩摘要这类**有自身预算**的
 *  消费方必须传更小的值：摘要是对话的补充证据，不能把对话正文挤出预算。 */
export interface DocumentExtractOptions {
  maxChars?: number;
}

/** 本模块识别为文档附件的扩展名。.doc/.xls 旧二进制格式没有可靠的本地
 *  解析路径，仍列入白名单：发送时会给模型显式「自动提取失败，请用工具读取
 *  原文件」的路径附注，而不是把它当成普通二进制悄悄忽略。 */
const DOCUMENT_EXTENSIONS = new Set(['.pdf', '.docx', '.doc', '.xlsx', '.xls']);

export function documentExtension(path: string): string {
  return extname(path).toLowerCase();
}

export function isDocumentPath(path: string): boolean {
  return DOCUMENT_EXTENSIONS.has(documentExtension(path));
}

export interface DocumentTextResult {
  ok: boolean;
  /** 提取出的文本（已做首尾清理）。 */
  text?: string;
  /** true = 原始提取文本超过本次上限（缺省 MAX_DOCUMENT_CHARS），已被截断。 */
  truncated?: boolean;
  /** 失败原因（仅 ok=false 时存在）。 */
  error?: string;
}

/** 读取文件大小并做上限保护；超限返回错误信息。 */
function checkSize(path: string): string | undefined {
  try {
    const size = statSync(path).size;
    if (size <= MAX_DOCUMENT_BYTES) return undefined;
    const mb = (size / 1024 / 1024).toFixed(1);
    return L(
      `文件超过 ${MAX_DOCUMENT_BYTES / 1024 / 1024}MB 上限（实际 ${mb}MB），跳过自动提取`,
      `File exceeds the ${MAX_DOCUMENT_BYTES / 1024 / 1024}MB limit (${mb}MB actual); skipped automatic extraction`,
    );
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function capText(text: string, maxChars: number): { text: string; truncated: boolean } {
  const clean = text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (clean.length <= maxChars) return { text: clean, truncated: false };
  return { text: clean.slice(0, maxChars), truncated: true };
}

async function extractPdfText(path: string): Promise<string> {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(readFileSync(path));
  const loadingTask = pdfjs.getDocument({
    data,
    disableFontFace: true,
    isEvalSupported: false,
    verbosity: 0,
  });
  try {
    const doc = await loadingTask.promise;
    const pages: string[] = [];
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
      const page = await doc.getPage(pageNo);
      const content = await page.getTextContent();
      let pageText = '';
      for (const item of content.items) {
        if (!('str' in item)) continue;
        pageText += item.str;
        pageText += item.hasEOL ? '\n' : ' ';
      }
      pages.push(pageText.trim());
      page.cleanup();
    }
    await doc.destroy();
    return pages.join('\n\n');
  } catch (err) {
    void loadingTask.destroy().catch(() => undefined);
    throw err;
  }
}

async function extractDocxText(path: string): Promise<string> {
  const mammoth = await loadMammoth();
  const result = await mammoth.extractRawText({ buffer: readFileSync(path) });
  return result.value;
}

async function extractExcelText(path: string): Promise<string> {
  const readExcel = await loadReadExcel();
  const sheets = await readExcel(readFileSync(path));
  const sections: string[] = [];
  for (const { sheet, data } of sheets) {
    if (!data.length) continue;
    const lines = data.map((row) =>
      row.map((cell) => excelCellText(cell).replace(/\t/g, ' ')).join('\t'),
    );
    sections.push(`# ${sheet}\n${lines.join('\n')}`);
  }
  return sections.join('\n\n');
}

/** read-excel-file 返回 string/number/boolean/Date；统一转成模型可读文本。 */
function excelCellText(value: unknown): string {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/** 提取单个文档附件文本；任何失败都转为结果对象，绝不向上抛。 */
export async function extractDocumentText(
  path: string,
  options?: DocumentExtractOptions,
): Promise<DocumentTextResult> {
  const startedAt = Date.now();
  const name = basename(path);
  const ext = extname(path).toLowerCase();
  const maxChars =
    options?.maxChars === undefined ? MAX_DOCUMENT_CHARS : Math.max(0, Math.min(options.maxChars, MAX_DOCUMENT_CHARS));
  try {
    const sizeError = checkSize(path);
    if (sizeError) return { ok: false, error: sizeError };
    let raw: string;
    if (ext === '.pdf') raw = await extractPdfText(path);
    else if (ext === '.docx') raw = await extractDocxText(path);
    else if (ext === '.xlsx') raw = await extractExcelText(path);
    else if (ext === '.doc' || ext === '.xls') {
      return {
        ok: false,
        error: L(
          '旧版二进制 Office 格式暂不支持本地自动提取',
          'Legacy binary Office formats are not supported for local automatic extraction',
        ),
      };
    } else {
      return {
        ok: false,
        error: L(
          `不支持的文档类型：${ext || '(无扩展名)'}`,
          `Unsupported document type: ${ext || '(no extension)'}`,
        ),
      };
    }
    const capped = capText(raw, maxChars);
    log.info('documents', 'document text extracted', {
      name,
      chars: capped.text.length,
      truncated: capped.truncated,
      maxChars,
      ms: Date.now() - startedAt,
    });
    return { ok: true, text: capped.text, truncated: capped.truncated };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.warn('documents', 'document text extraction failed', { name, ms: Date.now() - startedAt }, err);
    return { ok: false, error };
  }
}

/** 本次提取的体积限制（压缩摘要等有自身预算的消费方使用）。 */
export interface DocumentEnrichmentOptions {
  /** 单份文档正文上限（字符）；缺省 `MAX_DOCUMENT_CHARS`。 */
  maxCharsPerDocument?: number;
  /** 本次调用的文档正文合计上限（字符）；用尽后剩余文档不再解析，只留一行说明。 */
  maxTotalChars?: number;
}

export interface DocumentEnrichment {
  text: string;
  /** 成功提取的文档数。 */
  parsed: number;
  /** 提取失败的文档数。 */
  failed: number;
  /** 本次追加的文档分段（调用方需要单独落位时用它，如压缩摘要附录）。 */
  sections: string[];
  /** 实际写进正文的文档分段字符数（含截断/失败说明，供上层总预算递减）。 */
  documentChars: number;
  /** 因总字符预算用尽而未解析的文档数。 */
  skipped: number;
}

/**
 * 把附件里的 PDF/Word/Excel 文本注入消息正文。非文档附件与原文都不改动，
 * 文档原始路径仍保留在 attachments 里交给引擎自己的文件工具。
 */
export async function enrichTextWithDocuments(
  text: string,
  attachments: string[] | undefined,
  signal?: AbortSignal,
  nativeDocumentExtensions?: ReadonlySet<string>,
  includePathExtensions?: ReadonlySet<string>,
  limits?: DocumentEnrichmentOptions,
): Promise<DocumentEnrichment> {
  const untouched: DocumentEnrichment = { text, parsed: 0, failed: 0, sections: [], documentChars: 0, skipped: 0 };
  const docs = (attachments ?? []).filter((p) => {
    const ext = extname(p).toLowerCase();
    return isDocumentPath(p) && !nativeDocumentExtensions?.has(ext);
  });
  if (!docs.length) return untouched;
  const perDocMax = Math.max(0, limits?.maxCharsPerDocument ?? MAX_DOCUMENT_CHARS);
  const totalMax = limits?.maxTotalChars;
  const sections: string[] = [];
  let parsed = 0;
  let failed = 0;
  let skipped = 0;
  let documentChars = 0;
  const skippedPaths: string[] = [];
  for (const [i, path] of (attachments ?? []).entries()) {
    const ext = extname(path).toLowerCase();
    if (!isDocumentPath(path) || nativeDocumentExtensions?.has(ext)) continue;
    signal?.throwIfAborted();
    const remaining = totalMax === undefined ? Number.POSITIVE_INFINITY : Math.max(0, totalMax - documentChars);
    if (remaining <= 0 || perDocMax <= 0) {
      // 预算用尽：不解析（解析本身有成本），但**绝不静默** —— 末尾统一说明还有哪几份没进来。
      skipped += 1;
      skippedPaths.push(path);
      continue;
    }
    const index = i + 1;
    const name = basename(path);
    const docMax = Math.min(perDocMax, remaining);
    const result = await extractDocumentText(path, { maxChars: docMax });
    let section: string;
    if (result.ok) {
      parsed += 1;
      const body = result.truncated
        ? `${result.text}\n\n${L(
            `[提示：${name} 提取文本过长，以上仅内联前 ${docMax} 字符；如需完整内容请用文件读取工具分页读取原文件。]`,
            `[Note: Extracted text for ${name} was truncated to the first ${docMax} chars above; use a file-reading tool to paginate through the original file if you need the full content.]`,
          )}`
        : result.text
          ? result.text
          : L(
              `（未提取到文本内容，可能是扫描版/纯图片 PDF；请尝试用文件读取工具或视觉能力处理：${path}）`,
              `(No text content extracted; this may be a scanned/image-only PDF — try reading or viewing the file directly: ${path})`,
            );
      const pathNote = includePathExtensions?.has(ext) ? L(`，路径：${path}`, `, path: ${path}`) : '';
      section = L(
        `【附件 ${index}（${name}${pathNote}，已自动提取文本）】\n${body}`,
        `[Attachment ${index} (${name}${pathNote}, auto-extracted text)]\n${body}`,
      );
    } else {
      failed += 1;
      section = L(
        `【附件 ${index}（${name}，自动提取失败）】${result.error}。请尝试用文件读取工具读取：${path}`,
        `[Attachment ${index} (${name}, auto-extraction failed)] ${result.error}. Try reading it with a file tool: ${path}`,
      );
    }
    sections.push(section);
    documentChars += section.length;
  }
  if (skipped > 0) {
    // 点名**具体路径**：摘要消费方（summary user）没有 attachments 字段可回查，
    // 只报个数会让模型拿到一句「还有几份」却无从读取（契约 465）。
    const note = L(
      `【另有 ${skipped} 份文档因本次文档预算用尽未提取正文：${skippedPaths.join('、')}】`,
      `[${skipped} additional document(s) were skipped because the document character budget was reached: ${skippedPaths.join(', ')}]`,
    );
    sections.push(note);
    documentChars += note.length;
  }
  const full = [text, ...sections].filter((s) => s.trim()).join('\n\n');
  return { text: full, parsed, failed, sections, documentChars, skipped };
}
