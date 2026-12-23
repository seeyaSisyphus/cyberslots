import { describe, expect, it } from 'vitest';

import type { EngineId } from './types';
import {
  ENGINE_PROBATION_VERSIONS,
  assessUpgradeCompatibility,
  hasEngineProbation,
  isProbationEnabled,
  isVersionInProbation,
  probationVersions,
  certifiedState,
  certifiedVersions,
  certifiedVersionList,
  certificationStatusFor,
  isVersionAboveTestedBaseline,
  isVersionCertified,
  isVersionTested,
  latestTestedVersion,
  setProbationEnabledForTest,
  testedRange,
} from './engineCertification';

describe('引擎版本认证清单', () => {
  it('只有 probe 证据版本可认证：未登记版本/未知版本一律 false，认证体系始终生效', () => {
    // 清单只收有 recorded + engineVersionSource=probe 台账条目的版本（见台账）。
    expect(isVersionCertified('claude', '2.1.353')).toBe(true);
    expect(isVersionCertified('claude', '2.1.0')).toBe(false);
    expect(isVersionCertified('kimi', '2.5.0')).toBe(false);
    // 有清单但目标版本未知 = 无法证明已认证，必须 false（不能与「未建立清单」混同）。
    expect(isVersionCertified('claude', undefined)).toBe(false);
    // 有清单（即使为空）≠ 未建立体系：闸门必须仍然生效。
    expect(certifiedVersionList('claude')).toEqual(['2.1.353']);
    // kimi 2.10.1 已晋级观察期（certified=[]、probation=['2.10.1']）。
    expect(certifiedVersionList('kimi')).toEqual([]);
    expect(ENGINE_PROBATION_VERSIONS.kimi).toEqual(['2.10.1']);
    expect(certificationStatusFor('kimi', '2.10.1')).toBe('probation');
    // omp 19.8.11 已观察期转正（certified=['19.8.11']、probation 不再含 omp）。
    expect(certifiedVersionList('omp')).toEqual(['19.8.11']);
    expect(ENGINE_PROBATION_VERSIONS.omp).toBeUndefined();
    expect(certificationStatusFor('omp', '19.8.11')).toBe('certified');
    expect(certifiedVersionList('omp')).not.toBeUndefined();
    // 「未建立认证体系」的对照：**8 个引擎现在全部已建体系**（opencode / pi 已建体系），
    // 所以只能用未登记的 id 走同一张查表路径 —— 这不是造数据，而是守住「查表未命中原样返回
    // undefined」这条分支（若哪天有人把未命中改成空数组，未建体系的引擎会被误判成
    // 「已建体系但零认证」，设置页徽标就从「无体系」变成「未认证」）。
    const unregistered = 'unregistered-engine' as EngineId;
    expect(certifiedVersionList(unregistered)).toBeUndefined();
    expect(isVersionCertified(unregistered, undefined)).toBeUndefined();
    expect(isVersionCertified(unregistered, '9.9.9')).toBeUndefined();
    // opencode 2.6.7 已观察期转正（certified=['2.6.7']、probation 不再含 opencode）；
    // 未登记版本一律 false（与「无体系」的 undefined 区分）。
    expect(certifiedVersionList('opencode')).toEqual(['2.6.7']);
    expect(ENGINE_PROBATION_VERSIONS.opencode).toBeUndefined();
    expect(isVersionCertified('opencode', '2.6.7')).toBe(true);
    expect(certificationStatusFor('opencode', '2.6.7')).toBe('certified');
    expect(isVersionCertified('opencode', '9.9.9')).toBe(false);
  });
});

