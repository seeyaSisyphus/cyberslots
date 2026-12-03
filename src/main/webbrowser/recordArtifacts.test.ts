/**
 * @vitest-environment node
 *
 * 停录产物（骨架 + 网络明细）的固化与复位：
 *  - 明细只在**停录那一刻**能拿到，晚一步就没了 → 必须有落盘动作；
 *  - 它是唯一含请求/响应正文的本机文件 → 24h TTL 必须真的生效；
 *  - 复位必须三件套同进同出，否则上一轮的骨架/明细会串到下一轮。
 */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { WebNetworkEntry, WebRecordingNetDetails } from '../../shared/webBrowser';
import { REC_NET_ROOT, REC_NET_TTL_MS, applyRecordOutline, freezeRecordNet, materializeRecordNet, resetRecordState } from './recordArtifacts';

/** 可被 freezeRecordNet 就地写入的最小 tab 形状（recordNet 必须可空，不能是 undefined 字面量）。 */
const mkTab = (netLog: WebNetworkEntry[]) => ({
  recordStartedAt: 1000,
  netLog,
  recordNet: undefined as WebRecordingNetDetails | undefined,
  recordNetPayload: undefined as { json: string; count: number; bytes: number } | undefined,
});

const net = (ts: number): WebNetworkEntry => ({
  id: `n${ts}`, method: 'POST', url: 'https://e.example/api/p', type: 'xhr',
  status: 200, reqHeaders: { authorization: 'Bearer x' }, postData: '{"a":1}',
  body: '{"code":0}', ts,
} as WebNetworkEntry);

const created: string[] = [];
afterEach(() => {
  for (const p of created.splice(0)) rmSync(p, { force: true });
});

describe('freezeRecordNet（只落内存）', () => {
  it('停录时只序列化到内存，不写盘（没勾选就不该有正文落盘）', () => {
    const tab = mkTab([net(1100), net(1200)]);
    freezeRecordNet(tab);
    expect(tab.recordNetPayload?.count).toBe(2);
    expect(tab.recordNet).toBeUndefined();
    expect(tab.recordNetPayload?.json).not.toContain('Bearer x');
  });

  it('没有请求则不产载荷（不留空附件）', () => {
    const tab = mkTab([]);
    freezeRecordNet(tab);
    expect(tab.recordNetPayload).toBeUndefined();
  });
});

describe('materializeRecordNet（勾选才落盘）', () => {
  it('写 0600 文件到 0700 目录，并返回指针', () => {
    const tab = mkTab([net(1100)]);
    freezeRecordNet(tab);
    const n = materializeRecordNet(tab);
    expect(n).toBeTruthy();
    created.push(n!.path);
    expect(existsSync(n!.path)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(n!.path).mode & 0o077).toBe(0);
    }
    expect(readFileSync(n!.path, 'utf8')).toContain('"entries"');
    expect(materializeRecordNet(tab)).toBe(n);
  });

  it('超过 TTL 的旧明细在下一次落盘时被清掉', () => {
    mkdirSync(REC_NET_ROOT, { recursive: true, mode: 0o700 });
    const stale = join(REC_NET_ROOT, 'net-stale.har.json');
    writeFileSync(stale, '{}');
    created.push(stale);
    const old = new Date(Date.now() - REC_NET_TTL_MS - 60_000);
    utimesSync(stale, old, old);

    const tab = mkTab([net(1100)]);
    freezeRecordNet(tab);
    const n = materializeRecordNet(tab);
    if (n) created.push(n.path);
    expect(existsSync(stale)).toBe(false);
  });
});

describe('resetRecordState', () => {
  it('丢弃时删除明细文件；交付确认（keepNet）时保留', () => {
    const mk = () => {
      const tab = mkTab([net(1100)]);
      freezeRecordNet(tab);
      const n = materializeRecordNet(tab)!;
      created.push(n.path);
      return { tab, path: n.path };
    };
    const dropped = mk();
    resetRecordState(dropped.tab);
    expect(existsSync(dropped.path)).toBe(false);

    const kept = mk();
    resetRecordState(kept.tab, true);
    expect(existsSync(kept.path)).toBe(true);
  });
  it('三件套 + 计时基线一并复位（不留给下一轮）', () => {
    const tab = {
      recordSteps: [{ id: 'a' }],
      recordSignals: [{ kind: 'popup' }],
      recordPaused: true, recordPausedAt: 5, recordPausedMs: 7,
      recordOutline: '- button "x"', recordOutlineAt: 123,
      recordNet: { path: '/tmp/a', name: 'a', bytes: 1, entries: 1 },
    };
    resetRecordState(tab);
    expect(tab.recordSteps).toEqual([]);
    expect(tab.recordSignals).toEqual([]);
    expect(tab.recordOutline).toBeUndefined();
    expect(tab.recordOutlineAt).toBeUndefined();
    expect(tab.recordNet).toBeUndefined();
    expect(tab.recordPaused).toBe(false);
    expect(tab.recordPausedAt).toBe(0);
    expect(tab.recordPausedMs).toBe(0);
  });

  it('大纲采集打时间戳（交付时据此判断新鲜度）', () => {
    const tab: { recordOutline?: string; recordOutlineAt?: number } = {};
    applyRecordOutline(tab, '- button "x"');
    expect(tab.recordOutline).toBe('- button "x"');
    expect(tab.recordOutlineAt).toBeGreaterThan(0);
    applyRecordOutline(tab, '');
    expect(tab.recordOutline).toBeUndefined();
    expect(tab.recordOutlineAt).toBeUndefined();
  });
});
