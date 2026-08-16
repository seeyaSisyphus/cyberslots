/**
 * documents.ts 单测：PDF / Word(.docx) / Excel(.xlsx) 的本地文本提取与
 * 消息正文增强。测试文件在用例运行时生成（最小 PDF + store-only ZIP），
 * 不依赖任何外部二进制或 fixture。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  enrichTextWithDocuments,
  extractDocumentText,
  isDocumentPath,
  MAX_DOCUMENT_CHARS,
} from './documents';

const work = mkdtempSync(join(tmpdir(), 'cyberslots-documents-test-'));

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

function write(name: string, data: Buffer | Uint8Array | string): string {
  const p = join(work, name);
  writeFileSync(p, data);
  return p;
}

// ---------------------------------------------------------------- PDF

function minimalPdf(text: string): Buffer {
  const objs: string[] = [];
  const add = (n: number, body: string): void => {
    objs.push(`${n} 0 obj\n${body}\nendobj\n`);
  };
  add(1, '<< /Type /Catalog /Pages 2 0 R >>');
  add(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  const stream = `BT /F1 24 Tf 72 720 Td (${text.replace(/[()\\]/g, '')}) Tj ET`;
  add(
    3,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
  );
  add(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  add(5, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const obj of objs) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

// ------------------------------------------------------- store-only ZIP

function crc32(data: Uint8Array): number {
  const table: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (const b of data) crc = table[(crc ^ b) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStore(files: Record<string, string>): Buffer {
  const encoder = new TextEncoder();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(encoder.encode(text));
    const nameBytes = Buffer.from(encoder.encode(name));
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const centralStart = offset;
  const central = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 8);
  eocd.writeUInt16LE(0, 10);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(centralStart, 16);
  return Buffer.concat([...locals, central, eocd]);
}

function minimalDocx(text: string): Buffer {
  return zipStore({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml':
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  });
}

function minimalXlsx(): Buffer {
  const sheet =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    '<row r="1"><c r="A1" t="inlineStr"><is><t>姓名</t></is></c><c r="B1" t="inlineStr"><is><t>分数</t></is></c></row>' +
    '<row r="2"><c r="A2" t="inlineStr"><is><t>张三</t></is></c><c r="B2"><v>98</v></c></row>' +
    '<row r="3"><c r="A3" t="inlineStr"><is><t>李四</t></is></c><c r="B3"><v>87</v></c></row>' +
    '</sheetData></worksheet>';
  return zipStore({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    '_rels/.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="成绩单" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': sheet,
  });
}

// ---------------------------------------------------------------- tests

describe('documents 文本提取', () => {
  it('扩展名白名单识别 PDF/Word/Excel（含旧版 .doc/.xls）', () => {
    expect(isDocumentPath('a.PDF')).toBe(true);
    expect(isDocumentPath('b.Docx')).toBe(true);
    expect(isDocumentPath('c.XlSx')).toBe(true);
    expect(isDocumentPath('d.txt')).toBe(false);
    expect(isDocumentPath('e.png')).toBe(false);
    expect(isDocumentPath('f.doc')).toBe(true);
    expect(isDocumentPath('g.xls')).toBe(true);
  });

  it('提取 PDF 文本', async () => {
    const p = write('sample.pdf', minimalPdf('Hello PDF 123'));
    const res = await extractDocumentText(p);
    expect(res.ok).toBe(true);
    expect(res.text).toContain('Hello PDF 123');
    expect(res.truncated).toBe(false);
  }, 60_000);

  it('提取 Word(.docx) 文本', async () => {
    const p = write('sample.docx', minimalDocx('Hello Word 你好'));
    const res = await extractDocumentText(p);
    expect(res.ok).toBe(true);
    expect(res.text).toContain('Hello Word 你好');
  }, 60_000);

  it('提取 Excel(.xlsx) 各 sheet 为制表符文本', async () => {
    const p = write('sample.xlsx', minimalXlsx());
    const res = await extractDocumentText(p);
    expect(res.ok).toBe(true);
    expect(res.text).toContain('# 成绩单');
    expect(res.text).toContain('姓名\t分数');
    expect(res.text).toContain('张三\t98');
    expect(res.text).toContain('李四\t87');
  }, 60_000);

  it('旧版 .doc/.xls 给出显式降级原因，不抛异常', async () => {
    for (const name of ['legacy.doc', 'legacy.xls']) {
      const p = write(name, Buffer.from('not a real office file'));
      const res = await extractDocumentText(p);
      expect(res.ok).toBe(false);
      expect(res.error).toContain('旧版二进制 Office 格式');
    }
  });

  it('需要从附件列表移除的原生文档会在正文附上路径', async () => {
    const docx = write('drop.docx', minimalDocx('DROP DOC'));
    const res = await enrichTextWithDocuments(
      '请阅读附件',
      [docx],
      undefined,
      undefined,
      new Set(['.docx']),
    );
    expect(res.text).toContain(`路径：${docx}`);
    expect(res.text).toContain('DROP DOC');
  }, 60_000);

  it('引擎原生可收的文档扩展名跳过本地提取', async () => {
    const docx = write('native.docx', minimalDocx('NATIVE DOC'));
    const res = await enrichTextWithDocuments(
      '请阅读附件',
      [docx],
      undefined,
      new Set(['.docx']),
    );
    expect(res.parsed).toBe(0);
    expect(res.failed).toBe(0);
    expect(res.text).toBe('请阅读附件');
  });

  it('解析失败（文件不存在）降级为错误结果，不抛异常', async () => {
    const res = await extractDocumentText(join(work, 'missing.pdf'));
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
  });

  it('正文增强：文档文本注入、非文档附件与原文保留', async () => {
    const docx = write('note.docx', minimalDocx('文档内容 DOC'));
    const txt = write('note.txt', 'plain text');
    const res = await enrichTextWithDocuments('请阅读附件', [txt, docx]);
    expect(res.parsed).toBe(1);
    expect(res.failed).toBe(0);
    expect(res.text).toContain('请阅读附件');
    expect(res.text).toContain('【附件 2（note.docx，已自动提取文本）】');
    expect(res.text).toContain('文档内容 DOC');
    // 原附件列表不由本函数修改；调用方仍会把路径交给引擎。
    expect(res.text).not.toContain('plain text');
  }, 60_000);

  it('超长提取只内联上限字符并标记截断', async () => {
    const long = 'x'.repeat(MAX_DOCUMENT_CHARS + 2000);
    const p = write('long.docx', minimalDocx(long));
    const res = await extractDocumentText(p);
    expect(res.ok).toBe(true);
    expect(res.truncated).toBe(true);
    expect(res.text).toHaveLength(MAX_DOCUMENT_CHARS);
  }, 60_000);
});