describe('certifiedState：当前安装版本的四态（设置页徽标唯一判据）', () => {
  it('命中清单 → certified，不含清单的版本 → uncertified', () => {
    // 现有认证版本都必须落 certified（否则设置页会给已认证版本挂徽标）。
    // codex 0.177.4 已观察期转正（certified=['0.177.4']）；上一代 0.175.0 已随转正归档为 superseded：不在清单即未认证。
    expect(certifiedState('codex', '0.177.4')).toBe('certified');
    expect(certifiedState('codex', '0.175.0')).toBe('uncertified');
    expect(certifiedState('claude', '2.1.353')).toBe('certified');
    // dsh 0.3.0-rc.4 已观察期转正（certified=['0.3.0-rc.4']、probation 不再含 dsh），与 pi 转正口径一致。
    expect(certifiedVersionList('dsh')).toEqual(['0.3.0-rc.4']);
    expect(ENGINE_PROBATION_VERSIONS.dsh).toBeUndefined();
    expect(certificationStatusFor('dsh', '0.3.0-rc.4')).toBe('certified');
    expect(certifiedState('dsh', '0.3.0-rc.4')).toBe('certified');
    // omp 19.8.11 已观察期转正（certified=['19.8.11']、probation 不再含 omp）；上一代 19.8.8 已按归档转 superseded。
    expect(certifiedVersionList('omp')).toEqual(['19.8.11']);
    expect(ENGINE_PROBATION_VERSIONS.omp).toBeUndefined();
    expect(certificationStatusFor('omp', '19.8.11')).toBe('certified');
    expect(certifiedState('omp', '19.8.11')).toBe('certified');
    expect(certifiedState('omp', '19.8.8')).toBe('uncertified');
    expect(certifiedState('omp', '19.8.6')).toBe('uncertified');
    // 更早的观察期版本 19.4.4 同样不在清单：未认证。
    expect(certifiedState('omp', '19.4.4')).toBe('uncertified');
    expect(certifiedState('kimi', '2.5.0')).toBe('uncertified');
    expect(certifiedState('kimi', '9.9.9')).toBe('uncertified');
  });

  it('当前版本未探到 / 空串 → unknown（读不到 ≠ 未认证，与升级闸刻意相反）', () => {
    expect(certifiedState('claude', undefined)).toBe('unknown');
    expect(certifiedState('claude', null)).toBe('unknown');
    expect(certifiedState('claude', '')).toBe('unknown');
    expect(certifiedState('claude', '   ')).toBe('unknown');
  });

  it('无认证体系 → no-system（先判体系，current 未知也不落 unknown）', () => {
    // 同上：真实引擎全部已建体系，用未登记 id 证「先判体系」这条分支。
    const unregistered = 'unregistered-engine' as EngineId;
    expect(certifiedState(unregistered, '1.0.0')).toBe('no-system');
    expect(certifiedState(unregistered, '9.9.9')).toBe('no-system');
    expect(certifiedState(unregistered, undefined)).toBe('no-system');
  });

  it('版本串同源规范化：仅容忍前导 v 与首尾空白；主版本与预发布尾巴必须严格匹配', () => {
    // `--version` 兜底已保留 `-rc.2` 等预发布尾巴（不再截断），`0.3.0` 与已认证的 `0.3.0-rc.4` 属不同构建。
    expect(certifiedState('dsh', '0.3.0')).toBe('uncertified');
    expect(certificationStatusFor('dsh', '0.3.0-rc.4')).toBe('certified');
    expect(certifiedState('dsh', 'v0.3.0-rc.4')).toBe('certified');
    // 不同预发布是不同构建，不能被主版本号吞掉（0.2.2-rc.5 是上一代已归档构建）。
    expect(certificationStatusFor('dsh', '0.2.2-rc.5')).toBe('uncertified');
    expect(certificationStatusFor('dsh', '0.3.0-rc.1')).toBe('uncertified');
    expect(certifiedState('dsh', '0.2.2-rc.5')).toBe('uncertified');
    expect(certifiedState('codex', 'v0.177.4')).toBe('certified');
    // 稳定版清单条目不被预发布串冒认。
    expect(certifiedState('claude', '2.1.353-rc.1')).toBe('uncertified');
    // 四段版本不能被截成三段后与清单假匹配（解析必须整串锚定）。
    expect(certifiedState('claude', '2.1.353.1')).toBe('uncertified');
    // checkCurrent 会剥掉 v 前缀；两种形态都按同版处理。
    expect(certifiedState('claude', 'v2.1.353')).toBe('certified');
  });

  it('前后空格 trim 后比较', () => {
    expect(certifiedState('claude', ' 2.1.353 ')).toBe('certified');
    expect(certifiedState('claude', '  2.1.0  ')).toBe('uncertified');
  });
});

