/**
 * attachmentStore 单测 —— 手机上传附件的落盘名与路径判据（2026-10-21）。
 *
 * 覆盖（每条都能红）：
 *   - 文档落盘保留清洗后的原始文件名（uuid-原名.ext），内容逐字节一致；
 *   - 路径分隔符 / Windows 非法字符 / 控制字符 / 结尾点清洗与 80 字符截断；
 *   - 无 name 时回落 MIME 扩展名，且策略表里的**每一个** MIME 都有扩展名（不落 .bin）；
 *   - `.env` 点文件与 Windows 保留设备名；
 *   - isRemoteAttachmentPath 按目录段判定（子串 / 同名文件名不得误命中）。
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  documentDraftIssue,
  MOBILE_ATTACHMENT_MIME_BY_EXT,
  MOBILE_DOCUMENT_EXTENSIONS,
} from '@shared/mobileAttachmentPolicy';
import {
  collectUndoAttachments,
  isRemoteAttachmentPath,
  planRemoteAttachments,
  sanitizeAttachmentFileName,
  saveRemoteAttachments,
} from './attachmentStore';

const UUID = '123e4567-e89b-42d3-a456-426614174000';
const UUID_PREFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i;
const UUID_ONLY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-attach-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function base64Of(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

describe('saveRemoteAttachments —— 文档保留原始文件名', () => {
  it('落盘名 = uuid-原名.ext，且内容逐字节一致', async () => {
    const paths = await saveRemoteAttachments(root, 's1', [
      { name: '季度 报告.PDF', mime: 'application/pdf', dataBase64: base64Of('pdf-bytes') },
    ]);
    expect(paths).toHaveLength(1);
    const name = basename(paths[0]!);
    expect(UUID_PREFIX.test(name)).toBe(true);
    expect(name.replace(UUID_PREFIX, '')).toBe('季度 报告.PDF');
    expect(readFileSync(paths[0]!, 'utf8')).toBe('pdf-bytes');
  });

  it('路径穿越与 Windows 非法字符被清洗（只留最后一段 + 去非法字符）', async () => {
    const paths = await saveRemoteAttachments(root, 's1', [
      { name: '..\\..\\etc\\a<b>c:d|e?.txt', mime: 'text/plain', dataBase64: base64Of('x') },
    ]);
    expect(basename(paths[0]!).replace(UUID_PREFIX, '')).toBe('abcde.txt');
    // 落盘只在 root/s1 内，绝无逃逸出来的目录。
    expect(readdirSync(root)).toEqual(['s1']);
  });

  it('超长原名截断到 80 字符并保留扩展名', async () => {
    const longName = `${'x'.repeat(120)}.pdf`;
    const paths = await saveRemoteAttachments(root, 's1', [
      { name: longName, mime: 'application/pdf', dataBase64: base64Of('x') },
    ]);
    const shown = basename(paths[0]!).replace(UUID_PREFIX, '');
    expect(shown.length).toBeLessThanOrEqual(80);
    expect(shown.endsWith('.pdf')).toBe(true);
  });

  it('同名两次上传互不覆盖（uuid 前缀保证唯一）', async () => {
    const paths = await saveRemoteAttachments(root, 's1', [
      { name: 'a.md', mime: 'text/markdown', dataBase64: base64Of('one') },
      { name: 'a.md', mime: 'text/markdown', dataBase64: base64Of('two') },
    ]);
    expect(paths[0]).not.toBe(paths[1]);
    expect(readdirSync(join(root, 's1'))).toHaveLength(2);
  });
});

describe('saveRemoteAttachments —— 扩展名回落与 MIME 覆盖', () => {
  it('无 name：回落 MIME 扩展名（pdf / jpeg → jpg）', async () => {
    const [pdf] = await saveRemoteAttachments(root, 's1', [{ mime: 'application/pdf', dataBase64: base64Of('x') }]);
    const pdfName = basename(pdf!);
    expect(UUID_ONLY.test(pdfName.replace(/\.pdf$/, ''))).toBe(true);
    expect(pdfName.endsWith('.pdf')).toBe(true);
    const [jpg] = await saveRemoteAttachments(root, 's1', [{ mime: 'image/jpeg', dataBase64: base64Of('x') }]);
    expect(basename(jpg!).endsWith('.jpg')).toBe(true);
  });

  it('有 name 但无扩展名：补 MIME 扩展名（report + docx → report.docx）', async () => {
    const paths = await saveRemoteAttachments(root, 's1', [
      {
        name: 'report',
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        dataBase64: base64Of('x'),
      },
    ]);
    expect(basename(paths[0]!).replace(UUID_PREFIX, '')).toBe('report.docx');
  });

  it('点文件保留（.env）', async () => {
    const paths = await saveRemoteAttachments(root, 's1', [
      { name: '.env', mime: 'text/plain', dataBase64: base64Of('A=1') },
    ]);
    expect(basename(paths[0]!).replace(UUID_PREFIX, '')).toBe('.env');
  });

  it('策略表里每一个 MIME 都有扩展名：无 name 落盘绝不出现 .bin', async () => {
    const mimes = [...new Set(Object.values(MOBILE_ATTACHMENT_MIME_BY_EXT))];
    const expectedExt = new Map<string, string>();
    for (const [ext, mime] of Object.entries(MOBILE_ATTACHMENT_MIME_BY_EXT)) {
      if (!expectedExt.has(mime)) expectedExt.set(mime, ext);
    }
    const paths = await saveRemoteAttachments(
      root,
      's1',
      mimes.map((mime) => ({ mime, dataBase64: base64Of('x') })),
    );
    expect(paths).toHaveLength(mimes.length);
    for (const [index, mime] of mimes.entries()) {
      const name = basename(paths[index]!);
      expect(name.endsWith('.bin'), `${mime} 落成了 .bin`).toBe(false);
      expect(name.endsWith(`.${expectedExt.get(mime)}`), `${mime} 扩展名不符`).toBe(true);
    }
  });
});

describe('sanitizeAttachmentFileName', () => {
  it('去目录、去控制字符与非法字符、去结尾点空格', () => {
    expect(sanitizeAttachmentFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeAttachmentFileName('C:\\a\\b\\c.txt')).toBe('c.txt');
    expect(sanitizeAttachmentFileName('a\u0000b\u001fc.txt')).toBe('abc.txt');
    expect(sanitizeAttachmentFileName('  spaced.pdf  ')).toBe('spaced.pdf');
    expect(sanitizeAttachmentFileName('trailing...')).toBe('trailing');
    expect(sanitizeAttachmentFileName('...')).toBe('');
    expect(sanitizeAttachmentFileName('')).toBe('');
  });

  it('Windows 保留设备名前置下划线', () => {
    expect(sanitizeAttachmentFileName('CON.pdf')).toBe('_CON.pdf');
    expect(sanitizeAttachmentFileName('nul.txt')).toBe('_nul.txt');
    // 只是以保留名开头不算命中。
    expect(sanitizeAttachmentFileName('console.log')).toBe('console.log');
  });

  it('截断保留扩展名（含中文与空格）', () => {
    const out = sanitizeAttachmentFileName(`${'报告'.repeat(60)}.xlsx`);
    expect(out.length).toBeLessThanOrEqual(80);
    expect(out.endsWith('.xlsx')).toBe(true);
  });
});

describe('sanitizeAttachmentFileName 与分类同源', () => {
  it('尾随空格 / 点 / 非法字符先归一，再判 deny list', () => {
    expect(sanitizeAttachmentFileName('setup.exe ')).toBe('setup.exe');
    expect(sanitizeAttachmentFileName('setup.ex<e')).toBe('setup.exe');
    expect(sanitizeAttachmentFileName('report.pdf ')).toBe('report.pdf');
    // 清洗结果本身不再被二次改写（分类与落盘看到同一个 basename）。
    expect(sanitizeAttachmentFileName('abcde.txt')).toBe('abcde.txt');
  });
});

describe('saveRemoteAttachments —— 分类与落盘共用文件名归一', () => {
  it('尾随空格 / 点的合法文档按清洗后的名字落盘', async () => {
    const paths = await saveRemoteAttachments(root, 's1', [
      { name: 'report.pdf ', mime: '', dataBase64: base64Of('x') },
      { name: '季度.xlsx.', mime: 'application/vnd.ms-excel', dataBase64: base64Of('y') },
    ]);
    expect(basename(paths[0]!).replace(UUID_PREFIX, '')).toBe('report.pdf');
    expect(basename(paths[1]!).replace(UUID_PREFIX, '')).toBe('季度.xlsx');
  });

  it('可执行名即使尾随空格 / 非法字符也先于落盘被拒（deny list 不得被清洗绕过）', () => {
    for (const name of ['setup.exe ', 'setup.exe.', 'setup.ex<e', 'lib.dll ', 'tool.apk.']) {
      expect(() => planRemoteAttachments([{ name, mime: 'text/plain', dataBase64: base64Of('x') }])).toThrow(
        'invalid_params: attachment',
      );
    }
    // 拒绝先于落盘：目录里不应出现任何文件。
    expect(readdirSync(root)).toEqual([]);
  });
});

describe('collectUndoAttachments —— 回填草稿必须可重发', () => {
  function remoteUploadDir(): string {
    const dir = join(root, 'remote-attachments', 's1');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  it('撤销 → 回填 → 重发：MIME 按扩展名归一，草稿判据与接收判据均放行', async () => {
    const dir = remoteUploadDir();
    const path = join(dir, `${UUID}-季度报告.pdf`);
    writeFileSync(path, 'PDFDOC');

    const payload = collectUndoAttachments([path]);
    expect(payload.documents).toHaveLength(1);
    const docs = payload.documents!;
    expect(docs[0]).toMatchObject({ name: '季度报告.pdf', mime: 'application/pdf' });
    // 回填后本地判据不得判 type / processing（否则发送被永久阻断）。
    expect(documentDraftIssue(docs)).toBeUndefined();
    // 服务端接收判据同源放行，重发落盘仍保留清洗后的原名。
    expect(planRemoteAttachments(docs)).toHaveLength(1);
    const resaved = await saveRemoteAttachments(root, 's1', docs);
    expect(basename(resaved[0]!).replace(UUID_PREFIX, '')).toBe('季度报告.pdf');
  });

  it('历史落盘的未知扩展名文件不回填（回填后会被判 type 永久阻断）', () => {
    const dir = remoteUploadDir();
    const path = join(dir, `${UUID}-legacy.xyz`);
    writeFileSync(path, 'data');
    expect(collectUndoAttachments([path]).documents).toBeUndefined();
  });
});

describe('isRemoteAttachmentPath —— 按目录段判定', () => {
  it('上传根与 cron 中转目录命中（正反斜杠通吃）', () => {
    expect(isRemoteAttachmentPath('D:/data/remote-attachments/s1/a.pdf')).toBe(true);
    expect(isRemoteAttachmentPath('C:\\data\\remote-attachments\\cron-upload\\t1\\a.xlsx')).toBe(true);
    expect(isRemoteAttachmentPath('/home/u/remote-attachments')).toBe(true);
  });

  it('文件名含同名子串不命中（工作区同名文件不得被当上传件）', () => {
    expect(isRemoteAttachmentPath('D:/proj/remote-attachments-report.pdf')).toBe(false);
    expect(isRemoteAttachmentPath('D:/proj/remote-attachments-backup/a.pdf')).toBe(false);
    expect(isRemoteAttachmentPath('D:/proj/src/a.pdf')).toBe(false);
    expect(isRemoteAttachmentPath('')).toBe(false);
  });
});

describe('MOBILE_DOCUMENT_EXTENSIONS 与落盘扩展名同源', () => {
  it('文档扩展名都在策略 MIME 表里（落盘时不会被 .bin 兜底）', () => {
    for (const ext of MOBILE_DOCUMENT_EXTENSIONS) {
      expect(MOBILE_ATTACHMENT_MIME_BY_EXT[ext]).toBeTruthy();
      expect(MOBILE_ATTACHMENT_MIME_BY_EXT[ext]!.startsWith('image/')).toBe(false);
    }
  });
});
