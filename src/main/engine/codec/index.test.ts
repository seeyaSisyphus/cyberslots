/**
 * codec 注册表回归锚点 —— 「哪些引擎有原生交接能力」的**能力矩阵**。
 *
 * 这张矩阵是产品行为的一部分（用户看到的交接分割线/保真度据此分叉），故必须
 * 显式锁住：登记进来的引擎都要有可用实现；**没登记的引擎必须返回 undefined**
 *（调用方据此回落文本种子 —— 给它们写占位 codec 会让能力矩阵看起来已覆盖，
 * 掩盖真实缺口）。
 */

import { describe, expect, it } from 'vitest';

import type { EngineId } from '@shared/types';

import { codecFor } from './index';

/** 已有探针实证的**文件级**引擎（有 encode + materialize：fork 时合成产物）。 */
const FILE_LEVEL: EngineId[] = ['claude', 'codex', 'omp-rpc', 'dsh'];
/** 已有探针实证的**协议级**引擎（只有 inject：注入一个已存在的引擎会话）。 */
const PROTOCOL_LEVEL: EngineId[] = ['opencode'];
/** 已有探针实证的引擎（登记在册）。 */
const SUPPORTED: EngineId[] = [...FILE_LEVEL, ...PROTOCOL_LEVEL];
/**
 * 尚未实证的引擎（必须缺席 → 走文本种子）。
 *
 * 注：opencode 曾在 v1→v2 替换期间**短暂移出**注册表（v2 删了它当时依赖的
 * `/sync/replay`）；v2 的结构化导入（`/api/experimental/session/import`）实测
 * 可用后已**重新登记**（探针 `.dev/ocv2-probe/probe-import.mjs`：模型能复述
 * 导入的历史暗号）。
 */
const UNSUPPORTED: EngineId[] = ['kimi', 'antigravity'];

describe('codecFor：原生交接能力矩阵', () => {
  it('登记在册的引擎返回实现，且 engine 字段与查询键一致', () => {
    for (const e of SUPPORTED) {
      const codec = codecFor(e);
      expect(codec).toBeDefined();
      expect(codec!.engine).toBe(e);
    }
  });

  it('★ 未实证的引擎返回 undefined（不写占位 codec）', () => {
    for (const e of UNSUPPORTED) expect(codecFor(e)).toBeUndefined();
  });

  it('文件级 codec 必须实现 encode + materialize（有产物、无 inject）', () => {
    for (const e of FILE_LEVEL) {
      const codec = codecFor(e)!;
      // 文件级 = 有产物：encode + materialize 都在；`inject` 必须**缺席**
      // （两条路线互斥，调用方以「有没有 encode」分派）。
      expect(typeof codec.materialize).toBe('function');
      expect(typeof codec.encode).toBe('function');
      expect(codec.capability.note.length).toBeGreaterThan(0);
      // 只声明「能承载真工具回合」的引擎才走原生档；目前皆真。
      expect(codec.capability.toolTurns).toBe(true);
      expect(codec.inject).toBeUndefined();
    }
  });

  it('★ 协议级 codec 必须实现 inject 且**没有** encode/materialize（无产物可言）', () => {
    for (const e of PROTOCOL_LEVEL) {
      const codec = codecFor(e)!;
      expect(typeof codec.inject).toBe('function');
      // 协议级没有「产物」：这两个方法在场会让调用方走错分派分支
      // （nativeHandover 会拿它当文件级去 encode/materialize）。
      expect(codec.encode).toBeUndefined();
      expect(codec.materialize).toBeUndefined();
      expect(codec.capability.note.length).toBeGreaterThan(0);
      expect(codec.capability.toolTurns).toBe(true);
    }
  });

  it('★ 能力声明如实：omp-rpc 的图片能力为 true（blob 实体已探针实证），note 写明实体位置', () => {
    // 2026-09-23 起为 true：`.dev/probe-omp-image.mjs` 六臂 PASS + `.dev/_omp-image-verdict.log`
    // （blob:sha256 块 + <agentdir>/blobs 实体，真模型读出像素里的暗号；反例三臂证明
    // mimeType 必须与字节一致）。改这里必须附新探针证据。
    expect(codecFor('omp-rpc')!.capability.images).toBe(true);
    expect(codecFor('omp-rpc')!.capability.note).toContain('blobs');
    // 另两个引擎同样是实测支持图片内联的，不得因为某一个而一起收窄。
    expect(codecFor('claude')!.capability.images).toBe(true);
    expect(codecFor('codex')!.capability.images).toBe(true);
  });

  it('★ opencode 是协议级（v2 结构化导入）：图片能力 true，note 写明 v2 端点', () => {
    const oc = codecFor('opencode')!;
    // v2 的 `Prompt.FileAttachment` 带 `data`(base64) + `mime` + `source`，可内联真图片。
    // 真机实证：`.dev/ocv2-probe/probe-import.mjs`（模型复述导入的历史）。
    expect(oc.capability.images).toBe(true);
    expect(oc.capability.note).toContain('/api/experimental/session/import');
  });

  it('★ dsh 是文件级：图片能力 true（内容寻址附件已探针实证），note 写明产物形态', () => {
    const dsh = codecFor('dsh')!;
    // 2026-09-23 起为 true：`.dev/_img-accept-dsh.mjs` 实证「附件实体 + user/message 引用块」
    // 可合成（冷启动 session/create 恢复后模型读出暗号）；`.dev/_img-E.json` E3 臂坐实了
    // 反向代价（引用/实体不一致 → 会话此后每回合失败 = 静默砖化）→ 编码期自检 + home 闸门。
    expect(dsh.capability.images).toBe(true);
    expect(dsh.capability.note).toContain('session.v3.jsonl.zstd');
    expect(dsh.capability.note).toContain('attachments');
    // 有可用性闸门（协议版本 + dsh 可定位性收口）—— 不是恒真，故必须是个函数。
    expect(typeof dsh.available).toBe('function');
  });
});