describe('testedRange：已测区间由证据集合派生（G5）', () => {
  it('每个有认证体系的引擎：versions 与 certified+probation 并集一致，min/max 是端点', () => {
    for (const engine of ['dsh', 'kimi', 'omp', 'claude', 'codex', 'antigravity'] as const) {
      const range = testedRange(engine);
      expect(range, `${engine} 缺少 testedRange`).toBeDefined();
      // 顺序由实现决定（按版本核心号），这里只断言**集合一致**，避免与排序细节耦合。
      // 观察期版本同样有完整 probe 证据，必须计入「已测」。
      const evidenced = [
        ...new Set([...(certifiedVersionList(engine) ?? []), ...(ENGINE_PROBATION_VERSIONS[engine] ?? [])]),
      ].sort();
      expect([...range!.versions].sort()).toEqual(evidenced);
      expect(range!.min).toBe(range!.versions[0]);
      expect(range!.max).toBe(range!.versions[range!.versions.length - 1]);
      expect(range!.versions).toContain(range!.min);
      expect(range!.versions).toContain(range!.max);
    }
  });

  it('antigravity：certified=[1.6.3] 时 range 含 1.6.3；观察期闸不再拦截已转正版本', () => {
    expect(certifiedVersionList('antigravity')).toEqual(['1.6.3']);
    expect(ENGINE_PROBATION_VERSIONS.antigravity ?? []).toEqual([]);
    const range = testedRange('antigravity');
    expect(range).toBeDefined();
    expect(range!.versions).toEqual(['1.6.3']);
    expect(range!.min).toBe('1.6.3');
    expect(range!.max).toBe('1.6.3');
    expect(certificationStatusFor('antigravity', '1.6.3')).toBe('certified');
    expect(isVersionCertified('antigravity', '1.6.3')).toBe(true);
    // 已转正版本不受观察期开关影响。
    setProbationEnabledForTest(false);
    try {
      expect(isVersionCertified('antigravity', '1.6.3')).toBe(true);
    } finally {
      setProbationEnabledForTest(undefined);
    }
  });

  it('opencode：2.6.7 已观察期转正（certified 语义）', () => {
    expect(certifiedVersionList('opencode')).toEqual(['2.6.7']);
    expect(ENGINE_PROBATION_VERSIONS.opencode).toBeUndefined();
    expect(certificationStatusFor('opencode', '2.6.7')).toBe('certified');
    expect(isVersionCertified('opencode', '2.6.7')).toBe(true);
    // 上一代版本 2.5.1 已按归档转 superseded：不在清单即未认证。
    expect(certifiedState('opencode', '2.5.1')).toBe('uncertified');
  });

  it('只有 certified 与 probation 都 undefined 才是无体系 → undefined', () => {
    // 全部真实引擎都已建体系：用未登记 id 守分支。
    expect(testedRange('unregistered-engine' as EngineId)).toBeUndefined();
  });

  it('区间不是「字符串范围」：未录过的版本不在 versions 里', () => {
    expect(testedRange('kimi')!.versions).not.toContain('2.5.3');
    expect(testedRange('codex')!.versions).not.toContain('0.168.0');
  });
});

