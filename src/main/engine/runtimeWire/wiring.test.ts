/**
 * 运行期 wire 采集的**接线**守卫（8 台接线 + acp 按安全红线豁免）。
 *
 * 为什么需要它：`runtimeWire/*Tap.ts` 各自的单测只能证明「包一层通道能落帧」，
 * 证明不了「SessionManager 真的把它挂到该引擎的适配器上」。后者只有两条检测路径：
 * ① GUI 里开开关、跑回合、导出日志看有没有帧（要人操作）；② 这条接线守卫。
 * 漏挂一台 = 该引擎导出包里静默没有 wire，而「默认关」又让线上完全无感 —— 正是本文要拦的。
 *
 * 判据（逐台机器核对，不从名单里反推）：
 *   · 每个 `EngineId` 都必须有**显式注入点**，且注入必须**受 `runtimeWireRecorderFor(meta)` 门控**
 *     （默认关：没开开关就不许挂采集器，绝不影响真实执行）；
 *   · 导出链必须仍在 IPC 上（设置开开关 → 导出对话日志 → 包里带走 wire）。
 *
 * 反例自检：删掉任一台的注入行（例如 `createPiRuntimeTap(piRuntimeWire)`）本文件立刻红；
 * 把某台的无条件挂载改成恒挂（去掉 `runtimeWireRecorderFor` 门控）也会红。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { EngineId } from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';

const ROOT = process.cwd();
const SESSION_MANAGER = readFileSync(join(ROOT, 'src', 'main', 'engine', 'SessionManager.ts'), 'utf8');
const SESSION_IPC = readFileSync(join(ROOT, 'src', 'main', 'ipc', 'session.ipc.ts'), 'utf8');

function pluginSource(engine: EngineId): string {
  return readFileSync(join(ROOT, 'src', 'main', 'engine', 'plugins', `${engine}.plugin.ts`), 'utf8');
}

/**
 * 每台引擎的注入形态（**刻意逐台写死**，而不是「任意 tap 工厂出现即过」）：
 * 一台引擎换了接缝（例如 pi 从 createChannel 改成 createProcess），这里必须同步改，
 * 强迫作者重新确认「该引擎确实还能录到帧」。
 *
 * 形态用**元组数组**而不是「`Record` + 引擎 id 键」的映射表：后者会新增一份「新引擎必须手工补一行」
 * 的注册面（`engine-onboarding:guard` 正是在压这类表只减不增）。改数组后，完备性由
 * 下面「每台引擎都有显式注入点」那条用例逐台对照 `ENGINE_LABELS` 保证 —— 漏一台照样红，
 * 但仓里不多一张必须靠人记得同步的表。
 */
