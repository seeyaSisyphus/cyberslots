import { describe, expect, it } from 'vitest';

import {
  STANDARD_FOLD_DEFAULTS_DESKTOP,
  VERBOSE_THINKING_MAX_LINES,
  foldDefaults,
  isVerboseEnabled,
  resolveFoldProfile,
  sanitizeVerboseTranscriptMap,
  setAllVerbose,
  verboseMasterState,
} from './transcriptFold';

const ENGINES = ['codex', 'claude', 'kimi'] as const;

describe('foldDefaults：标准档必须与改造前逐项一致（默认行为零变化）', () => {
  it('桌面标准档', () => {
    expect(foldDefaults('standard', 'desktop')).toEqual({
      profile: 'standard',
      workedOpen: false,
      // 契约 560：3 行视窗。
      activityWindowRows: 3,
      settleCollapse: true,
      toolSummaryOpen: false,
      thinkingOpen: false,
      cardOpen: false,
    });
    // 标准档不传限高 = ThinkingRevealWindow 走既有 120px / 288px。
    expect('thinkingMaxLines' in foldDefaults('standard', 'desktop')).toBe(false);
  });

  it('手机标准档与桌面同值（行数封顶与折叠默认不分端）', () => {
    expect(foldDefaults('standard', 'mobile')).toEqual(foldDefaults('standard', 'desktop'));
  });

  it('导出的桌面标准默认值就是 foldDefaults("standard","desktop")', () => {
    expect(STANDARD_FOLD_DEFAULTS_DESKTOP).toEqual(foldDefaults('standard', 'desktop'));
  });
});

describe('foldDefaults：详细档', () => {
  it('桌面详细档：各层默认展开 + 活动窗不封顶 + 不播收拢 + 思考限高 20 行', () => {
    expect(foldDefaults('verbose', 'desktop')).toEqual({
      profile: 'verbose',
      workedOpen: true,
      activityWindowRows: Number.POSITIVE_INFINITY,
      settleCollapse: false,
      toolSummaryOpen: true,
      thinkingOpen: true,
      thinkingMaxLines: 20,
      cardOpen: true,
    });
    expect(VERBOSE_THINKING_MAX_LINES.desktop).toBe(20);
  });

  it('手机详细档：其余同桌面，思考限高 10 行', () => {
    const mobile = foldDefaults('verbose', 'mobile');
    expect(mobile).toEqual({ ...foldDefaults('verbose', 'desktop'), thinkingMaxLines: 10 });
    expect(VERBOSE_THINKING_MAX_LINES.mobile).toBe(10);
  });

  it('活动窗行数是真 Infinity（不是大数字），叶子按「非有限值 = 全量」判定', () => {
    expect(Number.isFinite(foldDefaults('verbose', 'desktop').activityWindowRows)).toBe(false);
    expect(Number.isFinite(foldDefaults('standard', 'desktop').activityWindowRows)).toBe(true);
  });
});

describe('isVerboseEnabled / resolveFoldProfile', () => {
  it('引擎缺省或未知引擎一律按 false（标准折叠）处理', () => {
    expect(isVerboseEnabled({ codex: true }, undefined)).toBe(false);
    expect(isVerboseEnabled({ codex: true }, '')).toBe(false);
    expect(isVerboseEnabled({ codex: true }, 'not-an-engine')).toBe(false);
    expect(isVerboseEnabled(undefined, 'codex')).toBe(false);
    expect(isVerboseEnabled({}, 'codex')).toBe(false);
  });

  it('按引擎取值（显式 false 也是标准档）', () => {
    expect(isVerboseEnabled({ codex: true }, 'codex')).toBe(true);
    expect(isVerboseEnabled({ codex: false }, 'codex')).toBe(false);
    expect(isVerboseEnabled({ codex: true }, 'claude')).toBe(false);
  });

  it('会话覆盖优先于设置（Ctrl+O 双向都能覆盖）', () => {
    expect(resolveFoldProfile({ codex: false }, 'codex', 'verbose')).toBe('verbose');
    expect(resolveFoldProfile({ codex: true }, 'codex', 'standard')).toBe('standard');
    expect(resolveFoldProfile({ codex: true }, 'codex')).toBe('verbose');
    expect(resolveFoldProfile(undefined, 'codex')).toBe('standard');
  });
});

describe('总开关状态推导', () => {
  it('全开 = 开（on === total 且 total > 0）', () => {
    expect(verboseMasterState({ codex: true, claude: true, kimi: true }, ENGINES)).toEqual({
      on: 3,
      total: 3,
      all: true,
    });
  });

  it('全关 = 关', () => {
    expect(verboseMasterState({}, ENGINES)).toEqual({ on: 0, total: 3, all: false });
    expect(verboseMasterState({ codex: false, claude: false, kimi: false }, ENGINES)).toEqual({
      on: 0,
      total: 3,
      all: false,
    });
  });

  it('部分开显示为关，但仍报「已开启 N/M」', () => {
    expect(verboseMasterState({ codex: true }, ENGINES)).toEqual({ on: 1, total: 3, all: false });
  });

  it('引擎列表为空时恒为关（避免 0/0 被当成全开）', () => {
    expect(verboseMasterState({ codex: true }, [])).toEqual({ on: 0, total: 0, all: false });
  });
});

describe('setAllVerbose：只是 UI 动作，把所有引擎一起写成 true / false', () => {
  it('开：所有给定引擎都写 true', () => {
    expect(setAllVerbose(ENGINES, true)).toEqual({ codex: true, claude: true, kimi: true });
  });

  it('关：所有给定引擎都写 false（不删键，保持「显式关」语义）', () => {
    expect(setAllVerbose(ENGINES, false)).toEqual({ codex: false, claude: false, kimi: false });
  });

  it('非法引擎 id 不入表', () => {
    expect(setAllVerbose(['codex', 'not-an-engine'], true)).toEqual({ codex: true });
  });

  it('落表后总开关推导与写入意图一致', () => {
    const on = setAllVerbose(ENGINES, true);
    expect(verboseMasterState(on, ENGINES).all).toBe(true);
    const off = setAllVerbose(ENGINES, false);
    expect(verboseMasterState(off, ENGINES).all).toBe(false);
  });
});

describe('sanitizeVerboseTranscriptMap：落盘 / 远程补丁共用消毒', () => {
  it('保留合法引擎的布尔值', () => {
    expect(sanitizeVerboseTranscriptMap({ codex: true, claude: false })).toEqual({ codex: true, claude: false });
  });

  it('丢弃非法引擎键 / 非布尔值，其余照留', () => {
    expect(sanitizeVerboseTranscriptMap({ codex: true, 'not-an-engine': true, kimi: 1, claude: 'yes' })).toEqual({
      codex: true,
    });
  });

  it('全部非法（含空对象 / 数组 / null / 标量）返回 undefined = 不写盘', () => {
    expect(sanitizeVerboseTranscriptMap({})).toBeUndefined();
    expect(sanitizeVerboseTranscriptMap({ nope: true })).toBeUndefined();
    expect(sanitizeVerboseTranscriptMap({ codex: 'true' })).toBeUndefined();
    expect(sanitizeVerboseTranscriptMap([])).toBeUndefined();
    expect(sanitizeVerboseTranscriptMap(null)).toBeUndefined();
    expect(sanitizeVerboseTranscriptMap('codex')).toBeUndefined();
  });

  it('退役 id 归一到当前 id（旧宿主载荷不落空）', () => {
    expect(sanitizeVerboseTranscriptMap({ 'omp-rpc': true })).toEqual({ omp: true });
  });
});
