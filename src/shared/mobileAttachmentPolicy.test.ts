/**
 * mobileAttachmentPolicy 单测 —— 手机端非图片附件的类型/配额单一真源。
 *
 * 覆盖（每条都能红）：
 *   - 扩展名 → MIME 归一（大小写、空 MIME、octet-stream、扩展名压过误导 MIME）；
 *   - 类别判定（图片 / 文档 / 拒绝）与可执行扩展名黑名单；
 *   - 文档 / 图片+文档合并判据的四个出口（count / processing / type / bytes）；
 *   - 主进程 planAttachments 的接收判据（params / type / count / bytes、分桶与合计）；
 *   - 显示名剥 uuid 前缀与目录、上传路径目录段判定（子串不得误命中）；
 *   - 体积展示与全仓 fmtBytes 同源。
 */
import { describe, expect, it } from 'vitest';

import {
  attachmentDraftIssue,
  attachmentKindFor,
  attachmentMimeForFile,
  displayAttachmentName,
  documentDraftIssue,
  formatAttachmentBytes,
  isAllowedDocumentMime,
  isRemoteUploadPath,
  MOBILE_ATTACHMENT_BASE64_TOTAL_MAX,
  MOBILE_DOCUMENT_BASE64_MAX,
  MOBILE_DOCUMENT_COUNT_DEFAULT,
  MOBILE_DOCUMENT_EXTENSIONS,
  MOBILE_DOCUMENT_SINGLE_MAX_BYTES,
  normalizeAttachmentFileName,
  planAttachments,
} from './mobileAttachmentPolicy';
import { MOBILE_IMAGE_COUNT_DEFAULT } from './mobileImagePolicy';

const UUID = '123e4567-e89b-42d3-a456-426614174000';

describe('MOBILE_DOCUMENT_EXTENSIONS 白名单', () => {
  it('覆盖规格列出的全部文档/文本/代码扩展名，且不含图片扩展名', () => {
    const required = [
      'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
      'txt', 'md', 'markdown', 'csv', 'json', 'jsonc', 'xml', 'yaml', 'yml', 'log',
      'html', 'htm', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java',
      'kt', 'kts', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'rb', 'php', 'sh', 'bash', 'zsh',
      'ps1', 'bat', 'cmd', 'sql', 'toml', 'ini', 'cfg', 'conf', 'env',
    ];
    for (const ext of required) expect(MOBILE_DOCUMENT_EXTENSIONS).toContain(ext);
    for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp']) {
      expect(MOBILE_DOCUMENT_EXTENSIONS).not.toContain(ext);
    }
  });
});

describe('attachmentMimeForFile —— 扩展名 / 浏览器 MIME 归一', () => {
  it('扩展名大小写不敏感，且取规范 MIME', () => {
    expect(attachmentMimeForFile('report.PDF')).toBe('application/pdf');
    expect(attachmentMimeForFile('notes.Md')).toBe('text/markdown');
    expect(attachmentMimeForFile('data.JSONC')).toBe('application/json');
    expect(attachmentMimeForFile('photo.JPG')).toBe('image/jpeg');
  });

  it('空 MIME / application/octet-stream 时按扩展名归一（安卓选择器常态）', () => {
    expect(attachmentMimeForFile('a.pdf', '')).toBe('application/pdf');
    expect(attachmentMimeForFile('a.pdf', 'application/octet-stream')).toBe('application/pdf');
    expect(attachmentMimeForFile('a.docx', 'APPLICATION/OCTET-STREAM; charset=binary')).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
  });

  it('扩展名可识别时压过浏览器声明的错误 MIME（用户看到的名字才是权威）', () => {
    expect(attachmentMimeForFile('a.png', 'text/plain')).toBe('image/png');
    expect(attachmentMimeForFile('a.csv', 'application/zip')).toBe('text/csv');
  });

  it('扩展名未知时 MIME 归一保留浏览器声明；判类/接收由 attachmentKindFor 另行拒绝', () => {
    expect(attachmentMimeForFile('weird.xyz', 'Application/PDF; charset=x')).toBe('application/pdf');
    expect(attachmentMimeForFile('weird.xyz', '')).toBe('');
    expect(attachmentMimeForFile('weird.xyz')).toBe('');
    expect(attachmentMimeForFile('')).toBe('');
    // MIME 归一 ≠ 接收许可：有扩展名但未知时一律拒绝（规格 §1.1）。
    expect(attachmentKindFor('application/pdf', 'weird.xyz')).toBeNull();
  });

  it('分类与落盘共用同一套文件名归一（normalizeAttachmentFileName）', () => {
    expect(normalizeAttachmentFileName('setup.exe ')).toBe('setup.exe');
    expect(normalizeAttachmentFileName('setup.ex<e')).toBe('setup.exe');
    expect(normalizeAttachmentFileName('report.pdf ')).toBe('report.pdf');
    expect(normalizeAttachmentFileName('  ..\\..\\a<b>c:d|e?.txt ')).toBe('abcde.txt');
    expect(normalizeAttachmentFileName('trailing...')).toBe('trailing');
    expect(normalizeAttachmentFileName('...')).toBe('');
    expect(normalizeAttachmentFileName(undefined)).toBe('');
    // MIME 归一与落盘看到同一个 basename（尾随空格不再把合法文档判成未知类型）。
    expect(attachmentMimeForFile('report.pdf ', '')).toBe('application/pdf');
  });

  it('点开头配置文件按点后缀归一（.env）', () => {
    expect(attachmentMimeForFile('.env', '')).toBe('text/plain');
    expect(attachmentKindFor('', '.env')).toBe('document');
  });
});

