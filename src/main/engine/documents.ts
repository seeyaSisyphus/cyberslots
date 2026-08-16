/**
 * documents.ts — 本地文档文本提取：把 PDF / Word(.docx) / Excel(.xlsx)
 * 附件在进入引擎前转成文本并注入消息正文。
 *
 * 设计目标：不依赖各引擎/模型对二进制文档的原生支持。无论最终走
 * codex / kimi / claude / opencode / omp / antigravity 哪条通道，模型至少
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

function loadPdfjs(): Promise<PdfjsApi> {
  // v5 的 Node 入口要求 DOMMatrix，legacy build 才是 Node 环境该用的构建；
  // legacy ESM 把 getDocument 作为顶层具名导出，CJS 互操作形态则包在 default 里。
  pdfjsPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs').then((mod) => {
    const top = (mod as { getDocument?: unknown }).getDocument;
    const nested = (mod as { default?: { getDocument?: unknown } }).default?.getDocument;
    const getDocument = typeof top === 'function'
      ? top
      : typeof nested === 'function'
        ? nested
        : undefined;
    if (!getDocument) throw new Error('pdfjs-dist legacy build 未导出 getDocument');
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
    if (typeof api !== 'function') throw new Error('read-excel-file/node 未导出 default');
    return api as ReadExcelApi;
  });
  return readExcelPromise;
}

/** 允许自动提取的最大附件字节数（64MB）。更大的文件保留路径交给引擎工具。 */
export const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;
/** 内联进消息的最大提取字符数。超长部分截断并提示模型读取原文件。 */
export const MAX_DOCUMENT_CHARS = 120_000;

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
  /** true = 原始提取文本超过 MAX_DOCUMENT_CHARS，已被截断。 */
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
    return `文件超过 ${MAX_DOCUMENT_BYTES / 1024 / 1024}MB 上限（实际 ${mb}MB），跳过自动提取`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function capText(text: string): { text: string; truncated: boolean } {
  const clean = text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (clean.length <= MAX_DOCUMENT_CHARS) return { text: clean, truncated: false };
  return { text: clean.slice(0, MAX_DOCUMENT_CHARS), truncated: true };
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
export async function extractDocumentText(path: string): Promise<DocumentTextResult> {
  const startedAt = Date.now();
  const name = basename(path);
  const ext = extname(path).toLowerCase();
  try {
    const sizeError = checkSize(path);
    if (sizeError) return { ok: false, error: sizeError };
    let raw: string;
    if (ext === '.pdf') raw = await extractPdfText(path);
    else if (ext === '.docx') raw = await extractDocxText(path);
    else if (ext === '.xlsx') raw = await extractExcelText(path);
    else if (ext === '.doc' || ext === '.xls') {
      return { ok: false, error: '旧版二进制 Office 格式暂不支持本地自动提取' };
    } else return { ok: false, error: `不支持的文档类型：${ext || '(无扩展名)'}` };
    const capped = capText(raw);
    log.info('documents', 'document text extracted', {
      name,
      chars: capped.text.length,
      truncated: capped.truncated,
      ms: Date.now() - startedAt,
    });
    return { ok: true, text: capped.text, truncated: capped.truncated };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.warn('documents', 'document text extraction failed', { name, ms: Date.now() - startedAt }, err);
    return { ok: false, error };
  }
}

export interface DocumentEnrichment {
  text: string;
  /** 成功提取的文档数。 */
  parsed: number;
  /** 提取失败的文档数。 */
  failed: number;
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
): Promise<DocumentEnrichment> {
  const untouched: DocumentEnrichment = { text, parsed: 0, failed: 0 };
  const docs = (attachments ?? []).filter((p) => {
    const ext = extname(p).toLowerCase();
    return isDocumentPath(p) && !nativeDocumentExtensions?.has(ext);
  });
  if (!docs.length) return untouched;
  const sections: string[] = [];
  let parsed = 0;
  let failed = 0;
  for (const [i, path] of (attachments ?? []).entries()) {
    const ext = extname(path).toLowerCase();
    if (!isDocumentPath(path) || nativeDocumentExtensions?.has(ext)) continue;
    signal?.throwIfAborted();
    const index = i + 1;
    const name = basename(path);
    const result = await extractDocumentText(path);
    if (result.ok) {
      parsed += 1;
      const body = result.truncated
        ? `${result.text}\n\n[提示：${name} 提取文本过长，以上仅内联前 ${MAX_DOCUMENT_CHARS} 字符；如需完整内容请用文件读取工具分页读取原文件。]`
        : result.text
          ? result.text
          : `（未提取到文本内容，可能是扫描版/纯图片 PDF；请尝试用文件读取工具或视觉能力处理：${path}）`;
      const pathNote = includePathExtensions?.has(ext) ? `，路径：${path}` : '';
      sections.push(`【附件 ${index}（${name}${pathNote}，已自动提取文本）】\n${body}`);
    } else {
      failed += 1;
      sections.push(`【附件 ${index}（${name}，自动提取失败）】${result.error}。请尝试用文件读取工具读取：${path}`);
    }
  }
  const full = [text, ...sections].filter((s) => s.trim()).join('\n\n');
  return { text: full, parsed, failed };
}
