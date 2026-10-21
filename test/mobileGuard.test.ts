import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  collectMobileStaleness,
  decideMobileStaleness,
  MOBILE_INPUT_DIRS,
  MOBILE_INPUT_FILES,
  newestMtime,
} from '../scripts/mobile-guard.mjs';

/**
 * mobile-guard 契约：判「mobile/dist 是否落后于源码」。
 *
 * 为什么值得一测：这个判据的两种失败模式都不报错，只静默改结果 ——
 *   假阴性（该报落后却报新鲜）→ 改了 mobile/src 打出旧手机端，产物看着正常；
 *   假阳性（该新鲜却报落后）→ 每次打包白跑 46s 移动端构建。
 *
 * 其中最要命的是**构建时刻取错来源**：若取 `mobile/dist` 的目录 mtime，vite 重写
 * 已有文件不动目录 mtime，刚构建完也会被判落后（本仓库实测踩到过）。故这里专门锁
 * 「构建时刻 = 产物内最新文件时间」这一条。
 */

/** 把文件/目录 mtime 设为指定毫秒。 */
function setMtime(p, ms) {
  const s = ms / 1000;
  utimesSync(p, s, s);
}

/** 造一个最小仓库：mobile/dist（含 index.html + 一个资产）+ mobile/src。 */
function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'cs-mobileguard-'));
  mkdirSync(join(root, 'mobile/dist/assets'), { recursive: true });
  mkdirSync(join(root, 'mobile/src'), { recursive: true });
  mkdirSync(join(root, 'src/shared'), { recursive: true });
  // 嵌套子目录：真实仓库的 mobile/src 全在 components|pages|rpc|store|i18n 下，
  // 顶层留空才能让「walk 不递归」的变异体被抓住。
  mkdirSync(join(root, 'mobile/src/components'), { recursive: true });
  mkdirSync(join(root, 'mobile/public'), { recursive: true });
  writeFileSync(join(root, 'mobile/dist/index.html'), '<html></html>');
  writeFileSync(join(root, 'mobile/dist/assets/app.js'), 'console.log(1)');
  writeFileSync(join(root, 'mobile/src/main.ts'), 'export const a = 1;');
  writeFileSync(join(root, 'mobile/src/components/Panel.tsx'), 'export const P = () => null;');
  writeFileSync(join(root, 'src/shared/util.ts'), 'export const b = 2;');
  writeFileSync(join(root, 'mobile/public/manifest.json'), '{}');
  writeFileSync(join(root, 'mobile/public/sw.js'), 'self.addEventListener("fetch", () => {});');
  for (const f of MOBILE_INPUT_FILES) {
    mkdirSync(join(root, f, '..'), { recursive: true });
    writeFileSync(join(root, f), '{}');
  }
  // 所有输入归到 T0，产物归到 T1（= 刚构建完的基线）。用例只改自己关心的那个，
  // 否则未显式设置的文件会带着真实「现在」时间压过用例设定的时刻。
  for (const f of [
    'mobile/src/main.ts',
    'mobile/src/components/Panel.tsx',
    'src/shared/util.ts',
    'mobile/public/manifest.json',
    'mobile/public/sw.js',
    ...MOBILE_INPUT_FILES,
  ]) {
    setMtime(join(root, f), T0);
  }
  for (const f of ['mobile/dist/index.html', 'mobile/dist/assets/app.js']) {
    setMtime(join(root, f), T1);
  }
  return root;
}

const T0 = Date.UTC(2026, 0, 1);
const T1 = T0 + 60_000;
const T2 = T0 + 120_000;