describe('attachmentKindFor —— 图片 / 文档 / 拒绝', () => {
  it('图片与文档分桶；无扩展名时回退 MIME', () => {
    expect(attachmentKindFor('image/png')).toBe('image');
    expect(attachmentKindFor('image/webp', 'x.webp')).toBe('image');
    expect(attachmentKindFor('application/pdf', 'a.pdf')).toBe('document');
    expect(attachmentKindFor('text/plain', 'noext')).toBe('document');
    expect(attachmentKindFor('application/octet-stream', 'a.xlsx')).toBe('document');
    expect(attachmentKindFor('', 'a.xlsx')).toBe('document');
  });

  it('未知类型一律拒绝', () => {
    expect(attachmentKindFor('', 'a.xyz')).toBeNull();
    expect(attachmentKindFor('application/zip', 'a.zip')).toBeNull();
    expect(attachmentKindFor('video/mp4', 'a.mp4')).toBeNull();
    expect(attachmentKindFor('', '')).toBeNull();
  });

  it('原型链键名不得绕过白名单（constructor / __proto__ / __lookupGetter__）', () => {
    expect(attachmentKindFor('application/pdf', 'a.constructor')).toBeNull();
    expect(attachmentKindFor('application/pdf', 'a.__proto__')).toBeNull();
    expect(attachmentKindFor('application/pdf', 'a.__lookupGetter__')).toBeNull();
    expect(planAttachments([{ name: 'a.constructor', mime: 'application/pdf', dataBase64: 'QQ==' }])).toEqual({
      ok: false,
      reason: 'type',
    });
    expect(planAttachments([{ name: 'a.__proto__', mime: 'application/pdf', dataBase64: 'QQ==' }])).toEqual({
      ok: false,
      reason: 'type',
    });
  });

  it('有扩展名但不在白名单 → 拒绝（不再按浏览器 MIME 回落）', () => {
    // 安卓选择器常把未知文件报成 text/plain：若按 MIME 回落，任意二进制都会被收下。
    expect(attachmentKindFor('text/plain', 'a.zip')).toBeNull();
    expect(attachmentKindFor('application/pdf', 'a.xyz')).toBeNull();
    expect(attachmentKindFor('application/octet-stream', 'a.rar')).toBeNull();
    // 无扩展名（旧客户端图片名 / 无后缀文本）仍保留 MIME 回退。
    expect(attachmentKindFor('text/plain', 'noext')).toBe('document');
    expect(attachmentKindFor('image/png', 'photo-1')).toBe('image');
  });

  it('分类前先做与落盘同源的文件名归一（尾随空格 / 点 / Windows 非法字符不得绕过 deny list）', () => {
    expect(attachmentKindFor('text/plain', 'setup.exe ')).toBeNull();
    expect(attachmentKindFor('text/plain', 'setup.exe.')).toBeNull();
    expect(attachmentKindFor('text/plain', 'setup.ex<e')).toBeNull();
    expect(attachmentKindFor('text/plain', 'lib.dll ')).toBeNull();
    expect(attachmentKindFor('text/plain', 'tool.apk.')).toBeNull();
    // 反方向：合法文档的尾随空格必须按清洗后的名字识别（否则会被误拒）。
    expect(attachmentKindFor('', 'report.pdf ')).toBe('document');
    expect(attachmentKindFor('', '报告.xlsx.')).toBe('document');
  });

  it('可执行 / 二进制扩展名即使 MIME 被声明成文本也拒绝', () => {
    expect(attachmentKindFor('text/plain', 'setup.exe')).toBeNull();
    expect(attachmentKindFor('application/octet-stream', 'lib.dll')).toBeNull();
    expect(attachmentKindFor('text/plain', 'tool.apk')).toBeNull();
    // 脚本类文本仍在白名单内（它们是可读文本，不是可执行载荷）。
    expect(attachmentKindFor('text/plain', 'run.ps1')).toBe('document');
  });

  it('isAllowedDocumentMime 与 attachmentKindFor 同源', () => {
    expect(isAllowedDocumentMime('application/pdf')).toBe(true);
    expect(isAllowedDocumentMime('text/plain')).toBe(true);
    expect(isAllowedDocumentMime('', 'a.md')).toBe(true);
    expect(isAllowedDocumentMime('image/png')).toBe(false);
    expect(isAllowedDocumentMime('', 'a.exe')).toBe(false);
    expect(isAllowedDocumentMime('application/zip')).toBe(false);
  });
});

