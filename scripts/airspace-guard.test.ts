/**
 * airspace-guard 契约测试（契约 445）。
 *
 * 两层判据：
 * 1. AST 规则本身：Rule A（fixed + inset-0）、Rule B（createPortal → document.body）、
 *    safe 豁免、嵌套 JSX 不继承 className；
 * 2. 守卫真的接上了：`--selftest` 能跑通（内含默认门禁、棘轮拒绝/接受、allowlist
 *    失效、空扫描面、同签名重复计数等 15 条自检），且 `typecheck:web` 与 `ci-static`
 *    都挂了它 —— 实现正确但没接线的门禁等于没做（契约 205④）。
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { scanSource } from './airspace-guard.mjs';

const GUARD = fileURLToPath(new URL('./airspace-guard.mjs', import.meta.url));

function rulesOf(source: string): string[] {
  return scanSource(source, 'fixture.tsx')
    .map((v) => v.rule)
    .sort();
}

describe('airspace-guard Rule A：fixed inset-0', () => {
  it('字面量 className 同时含 fixed 与 inset-0 → 报 A', () => {
    expect(rulesOf(`export const A = () => <div className="fixed inset-0 z-50" />;`)).toEqual(['A']);
  });

  it('模板字面量里的静态片段也能识别', () => {
    expect(rulesOf('export const A = () => <div className={`fixed inset-0 ${x ? "a" : "b"}`} />;')).toEqual(['A']);
  });

  it('条件分支里的类名也能识别', () => {
    expect(rulesOf(`export const A = () => <div className={x ? 'fixed' : 'inset-0'} />;`)).toEqual(['A']);
  });

  it('只有 fixed 或只有 inset-0 不报', () => {
    expect(rulesOf(`export const A = () => <div className="fixed z-10" />;`)).toEqual([]);
    expect(rulesOf(`export const A = () => <div className="absolute inset-0" />;`)).toEqual([]);
  });

  it('data-airspace-safe 非空理由豁免；空理由不豁免', () => {
    expect(rulesOf(`export const A = () => <div data-airspace-safe="boot" className="fixed inset-0" />;`)).toEqual([]);
    expect(rulesOf(`export const A = () => <div data-airspace-safe="" className="fixed inset-0" />;`)).toEqual(['A']);
  });

  it('嵌套 JSX 的 className 不被父元素继承（防重复/误报）', () => {
    const src = `export const A = () => <section className="p-2"><div className="fixed inset-0" /></section>;`;
    expect(rulesOf(src)).toEqual(['A']);
  });
});

describe('airspace-guard Rule B：createPortal → document.body', () => {
  it('portal 到 document.body → 报 B', () => {
    const src = `import { createPortal } from 'react-dom'; export const P = () => createPortal(<div />, document.body);`;
    expect(rulesOf(src)).toEqual(['B']);
  });

  it('portal 到普通 host 不报', () => {
    const src = `import { createPortal } from 'react-dom'; export const P = (host) => createPortal(<div />, host);`;
    expect(rulesOf(src)).toEqual([]);
  });

  it('第一个参数子树含 data-airspace-safe → 豁免', () => {
    const src = `import { createPortal } from 'react-dom'; export const P = () => createPortal(<div data-airspace-safe="settings" />, document.body);`;
    expect(rulesOf(src)).toEqual([]);
  });
});

describe('airspace-guard 接线', () => {
  it('--selftest 通过（15 条正/反例含默认门禁、棘轮、allowlist 失效与同签名重复计数）', () => {
    const out = execFileSync(process.execPath, [GUARD, '--selftest'], { encoding: 'utf8' });
    expect(out).toContain('--selftest 通过');
  });

  it('typecheck:web 与 ci-static 都挂上了守卫', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(pkg.scripts['typecheck:web']).toContain('node scripts/airspace-guard.mjs');

    const gates = readFileSync(new URL('../scripts/run-gates.mjs', import.meta.url), 'utf8');
    const start = gates.indexOf("'ci-static': [");
    const end = gates.indexOf("'ci-behavior'");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const ciStatic = gates.slice(start, end);
    expect(ciStatic).toContain("'airspace:selftest'");
    expect(ciStatic).toContain("'airspace:allowlist'");
  });
});
