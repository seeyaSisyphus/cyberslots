/**
 * engineCliReadings 单测 —— 钉住「快照 → 计划层读数」的安装态口径。
 *
 * 这是「同一事实两套文案」的根因所在：计划层只拿到版本号时，无法区分
 * 「没装」与「装了但版本读不出来」，只能落进 unmanaged 兜底。本文件逐引擎
 * 钉住 installed 的取值来源，尤其是**不得把配置存在性 / 探测失败当成未安装**。
 */

import { describe, expect, it } from 'vitest';

import type { EngineConfigsSnapshot } from '@shared/types';
import { engineCliReadingFromSnapshot, engineCliReadingsFromSnapshot } from './engineCliReadings';

/** 最小快照：只填映射会读到的字段。 */
function snapshot(over: Partial<EngineConfigsSnapshot> = {}): EngineConfigsSnapshot {
  return {
    kimi: { home: '', configPath: '', exists: false, providers: [] },
    codex: { home: '', configPath: '', exists: false, authMode: 'none', providers: [] },
    opencode: { installed: false },
    omp: { installed: false },
    claude: { installed: false },
    dsh: { installed: false },
    pi: { installed: false },
    qoder: { installed: false },
    antigravity: { installed: false },
    ...over,
  };
}

describe('engineCliReadingFromSnapshot — installed 口径', () => {
  it.each(['opencode', 'dsh', 'pi', 'qoder'] as const)(
    '%s：快照 installed=false 原样透传（计划层据此判 not-installed）',
    (engine) => {
      expect(engineCliReadingFromSnapshot(snapshot(), engine)).toEqual({
        version: undefined,
        installed: false,
      });
    },
  );

  it.each(['omp', 'claude'] as const)(
    '%s：installed=false 来自版本探测 → 收敛为未知，不得判未安装（契约 336）',
    (engine) => {
      expect(engineCliReadingFromSnapshot(snapshot(), engine).installed).toBeUndefined();
    },
  );

  it.each(['omp', 'claude'] as const)('%s：installed=true 仍如实透传', (engine) => {
    const snap = snapshot(
      engine === 'omp' ? { omp: { installed: true, version: '18.2.8' } } : { claude: { installed: true, version: '2.1.296' } },
    );
    expect(engineCliReadingFromSnapshot(snap, engine)).toMatchObject({ installed: true });
  });

  it('kimi：exists（config.toml 存在性）绝不能被当成 CLI 安装态', () => {
    const reading = engineCliReadingFromSnapshot(
      snapshot({ kimi: { home: '', configPath: '', exists: true, providers: [] } }),
      'kimi',
    );
    // 配置在 ≠ CLI 在；快照没有可信的「没装」事实时必须保持未知。
    expect(reading.installed).toBeUndefined();
  });

  it('kimi：kap.installed=true 或探到版本 → installed=true', () => {
    expect(
      engineCliReadingFromSnapshot(
        snapshot({
          kimi: {
            home: '',
            configPath: '',
            exists: false,
            providers: [],
            kap: { installed: true, running: false },
          },
        }),
        'kimi',
      ),
    ).toMatchObject({ installed: true });
    expect(
      engineCliReadingFromSnapshot(
        snapshot({ kimi: { home: '', configPath: '', exists: false, providers: [], version: '1.2.3' } }),
        'kimi',
      ),
    ).toMatchObject({ installed: true, version: '1.2.3' });
  });

  it('codex：没有安装态字段 → 只在探到版本时给 true，否则未知', () => {
    expect(engineCliReadingFromSnapshot(snapshot(), 'codex').installed).toBeUndefined();
    expect(
      engineCliReadingFromSnapshot(
        snapshot({ codex: { home: '', configPath: '', exists: true, authMode: 'none', providers: [], version: '1.0.0' } }),
        'codex',
      ),
    ).toMatchObject({ installed: true, version: '1.0.0' });
  });

  it('qoder：版本与安装态同时给出', () => {
    expect(
      engineCliReadingFromSnapshot(
        snapshot({ qoder: { installed: true, version: '1.1.82', cliPath: '/home/x/.local/bin/qodercli' } }),
        'qoder',
      ),
    ).toEqual({ version: '1.1.82', installed: true });
  });

  it('全引擎映射覆盖 9 个引擎（Record<EngineId> 编译期穷举）', () => {
    expect(Object.keys(engineCliReadingsFromSnapshot(snapshot())).sort()).toEqual(
      ['antigravity', 'claude', 'codex', 'dsh', 'kimi', 'omp', 'opencode', 'pi', 'qoder'].sort(),
    );
  });
});