const INJECTIONS: ReadonlyArray<readonly [EngineId, RegExp]> = [
  // dsh：宿主级 ws tap + 按帧内 sessionId 路由（构造期挂，常驻）。
  ['dsh', /setWireTap\(\{/],
  // kimi：REST 走 fetch 接缝、WS 走构造接缝。
  ['kimi', /createKimiRuntimeTap\(runtimeWire\)/],
  // codex / claude：spawn 上的 stdio tee（`spawn` 共用同一份注入器，逐个 spawn 点核对）。
  ['codex', /createRuntimeRecordingProcess\(spawn, runtimeWire\)/],
  ['claude', /createRuntimeRecordingProcess\(spawn, runtimeWire\)/],
  // omp：RPC 传输包装。
  ['omp', /createRuntimeRecordingOmpTransport\(OmpTransport, runtimeWire\)/],
  // opencode：只有 SSE 事件流（与录制器同口径 ws:in）。
  ['opencode', /createOpencodeRuntimeTap\(runtimeWire\)/],
  // pi：stdio JSON-RPC 的 createChannel 接缝。
  ['pi', /createPiRuntimeTap\(runtimeWire\)/],
  // antigravity：ACP 进程层的只读 tap（ondWrite/onRead 原始 NDJSON）。
  ['antigravity', /createAntigravityRuntimeTap\(runtimeWire\)/],
] as const;

/**
 * **按安全红线豁免**的引擎（不是「还没做」）：命中它的源码里必须留着这条红线的原文，
 * 且**确实没有**挂任何 tap —— 红线被删或被悄悄放开，本守卫都红。
 */
const WIRE_EXEMPT: ReadonlyArray<readonly [EngineId, RegExp]> = [
  // acp（自定义 ACP）：用户自带 CLI 的原始流量里有环境变量与敏感输出，Phase 1 不落 wire。
  ['acp', /安全红线：Phase 1 禁用自定义 ACP 的 runtimeWire 录制/],
] as const;


/** 该注入点是否**受门控**：匹配位置之前的窗口里必须出现 `runtimeWire` 的条件判断。 */
function gatedBefore(haystack: string, index: number): boolean {
  const window = haystack.slice(Math.max(0, index - 600), index);
  // 两种等价写法都接受：`...(runtimeWire ? … : {})` 与先求值再判空。
  return /runtimeWire\s*\?/.test(window) || /runtimeWireRecorderFor\(meta\)/.test(window);
}

const ENGINE_IDS = Object.keys(ENGINE_LABELS) as EngineId[];
/** 注入形态按引擎索引（数组 → Map；完备性由 `ENGINE_IDS` 逐台核对）。 */
const INJECTION = new Map<EngineId, RegExp>(INJECTIONS);
const EXEMPT = new Map<EngineId, RegExp>(WIRE_EXEMPT);
const TAP_CALL = /create\w*RuntimeTap\(|createRuntimeRecording\w*\(/;

describe('运行期 wire 采集 · 逐台引擎的接线守卫', () => {
  it('★ 每台引擎都有显式注入点（漏一台 = 该引擎导出包里静默没有 wire）', () => {
    expect(ENGINE_IDS.length, '引擎名单必须有意义').toBeGreaterThanOrEqual(8);
    const sourceFor = (engine: EngineId) => (engine === 'dsh' ? SESSION_MANAGER : pluginSource(engine));
    const missing = ENGINE_IDS.filter((engine) => {
      const participant = INJECTION.get(engine);
      if (participant) return !participant.test(sourceFor(engine));
      // 未登记的引擎只有「有红线原文、且真没挂 tap」才算合规豁免。
      const redLine = EXEMPT.get(engine);
      const src = sourceFor(engine);
      return !redLine || !redLine.test(src) || TAP_CALL.test(src);
    });
    expect(missing, `以下引擎没有挂载运行期 wire tap：${missing.join(', ')}`).toEqual([]);
    // codex / claude 共用同一份注入器：`createRuntimeRecordingProcess(spawn, runtimeWire)`
    // 必须在两台插件里各自出现一次（总共两次），缺一 = 有一台漏挂。
    const processTaps = [...pluginSource('codex').matchAll(/createRuntimeRecordingProcess\(spawn, runtimeWire\)/g), ...pluginSource('claude').matchAll(/createRuntimeRecordingProcess\(spawn, runtimeWire\)/g)];
    expect(processTaps.length, 'codex 与 claude 各需一个 stdio tee').toBe(2);
  });

  it('★ 默认关：开关注入必须受 runtimeWireRecorderFor(meta) 门控（未开启绝不挂采集器）', () => {
    // 除 dsh（宿主级 tap 常驻、由 recorder 表决定是否落帧）外，每台都必须条件挂载。
    for (const engine of ENGINE_IDS) {
      if (engine === 'dsh') continue;
      const src = pluginSource(engine);
      const pattern = INJECTION.get(engine);
      if (!pattern) continue; // 豁免引擎由上面那条用例逐条核红线
      const match = pattern.exec(src);
      expect(match, `${engine} 注入点必须存在`).toBeTruthy();
      const occurrences = [...src.matchAll(new RegExp(pattern.source, 'g'))];
      for (const hit of occurrences) {
        expect(gatedBefore(src, hit.index ?? 0), `${engine} 的注入必须受 runtimeWire 门控（默认关不许挂采集器）`).toBe(true);
      }
    }
    // dsh 的宿主 tap 也必须在「采集器表非空」时才落帧（路由函数内部早退）。
    expect(SESSION_MANAGER).toMatch(/if \(this\.runtimeWireRecorders\.size === 0\) return;/);
    // 开关语义本身也要在：环境变量与设置项两个入口，缺一就是「开了也不生效」。
    expect(SESSION_MANAGER).toMatch(/isRuntimeWireRecorderEnabled\(\)/);
    expect(SESSION_MANAGER).toMatch(/engineWireRuntime\s*!==\s*true/);
  });

  it('★ 导出链仍在：IPC「导出对话日志」把运行期采集一并带走', () => {
    expect(SESSION_IPC).toMatch(/exportRuntimeWireCapture\(sessionId/);
    // 且确实随 sessionExportLogs 那条 IPC 走（而不是被挂到别的按钮上却没接线）。
    expect(SESSION_IPC).toMatch(/sessionExportLogs[\s\S]{0,600}exportRuntimeWireCapture/);
  });

  it('★ 采集器按会话隔离且有上界（默认关也不许随会话数无限长）', () => {
    expect(SESSION_MANAGER).toMatch(/private readonly runtimeWireRecorders = new Map<string, RuntimeWireRecorder>\(\)/);
    // 上界：只保留最近 16 个会话。
    expect(SESSION_MANAGER).toMatch(/runtimeWireRecorders\.size >= 16/);
    // 会话删除 / 进程退出时清理，避免旧会话的帧串到新会话。
    expect(SESSION_MANAGER).toMatch(/runtimeWireRecorders\.delete\(sessionId\)/);
    expect(SESSION_MANAGER).toMatch(/runtimeWireRecorders\.clear\(\)/);
  });
});
