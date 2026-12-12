import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

export const BASELINE_FILE_RE = /^scripts\/[^/]+-(?:baseline|allowlist|exemptions)\.json$/u;
export function isBaselineOrAllowlistPath(relPath) {
  return BASELINE_FILE_RE.test(String(relPath ?? '').replace(/\\/gu, '/').replace(/^\.\//u, ''));
}

const SCHEMAS = {
  'scripts/airspace-allowlist.json': 'entries-allowlist',
  'scripts/airspace-baseline.json': 'entries-counted',
  'scripts/arch-budget-baseline.json': 'arch-budget',
  'scripts/arch-hub-baseline.json': 'arch-hub-policy',
  'scripts/contract-verify-baseline.json': 'contract-verify',
  'scripts/coverage-baseline.json': 'coverage-partitions',
  'scripts/coverage-desktop-baseline.json': 'coverage-base',
  'scripts/coverage-full-baseline.json': 'coverage-base',
  'scripts/deps-baseline.json': 'deps',
  'scripts/engine-capability-evidence-baseline.json': 'capability-evidence',
  'scripts/engine-capability-scenario-baseline.json': 'capability-scenario',
  'scripts/engine-compatibility-baseline.json': 'identities',
  'scripts/engine-compatibility-engine-tests-baseline.json': 'identities',
  'scripts/engine-compatibility-snapshot-baseline.json': 'identities',
  'scripts/engine-contract-binding-baseline.json': 'unbound-list',
  'scripts/engine-fixture-baseline.json': 'fixture-base',
  'scripts/engine-lifecycle-bypass-baseline.json': 'lifecycle-bypass',
  'scripts/engine-literals-baseline.json': 'counts-map',
  'scripts/engine-onboarding-baseline.json': 'onboarding-coverage',
  'scripts/oxlint-baseline.json': 'violations-counted',
  'scripts/perf-hygiene-baseline.json': 'perf-hygiene',
  'scripts/perf-hygiene-exemptions.json': 'perf-hygiene-exemptions',
  'scripts/interaction-state-baseline.json': 'interaction-state',
  'scripts/perf-envelope-baseline.json': 'perf-envelope',
  'scripts/repo-pii-baseline.json': 'pii-entries',
  'scripts/rpc-wire-baseline.json': 'rpc-wire',
  'scripts/tracked-artifacts-baseline.json': 'violations-list',
  'scripts/usage-timing-baseline.json': 'counts-map',
};
export const REGISTERED_BASELINE_SCHEMAS = Object.freeze(SCHEMAS);

const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const entries = (v) => (record(v) ? Object.entries(v) : []);
const canonical = (v) => JSON.stringify(v);
const invalidCapabilityEvidenceContradictions = (obj) =>
  Object.prototype.hasOwnProperty.call(obj, 'contradictions') &&
  (!Array.isArray(obj.contradictions) || obj.contradictions.length > 0);
const added = (before = [], after = [], key = canonical) => {
  const old = new Set(before.map(key));
  return after.filter((v) => !old.has(key(v)));
};
const nonEmptyReason = (v) => typeof v?.reason === 'string' && v.reason.trim().length > 0;
const numericIncrease = (before, after, keys) => keys.filter((k) => Number(after?.[k] ?? 0) > Number(before?.[k] ?? 0));
const violationKey = (v) => `${v?.path ?? ''}|${v?.rule ?? ''}`;

function debtInNewBaseline(schema, obj) {
  if (!record(obj)) return true;
  if (schema === 'onboarding-coverage' || schema.startsWith('coverage-')) return false;
  if (schema === 'perf-hygiene' && Number(obj.maxAllowDirectives ?? 0) > 0) return true;
  if (schema === 'arch-budget') return Object.keys(obj.grandfathered ?? {}).length > 0;
  if (schema === 'capability-evidence') {
    if (invalidCapabilityEvidenceContradictions(obj)) return true;
    if (!Array.isArray(obj.unproven)) return true;
    return obj.unproven.length > 0;
  }
  if (schema === 'capability-scenario') return Number(obj.totalGaps ?? 0) > 0;
  if (schema === 'rpc-wire') return Number(obj.unresolvedCalls ?? 0) > 0 || Number(obj.staleTimeoutKeys ?? 0) > 0;
  if (schema === 'fixture-base' || schema === 'perf-envelope' || schema === 'arch-hub-policy') return false;
  if (schema === 'pii-entries') return Object.keys(obj.entries ?? {}).length > 0;
  if (schema === 'lifecycle-bypass') return Object.keys(obj.files ?? {}).length > 0;
  if (schema === 'counts-map') return Object.values(obj.counts ?? {}).some((v) => Number(v) > 0);
  const lists = ['violations', 'entries', 'unbound', 'weakLegacy', 'cycles', 'identities'];
  return lists.some((k) => Array.isArray(obj[k]) && obj[k].length > 0);
}

function diffMap(before, after, label, valueKey = null) {
  const problems = [];
  for (const key of Object.keys(after)) {
    if (!(key in before)) problems.push(`新增 ${label}「${key}」`);
    else if (valueKey) {
      for (const field of numericIncrease(before[key], after[key], valueKey)) {
        problems.push(`${label}「${key}」的 ${field} 上升（${before[key][field] ?? 0} → ${after[key][field] ?? 0}）`);
      }
    }
  }
  return problems;
}

export function detectBaselineRegression(relPath, beforeObj, afterObj) {
  const rel = String(relPath ?? '').replace(/\\/gu, '/').replace(/^\.\//u, '');
  const schema = REGISTERED_BASELINE_SCHEMAS[rel];
  if (!schema) return [`${rel}: 未在 scripts/lib/baselineDiff.mjs 登记的基线/白名单文件改动`];
  if (afterObj === null) return [`${rel}: 删除基线/白名单文件`];
  if (beforeObj === null) {
    return debtInNewBaseline(schema, afterObj) ? [`${rel}: 新建基线包含非零存量债务/豁免`] : [];
  }
  const p = [];
  switch (schema) {
    case 'entries-allowlist':
      p.push(...added(beforeObj.entries, afterObj.entries).map((v) => `新增 allowlist 条目：${canonical(v)}`));
      if ((afterObj.entries?.length ?? 0) > (beforeObj.entries?.length ?? 0) && !p.length) p.push('allowlist 条数上升');
      break;
    case 'entries-counted': {
      const old = new Map((beforeObj.entries ?? []).map((v) => [v.signature, v]));
      for (const v of afterObj.entries ?? []) {
        if (!old.has(v.signature)) p.push(`新增基线签名：${v.signature}`);
        else if (Number(v.count ?? 0) > Number(old.get(v.signature).count ?? 0)) p.push(`基线签名计数上升：${v.signature}`);
      }
      break;
    }
    case 'arch-budget':
      p.push(...diffMap(beforeObj.grandfathered, afterObj.grandfathered, 'grandfathered 文件', ['branches', 'statements', 'bytes']));
      for (const k of ['maxBranches', 'maxStatements', 'maxBytes']) {
        if (Number(afterObj.policy?.[k] ?? 0) > Number(beforeObj.policy?.[k] ?? 0)) p.push(`policy.${k} 上限上调`);
      }
      break;
    case 'contract-verify':
      for (const k of ['unbound', 'weakLegacy']) p.push(...added(beforeObj[k], afterObj[k]).map((v) => `${k} 新增：${v}`));
      break;
    case 'arch-hub-policy':
      for (const key of ['sessionUiStateMaxFields', 'chatStoreMaxBytes']) {
        if (Number(afterObj[key] ?? 0) > Number(beforeObj[key] ?? 0)) p.push(`${key} 上限上调`);
      }
      break;
    case 'coverage-partitions':
      for (const [k, v] of entries(beforeObj.partitions)) {
        if (!record(afterObj.partitions?.[k])) p.push(`删除覆盖率分区：${k}`);
        else if (Number(v.percent) > Number(afterObj.partitions[k].percent)) p.push(`覆盖率基线下调：${k}（${v.percent} → ${afterObj.partitions[k].percent}）`);
      }
      break;
    case 'coverage-base':
      for (const [k, v] of entries(beforeObj.base)) {
        if (afterObj.base?.[k] === undefined || Number(afterObj.base[k]) < Number(v)) p.push(`base 覆盖率下调/删除：${k}`);
      }
      for (const [k, v] of entries(beforeObj.policy?.maxCoverageByDir)) {
        if (v !== null && (afterObj.policy?.maxCoverageByDir?.[k] === null || afterObj.policy?.maxCoverageByDir?.[k] === undefined || Number(afterObj.policy.maxCoverageByDir[k]) < Number(v))) p.push(`maxCoverageByDir 下调/删除：${k}`);
      }
      break;
    case 'deps':
      p.push(...added(beforeObj.violations, afterObj.violations).map((v) => `新增依赖违规：${canonical(v)}`));
      p.push(...added(beforeObj.cycles, afterObj.cycles).map((v) => `新增循环依赖：${canonical(v)}`));
      break;
    case 'capability-evidence':
      if (!record(afterObj) || !Array.isArray(afterObj.unproven)) {
        p.push('unproven 必须是字符串数组');
      } else {
        if (afterObj.unproven.some((v) => typeof v !== 'string' || v.trim() === '')) {
          p.push('unproven 每一项都必须是非空字符串');
        }
        const prevUnproven = Array.isArray(beforeObj?.unproven) ? beforeObj.unproven : [];
        p.push(...added(prevUnproven, afterObj.unproven).map((v) => `unproven 新增：${v}`));
      }
      if (record(afterObj) && invalidCapabilityEvidenceContradictions(afterObj)) {
        p.push('contradictions 非空或非数组（禁止豁免或畸形结构）');
      }
      break;
    case 'capability-scenario':
      if (Number(afterObj.totalGaps ?? 0) > Number(beforeObj.totalGaps ?? 0)) p.push('totalGaps 上升');
      for (const [k, v] of entries(beforeObj.byEngine)) {
        if (Number(afterObj.byEngine?.[k] ?? 0) > Number(v)) p.push(`引擎「${k}」缺口数上升`);
      }
      break;
    case 'identities':
      p.push(...added(beforeObj.identities, afterObj.identities).map((v) => `新增兼容性基线标识：${canonical(v)}`));
      break;
    case 'unbound-list':
      p.push(...added(beforeObj.unbound, afterObj.unbound).map((v) => `unbound 新增：${v}`));
      break;
    case 'interaction-state':
      p.push(...added(beforeObj.legacy, afterObj.legacy).map((v) => `UI 偏好遗留 key 新增：${v}`));
      break;
    case 'fixture-base':
      if (!afterObj.base) p.push('fixture base 被清空');
      else if (afterObj.base !== beforeObj.base && !nonEmptyReason(afterObj)) p.push('fixture base 改写但 reason 为空');
      break;
    case 'lifecycle-bypass': {
      const numericKeys = [...new Set([...Object.values(beforeObj.files ?? {}), ...Object.values(afterObj.files ?? {})].flatMap((v) => Object.keys(v).filter((k) => typeof v[k] === 'number')))];
      p.push(...diffMap(beforeObj.files, afterObj.files, '旁路基线文件', numericKeys));
      break;
    }
    case 'pii-entries':
      for (const k of Object.keys(afterObj.entries ?? {})) {
        if (!(k in (beforeObj.entries ?? {}))) p.push(`新增 PII 基线键：${k}`);
      }
      for (const [k, v] of entries(beforeObj.entries)) {
        if (Number(afterObj.entries?.[k] ?? 0) > Number(v)) p.push(`PII 基线计数上升：${k}`);
      }
      break;
    case 'counts-map':
      for (const k of Object.keys(afterObj.counts ?? {})) if (!(k in (beforeObj.counts ?? {}))) p.push(`新增引擎字面量计数键：${k}`);
      for (const [k, v] of entries(beforeObj.counts)) if (Number(afterObj.counts?.[k] ?? 0) > Number(v)) p.push(`字面量「${k}」计数上升`);
      break;
    case 'onboarding-coverage':
      for (const v of beforeObj.recordEngineIdFiles ?? []) if (!(afterObj.recordEngineIdFiles ?? []).includes(v)) p.push(`删除引擎登记覆盖文件：${v}`);
      break;
    case 'perf-hygiene': {
      const key = (v) => `${v?.path ?? ''}|${v?.rule ?? ''}|${v?.signature ?? ''}`;
      const old = new Map((beforeObj.entries ?? []).map((v) => [key(v), v]));
      for (const v of afterObj.entries ?? []) {
        if (!old.has(key(v))) p.push(`新增性能卫生基线签名：${key(v)}`);
        else if (Number(v.count ?? 0) > Number(old.get(key(v)).count ?? 0)) p.push(`性能卫生签名计数上升：${key(v)}`);
      }
      if (Number(afterObj.maxAllowDirectives ?? 0) > Number(beforeObj.maxAllowDirectives ?? 0)) p.push('maxAllowDirectives 上限上调');
      break;
    }
    case 'perf-hygiene-exemptions':
      p.push(...added(beforeObj.entries, afterObj.entries).map((v) => `新增临时性能豁免：${canonical(v)}`));
      break;
    case 'perf-envelope':
      for (const key of Object.keys(beforeObj.metrics ?? {})) {
        if (!(key in (afterObj.metrics ?? {}))) p.push(`删除性能包络计数器：${key}`);
      }
      for (const [key, value] of Object.entries(afterObj.metrics ?? {})) {
        if (!(key in (beforeObj.metrics ?? {}))) p.push(`新增性能包络计数器：${key}`);
        else if (Number(value) > Number(beforeObj.metrics[key])) p.push(`性能包络计数器 ${key} 上升（${beforeObj.metrics[key]} → ${value}）`);
      }
      break;
    case 'violations-counted': {
      const old = new Map((beforeObj.violations ?? []).map((v) => [violationKey(v), v]));
      for (const v of afterObj.violations ?? []) {
        const key = violationKey(v);
        if (!old.has(key)) p.push(`新增 lint 违规基线：${key}`);
        else if (Number(v.count ?? 0) > Number(old.get(key).count ?? 0)) p.push(`lint 违规计数上升：${key}`);
      }
      break;
    }
    case 'rpc-wire':
      for (const k of ['unresolvedCalls', 'staleTimeoutKeys']) if (Number(afterObj[k] ?? 0) > Number(beforeObj[k] ?? 0)) p.push(`${k} 上升`);
      for (const k of ['unresolvedCallKeys', 'staleTimeoutKeyNames', 'missingMethods', 'missingEvents']) p.push(...added(beforeObj[k], afterObj[k]).map((v) => `${k} 新增：${v}`));
      break;
    case 'violations-list':
      p.push(...added(beforeObj.violations, afterObj.violations, violationKey).map((v) => `新增仓库卫生违规：${violationKey(v)}`));
      break;
    default:
      p.push(`${rel}: 未实现的基线 schema ${schema}`);
  }
  return p.map((v) => `${rel}: ${v}`);
}

export function validateBaselineDocument(relPath, obj) {
  const schema = REGISTERED_BASELINE_SCHEMAS[relPath];
  if (!schema) return [`${relPath}: 未登记`];
  if (!record(obj)) return [`${relPath}: 顶层必须是 JSON object`];
  const p = [];
  const requireArray = (k) => { if (!Array.isArray(obj[k])) p.push(`${relPath}: ${k} 必须是数组`); };
  const requireObject = (k) => { if (!record(obj[k])) p.push(`${relPath}: ${k} 必须是 object`); };
  if (['entries-allowlist', 'entries-counted', 'violations-counted', 'violations-list', 'deps', 'contract-verify', 'unbound-list', 'identities', 'onboarding-coverage'].includes(schema)) {
    for (const k of schema === 'deps' ? ['violations', 'cycles'] : schema === 'contract-verify' ? ['unbound', 'weakLegacy'] : schema === 'entries-allowlist' || schema === 'entries-counted' ? ['entries'] : schema === 'unbound-list' ? ['unbound'] : schema === 'identities' ? ['identities'] : schema === 'onboarding-coverage' ? ['recordEngineIdFiles'] : ['violations']) requireArray(k);
  }
  if (schema === 'perf-hygiene') {
    requireArray('entries');
    requireArray('history');
    if (!Number.isInteger(obj.maxAllowDirectives) || obj.maxAllowDirectives < 0) p.push(`${relPath}: maxAllowDirectives 必须是非负整数`);
    for (const v of obj.entries ?? []) {
      if (!nonEmptyReason(v)) p.push(`${relPath}: 性能卫生基线条目 reason 为空`);
      if (!v?.path || !v?.rule || !v?.signature || !Number.isInteger(v?.count) || v.count <= 0) p.push(`${relPath}: 性能卫生基线条目必须含 path/rule/signature 与正整数 count`);
    }
  }
  if (schema === 'perf-hygiene-exemptions') {
    requireArray('entries');
    for (const v of obj.entries ?? []) {
      for (const field of ['path', 'rule', 'signature', 'owner', 'reason', 'expiresAt']) {
        if (typeof v?.[field] !== 'string' || !v[field].trim()) p.push(`${relPath}: 临时豁免缺少有效 ${field}`);
      }
    }
  }
  if (schema === 'perf-envelope') {
    requireObject('metrics');
    requireArray('history');
    for (const [key, value] of Object.entries(obj.metrics ?? {})) {
      if (!Number.isSafeInteger(value) || value < 0) p.push(`${relPath}: 包络计数器 ${key} 必须是非负整数`);
    }
    for (const metric of Object.keys(obj.metrics ?? {})) {
      let previous = 0;
      for (const entry of (obj.history ?? []).filter((item) => item.metric === metric)) {
        if (!nonEmptyReason(entry)) p.push(`${relPath}: 包络 history 条目 reason 为空`);
        if (!Number.isSafeInteger(entry.before) || !Number.isSafeInteger(entry.after) || entry.before < 0 || entry.after < entry.before) {
          p.push(`${relPath}: 包络 history 存在非法 before/after（${metric}）`);
          continue;
        }
        if (entry.before !== previous) p.push(`${relPath}: 包络 history 重放断裂（${metric}: ${previous} → ${entry.before}）`);
        previous = entry.after;
      }
      if ((obj.history ?? []).some((item) => item.metric === metric) && Number(obj.metrics[metric]) > previous) {
        p.push(`${relPath}: 包络指标 ${metric} 超出最近接受值 ${previous}`);
      }
    }
  }
  if (schema === 'entries-allowlist') for (const v of obj.entries ?? []) if (!nonEmptyReason(v)) p.push(`${relPath}: allowlist 条目 reason 为空`);
  if (schema === 'entries-counted') for (const v of obj.entries ?? []) if (!nonEmptyReason(v)) p.push(`${relPath}: 基线条目 reason 为空`);
  if (schema === 'arch-budget') { requireObject('grandfathered'); requireObject('policy'); }
  if (schema === 'arch-hub-policy') {
    requireArray('history');
    for (const key of ['sessionUiStateMaxFields', 'chatStoreMaxBytes']) {
      if (!Number.isSafeInteger(obj[key]) || obj[key] <= 0) p.push(`${relPath}: ${key} 必须是正整数`);
    }
    for (const entry of obj.history ?? []) if (!nonEmptyReason(entry)) p.push(`${relPath}: history 条目 reason 为空`);
  }
  if (schema === 'coverage-partitions') requireObject('partitions');
  if (schema === 'coverage-base') { requireObject('base'); requireObject('policy'); }
  if (schema === 'capability-evidence') {
    requireArray('unproven');
    if (Array.isArray(obj.unproven) && obj.unproven.some((v) => typeof v !== 'string' || v.trim() === '')) {
      p.push(`${relPath}: unproven 每一项都必须是非空字符串`);
    }
    if (invalidCapabilityEvidenceContradictions(obj)) {
      p.push(`${relPath}: contradictions 必须为空数组（禁止豁免或畸形结构）`);
    }
  }
  if (schema === 'capability-scenario') requireObject('byEngine');
  if (schema === 'lifecycle-bypass') { requireObject('files'); if (!nonEmptyReason(obj)) p.push(`${relPath}: reason 为空`); }
  if (schema === 'counts-map') {
    requireObject('counts'); requireArray('history');
    const sum = Object.values(obj.counts ?? {}).reduce((a, b) => a + Number(b), 0);
    const last = obj.history?.at(-1)?.total;
    if (obj.history?.length && last !== sum) p.push(`${relPath}: history 末项 total=${last} 与 counts 总和=${sum} 不一致`);
  }
  if (schema === 'fixture-base') {
    if (!/^[0-9a-f]{40}$/u.test(obj.base ?? '')) p.push(`${relPath}: base 必须是 40 位十六进制 SHA`);
    if (!nonEmptyReason(obj)) p.push(`${relPath}: reason 为空`);
  }
  if (schema === 'interaction-state') {
    requireArray('legacy');
    if (obj.version !== 1) p.push(`${relPath}: version 必须为 1`);
    for (const key of obj.legacy ?? []) {
      if (typeof key !== 'string' || !key.startsWith('cs.')) p.push(`${relPath}: legacy 条目必须是以 cs. 开头的字符串`);
    }
  }
  return p;
}

function gitShow(cwd, spec) {
  let text;
  try {
    text = execFileSync('git', ['show', spec], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    return null; // 首个提交无 HEAD / 删除文件：按 before/after=null 处理。
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${spec}: JSON 解析失败（fail-closed）：${err.message}`);
  }
}

function collect(cwd, changedFiles, beforePrefix, afterPrefix) {
  const problems = [];
  for (const rel of [...new Set(changedFiles.map((f) => String(f).replace(/\\/gu, '/').replace(/^\.\//u, '')))].filter(isBaselineOrAllowlistPath)) {
    const beforeObj = gitShow(cwd, `${beforePrefix}:${rel}`);
    const afterObj = gitShow(cwd, `${afterPrefix}:${rel}`);
    problems.push(...detectBaselineRegression(rel, beforeObj, afterObj));
  }
  return problems;
}
export function collectStagedBaselineRegressions(cwd, changedFiles) {
  return collect(cwd, changedFiles, 'HEAD', ':0');
}
export function collectCommitBaselineRegressions(cwd, sha, changedFiles) {
  return collect(cwd, changedFiles, `${sha}^`, sha);
}

export function auditBaselineRegistry(root) {
  const scriptsDir = path.join(root, 'scripts');
  const disk = readdirSync(scriptsDir).filter((f) => /^[^/]+-(?:baseline|allowlist|exemptions)\.json$/u.test(f)).map((f) => `scripts/${f}`).sort();
  const registered = Object.keys(REGISTERED_BASELINE_SCHEMAS).sort();
  const problems = [];
  for (const rel of disk) if (!REGISTERED_BASELINE_SCHEMAS[rel]) problems.push(`${rel}: 未在 baselineDiff.mjs 登记`);
  for (const rel of registered) if (!disk.includes(rel)) problems.push(`${rel}: 已登记但磁盘不存在`);
  for (const rel of disk) {
    if (!REGISTERED_BASELINE_SCHEMAS[rel]) continue;
    try {
      problems.push(...validateBaselineDocument(rel, JSON.parse(readFileSync(path.join(root, rel), 'utf8'))));
    } catch (err) {
      problems.push(`${rel}: JSON 解析失败（${err.message}）`);
    }
  }
  return { scannedCount: disk.length, registeredCount: registered.length, problems };
}