describe('方案 A：实测基线比较与升级兼容评估', () => {
  it('latestTestedVersion / isVersionTested / isVersionAboveTestedBaseline 正确处理 certified 与 probation', () => {
    const claudeLatest = latestTestedVersion('claude')!;
    const codexLatest = latestTestedVersion('codex')!;
    expect(claudeLatest).toBeTruthy();
    expect(codexLatest).toBeTruthy();
    expect(isVersionTested('claude', claudeLatest)).toBe(true);
    expect(isVersionTested('claude', `v${claudeLatest}`)).toBe(true);
    expect(isVersionTested('codex', codexLatest)).toBe(true);

    expect(isVersionAboveTestedBaseline('claude', claudeLatest)).toBe(false);
    expect(isVersionAboveTestedBaseline('claude', '9.9.9')).toBe(true);
    expect(isVersionAboveTestedBaseline('claude', '1.0.0')).toBe(false);
    expect(isVersionAboveTestedBaseline('dsh', '0.3.0-rc.9')).toBe(true);
    expect(isVersionAboveTestedBaseline('dsh', '0.3.0')).toBe(true);
  });

  it('assessUpgradeCompatibility 准确区分 tested / below-tested / untested-compatible / major-jump / unknown-target / no-baseline', () => {
    const claudeLatest = latestTestedVersion('claude')!;
    expect(assessUpgradeCompatibility('claude', '2.1.0', claudeLatest).tier).toBe('tested');
    // 滞后镜像目标低于最近实测基线：绝不谎称「高于最近实测版本」。
    expect(assessUpgradeCompatibility('claude', '2.1.0', '2.1.100')).toEqual({
      tier: 'below-tested',
      latestTested: claudeLatest,
    });
    expect(assessUpgradeCompatibility('claude', claudeLatest, '2.1.999')).toEqual({
      tier: 'untested-compatible',
      latestTested: claudeLatest,
    });
    expect(assessUpgradeCompatibility('claude', claudeLatest, '3.0.0')).toEqual({
      tier: 'major-jump',
      latestTested: claudeLatest,
    });
    expect(assessUpgradeCompatibility('claude', claudeLatest, undefined)).toEqual({
      tier: 'unknown-target',
      latestTested: claudeLatest,
    });
    // 不可解析的非 semver 目标同样归入 unknown-target
    expect(assessUpgradeCompatibility('claude', claudeLatest, 'nightly')).toEqual({
      tier: 'unknown-target',
      latestTested: claudeLatest,
    });
    expect(assessUpgradeCompatibility('unregistered-engine' as EngineId, '1.0.0', '1.0.1')).toEqual({
      tier: 'no-baseline',
    });
    // 两段版本号（x.y）兼容比较
    expect(isVersionAboveTestedBaseline('claude', '3.0')).toBe(true);
    // 0.x 版本下 minor 跃迁按 major-jump 提醒
    const codexLatest = latestTestedVersion('codex')!;
    expect(assessUpgradeCompatibility('codex', codexLatest, '0.999.0').tier).toBe('major-jump');
  });
});