describe('planAttachments —— 主进程接收的唯一校验/计量实现', () => {
  const img = (over: Partial<{ name: string; mime: string; dataBase64: string }> = {}) => ({
    mime: 'image/png',
    dataBase64: 'AAAA',
    ...over,
  });
  const doc = (over: Partial<{ name: string; mime: string; dataBase64: string }> = {}) => ({
    name: 'a.pdf',
    mime: 'application/pdf',
    dataBase64: 'AAAA',
    ...over,
  });

  it('缺省 / 空数组 → 空；非数组 → params', () => {
    expect(planAttachments(undefined)).toEqual({ ok: true, items: [] });
    expect(planAttachments(null)).toEqual({ ok: true, items: [] });
    expect(planAttachments([])).toEqual({ ok: true, items: [] });
    expect(planAttachments('x')).toEqual({ ok: false, reason: 'params' });
  });

  it('逐项归一 MIME 并保留 name；未知类型 / 缺载荷 → type', () => {
    expect(planAttachments([{ name: '报告.PDF', mime: 'application/octet-stream', dataBase64: 'QQ==' }])).toEqual({
      ok: true,
      items: [{ name: '报告.PDF', mime: 'application/pdf', dataBase64: 'QQ==' }],
    });
    expect(planAttachments([{ name: 'setup.exe', mime: 'text/plain', dataBase64: 'QQ==' }])).toEqual({
      ok: false,
      reason: 'type',
    });
    expect(planAttachments([doc({ dataBase64: '' })])).toEqual({ ok: false, reason: 'type' });
  });

  it('未知扩展名即使浏览器 MIME 可识别也按 type 拒绝（安卓 text/plain 不得放行任意二进制）', () => {
    expect(planAttachments([{ name: 'a.zip', mime: 'text/plain', dataBase64: 'QQ==' }])).toEqual({
      ok: false,
      reason: 'type',
    });
    expect(planAttachments([{ name: 'weird.xyz', mime: 'application/pdf', dataBase64: 'QQ==' }])).toEqual({
      ok: false,
      reason: 'type',
    });
    // 有扩展名但清洗后是 deny list 里的可执行名 → type（分类与落盘同源）。
    expect(planAttachments([{ name: 'setup.exe ', mime: 'text/plain', dataBase64: 'QQ==' }])).toEqual({
      ok: false,
      reason: 'type',
    });
    // 尾随空格的合法文档按清洗后的名字接收（原 name 原样透传给 store 清洗落盘）。
    expect(planAttachments([{ name: 'report.pdf ', mime: '', dataBase64: 'QQ==' }])).toEqual({
      ok: true,
      items: [{ name: 'report.pdf ', mime: 'application/pdf', dataBase64: 'QQ==' }],
    });
  });

  it('图片与文档张数分桶互不挤占', () => {
    const images = [img(), img()];
    const docs = [doc(), doc()];
    expect(planAttachments([...images, ...docs], { imageCount: 2, documentCount: 2 })).toMatchObject({ ok: true });
    expect(planAttachments([...images, img()], { imageCount: 2, documentCount: 2 })).toEqual({
      ok: false,
      reason: 'count',
    });
    expect(planAttachments([...docs, doc()], { imageCount: 2, documentCount: 2 })).toEqual({
      ok: false,
      reason: 'count',
    });
  });

  it('体积按类别分桶 + 合计上限（> 才拒）', () => {
    expect(planAttachments([doc({ dataBase64: 'a'.repeat(10) })], { documentBase64: 10 })).toMatchObject({ ok: true });
    expect(planAttachments([doc({ dataBase64: 'a'.repeat(11) })], { documentBase64: 10 })).toEqual({
      ok: false,
      reason: 'bytes',
    });
    expect(
      planAttachments([img({ dataBase64: 'i'.repeat(6) }), doc({ dataBase64: 'd'.repeat(5) })], { totalBase64: 10 }),
    ).toEqual({ ok: false, reason: 'bytes' });
  });
});

