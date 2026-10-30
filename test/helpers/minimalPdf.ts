/**
 * 测试专用：最小可解析 PDF 构造器（单页、一段 Helvetica 文本）。
 *
 * 契约 204「共享测试替身」：文档提取链路（`documents.test.ts` / `handoverDocuments.test.ts` /
 * `SessionManager.nativeInject.test.ts` / `SessionManager.seedGate.test.ts`）都要造真 PDF，
 * 各写一份迟早分叉（改一处字面量、另一处忘改就会让某一册变成假绿）。本模块只被测试引用，
 * 不进产品构建。
 */

/** 生成一个 pdfjs 能解析出 `text` 的单页 PDF（文本里的括号/反斜杠会被剥掉）。 */
export function minimalPdf(text: string): Buffer {
  const objs: string[] = [];
  const add = (n: number, body: string): void => {
    objs.push(`${n} 0 obj\n${body}\nendobj\n`);
  };
  add(1, '<< /Type /Catalog /Pages 2 0 R >>');
  add(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  // **必须分段**：pdfjs 对单条超长 `Tj`（实测 >34 字符）只回读前 34 个字符 ——
  // 想造「长文档」用例时单行写法会静默变成短文本，门禁用例就永远不会红。
  const CHUNK = 40;
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += CHUNK) chunks.push(text.slice(i, i + CHUNK).replace(/[()\\]/g, ''));
  if (!chunks.length) chunks.push('');
  const body = chunks.map((chunk, i) => `${i === 0 ? '' : '0 -16 Td '}(${chunk}) Tj`).join('\n');
  const stream = `BT /F1 12 Tf 72 720 Td\n${body}\nET`;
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
