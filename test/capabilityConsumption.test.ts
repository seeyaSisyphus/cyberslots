/**
 * Phase 5 消费闭环对账测试：**「不支持」不再靠「点击后报错」兜底**。
 *
 * 覆盖三处修复（方案 §Phase 5 #21）：
 *  ① 桌面 `Composer` 的压缩入口按 `capabilities.compact` 前置收敛（ContextRing 面板
 *     与 CtxFullDialog 都不再出按钮）；
 *  ② `chatStore.compactSession` 与两处 autoCompact 路径对 unsupported 跳过，
 *     **不发必败 IPC**；
 *  ③ 主进程 `SessionManager.compact` 在 `ensureRuntime` **之前**类型化拒绝
 *     （不为不支持的引擎冷启动进程）。
 *
 * 边界（方案 §Phase 5 #22）：支持引擎的既有行为与 UI 显隐**不变** —— 由「正例零回归」
 * 用例守住。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

describe('Phase 5 · 桌面压缩入口按能力快照前置收敛', () => {
  const composer = read('src/renderer/src/components/Composer.tsx');

  it('★ ContextRing 读 capabilities.compact 且用 `!== false` 口径（与移动端同解）', () => {
    expect(composer).toMatch(/capabilities\?\.compact\s*!==\s*false/);
  });

  it('★ ContextRing 面板：不支持时出说明文案，不出「开始压缩」按钮', () => {
    // 三分支：不支持 → busy → 正常（顺序即优先级）。
    const idxUnsupported = composer.indexOf('compactUnsupported');
    const idxBusy = composer.indexOf("t('compactBusy')");
    expect(idxUnsupported).toBeGreaterThan(0);
    expect(idxBusy).toBeGreaterThan(idxUnsupported);
  });

  it('★ CtxFullDialog：compactCapable=false 时不渲染「压缩并继续」', () => {
    expect(composer).toMatch(/compactCapable\?:\s*boolean/);
    expect(composer).toMatch(/!busy\s*&&\s*compactCapable\s*&&/);
  });

  it('★ 正例零回归：支持引擎（undefined / true）仍渲染两个入口', () => {
    // `!== false` 使 undefined 与 true 都走「支持」分支 —— 断言这个语义没被写成
    // `=== true`（那会让未启动会话的入口消失，是功能回退）。
    expect(composer).not.toMatch(/capabilities\?\.compact\s*===\s*true/);
  });
});

describe('Phase 5 · chatStore 不再发必败 IPC', () => {
  const store = read('src/renderer/src/store/chatStore.ts');

  it('★ compactSession：unsupported 时前置 return（不发 sessionCompact）', () => {
    const m = /async compactSession\(\)[\s\S]{0,900}?\n  \},/.exec(store);
    expect(m, '未匹配到 compactSession 实现').toBeTruthy();
    const body = m![0];
    expect(body).toMatch(/capabilities\?\.compact\s*===\s*false/);
    expect(body).toMatch(/compactUnsupported/);
    // 前置 return 必须在 await sessionCompact 之前。
    const gate = body.indexOf('=== false');
    const call = body.indexOf('await window.cyberslots.sessionCompact');
    expect(gate).toBeGreaterThan(0);
    expect(call).toBeGreaterThan(gate);
  });

  it('★ 两处 autoCompact 路径都有能力门', () => {
    const gates = store.match(/capabilities\?\.compact\s*!==\s*false/g) ?? [];
    expect(gates.length, 'autoCompact 两处 + compactSession 前置门应 ≥2 处').toBeGreaterThanOrEqual(2);
    expect(store).toMatch(/autoCompactCapable/);
    expect(store).toMatch(/fallbackCompactCapable/);
  });

  it('★ 支持引擎的自动压缩逻辑不变（守卫仍按 baselineUsed 置位）', () => {
    expect(store).toMatch(/autoCompactGuard\.set\(sessionId, \{ baselineUsed: u\.used, skipTurns: 3 \}\)/);
  });
});

describe('Phase 5 · 主进程类型化拒绝（不为 unsupported 冷启动引擎）', () => {
  const sm = read('src/main/engine/SessionManager.ts');

  it('★ SessionManager.compact 的声明拒绝发生在 ensureRuntime 之前', () => {
    // 窗口 3000：lazy 量词仍停在 compact **自己**的 `\n  }`（上界放宽不改变匹配结果，
    // 只容纳方法内合法增长的注释/守卫 —— 2026-10-01 加入压缩在途互斥守卫后方法体
    // 从 ~700 涨到 ~1478 字符，原 900 窗口会把首个 `\n  }` 排除在外而误报「未匹配」）。
    const m = /async compact\(sessionId: string\): Promise<void> \{[\s\S]{0,3000}?\n  \}/.exec(sm);
    expect(m, '未匹配到 compact 实现').toBeTruthy();
    const body = m![0];
    const declCheck = body.indexOf("capabilityOf(s.meta.engine, 'compact')");
    const ensure = body.indexOf('await this.ensureRuntime(s)');
    expect(declCheck).toBeGreaterThan(0);
    expect(ensure).toBeGreaterThan(declCheck);
    // 仍保留实例兜底检查（版本门引擎可能构造期摘方法）。
    expect(body).toMatch(/if \(!s\.adapter\?\.compact\)/);
  });

  it('★ 拒绝是类型化错误（含引擎名与「不支持上下文压缩」），不是静默返回', () => {
    // 窗口同上门槛（见上一条注释）：lazy 量词只到本方法自己的收尾 `}`。
    const m = /async compact\(sessionId: string\): Promise<void> \{[\s\S]{0,3000}?\n  \}/.exec(sm);
    expect(m![0]).toMatch(/throw new Error\(L\(`引擎 \$\{s\.meta\.engine\} 不支持上下文压缩`/);
  });
});

describe('Phase 5 · i18n 四处齐备（桌面 zh/en + 移动端 zh/en）', () => {
  it('★ 桌面 zh/en 都有 compactUnsupported', () => {
    const zh = read('src/renderer/src/i18n/domains/onboarding.ts');
    const enCount = (zh.match(/compactUnsupported/g) ?? []).length;
    expect(enCount, '桌面 zh + en 各一条').toBeGreaterThanOrEqual(2);
  });

  it('★ 移动端 zh/en 已有 compactUnsupported（Phase 0 核实的既有消费）', () => {
    expect(read('mobile/src/i18n/zh.ts')).toMatch(/compactUnsupported/);
    expect(read('mobile/src/i18n/en.ts')).toMatch(/compactUnsupported/);
  });
});
