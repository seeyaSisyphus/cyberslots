/**
 * 适配器装配守卫 —— 引擎适配器的 `new …Adapter(…)` **必须保留类型检查**。
 *
 * ## 事故（2026-10-30，dsh 会话卡「this.host.onCatalogSignal is not a function」）
 *
 * `9c8b5650` 把引擎适配器构造从 `SessionManager.startRuntimeInner` 抽到
 * `src/main/engine/<engine>/factory.ts`，但工厂是用 `as any` 写的半成品：
 *
 *   · `new (DshAdapter as any)(opts, onEvent)` —— DSH 真实签名是
 *     `(opts, host, emit, catalog?)`，`host` 位置上收到的是事件回调，构造函数里
 *     `new DshCatalogService(host)` 一订阅就抛 `this.host.onCatalogSignal is not a function`
 *     （被 engineError 判成 cause=app → 用户看到 `app.startup` 错误卡）；
 *   · `new (OpencodeAdapter as any)(opts, onEvent)` —— 同款错位（少 host/hub）；
 *   · `new KimiKapAdapter({ ...opts, kapHost } as any, onEvent)` —— 字段名也错
 *     （`KimiKapAdapterOptions` 要的是 `host`）。
 *
 * 三道防线为什么全部放行：① `as any` 关掉了构造签名检查；② 单测把适配器模块
 * `vi.mock` 掉（替身收任何参数）；③ 没有一条用例断言「工厂产出的确实是按真实
 * 签名装配好的适配器」。
 *
 * ## 本守卫的口径
 *
 * 引擎层（`src/main/engine/**.ts`，不含 `*.test.ts`）里，只要一次
 * `new …Adapter(…)` 调用的**类位**或**实参列表**里出现 `as any`，就是红。
 * 保留类型检查后，参数个数/顺序/字段名由 TypeScript 静态兜住 —— 这正是本次
 * 事故不可能再复现的判据（不需要也不该再写一份「工厂签名」的镜像声明）。
 *
 * 「能红」证据：`自检` 一段用**历史事故原文**作反例断言检测器会命中。
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const ENGINE_DIR = __dirname;

interface UntypedConstruction {
  file: string;
  line: number;
  snippet: string;
}

/** 从 `open`（指向 `(`）起找配对的 `)`；找不到返回 -1。跳过字符串/模板与注释的
 *  粗暴近似足够用 —— 适配器构造实参里不会出现带括号的裸字符串模板表达式。 */
function matchingParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 一行号的换算（扫描是全文，报错要给 file:line）。 */
function lineOf(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i += 1) if (src[i] === '\n') line += 1;
  return line;
}

/**
 * 找出把类型检查关掉的适配器构造。
 *
 * 覆盖两种历史形态（其余写法都走 TypeScript 构造签名检查，无需特判）：
 *   1. `new (DshAdapter as any)(…)` —— 类位转 `any`；
 *   2. `new KimiKapAdapter({ … } as any, …)` —— 实参里转 `any`。
 */
function findUntypedAdapterConstructions(src: string): Array<{ index: number; snippet: string }> {
  const out: Array<{ index: number; snippet: string }> = [];
  const push = (index: number, snippet: string): void => {
    if (out.some((f) => f.index === index)) return;
    out.push({ index, snippet: snippet.replace(/\s+/g, ' ').trim().slice(0, 120) });
  };

  // 形态 ①：new (XxxAdapter as any)(…)
  const castClass = /new\s*\(\s*[A-Za-z_$][\w$]*Adapter\s+as\s+any\s*\)/g;
  for (let m = castClass.exec(src); m; m = castClass.exec(src)) push(m.index, m[0]);

  // 形态 ②：new XxxAdapter(… as any …)
  const plain = /new\s+[A-Za-z_$][\w$]*Adapter\s*\(/g;
  for (let m = plain.exec(src); m; m = plain.exec(src)) {
    const open = src.indexOf('(', m.index + 3);
    if (open < 0) continue;
    const close = matchingParen(src, open);
    if (close < 0) continue;
    const args = src.slice(open, close);
    if (/\bas\s+any\b/.test(args)) push(m.index, src.slice(m.index, close + 1));
  }
  return out;
}

function scanEngineLayer(): UntypedConstruction[] {
  const findings: UntypedConstruction[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
      const src = readFileSync(full, 'utf8');
      if (!src.includes('Adapter')) continue;
      for (const hit of findUntypedAdapterConstructions(src)) {
        findings.push({ file: full.slice(ENGINE_DIR.length + 1), line: lineOf(src, hit.index), snippet: hit.snippet });
      }
    }
  };
  walk(ENGINE_DIR);
  return findings;
}

describe('适配器装配守卫', () => {
  it('引擎层不得用 as any 关掉适配器构造的类型检查', () => {
    const findings = scanEngineLayer();
    expect(
      findings.map((f) => `src/main/engine/${f.file}:${f.line}  ${f.snippet}`),
      '适配器构造出现 as any：参数错位/字段名错会被静默放行（2026-10-30 dsh app.startup 事故）',
    ).toEqual([]);
  });

  it('检测器自检：历史事故原文必须命中（否则本守卫是瞎的）', () => {
    // 形态 ①（dsh / opencode 工厂原文）
    expect(findUntypedAdapterConstructions('return new (DshAdapter as any)({ cwd }, onEvent);')).toHaveLength(1);
    expect(findUntypedAdapterConstructions('return new (OpencodeAdapter as any)(opts, onEvent);')).toHaveLength(1);
    // 形态 ②（kimi 工厂原文：opts 对象被 as any 吞掉字段名检查）
    expect(
      findUntypedAdapterConstructions('return new KimiKapAdapter({ cwd: meta.cwd, kapHost } as any, onEvent);'),
    ).toHaveLength(1);
    // 合法写法零误报：类型检查在，构造契约由 tsc 守。
    expect(
      findUntypedAdapterConstructions('return new DshAdapter({ cwd: meta.cwd, sessionId: meta.id }, this.dshHost, sink, this.dshCatalog);'),
    ).toHaveLength(0);
    // 与构造无关的 as any 不得误报。
    expect(findUntypedAdapterConstructions('const hint = opts as any; return new PiAdapter({ cwd }, sink);')).toHaveLength(0);
  });
});
