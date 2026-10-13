/**
 * dshHome() 与引擎 `resolveDshHome()`（`@deepseek-ai/dsh-home-paths` 的 `resolveRoot`）
 * 的口径对齐回归。
 *
 * 事故（本单元修复的缺陷）：旧实现是 `process.env.DSH_HOME ?? join(homedir(), '.dsh')` ——
 * `~` 不展开、相对路径不绝对化、纯空白当有效值；而引擎侧是
 * `resolve(expandHomePath(configured ?? (env.trim() ? env : default)))`。口径分叉的后果：
 * 读路径（工具结果图片实体）整批判 missing（有审计、不静默），写路径（跨引擎交接的附件
 * 实体/会话目录）落到引擎读不到的目录（后者会让会话此后每回合失败）。
 *
 * 差异边界（用例范围之外，如实标注）：dsh 侧还有更高优先级的 `settings.config.dshHome`
 * （profile 配置），本进程读不到；默认 bundle 不配该键，故生产上两档等价。将来默认 bundle
 * 引入该键时，dshHome() 要跟着读（见 resolveDsh.ts 的注释）。
 */

import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { dshHome } from './resolveDsh';

let prevDshHome: string | undefined;

beforeEach(() => {
  prevDshHome = process.env.DSH_HOME;
  delete process.env.DSH_HOME;
});

afterEach(() => {
  if (prevDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = prevDshHome;
});

describe('dshHome() 与引擎 resolveDshHome() 同口径', () => {
  it('未设 DSH_HOME → <homedir>/.dsh', () => {
    expect(dshHome()).toBe(resolve(join(homedir(), '.dsh')));
  });

  it('纯空白 DSH_HOME 视为未设（对齐引擎 resolveRoot 的 trim 判据）', () => {
    process.env.DSH_HOME = '   ';
    expect(dshHome()).toBe(resolve(join(homedir(), '.dsh')));
  });

  it('裸 ~ → 家目录本身（不是 `<cwd>/~`）', () => {
    process.env.DSH_HOME = '~';
    expect(dshHome()).toBe(resolve(homedir()));
  });

  it('~/… → 家目录下的子路径（分辨 `~` 前缀展开）', () => {
    process.env.DSH_HOME = join('~', 'nested', 'home');
    expect(dshHome()).toBe(join(homedir(), 'nested', 'home'));
    expect(isAbsolute(dshHome())).toBe(true);
  });

  it('相对路径按进程 cwd 绝对化（引擎 resolveRoot 的 resolve）', () => {
    process.env.DSH_HOME = join('rel', 'dsh-home');
    expect(dshHome()).toBe(resolve(join('rel', 'dsh-home')));
    expect(isAbsolute(dshHome())).toBe(true);
  });

  it('绝对路径原样可用（只是 resolve 归一）', () => {
    const abs = join(homedir(), '.cache', 'dsh-abs');
    process.env.DSH_HOME = abs;
    expect(dshHome()).toBe(resolve(abs));
  });
});