describe('观察期开关与 semver 比较边界', () => {
  it('关闭观察期：probationVersions 归空、观察期版本视同 certified', () => {
    setProbationEnabledForTest(false);
    try {
      expect(isProbationEnabled()).toBe(false);
      expect(probationVersions('opencode')).toEqual([]);
      expect(hasEngineProbation('opencode')).toBe(false);
      expect(isVersionInProbation('opencode', '2.6.7')).toBe(false);
      expect(certificationStatusFor('opencode', '2.6.7')).toBe('certified');
      // 未登记观察期清单的引擎同样走「无观察期」分支
      expect(isVersionInProbation('claude', '2.1.353')).toBe(false);
    } finally {
      setProbationEnabledForTest(undefined);
    }
    // 复位后回到默认开启
    expect(isProbationEnabled()).toBe(true);
  });

  it('CS_PROBATION=0 环境开关同样关闭观察期', () => {
    const prev = process.env.CS_PROBATION;
    process.env.CS_PROBATION = '0';
    try {
      expect(isProbationEnabled()).toBe(false);
      expect(probationVersions('antigravity')).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.CS_PROBATION;
      else process.env.CS_PROBATION = prev;
    }
  });

  it('观察期命中与缺省版本：undefined 版本视为在观察期', () => {
    setProbationEnabledForTest(true);
    try {
      expect(probationVersions('claude')).toEqual([]);
      expect(isVersionInProbation('antigravity', '1.6.1')).toBe(false);
      expect(isVersionInProbation('opencode', '2.6.7')).toBe(false);
      // 观察期锚点动态取当前仍在观察期的引擎，避免每代转正都手改硬编码版本号；
      // 全部引擎都已转正时清单为空，此时只断言没有引擎被误留在观察期，未来出现新的观察期版本会自动恢复三态断言。
      const probationEngine = (Object.keys(ENGINE_PROBATION_VERSIONS) as Array<
        keyof typeof ENGINE_PROBATION_VERSIONS
      >).find((engine) => (ENGINE_PROBATION_VERSIONS[engine]?.length ?? 0) > 0);
      if (probationEngine) {
        const probationVersion = ENGINE_PROBATION_VERSIONS[probationEngine]?.[0];
        expect(probationVersion).toBeDefined();
        expect(isVersionInProbation(probationEngine, probationVersion)).toBe(true);
        expect(isVersionInProbation(probationEngine, undefined)).toBe(true);
      } else {
        expect(Object.values(ENGINE_PROBATION_VERSIONS)).toEqual([]);
        expect(hasEngineProbation('kimi')).toBe(false);
        expect(hasEngineProbation('dsh')).toBe(false);
      }
      expect(isVersionInProbation('kimi', '2.10.0')).toBe(false);
      expect(isVersionInProbation('kimi', '2.9.0')).toBe(false);
      expect(isVersionInProbation('claude', '2.1.353')).toBe(false);
    } finally {
      setProbationEnabledForTest(undefined);
    }
  });

  it('certificationStatusFor：无体系 / 无版本 / 未登记 三态', () => {
    const unregistered = 'unregistered-engine' as EngineId;
    expect(certificationStatusFor(unregistered, '1.0.0')).toBe('no-system');
    expect(certificationStatusFor('claude', undefined)).toBe('uncertified');
    expect(certificationStatusFor('claude', ' 2.1.353 ')).toBe('certified');
    expect(certificationStatusFor('claude', '2.0.0')).toBe('uncertified');
  });

  it('testedRange / latestTestedVersion：无体系 undefined，有体系取 semver 最大', () => {
    const unregistered = 'unregistered-engine' as EngineId;
    expect(testedRange(unregistered)).toBeUndefined();
    expect(latestTestedVersion(unregistered)).toBeUndefined();
    expect(latestTestedVersion('dsh')).toBe('0.3.0-rc.4');
    expect(latestTestedVersion('opencode')).toBe('2.6.7');
    // 预发布 + build 元数据 / 前导 v 均按同版本命中
    expect(isVersionTested('dsh', '0.3.0-rc.4+build.7')).toBe(true);
    expect(isVersionTested('dsh', 'v0.3.0-rc.4')).toBe(true);
    expect(isVersionTested('dsh', 'not-a-version')).toBe(false);
    expect(isVersionTested('claude', undefined)).toBe(false);
    expect(isVersionTested(unregistered, '1.0.0')).toBe(false);
    // 未建立体系的引擎其认证列表退化为空数组（不是 undefined）
    expect(certifiedVersions(unregistered)).toEqual([]);
  });

  it('isVersionAboveTestedBaseline：稳定版高于预发布、预发布段按 SemVer 规则比较', () => {
    // 稳定版 > 预发布（§11.3）
    expect(isVersionAboveTestedBaseline('dsh', '0.3.0')).toBe(true);
    // 数字段按数值比较
    expect(isVersionAboveTestedBaseline('dsh', '0.3.0-rc.5')).toBe(true);
    expect(isVersionAboveTestedBaseline('dsh', '0.2.2-rc.5')).toBe(false);
    // 命中实测集合本身不算「高于」
    expect(isVersionAboveTestedBaseline('dsh', '0.3.0-rc.4')).toBe(false);
    // 非数字段按 ASCII 字典序（beta < rc）
    expect(isVersionAboveTestedBaseline('dsh', '0.3.0-beta')).toBe(false);
    // 段数更多时较长者更大（rc.2.1 > rc.2）
    expect(isVersionAboveTestedBaseline('dsh', '0.3.0-rc.4.1')).toBe(true);
    // 数字段 vs 非数字段：数字段更小（5 < rc）
    expect(isVersionAboveTestedBaseline('dsh', '0.3.0-5')).toBe(false);
    expect(isVersionAboveTestedBaseline('claude', undefined)).toBe(false);
    // 前缀相同、段数更少 ⇒ 更小（rc < rc.1）
    expect(isVersionAboveTestedBaseline('dsh', '0.3.0-rc')).toBe(false);
    // 非数字段 vs 数字段：数字段更小（rc.x > rc.1）
    expect(isVersionAboveTestedBaseline('dsh', '0.3.0-rc.x')).toBe(true);
    // 两段都是非数字且不同：ASCII 序（zeta > rc）
    expect(isVersionAboveTestedBaseline('dsh', '0.3.0-zeta')).toBe(true);
    // 目标带预发布而基线是稳定版 ⇒ 目标更小（b === undefined 分支）
    expect(isVersionAboveTestedBaseline('opencode', '2.6.5-rc.1')).toBe(false);
    // 非数字段按 ASCII 序：zzz > rc
    expect(isVersionAboveTestedBaseline('dsh', '0.3.0-zzz')).toBe(true);
    // 目标不可解析 ⇒ 无法比较，一律 false
    expect(isVersionAboveTestedBaseline('claude', 'nightly')).toBe(false);
    expect(isVersionAboveTestedBaseline('unregistered-engine' as EngineId, '1.0.0')).toBe(false);
  });
});