describe('documentDraftIssue —— 文档草稿四个出口', () => {
  const doc = (over: Partial<{ dataBase64: string; mime?: string; name?: string; size?: number }> = {}) => ({
    dataBase64: 'AAAA',
    mime: 'application/pdf',
    ...over,
  });

  it('可发送 → undefined', () => {
    expect(documentDraftIssue([doc(), doc()])).toBeUndefined();
    expect(documentDraftIssue([])).toBeUndefined();
  });

  it('count：超过默认 10 张；limit 可覆盖', () => {
    expect(documentDraftIssue(Array.from({ length: MOBILE_DOCUMENT_COUNT_DEFAULT + 1 }, () => doc()))).toBe('count');
    expect(documentDraftIssue(Array.from({ length: 3 }, () => doc()), { limit: 2 })).toBe('count');
    expect(documentDraftIssue(Array.from({ length: 2 }, () => doc()), { limit: 2 })).toBeUndefined();
  });

  it('processing：仍有占位（dataBase64 为空）', () => {
    expect(documentDraftIssue([doc(), doc({ dataBase64: '' })])).toBe('processing');
  });

  it('type：恢复回来的脏草稿 mime 不受支持', () => {
    expect(documentDraftIssue([doc({ mime: 'application/zip' })])).toBe('type');
  });

  it('type：有名字时按名字判（未知扩展名不得凭 MIME 混过）', () => {
    expect(documentDraftIssue([doc({ mime: 'text/plain', name: 'a.zip' })])).toBe('type');
    expect(documentDraftIssue([doc({ mime: 'application/pdf', name: 'a.xyz' })])).toBe('type');
    expect(documentDraftIssue([doc({ mime: 'text/plain', name: 'notes.txt' })])).toBeUndefined();
  });

  it('bytes：base64 合计超限（> 才拒），或单文件原始字节超限', () => {
    expect(documentDraftIssue([doc({ dataBase64: 'a'.repeat(MOBILE_DOCUMENT_BASE64_MAX) })])).toBeUndefined();
    expect(documentDraftIssue([doc({ dataBase64: 'a'.repeat(MOBILE_DOCUMENT_BASE64_MAX + 1) })])).toBe('bytes');
    expect(documentDraftIssue([doc({ size: MOBILE_DOCUMENT_SINGLE_MAX_BYTES + 1 })])).toBe('bytes');
  });
});

