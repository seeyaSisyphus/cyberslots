/**
 * handoverDocuments 单测：交接期文档附件的「原生内联 / 本地提取」分流。
 *
 * 真机事故锚点（2026-10-29）：omp → opencode 的 fork 把简历 PDF 只带成
 * `（附件: path）`，模型回「我无法读取 PDF」。此后交接路径必须二选一兑现内容：
 * 目标能原生收 → 读成 base64；否则本地提取文本注入正文。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import type { UnifiedMessage } from '@shared/types';

import { minimalPdf } from '../../../test/helpers/minimalPdf';

import {
  MAX_INLINE_HANDOVER_DOCUMENT_BYTES,
  prepareHandoverDocuments,
} from './handoverDocuments';

const work = mkdtempSync(join(tmpdir(), 'cyberslots-handover-docs-test-'));

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

function write(name: string, data: Buffer | string): string {
  const p = join(work, name);
  writeFileSync(p, data);
  return p;
}

const user = (text: string, attachments?: string[]): UnifiedMessage => ({
  kind: 'user',
  id: 'u1',
  turnId: 1,
  text,
  ...(attachments ? { attachments } : {}),
  createdAt: 1,
});

const PDF = new Set(['.pdf']);

describe('prepareHandoverDocuments', () => {
  it('目标可原生收 PDF → 读成 base64 交给 codec，正文不动', async () => {
    const pdf = write('resume.pdf', minimalPdf('NATIVE PDF 42'));
    const messages = [user('看看这份简历', [pdf])];

    const result = await prepareHandoverDocuments(messages, PDF);

    expect(result.inline.size).toBe(1);
    const inline = result.inline.get(pdf)!;
    expect(inline.mime).toBe('application/pdf');
    expect(inline.name).toBe('resume.pdf');
    expect(Buffer.from(inline.data, 'base64').subarray(0, 5).toString('latin1')).toBe('%PDF-');
    // 原生内联不重复提取，正文保持原样；附件路径仍在（引擎侧靠 map 认领）。
    expect(result.messages[0]).toMatchObject({ text: '看看这份简历', attachments: [pdf] });
    expect(result.extracted).toBe(0);
  });

  it('目标不收 PDF → 本地提取文本注入正文（模型真的读得到）', async () => {
    const pdf = write('resume2.pdf', minimalPdf('HANDOVER PDF 42'));
    const messages = [user('看看这份简历', [pdf])];

    const result = await prepareHandoverDocuments(messages, new Set());

    expect(result.inline.size).toBe(0);
    expect(result.extracted).toBe(1);
    const message = result.messages[0]!;
    expect(message.kind).toBe('user');
    expect(message.kind === 'user' && message.text).toContain('HANDOVER PDF 42');
    expect(message.kind === 'user' && message.text).toContain('【附件 1（resume2.pdf，已自动提取文本）】');
  });

  it('超过内联上限 → 改走本地提取（绝不把整份大文件塞进 import body）', async () => {
    const big = write('scan.pdf', Buffer.concat([minimalPdf('BIG'), Buffer.alloc(MAX_INLINE_HANDOVER_DOCUMENT_BYTES)]));
    const result = await prepareHandoverDocuments([user('大文件', [big])], PDF);

    expect(result.inline.size).toBe(0);
    expect(result.tooLarge).toBe(1);
    expect(result.messages[0]!.kind === 'user' && result.messages[0]!.text).toContain('【附件 1（scan.pdf');
  });

  it('文件不存在 → 提取失败注记仍带路径（不静默蒸发）', async () => {
    const missing = join(work, 'gone.pdf');
    const result = await prepareHandoverDocuments([user('看这个', [missing])], new Set());

    expect(result.inline.size).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.messages[0]!.kind === 'user' && result.messages[0]!.text).toContain(missing);
  });

  it('非文档附件（图片/文本）不碰：原消息引用不变', async () => {
    const txt = write('notes.md', 'hello');
    const messages = [user('见', [txt])];
    const result = await prepareHandoverDocuments(messages, new Set());

    expect(result.messages[0]).toBe(messages[0]);
    expect(result.extracted).toBe(0);
    expect(result.failed).toBe(0);
  });

  it('一次交接最多内联两份文档，其余改提取', async () => {
    const paths = [1, 2, 3].map((n) => write(`doc${n}.pdf`, minimalPdf(`DOC ${n}`)));
    const result = await prepareHandoverDocuments([user('三份', paths)], PDF);

    expect(result.inline.size).toBe(2);
    expect(result.extracted).toBe(1);
    expect(result.messages[0]!.kind === 'user' && result.messages[0]!.text).toContain('DOC 3');
  });

  it('摘要预算：单份超限按给定上限截断并如实写明（不静默丢正文）', async () => {
    const pdf = write('capped.pdf', minimalPdf(`CAP_START_${'B'.repeat(2_000)}CAP_TAIL`));
    const result = await prepareHandoverDocuments([user('长文', [pdf])], new Set(), { maxCharsPerDocument: 500 });

    const message = result.messages[0];
    const text = message?.kind === 'user' ? message.text : '';
    expect(text).toContain('仅内联前 500 字符');
    expect(text).not.toContain('CAP_TAIL');
    expect(result.documentChars).toBeGreaterThan(500);
  });

  it('收集模式：文档正文独立返回，消息引用不变（压缩摘要附录用）', async () => {
    const pdf = write('collect.pdf', minimalPdf('COLLECT DOC BODY'));
    const messages = [user('看简历', [pdf])];
    const result = await prepareHandoverDocuments(messages, new Set(), { collectDocumentText: true });

    expect(result.messages).toBe(messages); // 不改写消息：附录由调用方独立落位
    expect(result.documentText).toContain('COLLECT DOC BODY');
    expect(result.documentText).toContain('【附件 1（collect.pdf，已自动提取文本）】');
    expect(result.extracted).toBe(1);
  });

  it('摘要预算：合计用尽后的文档不解析，但留下「还有几份」的说明（不静默）', async () => {
    const a = write('budget-a.pdf', minimalPdf('DOC A BODY'));
    const b = write('budget-b.pdf', minimalPdf('DOC B BODY'));
    const result = await prepareHandoverDocuments([user('两份', [a, b])], new Set(), { maxTotalChars: 10 });

    expect(result.extracted).toBe(1);
    expect(result.skipped).toBe(1);
    const message = result.messages[0];
    const text = message?.kind === 'user' ? message.text : '';
    expect(text).toContain('另有 1 份文档因本次文档预算用尽未提取正文');
    expect(text).toContain(b); // 必须点名具体路径（摘要消费方没有 attachments 可回查）
    expect(text).not.toContain('DOC B BODY');
  });
});
