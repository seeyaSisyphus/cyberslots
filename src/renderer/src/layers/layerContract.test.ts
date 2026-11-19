/**
 * layerContract — B+ 作用域层栈的静态契约（计划 I7）。
 *
 * 目的：把「迁移后的浮层不得再裸写 fixed inset-0 / body portal / 自建 Esc」
 * 变成可执行的反例自检，而不是只靠人工 review。扫描面刻意只覆盖本期迁移的
 * 生产文件；全仓存量债务由 scripts/airspace-guard.mjs 的基线棘轮管理。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const R = 'src/renderer/src';

/** 本期迁移的生产文件（LayerSurface/LayerRoot 是原语 owner，单独豁免）。 */
const MIGRATED_FILES = [
  `${R}/components/OverlaySurface.tsx`,
  `${R}/components/ColumnOverlay.tsx`,
  `${R}/components/DialogFrame.tsx`,
  `${R}/components/ScheduledView.tsx`,
  `${R}/components/HtmlPreviewZoom.tsx`,
  `${R}/components/attachments.tsx`,
  `${R}/components/cron/RunDetailModal.tsx`,
  `${R}/components/cron/SessionPickerModal.tsx`,
  `${R}/components/FolderBrowserModal.tsx`,
  `${R}/components/race/ArtifactZoom.tsx`,
  `${R}/components/SubagentTranscript.tsx`,
  `${R}/components/stream/leaves/PlanDocCard.tsx`,
];

/** 原语 owner：唯一允许 createPortal 到 body / 计算 fixed 定位的文件。 */
const PRIMITIVE_OWNERS = new Set([
  `${R}/layers/LayerSurface.tsx`,
  `${R}/layers/LayerRoot.tsx`,
]);

/** 渲染浮层、必须委托统一底座的迁移宿主（TimePicker 是行内面板，不在此列）。 */
const OVERLAY_HOSTS = MIGRATED_FILES.filter(
  (file) => !file.endsWith('OverlaySurface.tsx') && !file.endsWith('ColumnOverlay.tsx'),
);

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

/** L1：JSX 元素的静态 className 同时含 fixed + inset-0（safe 标注/局部排序菜单豁免）。 */
export function scanFixedInset(source: string): string[] {
  return source
    .split('\n')
    .map((line, index) => ({ line, index: index + 1 }))
    .filter(({ line }) => {
      if (!line.includes('className=')) return false;
      if (!/\bfixed\b/.test(line) || !/\binset-0\b/.test(line)) return false;
      // 元素级 safe 标注：物理上够不到 dock 的局部层。
      if (line.includes('data-airspace-safe')) return false;
      // FolderBrowser 排序菜单：计划明确豁免的局部锚定浮层。
      if (line.includes('z-[65]')) return false;
      return true;
    })
    .map(({ line, index }) => `${index}: ${line.trim()}`);
}

/** L2：createPortal 直接挂 document.body（原语 owner 豁免）。 */
export function scanBodyPortal(source: string): string[] {
  return source
    .split('\n')
    .map((line, index) => ({ line, index: index + 1 }))
    .filter(({ line }) => /createPortal\s*\(/.test(line) && /document\.body/.test(line))
    .map(({ line, index }) => `${index}: ${line.trim()}`);
}

/** L5：自建 Escape keydown（局部方向键/Enter 监听不在此列）。 */
export function scanSelfEscape(source: string): string[] {
  const hits: string[] = [];
  const re = /addEventListener\(\s*['"]keydown['"][\s\S]{0,900}?['"]Escape['"]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const line = source.slice(0, match.index).split('\n').length;
    hits.push(`${line}: ${match[0].split('\n')[0]?.trim() ?? ''}`);
  }
  return hits;
}

function walkTsx(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkTsx(full, acc);
    else if (name.endsWith('.tsx') && !name.endsWith('.test.tsx')) acc.push(full);
  }
  return acc;
}

describe('layerContract · 迁移文件静态契约', () => {
  it('L1：迁移文件无裸 fixed inset-0（safe / 排序菜单除外）', () => {
    const violations = MIGRATED_FILES.flatMap((file) =>
      scanFixedInset(read(file)).map((hit) => `${file}:${hit}`),
    );
    expect(violations).toEqual([]);
  });

  it('L2：迁移文件无 createPortal(..., document.body)', () => {
    const violations = MIGRATED_FILES.filter((file) => !PRIMITIVE_OWNERS.has(file)).flatMap((file) =>
      scanBodyPortal(read(file)).map((hit) => `${file}:${hit}`),
    );
    expect(violations).toEqual([]);
  });

  it('L3：迁移宿主全部委托统一底座，LayerSurface 仍是 zIndex/data-layer-* 唯一 owner', () => {
    for (const file of OVERLAY_HOSTS) {
      const source = read(file);
      expect(source, `${file} 未委托 OverlaySurface/ColumnOverlay/LayerSurface`).toMatch(
        /from '.*(OverlaySurface|ColumnOverlay|LayerSurface)'/,
      );
    }
    const surface = read(`${R}/layers/LayerSurface.tsx`);
    expect(surface).toContain('zIndex: priority * 100000 + seq');
    expect(surface).toContain("'data-layer-scope'");
    expect(surface).toContain("'data-layer-priority'");
    expect(surface).toContain("'data-layer-seq'");
  });

  it('L4：只有 App.tsx 与 ChatView.tsx 挂持久 scope root', () => {
    const hosts = walkTsx(join(ROOT, R))
      .filter((file) => {
        const rel = relative(ROOT, file).replace(/\\/g, '/');
        if (rel.startsWith(`${R}/layers/`)) return false;
        return /<LayerRoot\b/.test(readFileSync(file, 'utf8'));
      })
      .map((file) => relative(ROOT, file).replace(/\\/g, '/'))
      .sort();
    expect(hosts).toEqual([`${R}/App.tsx`, `${R}/components/ChatView.tsx`]);
  });

  it('L5：迁移文件无自建 Escape keydown', () => {
    const violations = MIGRATED_FILES.flatMap((file) =>
      scanSelfEscape(read(file)).map((hit) => `${file}:${hit}`),
    );
    expect(violations).toEqual([]);
  });
});

describe('layerContract · 反例自检（证明扫描器真会红）', () => {
  it('裸 fixed inset-0 会被 L1 抓到', () => {
    expect(scanFixedInset('<div className="fixed inset-0 z-40" onClick={close} />')).toHaveLength(1);
    expect(scanFixedInset('<div data-airspace-safe="local" className="fixed inset-0 z-10" />')).toHaveLength(0);
  });

  it('createPortal(..., document.body) 会被 L2 抓到', () => {
    expect(scanBodyPortal('createPortal(<div />, document.body);')).toHaveLength(1);
    expect(scanBodyPortal('createPortal(<div />, root);')).toHaveLength(0);
  });

  it('自建 Escape keydown 会被 L5 抓到', () => {
    const bad = "window.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });";
    expect(scanSelfEscape(bad)).toHaveLength(1);
    const arrowOnly = "window.addEventListener('keydown', (e) => { if (e.key === 'ArrowLeft') prev(); });";
    expect(scanSelfEscape(arrowOnly)).toHaveLength(0);
  });
});