describe('attachmentDraftIssue —— 图片 + 文档合并判据', () => {
  const img = (over: Partial<{ dataBase64: string; mime?: string }> = {}) => ({
    dataBase64: 'IMG',
    mime: 'image/png',
    ...over,
  });
  const doc = (over: Partial<{ dataBase64: string; mime?: string; name?: string; size?: number }> = {}) => ({
    dataBase64: 'DOC',
    mime: 'application/pdf',
    ...over,
  });

  it('可发送 → undefined；空草稿也可发送', () => {
    expect(attachmentDraftIssue([img()], [doc()])).toBeUndefined();
    expect(attachmentDraftIssue([], [])).toBeUndefined();
  });

  it('count：图片或文档任一超限（默认 10 / 10）', () => {
    expect(attachmentDraftIssue(Array.from({ length: MOBILE_IMAGE_COUNT_DEFAULT + 1 }, () => img()), [])).toBe('count');
    expect(
      attachmentDraftIssue([], Array.from({ length: MOBILE_DOCUMENT_COUNT_DEFAULT + 1 }, () => doc())),
    ).toBe('count');
    expect(attachmentDraftIssue(Array.from({ length: 2 }, () => img()), [], { imageLimit: 1 })).toBe('count');
  });

  it('processing：任一图片或文档仍是占位', () => {
    expect(attachmentDraftIssue([img({ dataBase64: '' })], [doc()])).toBe('processing');
    expect(attachmentDraftIssue([img()], [doc({ dataBase64: '' })])).toBe('processing');
  });

  it('type：任一草稿 mime 不受支持', () => {
    expect(attachmentDraftIssue([img({ mime: 'image/bmp' })], [])).toBe('type');
    expect(attachmentDraftIssue([], [doc({ mime: 'application/zip' })])).toBe('type');
  });

  it('type：文档名字里的未知扩展名同样拦截（与主进程接收判据同源）', () => {
    expect(attachmentDraftIssue([], [doc({ mime: 'text/plain', name: 'a.zip' })])).toBe('type');
    expect(attachmentDraftIssue([], [doc({ mime: 'application/pdf', name: 'a.xyz' })])).toBe('type');
  });

  it('bytes：图片 + 文档合计 base64 超过 16MiB（单看各自都达标）', () => {
    const images = [{ dataBase64: 'i'.repeat(7 * 1024 * 1024), mime: 'image/png' }];
    const docs = [{ dataBase64: 'd'.repeat(10 * 1024 * 1024), mime: 'application/pdf' }];
    expect(7 * 1024 * 1024 + 10 * 1024 * 1024).toBeGreaterThan(MOBILE_ATTACHMENT_BASE64_TOTAL_MAX);
    expect(attachmentDraftIssue(images, docs)).toBe('bytes');
    // 恰等于上限放行（> 才拒）。
    expect(attachmentDraftIssue([{ dataBase64: 'a'.repeat(MOBILE_ATTACHMENT_BASE64_TOTAL_MAX) }], [])).toBeUndefined();
  });

  it('bytes：单文件原始字节超限（恢复草稿兜底）', () => {
    expect(attachmentDraftIssue([], [doc({ size: MOBILE_DOCUMENT_SINGLE_MAX_BYTES + 1 })])).toBe('bytes');
  });
});

describe('formatAttachmentBytes / displayAttachmentName / isRemoteUploadPath', () => {
  it('体积展示与全仓 fmtBytes 同口径', () => {
    expect(formatAttachmentBytes(0)).toBe('0 B');
    expect(formatAttachmentBytes(1536)).toBe('1.5 KB');
    expect(formatAttachmentBytes(10 * 1024 * 1024)).toBe('10.0 MB');
  });

  it('显示名剥目录与 36 位 uuid 前缀；普通名字恒等', () => {
    expect(displayAttachmentName(`D:/data/remote-attachments/s1/${UUID}-季度报告.pdf`)).toBe('季度报告.pdf');
    expect(displayAttachmentName(`C:\\data\\remote-attachments\\s1\\${UUID}-a b.docx`)).toBe('a b.docx');
    expect(displayAttachmentName('plain.md')).toBe('plain.md');
    expect(displayAttachmentName(`/tmp/${UUID}-`)).toBe(`${UUID}-`);
    // 非 uuid 形态的前缀不剥（避免误伤 `123-notes.md` 这类普通名）。
    expect(displayAttachmentName('123-notes.md')).toBe('123-notes.md');
  });

  it('上传路径按目录段判定（子串 / 同名文件名不得误命中）', () => {
    expect(isRemoteUploadPath('D:/data/remote-attachments/s1/a.pdf')).toBe(true);
    expect(isRemoteUploadPath('C:\\data\\remote-attachments\\cron-upload\\t1\\a.xlsx')).toBe(true);
    expect(isRemoteUploadPath('/home/u/remote-attachments')).toBe(true);
    expect(isRemoteUploadPath('D:/proj/remote-attachments-report.pdf')).toBe(false);
    expect(isRemoteUploadPath('D:/proj/remote-attachments-backup/a.pdf')).toBe(false);
    expect(isRemoteUploadPath('D:/proj/src/a.pdf')).toBe(false);
    expect(isRemoteUploadPath('')).toBe(false);
  });
});