describe('mobile-guard：产物新鲜度判定', () => {
  describe('decideMobileStaleness（纯决策）', () => {
    it('缺产物 → 报「从未构建」', () => {
      expect(decideMobileStaleness({ outIndexExists: false, builtMs: 0, inputs: [] })).toMatch(/从未构建/u);
    });

    it('产物为空（无任何文件）→ 报不可读', () => {
      expect(
        decideMobileStaleness({ outIndexExists: true, builtMs: 0, inputs: [{ path: 'mobile/src', mtimeMs: T0 }] }),
      ).toMatch(/为空或不可读/u);
    });

    it('源比产物新 → 报落后，且点名是哪个输入', () => {
      const r = decideMobileStaleness({
        outIndexExists: true,
        builtMs: T0,
        inputs: [
          { path: 'mobile/src', mtimeMs: T0 - 1 },
          { path: 'mobile/vite.config.ts', mtimeMs: T1 },
        ],
      });
      expect(r).toContain('mobile/vite.config.ts');
      expect(r).toMatch(/落后/u);
    });

    it('源与产物同刻 → 视为新鲜（边界：相等不算落后）', () => {
      expect(
        decideMobileStaleness({ outIndexExists: true, builtMs: T0, inputs: [{ path: 'mobile/src', mtimeMs: T0 }] }),
      ).toBeNull();
    });

    it('源比产物旧 → 新鲜', () => {
      expect(
        decideMobileStaleness({ outIndexExists: true, builtMs: T1, inputs: [{ path: 'mobile/src', mtimeMs: T0 }] }),
      ).toBeNull();
    });
  });

  describe('newestMtime（采集）', () => {
    it('取目录内最新文件时间，且跳过嵌套 node_modules 与 dist', () => {
      const root = makeRepo();
      try {
        const old = T0;
        const newer = T1;
        setMtime(join(root, 'mobile/src/main.ts'), old);
        // 嵌套目录里的「更新」文件必须被忽略：它们不是构建输入。
        mkdirSync(join(root, 'mobile/src/node_modules'), { recursive: true });
        writeFileSync(join(root, 'mobile/src/node_modules/x.js'), 'x');
        setMtime(join(root, 'mobile/src/node_modules/x.js'), newer + 10_000);
        mkdirSync(join(root, 'mobile/src/dist'), { recursive: true });
        writeFileSync(join(root, 'mobile/src/dist/y.js'), 'y');
        setMtime(join(root, 'mobile/src/dist/y.js'), newer + 10_000);
        writeFileSync(join(root, 'mobile/src/other.ts'), 'o');
        setMtime(join(root, 'mobile/src/other.ts'), newer);

        expect(newestMtime(root, 'mobile/src')).toBe(newer);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('目录不存在 → 0（不抛）', () => {
      expect(newestMtime(tmpdir(), 'cs-definitely-missing-dir-xyz')).toBe(0);
    });
  });

  describe('collectMobileStaleness（端到端，真 FS）', () => {
    it('刚构建完（产物文件最新）→ 判新鲜', () => {
      const root = makeRepo();
      try {
        for (const f of ['mobile/src/main.ts', 'src/shared/util.ts', ...MOBILE_INPUT_FILES]) {
          setMtime(join(root, f), T0);
        }
        setMtime(join(root, 'mobile/dist/index.html'), T1);
        setMtime(join(root, 'mobile/dist/assets/app.js'), T1);
        expect(collectMobileStaleness(root)).toBeNull();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('改了 mobile/src → 判落后', () => {
      const root = makeRepo();
      try {
        setMtime(join(root, 'mobile/dist/index.html'), T0);
        setMtime(join(root, 'mobile/dist/assets/app.js'), T0);
        setMtime(join(root, 'mobile/src/main.ts'), T1);
        expect(collectMobileStaleness(root)).toMatch(/落后/u);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('改了 src/shared（mobile 共享纯逻辑）→ 判落后', () => {
      const root = makeRepo();
      try {
        setMtime(join(root, 'mobile/dist/index.html'), T0);
        setMtime(join(root, 'mobile/dist/assets/app.js'), T0);
        setMtime(join(root, 'src/shared/util.ts'), T1);
        const r = collectMobileStaleness(root);
        expect(r).toContain('src/shared');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('改了构建配置（vite.config.ts）→ 判落后', () => {
      const root = makeRepo();
      try {
        setMtime(join(root, 'mobile/dist/index.html'), T0);
        setMtime(join(root, 'mobile/dist/assets/app.js'), T0);
        setMtime(join(root, 'mobile/vite.config.ts'), T1);
        expect(collectMobileStaleness(root)).toContain('mobile/vite.config.ts');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('改了 mobile/src（二级子目录）→ 判落后（锁 walk 递归，不只看顶层）', () => {
      const root = makeRepo();
      try {
        setMtime(join(root, 'mobile/dist/index.html'), T0);
        setMtime(join(root, 'mobile/dist/assets/app.js'), T0);
        setMtime(join(root, 'mobile/src/components/Panel.tsx'), T1);
        const r = collectMobileStaleness(root);
        expect(r).toMatch(/落后/u);
        expect(r).toContain('mobile/src');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('改了 mobile/public（vite 原样拷进产物）→ 判落后', () => {
      const root = makeRepo();
      try {
        setMtime(join(root, 'mobile/dist/index.html'), T0);
        setMtime(join(root, 'mobile/dist/assets/app.js'), T0);
        setMtime(join(root, 'mobile/public/sw.js'), T1);
        const r = collectMobileStaleness(root);
        expect(r).toMatch(/落后/u);
        expect(r).toContain('mobile/public');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('改了 tailwind 主题配置（决定全部 CSS 产物）→ 判落后', () => {
      const root = makeRepo();
      try {
        setMtime(join(root, 'mobile/dist/index.html'), T0);
        setMtime(join(root, 'mobile/dist/assets/app.js'), T0);
        setMtime(join(root, 'mobile/tailwind.config.ts'), T1);
        expect(collectMobileStaleness(root)).toContain('mobile/tailwind.config.ts');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('**回归锁**：目录 mtime 早于源码、产物内文件晚于源码 → 必须判新鲜（构建时刻不取目录 mtime）', () => {
      const root = makeRepo();
      try {
        // 三个时刻严格拉开，才能区分两种「构建时刻」取法：
        //   目录 mtime = T0 < 源码 = T1 < 产物文件 = T2
        // 正确实现取产物内文件 → built=T2 > 输入 T1 → 新鲜；
        // 若误取目录 mtime     → built=T0 < 输入 T1 → 判落后（每次打包白跑 46s）。
        setMtime(join(root, 'mobile/dist'), T0);
        for (const f of ['mobile/src/main.ts', 'src/shared/util.ts', ...MOBILE_INPUT_FILES]) {
          setMtime(join(root, f), T1);
        }
        for (const f of ['mobile/dist/index.html', 'mobile/dist/assets/app.js']) {
          setMtime(join(root, f), T2);
        }
        expect(collectMobileStaleness(root)).toBeNull();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('缺 index.html（构建中断/从未构建）→ 报从未构建', () => {
      const root = makeRepo();
      try {
        rmSync(join(root, 'mobile/dist/index.html'));
        expect(collectMobileStaleness(root)).toMatch(/从未构建/u);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('**回归锁**：dist 侧也取「目录内最新文件」——index.html 旧、资产新 → 判新鲜', () => {
      const root = makeRepo();
      try {
        // 三个时刻严格拉开才能区分两种 builtMs 取法：
        //   index.html = T0 < 源码 = T1 < 资产 = T2
        // 正确实现取目录内最新（T2）→ 新鲜；
        // 若误取 index.html 单个文件（T0 < T1）→ 判落后（白跑 46s 构建）。
        setMtime(join(root, 'mobile/dist/index.html'), T0);
        setMtime(join(root, 'mobile/dist/assets/app.js'), T2);
        for (const f of [
          'mobile/src/main.ts',
          'mobile/src/components/Panel.tsx',
          'src/shared/util.ts',
          'mobile/public/manifest.json',
          'mobile/public/sw.js',
          ...MOBILE_INPUT_FILES,
        ]) {
          setMtime(join(root, f), T1);
        }
        expect(collectMobileStaleness(root)).toBeNull();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('输入目录整体缺失 → 不抛，按现存输入判定', () => {
      const root = makeRepo();
      try {
        rmSync(join(root, 'src/shared'), { recursive: true, force: true });
        setMtime(join(root, 'mobile/dist/index.html'), T1);
        setMtime(join(root, 'mobile/dist/assets/app.js'), T1);
        setMtime(join(root, 'mobile/src/main.ts'), T0);
        for (const f of MOBILE_INPUT_FILES) setMtime(join(root, f), T0);
        expect(collectMobileStaleness(root)).toBeNull();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it('输入清单覆盖 mobile/src、src/shared 与构建配置（防止漏登记）', () => {
    expect(MOBILE_INPUT_DIRS).toContain('mobile/src');
    expect(MOBILE_INPUT_DIRS).toContain('src/shared');
    expect(MOBILE_INPUT_DIRS).toContain('src/shared-ui');
    for (const f of ['mobile/package.json', 'mobile/index.html', 'mobile/vite.config.ts', 'mobile/tsconfig.json']) {
      expect(MOBILE_INPUT_FILES).toContain(f);
    }
  });
});
