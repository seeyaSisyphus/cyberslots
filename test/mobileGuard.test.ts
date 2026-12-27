import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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

/** 统一设置产物文件 mtime（index.html + 资产 + version.json），避免半套产物 mtime 造成假新鲜。 */
function setDistMtime(root, ms) {
  for (const f of ['mobile/dist/index.html', 'mobile/dist/assets/app.js', 'mobile/dist/version.json']) {
    if (existsSync(join(root, f))) setMtime(join(root, f), ms);
  }
}

/** 造一个最小仓库：mobile/dist（含 index.html + 一个资产）+ mobile/src。 */
function makeRepo({ version = '1.3.3', channel = 'local', versionJsonChannel = channel } = {}) {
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
  writeFileSync(
    join(root, 'mobile/dist/version.json'),
    JSON.stringify({ buildAt: '2026-01-01T00:01:00.000Z', version, channel: versionJsonChannel }),
  );
  writeFileSync(join(root, 'mobile/src/main.ts'), 'export const a = 1;');
  writeFileSync(join(root, 'mobile/src/components/Panel.tsx'), 'export const P = () => null;');
  writeFileSync(join(root, 'src/shared/util.ts'), 'export const b = 2;');
  writeFileSync(join(root, 'mobile/public/manifest.json'), '{}');
  writeFileSync(join(root, 'mobile/public/sw.js'), 'self.addEventListener("fetch", () => {});');
  for (const f of MOBILE_INPUT_FILES) {
    mkdirSync(join(root, f, '..'), { recursive: true });
    writeFileSync(join(root, f), '{}');
  }
  // 根 package.json 必须在通用 '{}' 循环之后写，避免被占位 '{}' 覆盖掉 version。
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'cyberslots', version }));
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
  setDistMtime(root, T1);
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

  // 本组只锁 mtime 语义，必须显式注入空 env：Release 流水线把 CS_BUILD_CHANNEL=release
  // 设在 workflow 级 env，裸调 collectMobileStaleness 会读宿主环境，先用通道对账短路，
  // 把「新鲜/落后」断言全变成 channel 不符（v1.3.4 verify 阶段实测踩到 10 例红）。
  describe('collectMobileStaleness（端到端，真 FS）', () => {
    it('刚构建完（产物文件最新）→ 判新鲜', () => {
      const root = makeRepo();
      try {
        for (const f of ['mobile/src/main.ts', 'src/shared/util.ts', ...MOBILE_INPUT_FILES]) {
          setMtime(join(root, f), T0);
        }
        setDistMtime(root, T1);
        expect(collectMobileStaleness(root, { env: {} })).toBeNull();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('改了 mobile/src → 判落后', () => {
      const root = makeRepo();
      try {
        setDistMtime(root, T0);
        setMtime(join(root, 'mobile/src/main.ts'), T1);
        expect(collectMobileStaleness(root, { env: {} })).toMatch(/落后/u);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('改了 src/shared（mobile 共享纯逻辑）→ 判落后', () => {
      const root = makeRepo();
      try {
        setDistMtime(root, T0);
        setMtime(join(root, 'src/shared/util.ts'), T1);
        const r = collectMobileStaleness(root, { env: {} });
        expect(r).toContain('src/shared');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('改了构建配置（vite.config.ts）→ 判落后', () => {
      const root = makeRepo();
      try {
        setDistMtime(root, T0);
        setMtime(join(root, 'mobile/vite.config.ts'), T1);
        expect(collectMobileStaleness(root, { env: {} })).toContain('mobile/vite.config.ts');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('改了 mobile/src（二级子目录）→ 判落后（锁 walk 递归，不只看顶层）', () => {
      const root = makeRepo();
      try {
        setDistMtime(root, T0);
        setMtime(join(root, 'mobile/src/components/Panel.tsx'), T1);
        const r = collectMobileStaleness(root, { env: {} });
        expect(r).toMatch(/落后/u);
        expect(r).toContain('mobile/src');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('改了 mobile/public（vite 原样拷进产物）→ 判落后', () => {
      const root = makeRepo();
      try {
        setDistMtime(root, T0);
        setMtime(join(root, 'mobile/public/sw.js'), T1);
        const r = collectMobileStaleness(root, { env: {} });
        expect(r).toMatch(/落后/u);
        expect(r).toContain('mobile/public');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('改了 tailwind 主题配置（决定全部 CSS 产物）→ 判落后', () => {
      const root = makeRepo();
      try {
        setDistMtime(root, T0);
        setMtime(join(root, 'mobile/tailwind.config.ts'), T1);
        expect(collectMobileStaleness(root, { env: {} })).toContain('mobile/tailwind.config.ts');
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
        setDistMtime(root, T2);
        expect(collectMobileStaleness(root, { env: {} })).toBeNull();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('缺 index.html（构建中断/从未构建）→ 报从未构建', () => {
      const root = makeRepo();
      try {
        rmSync(join(root, 'mobile/dist/index.html'));
        expect(collectMobileStaleness(root, { env: {} })).toMatch(/从未构建/u);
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
        setMtime(join(root, 'mobile/dist/version.json'), T2);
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
        expect(collectMobileStaleness(root, { env: {} })).toBeNull();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('输入目录整体缺失 → 不抛，按现存输入判定', () => {
      const root = makeRepo();
      try {
        rmSync(join(root, 'src/shared'), { recursive: true, force: true });
        setDistMtime(root, T1);
        setMtime(join(root, 'mobile/src/main.ts'), T0);
        for (const f of MOBILE_INPUT_FILES) setMtime(join(root, f), T0);
        expect(collectMobileStaleness(root, { env: {} })).toBeNull();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it('输入清单覆盖 mobile/src、src/shared 与构建配置（防止漏登记）', () => {
    expect(MOBILE_INPUT_DIRS).toContain('mobile/src');
    expect(MOBILE_INPUT_DIRS).toContain('src/shared');
    expect(MOBILE_INPUT_DIRS).toContain('src/shared-ui');
    for (const f of [
      'package.json',
      'mobile/package.json',
      'mobile/index.html',
      'mobile/vite.config.ts',
      'mobile/tsconfig.json',
      'scripts/lib/buildChannel.mjs',
    ]) {
      expect(MOBILE_INPUT_FILES).toContain(f);
    }
  });

  describe('version.json 版本与构建来源对账（防复用旧版本/旧通道产物）', () => {
    it('decideMobileStaleness：expected 版本或通道与 actual 不符 → 报不符并点名差异；一致 → 继续看 mtime', () => {
      const base = { outIndexExists: true, builtMs: T1, inputs: [{ path: 'mobile/src', mtimeMs: T0 }] };
      const exp = { version: '1.3.4', channel: 'release' };
      expect(decideMobileStaleness({ ...base, expected: exp, actual: null })).toMatch(/version\.json/u);
      expect(decideMobileStaleness({ ...base, expected: exp, actual: { version: '1.3.3', channel: 'release' } })).toContain('1.3.3');
      expect(decideMobileStaleness({ ...base, expected: exp, actual: { version: '1.3.4', channel: 'local' } })).toContain('local');
      expect(
        decideMobileStaleness({ ...base, expected: exp, actual: { version: '1.3.4', channel: 'release' } }),
      ).toBeNull();
    });

    it('collectMobileStaleness：根 package.json bump 版本后旧 dist → 判落后（即便产物 mtime 比源码新）', () => {
      const root = makeRepo({ version: '1.3.4' }); // 根 package.json 1.3.4，version.json 也是 1.3.4
      try {
        // 模拟 npm version：根 package.json 与 dist 都在刚改过，但 dist/version.json 仍是旧 1.3.3
        writeFileSync(join(root, 'mobile/dist/version.json'), JSON.stringify({ buildAt: 'x', version: '1.3.3', channel: 'local' }));
        setDistMtime(root, T1);
        expect(collectMobileStaleness(root, { env: {} })).toMatch(/version="1\.3\.3".*1\.3\.4/u);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('collectMobileStaleness：切换 CS_BUILD_CHANNEL=release 而 dist 是 local → 判落后；同通道重建后判新鲜', () => {
      const root = makeRepo({ version: '1.3.3', channel: 'local' });
      try {
        setDistMtime(root, T1);
        expect(collectMobileStaleness(root, { env: { CS_BUILD_CHANNEL: 'local' } })).toBeNull();
        expect(collectMobileStaleness(root, { env: { CS_BUILD_CHANNEL: 'release' } })).toContain('channel="local"');

        writeFileSync(
          join(root, 'mobile/dist/version.json'),
          JSON.stringify({ buildAt: '2026-01-01T00:02:00.000Z', version: '1.3.3', channel: 'release' }),
        );
        setDistMtime(root, T1);
        expect(collectMobileStaleness(root, { env: { CS_BUILD_CHANNEL: 'release' } })).toBeNull();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('collectMobileStaleness：旧产物缺 version.json（本次改动前的存量 dist）→ 判落后强制重建一次（补齐指纹）', () => {
      const root = makeRepo();
      try {
        rmSync(join(root, 'mobile/dist/version.json'));
        setDistMtime(root, T1);
        expect(collectMobileStaleness(root, { env: {} })).toMatch(/version\.json/u);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('collectMobileStaleness：改了根 package.json 或 buildChannel.mjs（mtime）→ 判落后', () => {
      for (const file of ['package.json', 'scripts/lib/buildChannel.mjs']) {
        const root = makeRepo();
        try {
          setDistMtime(root, T1);
          setMtime(join(root, file), T2);
          expect(collectMobileStaleness(root, { env: {} }), file).toContain(file);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    });
  });
});
