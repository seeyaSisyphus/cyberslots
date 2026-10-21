// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { seedEffortsFromMetas } from './chatStore';

/** 会话元数据（effort 缺省 = 用户没选过或显式清档）。 */
const meta = (id: string, effort?: string): SessionMeta => ({
  id,
  engine: 'omp-rpc',
  title: 't',
  cwd: '',
  chatMode: 'work',
  modelId: 'm',
  effort,
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

/**
 * 远端（手机）新建/fork 的会话不会走本机 create/fork 水合路径，内存 efforts
 * 里没有条目 → 思考档控件回落到引擎回推档，与磁盘 meta.effort 打架：
 * 实测 2026-09-16 omp 会话「桌面显示 High / 手机显示 Max」。锚点：
 * ① 缺失条目按 meta.effort 补齐；② 已有条目不被覆盖；③ 无需变更保持原引用；
 * ④ 未选过（effort 缺省）不凭空造条目。
 */
describe('seedEffortsFromMetas（思考档 override 内存水合兜底）', () => {
  it('远端建出的会话按 meta.effort 补齐缺失条目', () => {
    const next = seedEffortsFromMetas({}, [meta('remote-fork', 'max'), meta('other', 'high')]);
    expect(next).toEqual({ 'remote-fork': 'max', other: 'high' });
  });

  it('已有条目优先（本机用户刚选的档不被 meta 覆盖）', () => {
    const next = seedEffortsFromMetas({ s1: 'low' }, [meta('s1', 'max')]);
    expect(next).toEqual({ s1: 'low' });
  });

  it('无缺失时返回原引用（不触发无谓重渲染）', () => {
    const efforts = { s1: 'low' };
    expect(seedEffortsFromMetas(efforts, [meta('s1', 'high'), meta('s2')])).toBe(efforts);
    expect(seedEffortsFromMetas(efforts, [])).toBe(efforts);
  });

  it('未选过 / 显式清档（meta.effort 缺省）不造条目', () => {
    const next = seedEffortsFromMetas({}, [meta('a'), meta('b')]);
    expect(next).toEqual({});
  });

  it('混合场景：只补缺失的一条', () => {
    const efforts = { s1: 'ultra' };
    const next = seedEffortsFromMetas(efforts, [meta('s1', 'max'), meta('s2', 'max')]);
    expect(next).toEqual({ s1: 'ultra', s2: 'max' });
    expect(next).not.toBe(efforts);
  });
});
