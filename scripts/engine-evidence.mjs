#!/usr/bin/env node
/**
 * engine-evidence — 证据身份（三元哈希）、晋级（promote）与认证台账。
 *
 * 为什么需要它：认证不能只看「目录里有个版本号」。证据身份必须覆盖
 * `wire.jsonl` + `expected.json` + `snapshot.json` 三件套：只哈希 wire 时，
 * 改版本声明或回放真值锚都不会被发现。台账只写可移植字段，按
 * `(engine, version)` 幂等，永不参与升级执行（回滚不过台账）。
 *
 * 本模块的写操作只发生在显式 `promote` / `--write` 调用里；单测与 `--selftest`
 * 全部在 `mkdtemp` 内跑，不触碰 `test/snapshots/**`。
 *
 * 用法：
 *   node scripts/engine-evidence.mjs --selftest
 *   node scripts/engine-evidence.mjs --generate            # 打印由现有夹具派生的台账
 *   node scripts/engine-evidence.mjs --generate --write    # 写入 scripts/engine-certification-ledger.json
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SUBAGENT_STATS_SCENARIOS,
  auditCandidateWithEffectiveBaseline,
  hasSubagentStatsDeclaration,
} from './engine-capability-evidence.mjs';
import {
  ENGINE_REPLAY_TESTS,
  candidateInputSha256,
  diffExpectedRoot,
  recomputeStagedExpected,
  resolveReplayTest,
  resolveVitest,
  runReplayScenario,
  stageCandidate,
} from './engine-candidate-eval.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
export const LEDGER_PATH = join(HERE, 'engine-certification-ledger.json');
export const MIN_SUPPORTED_PATH = join(HERE, 'engine-min-supported.json');
export const DEFAULT_SNAPSHOTS_ROOT = resolve(HERE, '..', 'test', 'snapshots');
export const DEFAULT_CERTIFICATION_PATH = resolve(HERE, '..', 'src', 'shared', 'engineCertification.ts');

/** 认证证据三件套：缺一不可，按此顺序喂同一个 sha256。 */
export const EVIDENCE_FILES = ['wire.jsonl', 'expected.json', 'snapshot.json'];

const SHA256_HEX = /^[0-9a-f]{64}$/;
const SEMVER_RE = /^\s*v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/;
const EVIDENCE_STATUSES = new Set(['live', 'superseded', 'evicted']);

function parseSemver(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const m = SEMVER_RE.exec(trimmed);
  if (!m) return undefined;
  const prereleaseRaw = m[4] ?? null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3] ?? 0),
    prerelease: prereleaseRaw ? prereleaseRaw.split('.') : null,
  };
}

function comparePrereleaseSegments(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const sa = a[i];
    const sb = b[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const isNumA = /^\d+$/.test(sa);
    const isNumB = /^\d+$/.test(sb);
    if (isNumA && isNumB) {
      const diff = Number(sa) - Number(sb);
      if (diff !== 0) return diff;
    } else if (isNumA !== isNumB) {
      return isNumA ? -1 : 1;
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa && pb) {
    if (pa.major !== pb.major) return pa.major - pb.major;
    if (pa.minor !== pb.minor) return pa.minor - pb.minor;
    if (pa.patch !== pb.patch) return pa.patch - pb.patch;
    if (!pa.prerelease && !pb.prerelease) return 0;
    if (!pa.prerelease) return 1;
    if (!pb.prerelease) return -1;
    return comparePrereleaseSegments(pa.prerelease, pb.prerelease);
  }
  return String(a).localeCompare(String(b));
}

/**
 * @param {unknown} raw
 * @param {string} label
 * @returns {Record<string, string>}
 */
function normalizeMinSupportedMap(raw, label) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} 必须是 JSON 对象`);
  }
  /** @type {Record<string, string>} */
  const out = {};
  for (const [engine, version] of Object.entries(raw)) {
    if (typeof engine !== 'string' || engine.trim() === '') {
      throw new Error(`${label} 存在非法引擎名`);
    }
    if (typeof version !== 'string' || parseSemver(version) === undefined) {
      throw new Error(`${label} 的 ${engine} 最低版本不是合法 semver：${String(version)}`);
    }
    out[engine] = version.trim();
  }
  return out;
}

/**
 * 读取脚本侧最低支持版本表（单一真源）；缺失或非法格式 fail-closed。
 * @param {string} [minSupportedPath]
 * @returns {Record<string, string>}
 */
export function readMinSupported(minSupportedPath = MIN_SUPPORTED_PATH) {
  if (!existsSync(minSupportedPath)) {
    throw new Error(`缺少最低支持版本配置 ${minSupportedPath}`);
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(minSupportedPath, 'utf8'));
  } catch (err) {
    throw new Error(`最低支持版本配置 ${minSupportedPath} 非法 JSON：${String(err)}`);
  }
  return normalizeMinSupportedMap(raw, minSupportedPath);
}

/**
 * 判定归档版本是否满足产品最低支持版本（无下限返回 true；不可解析 version fail-closed 返回 false）。
 * @param {unknown} version
 * @param {string | undefined} minSupportedVersion
 * @returns {boolean}
 */
export function isVersionRunnable(version, minSupportedVersion) {
  if (minSupportedVersion === undefined) return true;
  if (typeof version !== 'string' || parseSemver(version) === undefined) return false;
  return compareSemver(version, minSupportedVersion) >= 0;
}

/**
 * 历史台账条目缺少 `wireCompatible` 时按 `'unknown'` 解释（不重写旧条目）。
 * @param {{ wireCompatible?: boolean | 'unknown' } | undefined} entry
 * @returns {boolean | 'unknown'}
 */
export function effectiveWireCompatible(entry) {
  return entry?.wireCompatible ?? 'unknown';
}

function evidencePath(root, engine, scenario, file) {
  return join(root, engine, scenario, file);
}

/**
 * 三元哈希：场景名升序 → 每个场景按 wire / expected / snapshot 的**原始字节**
 * 顺序喂同一个 sha256。与 `test/engineCertification.snapshots.test.ts` 同源。
 */
export function evidenceSha256(engine, scenarios, root) {
  const hash = createHash('sha256');
  for (const scenario of [...scenarios].sort()) {
    for (const file of EVIDENCE_FILES) {
      hash.update(readFileSync(evidencePath(root, engine, scenario, file)));
    }
  }
  return hash.digest('hex');
}

function assertEntryShape(entry, label) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`${label} 必须是对象`);
  }
  if (typeof entry.engine !== 'string' || entry.engine.trim() === '') {
    throw new Error(`${label} 缺少 engine`);
  }
  if (typeof entry.version !== 'string' || entry.version.trim() === '') {
    throw new Error(`${label} 缺少 version`);
  }
  if (
    !Array.isArray(entry.scenarios) ||
    entry.scenarios.length === 0 ||
    entry.scenarios.some((scenario) => typeof scenario !== 'string' || scenario.trim() === '')
  ) {
    throw new Error(`${label} 的 scenarios 必须是非空字符串数组`);
  }
  const sha = entry.evidenceSha256 ?? entry.sha;
  if (typeof sha !== 'string' || !SHA256_HEX.test(sha)) {
    throw new Error(`${label} 缺 evidenceSha256/sha（必须是 64 位小写 hex）`);
  }
  if (entry.evidenceSha256 !== undefined && entry.sha !== undefined && entry.evidenceSha256 !== entry.sha) {
    throw new Error(`${label} 的 evidenceSha256 与 sha 不一致`);
  }
  if (entry.evidenceStatus !== undefined && !EVIDENCE_STATUSES.has(entry.evidenceStatus)) {
    throw new Error(`${label} 的 evidenceStatus 必须是 live/superseded/evicted`);
  }
  if (entry.engineVersionSource !== undefined && typeof entry.engineVersionSource !== 'string') {
    throw new Error(`${label} 的 engineVersionSource 必须是字符串`);
  }
  if (
    entry.anomalies !== undefined &&
    (!Array.isArray(entry.anomalies) || entry.anomalies.some((item) => typeof item !== 'string'))
  ) {
    throw new Error(`${label} 的 anomalies 必须是字符串数组`);
  }
  if (
    entry.revision !== undefined &&
    entry.revision !== null &&
    typeof entry.revision !== 'string' &&
    (typeof entry.revision !== 'object' || Array.isArray(entry.revision))
  ) {
    throw new Error(`${label} 的 revision 必须是字符串或对象`);
  }
  if (
    entry.rollbackCompatible !== undefined &&
    entry.rollbackCompatible !== true &&
    entry.rollbackCompatible !== false &&
    entry.rollbackCompatible !== 'unknown'
  ) {
    throw new Error(`${label} 的 rollbackCompatible 必须是 boolean 或 'unknown'`);
  }
  if (
    entry.wireCompatible !== undefined &&
    entry.wireCompatible !== true &&
    entry.wireCompatible !== false &&
    entry.wireCompatible !== 'unknown'
  ) {
    throw new Error(`${label} 的 wireCompatible 必须是 boolean 或 'unknown'`);
  }
  if (
    entry.certificationState !== undefined &&
    entry.certificationState !== 'certified' &&
    entry.certificationState !== 'probation'
  ) {
    throw new Error(`${label} 的 certificationState 必须是 certified 或 probation`);
  }
  if (
    entry.capabilityAudit !== undefined &&
    (entry.capabilityAudit === null || typeof entry.capabilityAudit !== 'object' || Array.isArray(entry.capabilityAudit))
  ) {
    throw new Error(`${label} 的 capabilityAudit 必须是对象`);
  }
}

/** 递归收集目录下指定扩展名文件，按相对路径排序。 */
function listCodeFiles(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (/\.(ts|mts|js|mjs|cjs)$/.test(entry.name)) files.push(full);
    }
  }
  return files.sort();
}

/** 计算引擎适配层 + 录制器当前代码修订指纹（写进台账，可追溯晋级时的代码基线）。 */
export function computeCodeRevision(engine, repoRoot = REPO_ROOT) {
  let gitHead = null;
  let dirty = false;
  try {
    gitHead =
      execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim() || null;
    const status = execFileSync(
      'git',
      [
        'status',
        '--porcelain',
        '--',
        'src/main/engine',
        'src/shared/engineCapabilities.ts',
        'src/shared/engineCertification.ts',
        'scripts/engine-wire-recorder.mjs',
        'scripts/engine-recorders',
        'scripts/engine-evidence.mjs',
        'scripts/engine-candidate-eval.mjs',
        'scripts/engine-doctor.mjs',
      ],
      { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    dirty = status.length > 0;
  } catch {
    gitHead = null;
  }
  const candidateTargets = [
    join(repoRoot, 'src', 'main', 'engine', engine),
    join(repoRoot, 'src', 'main', 'engine', 'ir'),
    join(repoRoot, 'src', 'main', 'engine', 'lifecycle'),
    join(repoRoot, 'src', 'main', 'engine', 'acp'),
    join(repoRoot, 'src', 'main', 'engine', 'toolCard.ts'),
    join(repoRoot, 'src', 'main', 'engine', 'retryChain.ts'),
    ...(engine === 'omp' ? [join(repoRoot, 'src', 'main', 'engine', 'ompShared')] : []),
    join(repoRoot, 'src', 'shared', 'engineCapabilities.ts'),
    join(repoRoot, 'src', 'shared', 'engineCertification.ts'),
    join(repoRoot, 'scripts', 'engine-wire-recorder.mjs'),
    join(repoRoot, 'scripts', 'engine-recorders'),
  ];
  const hash = createHash('sha256');
  let fileCount = 0;
  for (const target of candidateTargets) {
    if (!existsSync(target)) continue;
    const files = statSync(target).isDirectory() ? listCodeFiles(target) : [target];
    for (const file of files) {
      fileCount += 1;
      hash.update(relative(repoRoot, file).replace(/\\/g, '/'));
      hash.update('\u0000');
      hash.update(readFileSync(file));
      hash.update('\u0000');
    }
  }
  return {
    gitHead,
    dirty,
    filesSha256: fileCount > 0 ? hash.digest('hex') : null,
  };
}

/** 原子更新 `src/shared/engineCertification.ts` 中的 `ENGINE_CERTIFIED_VERSIONS` 条目（纯文本替换，保留注释）。
 *
 * `allowEmpty` 只给 probation 晋级用：新版本进入观察期、旧版本被 superseded 后，
 * 该引擎可能已没有任何 live certified 版本。此时必须写成 `engine: []` 而不是删除 key
 * —— 删除 key 会让 `certifiedVersionList` 返回 undefined，升级闸把「有体系、零认证」误判成
 * 「无认证体系」而放行。默认仍拒绝空数组，防止其他调用点静默清空认证。
 */
export function updateCertificationManifestText(source, engine, versions, options = {}) {
  if (!/^[a-z0-9-]+$/.test(engine)) throw new Error(`非法引擎名：${engine}`);
  const unique = [...new Set(versions.filter((v) => typeof v === 'string' && v.trim() !== ''))];
  if (unique.length === 0 && options.allowEmpty !== true) {
    throw new Error(`无法为 ${engine} 写入空认证版本数组`);
  }
  const formattedList = unique.map((v) => `'${v}'`).join(', ');
  const blockRe =
    /(export const ENGINE_CERTIFIED_VERSIONS(?:\s*:[^=]*)?\s*=\s*\{)([\s\S]*?)(\n\};)/;
  const blockMatch = source.match(blockRe);
  if (!blockMatch) {
    throw new Error('src/shared/engineCertification.ts 缺少 ENGINE_CERTIFIED_VERSIONS 对象定义，无法同步认证清单');
  }
  const [full, prefix, body, suffix] = blockMatch;
  const entryRe = new RegExp(`(^|\\n)([ \\t]*)${engine}:\\s*\\[[^\\]]*\\],?`, 'm');
  const nextBody = entryRe.test(body)
    ? body.replace(entryRe, `$1$2${engine}: [${formattedList}],`)
    : `${body}\n  ${engine}: [${formattedList}],`;
  return source.replace(full, `${prefix}${nextBody}${suffix}`);
}

/** 原子更新 `src/shared/engineCertification.ts` 中的 `ENGINE_PROBATION_VERSIONS` 条目。 */
export function updateProbationManifestText(source, engine, versions) {
  if (!/^[a-z0-9-]+$/.test(engine)) throw new Error(`非法引擎名：${engine}`);
  const unique = [...new Set(versions.filter((v) => typeof v === 'string' && v.trim() !== ''))];
  const formattedList = unique.map((v) => `'${v}'`).join(', ');
  const blockRe =
    /(export const ENGINE_PROBATION_VERSIONS(?:\s*:[^=]*)?\s*=\s*\{)([\s\S]*?)(\};)/;
  const blockMatch = source.match(blockRe);
  if (!blockMatch) {
    if (unique.length === 0) return source;
    throw new Error('src/shared/engineCertification.ts 缺少 ENGINE_PROBATION_VERSIONS 对象定义，无法同步观察期清单');
  }
  const [full, prefix, rawBody, suffix] = blockMatch;
  const entryRe = new RegExp(`(^|\\n)([ \\t]*)${engine}:\\s*\\[[^\\]]*\\],?`, 'm');
  let nextBody = rawBody;
  if (unique.length === 0) {
    nextBody = rawBody.replace(entryRe, '');
    if (/^\s*$/.test(nextBody)) nextBody = '';
    return source.replace(full, `${prefix}${nextBody}${suffix}`);
  }
  if (entryRe.test(rawBody)) {
    nextBody = rawBody.replace(entryRe, `$1$2${engine}: [${formattedList}],`);
  } else {
    const cleanBody = rawBody.replace(/\s+$/, '');
    nextBody = cleanBody.length > 0 ? `${cleanBody}\n  ${engine}: [${formattedList}],\n` : `\n  ${engine}: [${formattedList}],\n`;
  }
  return source.replace(full, `${prefix}${nextBody}${suffix}`);
}

/** 原子写文本文件（同目录临时文件 + renameSync）。 */
function writeFileAtomic(targetPath, text) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const temp = `${targetPath}.tmp-${process.pid}`;
  writeFileSync(temp, text, 'utf8');
  renameSync(temp, targetPath);
}

/** 读台账：文件缺失/非法 JSON/结构不合法一律抛错（不把“没有台账”当成“没有条目”）。 */
export function readLedger(ledgerPath = LEDGER_PATH) {
  if (!existsSync(ledgerPath)) {
    throw new Error(`缺少认证台账 ${ledgerPath}：认证版本必须有可核对台账条目`);
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  } catch (err) {
    throw new Error(`认证台账不可读或非法 JSON：${String(err)}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('认证台账必须是 JSON 对象');
  }
  if (raw.version !== 1) throw new Error(`认证台账 version 必须是 1，收到：${String(raw.version)}`);
  if (!Array.isArray(raw.entries)) throw new Error('认证台账 entries 必须是数组');
  raw.entries.forEach((entry, index) => assertEntryShape(entry, `认证台账 entries[${index}]`));
  return { version: 1, entries: raw.entries };
}

/** 原子写台账（临时文件 + rename）：避免半截 JSON 让认证门在下次读时炸掉。 */
export function writeLedger(ledger, ledgerPath = LEDGER_PATH) {
  const text = `${JSON.stringify({ version: 1, entries: ledger.entries }, null, 2)}\n`;
  const temp = `${ledgerPath}.tmp-${process.pid}`;
  writeFileSync(temp, text, 'utf8');
  renameSync(temp, ledgerPath);
  return ledger;
}

/** 台账键：(engine, version)。 */
function sameKey(entry, engine, version) {
  return entry.engine === engine && entry.version === version;
}

/**
 * 追加台账条目（按 engine+version 幂等）：
 *   · 已有同键 live 条目且 sha/scenarios 完全相同 → no-op（不会重复追加）；
 *   · 其余同键旧条目转 `superseded`（历史证据保留，不再支撑认证）。
 */
export function appendLedger(entry, ledgerPath = LEDGER_PATH) {
  assertEntryShape(entry, 'appendLedger');
  const ledger = readLedger(ledgerPath);
  const scenarios = [...entry.scenarios].sort();
  const existingLive = ledger.entries.find(
    (item) =>
      sameKey(item, entry.engine, entry.version) &&
      (item.evidenceStatus ?? 'live') === 'live',
  );
  const existingRev = existingLive?.revision === undefined ? '' : JSON.stringify(existingLive.revision);
  const nextRev = entry.revision === undefined ? '' : JSON.stringify(entry.revision);
  const existingCapAudit =
    existingLive?.capabilityAudit === undefined ? '' : JSON.stringify(existingLive.capabilityAudit);
  const nextCapAudit = entry.capabilityAudit === undefined ? '' : JSON.stringify(entry.capabilityAudit);
  if (
    existingLive !== undefined &&
    (existingLive.evidenceSha256 ?? existingLive.sha) === (entry.evidenceSha256 ?? entry.sha) &&
    [...existingLive.scenarios].sort().join('\u0000') === scenarios.join('\u0000') &&
    existingRev === nextRev &&
    existingCapAudit === nextCapAudit &&
    existingLive.certificationState === entry.certificationState &&
    (existingLive.rollbackCompatible ?? undefined) === (entry.rollbackCompatible ?? undefined) &&
    (existingLive.wireCompatible ?? undefined) === (entry.wireCompatible ?? undefined)
  ) {
    return ledger;
  }
  const next = {
    engine: entry.engine,
    version: entry.version,
    scenarios,
    evidenceSha256: (entry.evidenceSha256 ?? entry.sha).toLowerCase(),
    recordedAt: entry.recordedAt ?? null,
    engineVersionSource: entry.engineVersionSource ?? 'legacy-unknown',
    sanitizerPolicy: entry.sanitizerPolicy ?? 'legacy-unknown-v0',
    anomalies: [...(entry.anomalies ?? [])],
    ...(entry.revision === undefined ? {} : { revision: entry.revision }),
    ...(entry.rollbackCompatible === undefined ? {} : { rollbackCompatible: entry.rollbackCompatible }),
    ...(entry.wireCompatible === undefined ? {} : { wireCompatible: entry.wireCompatible }),
    evidenceStatus: 'live',
    ...(entry.certificationState === undefined ? {} : { certificationState: entry.certificationState }),
    ...(entry.capabilityAudit === undefined ? {} : { capabilityAudit: entry.capabilityAudit }),
  };
  ledger.entries = ledger.entries.map((item) =>
    sameKey(item, entry.engine, entry.version) && (item.evidenceStatus ?? 'live') === 'live'
      ? { ...item, evidenceStatus: 'superseded' }
      : item,
  );
  ledger.entries.push(next);
  return writeLedger(ledger, ledgerPath);
}

function readScenarioMeta(dir) {
  const path = join(dir, 'snapshot.json');
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`${path} 非法 JSON：${String(err)}`);
  }
}

/** 枚举某个根下带 wire.jsonl 的场景目录。 */
export function listEvidenceScenarios(root, engine) {
  const dir = join(root, engine);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && existsSync(join(dir, entry.name, 'wire.jsonl')))
    .map((entry) => entry.name)
    .sort();
}

/** 枚举归档证据：`<archiveRoot>/<engine>/<version>/<scenario>/wire.jsonl`。 */
export function listArchivedEvidence(archiveRoot) {
  if (!existsSync(archiveRoot)) return [];
  const out = [];
  for (const engine of readdirSync(archiveRoot, { withFileTypes: true })) {
    if (!engine.isDirectory()) continue;
    const engineDir = join(archiveRoot, engine.name);
    for (const version of readdirSync(engineDir, { withFileTypes: true })) {
      if (!version.isDirectory()) continue;
      const versionDir = join(engineDir, version.name);
      for (const scenario of readdirSync(versionDir, { withFileTypes: true })) {
        if (!scenario.isDirectory()) continue;
        const dir = join(versionDir, scenario.name);
        if (!existsSync(join(dir, 'wire.jsonl'))) continue;
        out.push({ engine: engine.name, version: version.name, scenario: scenario.name, dir });
      }
    }
  }
  return out.sort((a, b) =>
    `${a.engine}/${a.version}/${a.scenario}`.localeCompare(`${b.engine}/${b.version}/${b.scenario}`),
  );
}

function assertCandidate(candidateRoot, engine, verdict) {
  if (!existsSync(candidateRoot) || !statSync(candidateRoot).isDirectory()) {
    throw new Error(`候选根不存在或不是目录：${candidateRoot}`);
  }
  const scenarios = listEvidenceScenarios(candidateRoot, engine);
  if (scenarios.length === 0) throw new Error(`候选根没有 ${engine} 的录制场景：${candidateRoot}`);
  const metas = new Map();
  for (const scenario of scenarios) {
    const meta = readScenarioMeta(join(candidateRoot, engine, scenario));
    if (meta === undefined) throw new Error(`${engine}/${scenario} 缺少 snapshot.json`);
    if (meta.source !== 'recorded') {
      throw new Error(`${engine}/${scenario} 的 source=${String(meta.source)}，只有 recorded 才能晋级`);
    }
    if (meta.engineVersionSource !== 'probe') {
      throw new Error(
        `${engine}/${scenario} 的 engineVersionSource=${String(meta.engineVersionSource)}，` +
          '只有 probe 才能晋级（flag / legacy-unknown 不得冒充证据）',
      );
    }
    metas.set(scenario, meta);
  }
  const versions = new Set([...metas.values()].map((meta) => meta.engineVersion));
  if (versions.size !== 1) {
    throw new Error(`候选场景的 engineVersion 不一致：${[...versions].join(', ')}`);
  }
  const version = [...versions][0];
  if (typeof version !== 'string' || version.trim() === '') {
    throw new Error('候选场景缺少 engineVersion');
  }
  if (
    verdict !== null &&
    typeof verdict === 'object' &&
    typeof verdict.engineVersionSource === 'string' &&
    verdict.engineVersionSource !== 'probe'
  ) {
    throw new Error(`verdict.engineVersionSource=${verdict.engineVersionSource}，只有 probe 可晋级`);
  }
  return { scenarios, version };
}

/**
 * 晋级唯一合法路径：校验 verdict/sha/probe → 归档旧 live → 写新 live →
 * 重算 sha → 追加台账 → 返回“需要同批修改的清单行”。
 *
 * verdict 必须是本次 doctor 的报告（blocking 为空）；不允许布尔豁免参数。
 *
 * @param {{candidateRoot: string, liveRoot: string, archiveRoot?: string, engine: string,
 *   verdict: {blocking: unknown[], evidenceSha256?: string, engineVersionSource?: string,
 *   anomalies?: string[]}, ledgerPath?: string}} args
 */
function sameSortedList(actual, expected) {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every((item, idx) => item === expected[idx])
  );
}

function validateEvaluationForPromote(verdict, scenarios, version, candidateMetas, candidateRoot, engine) {
  if (verdict.evaluation === undefined || verdict.evaluation === null) {
    throw new Error('promote 必须附带真实语义评估 verdict.evaluation（禁止无评估晋级）');
  }
  const evaluation = verdict.evaluation;
  if (typeof evaluation !== 'object' || Array.isArray(evaluation)) {
    throw new Error('verdict.evaluation 必须是对象');
  }
  if (evaluation.dryRun === true) {
    throw new Error('verdict.evaluation 为 dryRun，禁止晋级');
  }
  if (evaluation.verdict !== 'PASS' && evaluation.verdict !== 'REVIEW') {
    throw new Error(`verdict.evaluation.verdict=${String(evaluation.verdict)}，只允许 PASS/REVIEW`);
  }
  const reviewReason = typeof verdict.reviewReason === 'string' ? verdict.reviewReason.trim() : '';
  const hasReviewAnomaly =
    Array.isArray(verdict.anomalies) &&
    verdict.anomalies.some(
      (item) =>
        typeof item === 'string' &&
        /^(?:accepted-review|accepted-structural-change|accepted-new-baseline):/.test(item.trim()),
    );
  if (evaluation.verdict === 'REVIEW' && reviewReason.length === 0 && !hasReviewAnomaly) {
    throw new Error('verdict.evaluation.verdict=REVIEW 需要显式审阅理由（verdict.reviewReason 或 accepted-review 异常说明）');
  }
  const rows = Array.isArray(evaluation.scenarios) ? evaluation.scenarios : [];
  const rowMap = new Map(rows.map((row) => [row?.scenario, row]));
  for (const scenario of scenarios) {
    const row = rowMap.get(scenario);
    if (row === undefined) {
      throw new Error(`verdict.evaluation 缺少场景 ${scenario} 的回放评估结果`);
    }
    if (row.dryRun === true) {
      throw new Error(`verdict.evaluation.${scenario} 为 dryRun，禁止晋级`);
    }
    if (row.drive !== 'ok') {
      throw new Error(`verdict.evaluation.${scenario}.drive=${String(row.drive)}，拒绝晋级`);
    }
    if (row.error !== undefined) {
      throw new Error(`verdict.evaluation.${scenario} 存在未解决错误：${String(row.error)}`);
    }
    const sv = row.structural?.verdict;
    // 结构 BLOCKING 只有「已人工审阅接受」（structural.accepted）且本次晋级带了审阅理由时才放行；
    // 基线缺失（skipped: true）只有「已人工审阅新增基线」（kind === 'new-baseline'）且带审阅理由时才放行；
    // INCONCLUSIVE（方差吃掉信号）/ 解析失败属于证据不足，任何理由都不放行。
    const acceptedStructural =
      sv === 'BLOCKING' &&
      row.structural?.accepted !== undefined &&
      row.structural?.accepted?.kind !== 'new-baseline' &&
      (reviewReason.length > 0 || hasReviewAnomaly);
    const acceptedNewBaseline =
      row.structural?.skipped === true &&
      row.structural?.error === undefined &&
      row.structural?.accepted?.kind === 'new-baseline' &&
      (reviewReason.length > 0 || hasReviewAnomaly);
    if (
      (row.structural?.skipped === true && !acceptedNewBaseline) ||
      sv === 'INCONCLUSIVE' ||
      row.structural?.error !== undefined ||
      (sv === 'BLOCKING' && !acceptedStructural)
    ) {
      throw new Error(
        `verdict.evaluation.${scenario} 结构判定阻断（${String(sv ?? row.structural?.reason ?? row.structural?.error)}）`,
      );
    }
  }
  const meta = evaluation.candidateMeta;
  if (meta === undefined || meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new Error('verdict.evaluation 缺少 candidateMeta（无法绑定本次候选证据指纹）');
  }
  const evalVersions = meta.engineVersions;
  if (!sameSortedList(evalVersions, [version])) {
    throw new Error(
      `语义评估版本 (${Array.isArray(evalVersions) ? evalVersions.join(',') : String(evalVersions)}) 与待晋级版本 (${version}) 不一致`,
    );
  }
  if (!sameSortedList(meta.engineVersionSources, ['probe'])) {
    throw new Error(
      `语义评估版本来源 (${Array.isArray(meta.engineVersionSources) ? meta.engineVersionSources.join(',') : String(meta.engineVersionSources)}) 必须为 [probe]`,
    );
  }
  const candidateModels = [...new Set(candidateMetas.map((m) => m.modelId).filter(Boolean))].sort();
  if (!sameSortedList(meta.modelIds, candidateModels)) {
    throw new Error(
      `语义评估模型 (${Array.isArray(meta.modelIds) ? meta.modelIds.join(',') : String(meta.modelIds)}) 与候选录制模型 (${candidateModels.join(',')}) 不一致`,
    );
  }
  const candidateConfigs = [
    ...new Set(candidateMetas.map((m) => (typeof m?.configProfile === 'string' ? m.configProfile : ''))),
  ].sort();
  if (!sameSortedList(meta.configProfiles, candidateConfigs)) {
    throw new Error(
      `语义评估配置指纹 (${Array.isArray(meta.configProfiles) ? meta.configProfiles.join(',') : String(meta.configProfiles)}) 与候选录制配置 (${candidateConfigs.join(',')}) 不一致`,
    );
  }
  const sortedScenarios = [...scenarios].sort();
  if (!sameSortedList(meta.scenarios, sortedScenarios)) {
    throw new Error(
      `语义评估场景集 (${Array.isArray(meta.scenarios) ? meta.scenarios.join(',') : String(meta.scenarios)}) 与候选场景 (${sortedScenarios.join(',')}) 不一致`,
    );
  }
  const expectedWireSha = candidateInputSha256(engine, sortedScenarios, candidateRoot);
  if (typeof meta.wireSha256 !== 'string' || meta.wireSha256 !== expectedWireSha) {
    throw new Error(
      `语义评估 candidateMeta.wireSha256 (${String(meta.wireSha256)}) 与本次候选输入哈希 (${expectedWireSha}) 不一致`,
    );
  }
}

/** 选出组内最新的有效 recordedAt 时间戳；全缺失时返回 null。 */
function pickRecordedAt(metas, fallback = null) {
  const valid = metas
    .map((m) => m?.recordedAt)
    .filter((v) => typeof v === 'string' && v.trim() !== '')
    .sort();
  return valid.length > 0 ? valid[valid.length - 1] : fallback;
}

/**
 * 验证归档旧 live 证据在当前适配器上的产品支持与 wire 兼容性：
 *   - `rollbackCompatible`：归档版本是否全部 ≥ 引擎最低支持版本（`scripts/engine-min-supported.json`，无下限则为 true；不含 wire 解析结论）；
 *   - `wireCompatible`：对 `archiveRoot/<engine>/<version>/<scenario>` 用 `CS_SNAPSHOT=eval` + `CS_SNAPSHOT_ROOT`
 *     逐版本回放验证当前适配器能否消费旧 wire（低于最低支持的版本回放时自动注入 `CS_REPLAY_PROBE_FLOOR=1`）；
 *   - `versions[]` 每项包含 `{ version, scenarios, runnable, wireCompatible, compatible, passedScenarios, failedScenarios }`。
 *
 * 原则：未真实跑到回放测试（如合成引擎名 demo、未传 evalSpawnSync 的临时根目录、或 skip）
 * 时不得伪造 true，必须诚实标为 'unknown'。
 *
 * @param {{
 *   archiveRoot: string,
 *   engine: string,
 *   liveRoot?: string,
 *   timeoutSec?: number,
 *   evalSpawnSync?: Function,
 *   testFiles?: Record<string, string | readonly string[]>,
 *   vitestEntry?: string,
 *   verifyArchive?: Function,
 *   mode?: 'auto' | 'replay' | 'skip',
 *   minSupportedPath?: string,
 *   minSupported?: Record<string, string>,
 * }} opts
 */
export function verifyArchiveRollbackCompatibility({
  archiveRoot,
  engine,
  liveRoot,
  timeoutSec = 120,
  evalSpawnSync,
  testFiles,
  vitestEntry,
  verifyArchive,
  mode = 'auto',
  minSupportedPath = MIN_SUPPORTED_PATH,
  minSupported = undefined,
}) {
  const minTable =
    minSupported === undefined
      ? readMinSupported(minSupportedPath)
      : normalizeMinSupportedMap(minSupported, 'minSupported');
  const minVersion = Object.prototype.hasOwnProperty.call(minTable, engine) ? minTable[engine] : undefined;

  const archivedItems = listArchivedEvidence(archiveRoot).filter((item) => item.engine === engine);
  if (archivedItems.length === 0) {
    return {
      rollbackCompatible: 'unknown',
      wireCompatible: 'unknown',
      status: 'no-archive',
      versions: [],
      reason: 'archive 目录无历史版本证据',
    };
  }

  const byVersion = new Map();
  for (const item of archivedItems) {
    const bucket = byVersion.get(item.version) ?? [];
    bucket.push(item);
    byVersion.set(item.version, bucket);
  }
  const sortedVersions = [...byVersion.keys()].sort((a, b) => a.localeCompare(b));

  if (mode === 'skip') {
    return {
      rollbackCompatible: 'unknown',
      wireCompatible: 'unknown',
      status: 'unverified',
      versions: sortedVersions.map((version) => ({
        version,
        scenarios: byVersion.get(version).map((item) => item.scenario),
        runnable: isVersionRunnable(version, minVersion),
        wireCompatible: 'unknown',
        compatible: 'unknown',
        passedScenarios: [],
        failedScenarios: [],
        reason: '显式跳过归档回滚兼容验证',
      })),
      reason: '显式跳过归档回滚兼容验证',
    };
  }

  const hasRegisteredReplay = Object.prototype.hasOwnProperty.call(testFiles ?? ENGINE_REPLAY_TESTS, engine);
  const canAutoReplay =
    hasRegisteredReplay &&
    (typeof evalSpawnSync === 'function' ||
      mode === 'replay' ||
      (liveRoot !== undefined && resolve(liveRoot) === resolve(DEFAULT_SNAPSHOTS_ROOT)));

  const versionResults = [];
  for (const version of sortedVersions) {
    const items = byVersion.get(version);
    const scenarios = items.map((item) => item.scenario);
    const runnable = isVersionRunnable(version, minVersion);

    if (typeof verifyArchive === 'function') {
      const res = verifyArchive({
        engine,
        version,
        scenarios,
        archiveRoot,
        liveRoot,
        runnable,
        minVersion,
        replayProbeFloor: !runnable,
      });
      if (
        res?.skipped === true ||
        res?.wireCompatible === 'unknown' ||
        (res?.wireCompatible === undefined && res?.compatible === 'unknown')
      ) {
        versionResults.push({
          version,
          scenarios,
          runnable,
          wireCompatible: 'unknown',
          compatible: 'unknown',
          passedScenarios: [],
          failedScenarios: [],
          ...(res?.reason ? { reason: res.reason } : {}),
        });
      } else if (res?.wireCompatible === true || res?.ok === true || res?.compatible === true) {
        const reason =
          res?.reason ??
          (!runnable ? `版本 ${version} 低于最低支持 ${minVersion}（wire 回放通过）` : undefined);
        versionResults.push({
          version,
          scenarios,
          runnable,
          wireCompatible: true,
          compatible: runnable,
          passedScenarios: Array.isArray(res?.passedScenarios) ? res.passedScenarios : scenarios,
          failedScenarios: [],
          ...(reason ? { reason } : {}),
        });
      } else {
        const failedScenarios = Array.isArray(res?.failedScenarios)
          ? res.failedScenarios
          : scenarios.map((scenario) => ({
              scenario,
              error: res?.reason ?? '归档回放验证失败',
            }));
        versionResults.push({
          version,
          scenarios,
          runnable,
          wireCompatible: false,
          compatible: false,
          passedScenarios: Array.isArray(res?.passedScenarios) ? res.passedScenarios : [],
          failedScenarios,
          ...(res?.reason ? { reason: res.reason } : {}),
        });
      }
      continue;
    }

    if (!canAutoReplay) {
      versionResults.push({
        version,
        scenarios,
        runnable,
        wireCompatible: 'unknown',
        compatible: 'unknown',
        passedScenarios: [],
        failedScenarios: [],
        reason: hasRegisteredReplay
          ? '非真实快照根且未注入 evalSpawnSync/verifyArchive，未自动运行 vitest 回放'
          : `引擎 ${engine} 未登记 replay 测试`,
      });
      continue;
    }

    const workRoot = mkdtempSync(join(tmpdir(), 'cs-rollback-verify-'));
    const stagedRoot = join(workRoot, 'snapshots');
    try {
      const testFile = resolveReplayTest(engine, testFiles ?? ENGINE_REPLAY_TESTS);
      const resolvedVitest = resolveVitest(vitestEntry);
      for (const item of items) {
        const dst = join(stagedRoot, engine, item.scenario);
        mkdirSync(dst, { recursive: true });
        cpSync(join(item.dir, 'wire.jsonl'), join(dst, 'wire.jsonl'));
        const srcMeta = join(item.dir, 'snapshot.json');
        if (existsSync(srcMeta)) {
          cpSync(srcMeta, join(dst, 'snapshot.json'));
        } else {
          writeFileSync(
            join(dst, 'snapshot.json'),
            `${JSON.stringify({ source: 'recorded', engineVersion: version, engineVersionSource: 'legacy-unknown' }, null, 2)}\n`,
          );
        }
      }
      const baseSpawn = evalSpawnSync ?? spawnSync;
      const replaySpawn = (cmd, argv, spawnOpts) => {
        const nextEnv = { ...(spawnOpts?.env ?? {}) };
        if (!runnable) nextEnv.CS_REPLAY_PROBE_FLOOR = '1';
        else delete nextEnv.CS_REPLAY_PROBE_FLOOR;
        return baseSpawn(cmd, argv, { ...spawnOpts, env: nextEnv });
      };
      const passedScenarios = [];
      const failedScenarios = [];
      for (const scenario of scenarios) {
        const drive = runReplayScenario({
          scenario,
          testFile,
          vitestEntry: resolvedVitest,
          stagedRoot,
          workRoot,
          timeoutSec,
          spawn: replaySpawn,
          mode: 'eval',
        });
        if (drive.status === 'ok') passedScenarios.push(scenario);
        else failedScenarios.push({ scenario, error: drive.error ?? `drive=${drive.status}` });
      }
      const wireOk = failedScenarios.length === 0;
      versionResults.push({
        version,
        scenarios,
        runnable,
        wireCompatible: wireOk,
        compatible: runnable && wireOk,
        passedScenarios,
        failedScenarios,
        ...(!runnable && wireOk
          ? { reason: `版本 ${version} 低于最低支持 ${minVersion}（wire 回放通过）` }
          : {}),
      });
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  }

  const hasWireFalse = versionResults.some((item) => item.wireCompatible === false);
  const allWireTrue =
    versionResults.length > 0 && versionResults.every((item) => item.wireCompatible === true);
  if (!hasWireFalse && !allWireTrue) {
    return {
      rollbackCompatible: 'unknown',
      wireCompatible: 'unknown',
      status: 'unverified',
      versions: versionResults,
      reason: versionResults.find((item) => item.reason)?.reason ?? '部分归档版本未验证',
    };
  }
  const wireCompatible = !hasWireFalse;
  const rollbackCompatible = versionResults.every((item) => item.runnable === true);
  if (rollbackCompatible && wireCompatible) {
    return {
      rollbackCompatible: true,
      wireCompatible: true,
      status: 'compatible',
      versions: versionResults,
    };
  }
  const bad = versionResults
    .filter((item) => item.wireCompatible === false)
    .map((item) => `${item.version}(${item.failedScenarios.map((f) => f.scenario).join(',')})`);
  const unsupported = versionResults.filter((item) => !item.runnable).map((item) => item.version);
  if (!rollbackCompatible && wireCompatible) {
    return {
      rollbackCompatible: false,
      wireCompatible: true,
      status: 'unsupported-version',
      versions: versionResults,
      reason: `归档版本低于最低支持版本（wire 回放通过）：${unsupported.join('；')}`,
    };
  }
  if (rollbackCompatible && !wireCompatible) {
    return {
      rollbackCompatible: true,
      wireCompatible: false,
      status: 'wire-incompatible',
      versions: versionResults,
      reason: `归档历史版本在当前适配器回放失败（版本仍受支持）：${bad.join('；')}`,
    };
  }
  return {
    rollbackCompatible: false,
    wireCompatible: false,
    status: 'incompatible',
    versions: versionResults,
    reason: `归档历史版本不受支持且在当前适配器回放失败（低于最低支持：${unsupported.join('、')}；回放失败：${bad.join('；')}）`,
  };
}

/**
 * 晋级唯一合法路径（单写口事务化）：
 *   1. 校验 verdict / evaluation / probe / expected.json / 三元哈希 / 无跨版部分撕裂
 *   2. 备份旧 live / 归档 / 台账 / engineCertification.ts
 *   3. 归档旧 live → 写入新 live → 重算 sha 校验 → 归档回滚兼容验证 → 写台账(含真实 recordedAt + revision) →
 *      原子同步 src/shared/engineCertification.ts（任一步失败全量回滚）
 *
 * @param {{
 *   candidateRoot: string,
 *   liveRoot: string,
 *   archiveRoot?: string,
 *   engine: string,
 *   verdict: {
 *     blocking: unknown[],
 *     evidenceSha256?: string,
 *     anomalies?: string[],
 *     recordedAt?: string,
 *     rollbackCompatible?: boolean | 'unknown',
 *     wireCompatible?: boolean | 'unknown',
 *     evaluation?: Record<string, unknown>,
 *     reviewReason?: string,
 *     rejectSemanticExpectedChange?: boolean,
 *     requireExpectedBaseline?: boolean,
 *   },
 *   ledgerPath?: string,
 *   certificationPath?: string | null,
 *   revision?: unknown,
 *   testFailAfterStep?: string,
 *   verifyArchive?: Function,
 *   evalSpawnSync?: Function,
 *   stageExpected?: Function,
 *   testFiles?: Record<string, string | readonly string[]>,
 *   vitestEntry?: string,
 *   timeoutSec?: number,
 *   verifyRollback?: 'auto' | 'replay' | 'skip',
 *   probation?: boolean,
 *   minSupportedPath?: string,
 *   minSupported?: Record<string, string>,
 * }} opts
 */
export function promote({
  candidateRoot,
  liveRoot,
  archiveRoot,
  engine,
  verdict,
  ledgerPath = LEDGER_PATH,
  certificationPath,
  revision,
  testFailAfterStep,
  verifyArchive,
  evalSpawnSync,
  stageExpected,
  testFiles,
  vitestEntry,
  timeoutSec,
  verifyRollback,
  probation = false,
  preserveScenarios = [],
  minSupportedPath = MIN_SUPPORTED_PATH,
  minSupported = undefined,
  capBaselinePath = undefined,
  /**
   * 写进台账 `entry.scenarios` 的**正式场景**集合（默认 = 全部候选）。
   *
   * 为什么要与候选集合分开：T2 引擎（pi/opencode）的体检默认录「现场全部夹具」，
   * 里面含 `capability-probe` / `question` 这类**辅助能力面证据**。它们必须写进 live
   * （否则能力面证据与缺口棘轮当场失守），但**不该**被声明成本版本的正式认证场景 ——
   * 否则 `test/engineCertification.snapshots.test.ts` 的「辅助探针不进认证集」不变量
   * 会在一次默认全量晋级后失真，且台账会把探针当正式证据做 SHA/版本断言。
   * 约束：非空、全是字符串、且必须是候选集合的子集（台账不得声明没写进 live 的场景）。
   */
  ledgerScenarios = undefined,
}) {
  if (verdict === null || typeof verdict !== 'object' || Array.isArray(verdict)) {
    throw new Error('promote 需要 verdict 报告（禁止无 verdict 晋级）');
  }
  if (!Array.isArray(verdict.blocking)) {
    throw new Error('verdict 缺少 blocking[]（无法证明没有阻断项）');
  }
  if (verdict.blocking.length > 0) {
    throw new Error(`verdict.blocking 非空（${verdict.blocking.length} 项），拒绝晋级`);
  }
  if (!Array.isArray(preserveScenarios) || preserveScenarios.some((s) => typeof s !== 'string')) {
    throw new Error('preserveScenarios 必须是场景名字符串数组（辅助探针保留名单）');
  }
  const { scenarios, version } = assertCandidate(candidateRoot, engine, verdict);
  const formalScenarios = (() => {
    if (ledgerScenarios === undefined) return [...scenarios].sort();
    if (!Array.isArray(ledgerScenarios) || ledgerScenarios.length === 0) {
      throw new Error('ledgerScenarios 必须是非空场景名数组（不传则默认取全部候选）');
    }
    if (ledgerScenarios.some((s) => typeof s !== 'string' || s === '')) {
      throw new Error('ledgerScenarios 只能包含非空场景名');
    }
    const candidateSet = new Set(scenarios);
    const outside = ledgerScenarios.filter((s) => !candidateSet.has(s));
    if (outside.length > 0) {
      throw new Error(
        `ledgerScenarios 含候选之外的场景（${outside.join(', ')}）：台账不得声明没写进 live 的正式场景`,
      );
    }
    return [...new Set(ledgerScenarios)].sort();
  })();
  const candidateMetas = scenarios.map((s) => readScenarioMeta(join(candidateRoot, engine, s)));
  const recordedAt = pickRecordedAt(candidateMetas, null);
  if (recordedAt === null || Number.isNaN(Date.parse(recordedAt))) {
    throw new Error('候选场景缺少有效 recordedAt 时间戳，拒绝以当前时间伪造录制时间');
  }
  validateEvaluationForPromote(verdict, scenarios, version, candidateMetas, candidateRoot, engine);

  // 强制隔离 staging 重算 expected.json：只复制 {wire.jsonl, snapshot.json}，绝不采信候选根预置 expected.json。
  const stagedCandidateRoot = mkdtempSync(join(tmpdir(), 'cs-promote-stage-'));
  let txBackup;
  try {
    stageCandidate({ root: candidateRoot, engine, scenarios, targetRoot: stagedCandidateRoot });
    const stageFn = stageExpected ?? recomputeStagedExpected;
    stageFn({
      engine,
      scenarios,
      stagedRoot: stagedCandidateRoot,
      vitestEntry,
      testFiles,
      timeoutSec,
      spawn: evalSpawnSync,
    });
    for (const s of scenarios) {
      const stagedExpectedPath = evidencePath(stagedCandidateRoot, engine, s, 'expected.json');
      if (!existsSync(stagedExpectedPath) || statSync(stagedExpectedPath).size === 0) {
        throw new Error(`staging 期望重算完成后仍缺少 ${engine}/${s}/expected.json`);
      }
    }

    if (hasSubagentStatsDeclaration(engine)) {
      const preserveSetEarly = new Set(preserveScenarios);
      const promotedSetEarly = new Set(scenarios);
      const preservedSubagentScens = SUBAGENT_STATS_SCENARIOS.filter((s) => {
        if (promotedSetEarly.has(s)) return false;
        const liveDir = join(liveRoot, engine, s);
        if (!existsSync(liveDir)) return false;
        const meta = readScenarioMeta(liveDir);
        const oldVersion = meta?.engineVersion ?? 'unknown';
        return oldVersion === version || preserveSetEarly.has(s);
      });
      const capAudit = auditCandidateWithEffectiveBaseline({
        candidateRoot: stagedCandidateRoot,
        baselineRoot: liveRoot,
        engine,
        candidateScenarios: scenarios,
        preservedLiveScenarios: preservedSubagentScens,
        candidateMode: false,
        checkPostPromoteLoss: true,
        ...(capBaselinePath !== undefined ? { baselinePath: capBaselinePath } : {}),
      });
      if (!capAudit.skipped) {
        if ((capAudit.sideChannelErrors?.length ?? 0) > 0) {
          throw new Error(
            `staging 旁路读取/解析异常阻断晋级（SIDE_CHANNEL_ERROR）：${JSON.stringify(capAudit.sideChannelErrors)}`,
          );
        }
        if ((capAudit.contradictions?.length ?? 0) > 0) {
          throw new Error(
            `staging 能力证据矛盾（SOURCE_ABSENT_BUT_OBSERVED）：${capAudit.contradictions.map((c) => c.key).join(', ')}`,
          );
        }
        if ((capAudit.regressions?.length ?? 0) > 0) {
          throw new Error(
            `staging 能力证据回退阻断晋级（regressions）：${capAudit.regressions.map((r) => `${r.code}:${r.key}`).join(', ')}`,
          );
        }
        if ((capAudit.baselineErrors?.length ?? 0) > 0) {
          throw new Error(
            `staging 能力证据未过基线门槛（baselineErrors）：${capAudit.baselineErrors.map((e) => `${e.code}:${e.key ?? e.detail}`).join(', ')}`,
          );
        }
      }
    }

    // SHA 只覆盖**台账声明的正式场景**：`test/engineCertification.snapshots.test.ts`
    // 正是按 `entry.scenarios` 重算 sha 的，按候选全集算会与台账口径分叉。
    const sha = evidenceSha256(engine, formalScenarios, stagedCandidateRoot);
    if (typeof verdict.evidenceSha256 === 'string' && verdict.evidenceSha256 !== sha) {
      throw new Error(`verdict.evidenceSha256 与候选证据不一致（verdict ${verdict.evidenceSha256}，现场 ${sha}）`);
    }

    const expectedDiff = diffExpectedRoot({
      baselineRoot: liveRoot,
      stagedRoot: stagedCandidateRoot,
      engine,
      scenarios,
    });
    if (verdict.rejectSemanticExpectedChange === true) {
      if (expectedDiff.overallVerdict === 'SEMANTIC_CHANGED') {
        const changedList = expectedDiff.scenarios
          .filter((item) => item.verdict === 'SEMANTIC_CHANGED')
          .map((item) => `${item.scenario}: ${item.semanticChanges?.[0] ?? 'semantic drift'}`)
          .join('；');
        throw new Error(
          `staging expected.json 存在语义变更（SEMANTIC_CHANGED），当前策略（--strict-auto）禁止自动晋级：${changedList}`,
        );
      }
      if (verdict.requireExpectedBaseline === true && expectedDiff.overallVerdict === 'NO_BASELINE') {
        const missingList = expectedDiff.scenarios
          .filter((item) => item.verdict === 'NO_BASELINE')
          .map((item) => item.scenario)
          .join(', ');
        throw new Error(
          `staging expected.json 缺少 live 基线（NO_BASELINE：${missingList}），当前策略（--strict-auto）禁止在无基线时自动晋级`,
        );
      }
    }

    // 防跨版本部分覆盖撕裂旧 live 台账：若旧 live 条目跨多个场景且仅部分在本次被覆盖，拒绝。
    const promotedSet = new Set(scenarios);
    if (existsSync(ledgerPath)) {
      const curLedger = readLedger(ledgerPath);
      for (const item of curLedger.entries) {
        if (item.engine !== engine || item.version === version) continue;
        if ((item.evidenceStatus ?? 'live') !== 'live') continue;
        const hitAny = item.scenarios.some((s) => promotedSet.has(s));
        const hitAll = item.scenarios.every((s) => promotedSet.has(s));
        if (hitAny && !hitAll) {
          const missing = item.scenarios.filter((s) => !promotedSet.has(s));
          throw new Error(
            `部分场景跨版本晋级会撕裂 ${engine}@${item.version} 的 live 台账（缺场景：${missing.join(', ')}）`,
          );
        }
      }
    }

    const effectiveCertPath =
      certificationPath === null
        ? undefined
        : (certificationPath ??
          (resolve(liveRoot) === resolve(DEFAULT_SNAPSHOTS_ROOT) && resolve(ledgerPath) === resolve(LEDGER_PATH)
            ? DEFAULT_CERTIFICATION_PATH
            : undefined));

    const archive = archiveRoot ?? join(liveRoot, '_archive');
    txBackup = mkdtempSync(join(tmpdir(), 'cs-promote-tx-'));
    const liveBackupDir = join(txBackup, 'live');
    const archiveBackupDir = join(txBackup, 'archive');
    const hadLedger = existsSync(ledgerPath);
    const prevLedgerRaw = hadLedger ? readFileSync(ledgerPath, 'utf8') : undefined;
    const hadCert = effectiveCertPath !== undefined && existsSync(effectiveCertPath);
    const prevCertRaw = hadCert ? readFileSync(effectiveCertPath, 'utf8') : undefined;
    const liveTouched = [];
    const archiveTouched = [];

    try {
      const archived = [];
      const preservedLive = [];
      const preserveSet = new Set(preserveScenarios);
      // 归档必须枚举 live 下全部真实场景，而不是只枚举候选：旧版本里 candidate 之外
      // 的场景若留在 live，会与新版本混住（coverage unregisteredDrift）且证据丢失。
      // 两类例外（都不归档、不删除）：
      //   1) 与本次晋级同版本、又不在候选内的场景 —— 是新录的额外证据（capability-probe
      //      等 extra 辅助夹具），不是旧版残留；
      //   2) 调用方显式声明的 `preserveScenarios` —— **旧版本的辅助探针**。它们不参与
      //      认证场景集，却承担 native 能力面证据：晋级时把它们一起归档等于「工具自己
      //      把能力面证据弄丢」，下一次 doctor 算 native 缺口棘轮就会因证据缺失而红
      //      （agy 1.5.13→1.5.14 实测：capability-probe 被归档后引擎少了 1 格证据）。
      //      调用方按「coverage=extra ∧ 台账未声明」判定谁属于这一类。
      // 其余旧版本场景仍按上述规则归档。
      for (const scenario of listEvidenceScenarios(liveRoot, engine)) {
        const liveDir = join(liveRoot, engine, scenario);
        const liveExists = existsSync(liveDir);
        if (!liveExists) {
          liveTouched.push({ scenario, liveDir, existed: false });
          continue;
        }
        const meta = readScenarioMeta(liveDir);
        const oldVersion = meta?.engineVersion ?? 'unknown';
        if (!promotedSet.has(scenario) && (oldVersion === version || preserveSet.has(scenario))) {
          if (preserveSet.has(scenario)) preservedLive.push({ scenario, version: oldVersion });
          continue;
        }

        liveTouched.push({ scenario, liveDir, existed: true });
        const backupLive = join(liveBackupDir, scenario);
        mkdirSync(dirname(backupLive), { recursive: true });
        cpSync(liveDir, backupLive, { recursive: true });

        const target = join(archive, engine, oldVersion, scenario);
        const archiveExisted = existsSync(target);
        const backupArchive = join(archiveBackupDir, oldVersion, scenario);
        if (archiveExisted) {
          mkdirSync(dirname(backupArchive), { recursive: true });
          cpSync(target, backupArchive, { recursive: true });
        }
        archiveTouched.push({ target, archiveExisted, backupArchive });
        mkdirSync(dirname(target), { recursive: true });
        rmSync(target, { recursive: true, force: true });
        cpSync(liveDir, target, { recursive: true });
        rmSync(liveDir, { recursive: true, force: true });
        archived.push({ scenario, version: oldVersion, dir: target });
      }

      for (const scenario of scenarios) {
        const target = join(liveRoot, engine, scenario);
        mkdirSync(dirname(target), { recursive: true });
        rmSync(target, { recursive: true, force: true });
        cpSync(join(stagedCandidateRoot, engine, scenario), target, { recursive: true });
      }

      const liveSha = evidenceSha256(engine, formalScenarios, liveRoot);
      if (liveSha !== sha) throw new Error('晋级后重算 sha 与候选不一致（写盘过程被篡改）');
      if (testFailAfterStep === 'live') throw new Error('injected-tx-failure: after-live');

      const rollbackCheck = verifyArchiveRollbackCompatibility({
        archiveRoot: archive,
        engine,
        liveRoot,
        timeoutSec,
        evalSpawnSync,
        testFiles,
        vitestEntry,
        verifyArchive,
        mode: verifyRollback,
        minSupportedPath,
        minSupported,
      });
      const resolvedRollbackCompatible =
        rollbackCheck.rollbackCompatible === true || rollbackCheck.rollbackCompatible === false
          ? rollbackCheck.rollbackCompatible
          : (verdict.rollbackCompatible ?? 'unknown');
      const resolvedWireCompatible =
        rollbackCheck.wireCompatible === true || rollbackCheck.wireCompatible === false
          ? rollbackCheck.wireCompatible
          : (verdict.wireCompatible ?? 'unknown');

      const firstMeta = readScenarioMeta(join(liveRoot, engine, scenarios[0]));
      const resolvedRevision = revision ?? verdict.revision ?? computeCodeRevision(engine);
      const baseAnomalies = Array.isArray(verdict.anomalies) ? [...verdict.anomalies] : [];
      const reviewReason = typeof verdict.reviewReason === 'string' ? verdict.reviewReason.trim() : '';
      if (reviewReason.length > 0 && !baseAnomalies.some((a) => a.includes(reviewReason))) {
        baseAnomalies.push(`accepted-review: ${reviewReason}`);
      }
      const entry = {
        engine,
        version,
        // 台账只声明**正式**场景；候选里多出来的辅助探针仍已写入 live（上游证据链完整），
        // 但不进认证集合，也不参与 sha（sha 与 scenarios 必须同集合，认证测试按此重算）。
        scenarios: formalScenarios,
        evidenceSha256: liveSha,
        recordedAt,
        engineVersionSource: 'probe',
        sanitizerPolicy: firstMeta?.sanitizerPolicy ?? 'unknown',
        anomalies: baseAnomalies,
        revision: resolvedRevision,
        rollbackCompatible: resolvedRollbackCompatible,
        wireCompatible: resolvedWireCompatible,
        evidenceStatus: 'live',
        certificationState: probation ? 'probation' : 'certified',
        ...(verdict?.capabilityAudit === undefined ? {} : { capabilityAudit: verdict.capabilityAudit }),
      };
      const appended = appendLedger(entry, ledgerPath);
      const archivedVersions = new Set(archived.map((item) => item.version));
      const archivedScenarioSet = new Set(archived.map((item) => item.scenario));
      let superseded = false;
      const entries = appended.entries.map((item) => {
        if (
          item.engine === engine &&
          item.version !== version &&
          archivedVersions.has(item.version) &&
          (item.evidenceStatus ?? 'live') === 'live' &&
          item.scenarios.every((scenario) => archivedScenarioSet.has(scenario))
        ) {
          superseded = true;
          return { ...item, evidenceStatus: 'superseded' };
        }
        return item;
      });
      const ledger = superseded ? writeLedger({ ...appended, entries }, ledgerPath) : appended;
      if (testFailAfterStep === 'ledger') throw new Error('injected-tx-failure: after-ledger');

      let certificationUpdated = false;
      if (effectiveCertPath !== undefined) {
        if (!existsSync(effectiveCertPath)) {
          throw new Error(`认证清单文件不存在：${effectiveCertPath}`);
        }
        const liveProbeCertified = ledger.entries
          .filter(
            (item) =>
              item.engine === engine &&
              (item.evidenceStatus ?? 'live') === 'live' &&
              item.engineVersionSource === 'probe' &&
              item.certificationState !== 'probation',
          )
          .map((item) => item.version);
        const liveProbeProbation = ledger.entries
          .filter(
            (item) =>
              item.engine === engine &&
              (item.evidenceStatus ?? 'live') === 'live' &&
              item.engineVersionSource === 'probe' &&
              item.certificationState === 'probation',
          )
          .map((item) => item.version);
        let nextCertText = readFileSync(effectiveCertPath, 'utf8');
        if (probation) {
          // 旧 live 版本在本次事务里已转 superseded，必须同批从 certified 清单移除；
          // 即使本引擎只剩观察期版本，也保留 `engine: []` 以维持「有认证体系」的语义。
          nextCertText = updateCertificationManifestText(
            nextCertText,
            engine,
            liveProbeCertified,
            { allowEmpty: true },
          );
          nextCertText = updateProbationManifestText(
            nextCertText,
            engine,
            liveProbeProbation.length > 0 ? liveProbeProbation : [version],
          );
        } else {
          nextCertText = updateCertificationManifestText(
            nextCertText,
            engine,
            liveProbeCertified.length > 0 ? liveProbeCertified : [version],
          );
          nextCertText = updateProbationManifestText(nextCertText, engine, liveProbeProbation);
        }
        writeFileAtomic(effectiveCertPath, nextCertText);
        certificationUpdated = true;
      }
      if (testFailAfterStep === 'cert') throw new Error('injected-tx-failure: after-cert');

      return {
        entry,
        ledger,
        archived,
        preserved: preservedLive,
        // 调用方（doctor 报告）据此说明「写了多少 live / 台账声明多少正式」。
        ledgerScenarios: formalScenarios,
        writtenScenarios: [...scenarios],
        certificationUpdated,
        rollbackCompatible: resolvedRollbackCompatible,
        wireCompatible: resolvedWireCompatible,
        rollbackCheck,
        expectedDiff,
        manifestLine: `  ${engine}: ['${version}'],`,
        certificationState: probation ? 'probation' : 'certified',
        nextSteps: certificationUpdated
          ? ['npx vitest run test/engineCertification.snapshots.test.ts']
          : ['把 manifestLine 同批写进 src/shared/engineCertification.ts', 'npx vitest run test/engineCertification.snapshots.test.ts'],
      };
    } catch (err) {
      // 任一步失败，全量回滚：cert → ledger → live → archive。
      try {
        if (effectiveCertPath !== undefined) {
          if (hadCert && prevCertRaw !== undefined) writeFileAtomic(effectiveCertPath, prevCertRaw);
        }
        if (hadLedger && prevLedgerRaw !== undefined) writeFileAtomic(ledgerPath, prevLedgerRaw);
        else if (existsSync(ledgerPath)) rmSync(ledgerPath, { force: true });

        for (const item of liveTouched) {
          rmSync(item.liveDir, { recursive: true, force: true });
          if (item.existed) {
            const backupLive = join(liveBackupDir, item.scenario);
            if (existsSync(backupLive)) {
              mkdirSync(dirname(item.liveDir), { recursive: true });
              cpSync(backupLive, item.liveDir, { recursive: true });
            }
          }
        }
        for (const item of archiveTouched) {
          rmSync(item.target, { recursive: true, force: true });
          if (item.archiveExisted && existsSync(item.backupArchive)) {
            mkdirSync(dirname(item.target), { recursive: true });
            cpSync(item.backupArchive, item.target, { recursive: true });
          }
        }
      } catch {
        /* 保底吞掉回滚二次异常以保留主错 */
      }
      throw err;
    }
  } finally {
    if (txBackup !== undefined) rmSync(txBackup, { recursive: true, force: true });
    rmSync(stagedCandidateRoot, { recursive: true, force: true });
  }
}

/** 观察期转正：校验无事故记录与异常后，将观察期版本转入 ENGINE_CERTIFIED_VERSIONS。 */
export function graduateProbation({
  engine,
  version,
  ledgerPath = LEDGER_PATH,
  certificationPath = DEFAULT_CERTIFICATION_PATH,
  snapshotsRoot = DEFAULT_SNAPSHOTS_ROOT,
  incidentsDir = undefined,
}) {
  if (!/^[a-z0-9-]+$/.test(String(engine ?? ''))) throw new Error(`非法引擎名：${String(engine)}`);
  if (typeof version !== 'string' || version.trim() === '') throw new Error('转正需要明确指定 version');
  const ledger = readLedger(ledgerPath);
  const idx = ledger.entries.findIndex(
    (e) =>
      e.engine === engine &&
      e.version === version &&
      (e.evidenceStatus ?? 'live') === 'live' &&
      e.engineVersionSource === 'probe',
  );
  if (idx < 0) {
    throw new Error(`${engine}@${version} 没有 live probe 台账条目，禁止转正`);
  }
  const target = ledger.entries[idx];
  if (target.certificationState !== 'probation') {
    throw new Error(`${engine}@${version} 当前不是 probation 态（state=${String(target.certificationState ?? 'certified')}）`);
  }
  if (Array.isArray(target.anomalies) && target.anomalies.length > 0) {
    throw new Error(`${engine}@${version} 存在未清异常（${target.anomalies.join('; ')}），禁止转正`);
  }
  const checkDirs = [join(snapshotsRoot, engine, '_incidents'), ...(incidentsDir ? [incidentsDir] : [])];
  for (const dir of checkDirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const incFile = join(dir, entry.name, 'incident.json');
      if (!existsSync(incFile)) continue;
      try {
        const inc = JSON.parse(readFileSync(incFile, 'utf8'));
        if (inc?.engine === engine && (!inc.engineVersion || inc.engineVersion === version)) {
          throw new Error(`${engine}@${version} 观察期内存在事故记录（${entry.name}），禁止转正`);
        }
      } catch (err) {
        if (err instanceof Error && /禁止转正/.test(err.message)) throw err;
      }
    }
  }
  const prevLedgerRaw = readFileSync(ledgerPath, 'utf8');
  const prevCertRaw = existsSync(certificationPath) ? readFileSync(certificationPath, 'utf8') : undefined;
  try {
    const nextEntries = ledger.entries.map((item, i) =>
      i === idx ? { ...item, certificationState: 'certified' } : item,
    );
    const nextLedger = writeLedger({ ...ledger, entries: nextEntries }, ledgerPath);
    const certifiedVersions = nextEntries
      .filter(
        (e) =>
          e.engine === engine &&
          (e.evidenceStatus ?? 'live') === 'live' &&
          e.engineVersionSource === 'probe' &&
          e.certificationState !== 'probation',
      )
      .map((e) => e.version);
    const probationRemaining = nextEntries
      .filter(
        (e) =>
          e.engine === engine &&
          (e.evidenceStatus ?? 'live') === 'live' &&
          e.engineVersionSource === 'probe' &&
          e.certificationState === 'probation',
      )
      .map((e) => e.version);
    if (prevCertRaw !== undefined) {
      let text = updateCertificationManifestText(prevCertRaw, engine, certifiedVersions);
      text = updateProbationManifestText(text, engine, probationRemaining);
      writeFileAtomic(certificationPath, text);
    }
    return { engine, version, certificationState: 'certified', ledger: nextLedger };
  } catch (err) {
    writeFileAtomic(ledgerPath, prevLedgerRaw);
    if (prevCertRaw !== undefined) writeFileAtomic(certificationPath, prevCertRaw);
    throw err;
  }
}

/**
 * 由现有夹具派生台账（只读夹具，不伪造 probe）：
 *   · snapshot.json 没写 engineVersionSource 的旧夹具 → `legacy-unknown`；
 *   · 保留真实 recordedAt 与 sanitizerPolicy；
 *   · 版本按场景分组，scenarios[] 覆盖该版本在磁盘上的**全部** recorded 场景。
 */
export function generateLedgerFromFixtures(root = DEFAULT_SNAPSHOTS_ROOT) {
  if (!existsSync(root)) throw new Error(`夹具根不存在：${root}`);
  const groups = new Map();
  for (const engine of readdirSync(root, { withFileTypes: true })) {
    if (!engine.isDirectory() || engine.name.startsWith('_')) continue;
    for (const scenario of listEvidenceScenarios(root, engine.name)) {
      const dir = join(root, engine.name, scenario);
      const meta = readScenarioMeta(dir);
      if (meta === undefined) throw new Error(`${engine.name}/${scenario} 缺少 snapshot.json`);
      if (meta.source !== 'recorded') continue;
      const version = meta.engineVersion;
      if (typeof version !== 'string' || version.trim() === '') {
        throw new Error(`${engine.name}/${scenario} 标为 recorded 但缺 engineVersion`);
      }
      const key = `${engine.name}\u0000${version}`;
      const group = groups.get(key) ?? {
        engine: engine.name,
        version,
        scenarios: [],
        metas: [],
        engineVersionSource: meta.engineVersionSource ?? 'legacy-unknown',
      };
      if (group.engineVersionSource !== (meta.engineVersionSource ?? 'legacy-unknown')) {
        throw new Error(`${engine.name}@${version} 的来源字段在同一版本内不一致`);
      }
      group.scenarios.push(scenario);
      group.metas.push(meta);
      groups.set(key, group);
    }
  }
  const entries = [...groups.values()]
    .map((group) => {
      const scenarios = group.scenarios.sort();
      const anomalies =
        group.engine === 'omp' && group.version === '18.14.0' ? ['approval-options-tokenized'] : [];
      const firstPolicy = group.metas.find(
        (m) => typeof m?.sanitizerPolicy === 'string' && m.sanitizerPolicy.trim() !== '',
      )?.sanitizerPolicy;
      return {
        engine: group.engine,
        version: group.version,
        scenarios,
        evidenceSha256: evidenceSha256(group.engine, scenarios, root),
        recordedAt: pickRecordedAt(group.metas, null),
        engineVersionSource: group.engineVersionSource,
        sanitizerPolicy:
          firstPolicy ?? (anomalies.length > 0 ? 'legacy-tokenized-approval-v1' : 'legacy-unknown-v0'),
        anomalies,
        evidenceStatus: 'live',
      };
    })
    .sort((a, b) => `${a.engine}@${a.version}`.localeCompare(`${b.engine}@${b.version}`));
  return { version: 1, entries };
}

// ------------------------------------------------------------------ selftest

function writeFixture(
  root,
  engine,
  scenario,
  {
    version,
    provenance,
    source,
    recordedAt = '2026-11-12T00:00:00.000Z',
    modelId,
    configProfile,
    expected = '{"ok":true}\n',
  },
) {
  const dir = join(root, engine, scenario);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'wire.jsonl'), `{"frame":"${scenario}"}\n`);
  writeFileSync(join(dir, 'expected.json'), expected);
  writeFileSync(
    join(dir, 'snapshot.json'),
    `${JSON.stringify(
      {
        description: 'evidence selftest fixture',
        engineVersion: version,
        engineVersionSource: provenance,
        protocolGen: 'demo.v1',
        source,
        normalizer: 'demo',
        driverType: 'adapter',
        ...(recordedAt === null || recordedAt === undefined ? {} : { recordedAt }),
        ...(modelId === undefined ? {} : { modelId }),
        ...(configProfile === undefined ? {} : { configProfile }),
      },
      null,
      2,
    )}\n`,
  );
  return dir;
}

function makeEvalForSelftest(root, engine, scenarios, overrides = {}) {
  const metas = scenarios.map((s) => readScenarioMeta(join(root, engine, s)));
  const versions = [...new Set(metas.map((m) => m?.engineVersion).filter(Boolean))].sort();
  const sources = [...new Set(metas.map((m) => m?.engineVersionSource).filter(Boolean))].sort();
  const models = [...new Set(metas.map((m) => m?.modelId).filter(Boolean))].sort();
  const configs = [...new Set(metas.map((m) => (typeof m?.configProfile === 'string' ? m.configProfile : '')))].sort();
  const sorted = [...scenarios].sort();
  return {
    verdict: 'PASS',
    candidateMeta: {
      engineVersions: versions,
      engineVersionSources: sources,
      modelIds: models,
      configProfiles: configs,
      scenarios: sorted,
      wireSha256: candidateInputSha256(engine, sorted, root),
      ...(overrides.candidateMeta ?? {}),
    },
    scenarios: sorted.map((s) => ({
      scenario: s,
      drive: 'ok',
      structural: { skipped: false, verdict: 'CLEAN' },
    })),
    ...overrides,
  };
}

export function runSelftest() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`selftest 失败：${message}`);
  };
  const temp = mkdtempSync(join(tmpdir(), 'engine-evidence-'));
  try {
    const candidateRoot = join(temp, 'candidate');
    const liveRoot = join(temp, 'live');
    const archiveRoot = join(temp, 'archive');
    const ledgerPath = join(temp, 'ledger.json');
    const stageStub = ({ engine: stEngine, scenarios: stScenarios, stagedRoot }) => {
      for (const s of stScenarios) {
        writeFileSync(join(stagedRoot, stEngine, s, 'expected.json'), '{"ok":true}\n');
      }
      return { stagedRoot, scenarios: stScenarios.map((s) => ({ scenario: s, passed: 1 })) };
    };

    // 已有 live：旧版本证据必须先归档，再写新 live，旧台账同时失效。
    writeFixture(liveRoot, 'demo', 'turn', { version: '1.0.0', provenance: 'probe', source: 'recorded' });
    writeFixture(candidateRoot, 'demo', 'turn', {
      version: '2.0.0',
      provenance: 'probe',
      source: 'recorded',
      expected: '{"stale":true}\n',
    });
    writeLedger({ version: 1, entries: [{
      engine: 'demo',
      version: '1.0.0',
      scenarios: ['turn'],
      evidenceSha256: evidenceSha256('demo', ['turn'], liveRoot),
      engineVersionSource: 'probe',
      evidenceStatus: 'live',
    }] }, ledgerPath);

    const promoted = promote({
      candidateRoot,
      liveRoot,
      archiveRoot,
      engine: 'demo',
      verdict: {
        blocking: [],
        engineVersionSource: 'probe',
        evaluation: makeEvalForSelftest(candidateRoot, 'demo', ['turn']),
      },
      stageExpected: stageStub,
      ledgerPath,
    });
    assert(promoted.archived.length === 1, '旧 live 必须被归档');
    assert(
      readFileSync(join(liveRoot, 'demo', 'turn', 'snapshot.json'), 'utf8').includes('"2.0.0"'),
      '新 live 必须是候选版本',
    );
    assert(
      readFileSync(join(liveRoot, 'demo', 'turn', 'expected.json'), 'utf8') === '{"ok":true}\n',
      'promote 必须忽略候选预置 expected.json，使用 staging 重算结果',
    );
    const archived = listArchivedEvidence(archiveRoot);
    assert(archived.length === 1 && archived[0].version === '1.0.0', '归档枚举必须能看到旧版本');
    assert(readLedger(ledgerPath).entries.length === 2, '跨版本晋级必须保留旧条目并追加新条目');
    assert(readLedger(ledgerPath).entries[0].evidenceStatus === 'superseded', '归档旧版本必须转 superseded');
    assert(readLedger(ledgerPath).entries[1].engineVersionSource === 'probe', '晋级条目必须是 probe');
    assert(readLedger(ledgerPath).entries[1].evidenceStatus === 'live', '新版本必须是唯一 live');

    // 回归：live 里存在 candidate 之外的旧场景时，必须一并归档（按各自旧版本入档），
    // 不能因为只遍历候选而把它留在 live 造成新旧版本混住、证据丢失。
    const strayDir = join(temp, 'stray-live');
    const strayLive = join(strayDir, 'live');
    const strayCand = join(strayDir, 'cand');
    const strayArch = join(strayDir, 'arch');
    const strayLedger = join(strayDir, 'ledger.json');
    writeFixture(strayLive, 'demo', 'turn', { version: '1.0.0', provenance: 'probe', source: 'recorded' });
    writeFixture(strayLive, 'demo', 'legacy-only', { version: '0.9.0', provenance: 'probe', source: 'recorded' });
    writeFixture(strayCand, 'demo', 'turn', {
      version: '2.0.0',
      provenance: 'probe',
      source: 'recorded',
      recordedAt: '2026-11-16T08:00:00.000Z',
    });
    writeLedger({ version: 1, entries: [
      {
        engine: 'demo',
        version: '1.0.0',
        scenarios: ['turn'],
        evidenceSha256: evidenceSha256('demo', ['turn'], strayLive),
        engineVersionSource: 'probe',
        evidenceStatus: 'live',
      },
      {
        engine: 'demo',
        version: '0.9.0',
        scenarios: ['legacy-only'],
        evidenceSha256: evidenceSha256('demo', ['legacy-only'], strayLive),
        engineVersionSource: 'probe',
        evidenceStatus: 'live',
      },
    ] }, strayLedger);

    const strayPromoted = promote({
      candidateRoot: strayCand,
      liveRoot: strayLive,
      archiveRoot: strayArch,
      engine: 'demo',
      verdict: {
        blocking: [],
        engineVersionSource: 'probe',
        evaluation: makeEvalForSelftest(strayCand, 'demo', ['turn']),
      },
      stageExpected: stageStub,
      ledgerPath: strayLedger,
    });
    assert(
      listEvidenceScenarios(strayLive, 'demo').join(',') === 'turn',
      'candidate 之外的旧 live 场景必须从 live 移除',
    );
    assert(
      readFileSync(join(strayLive, 'demo', 'turn', 'snapshot.json'), 'utf8').includes('"2.0.0"'),
      'candidate 必须正常写入 live',
    );
    assert(
      existsSync(join(strayArch, 'demo', '1.0.0', 'turn', 'wire.jsonl')),
      '候选同名的旧 live 场景必须归档到旧版本目录',
    );
    assert(
      existsSync(join(strayArch, 'demo', '0.9.0', 'legacy-only', 'wire.jsonl')),
      'candidate 之外的旧 live 场景必须完整归档到其真实版本目录',
    );
    assert(
      strayPromoted.archived.some((item) => item.scenario === 'legacy-only' && item.version === '0.9.0'),
      'archived 返回值必须包含 candidate 之外的旧场景',
    );
    const strayEntries = readLedger(strayLedger).entries;
    assert(
      strayEntries.filter((item) => item.evidenceStatus === 'live').map((item) => item.version).join(',') === '2.0.0',
      '台账必须只有 candidate 版本是 live，旧版本不得残留 live 条目（台账撕裂）',
    );
    assert(
      strayEntries.find((item) => item.version === '1.0.0')?.evidenceStatus === 'superseded' &&
        strayEntries.find((item) => item.version === '0.9.0')?.evidenceStatus === 'superseded',
      '已归档旧版本的台账条目必须转 superseded',
    );

    // 回归：与本次晋级同版本、但不在候选内的 live 辅助场景是新录的额外证据，
    // 必须留在 live；旧版本 extras 仍归档；候选场景即使同版本也照常归档再写回。
    const extraDir = join(temp, 'extra-scope');
    const extraLive = join(extraDir, 'live');
    const extraCand = join(extraDir, 'cand');
    const extraArch = join(extraDir, 'arch');
    const extraLedger = join(extraDir, 'ledger.json');
    writeFixture(extraLive, 'demo', 'turn', { version: '2.0.0', provenance: 'probe', source: 'recorded' });
    writeFixture(extraLive, 'demo', 'extra', { version: '2.0.0', provenance: 'probe', source: 'recorded' });
    writeFixture(extraLive, 'demo', 'legacy', { version: '1.0.0', provenance: 'probe', source: 'recorded' });
    writeFixture(extraCand, 'demo', 'turn', {
      version: '2.0.0',
      provenance: 'probe',
      source: 'recorded',
      recordedAt: '2026-11-17T08:00:00.000Z',
    });
    writeLedger({ version: 1, entries: [{
      engine: 'demo',
      version: '1.0.0',
      scenarios: ['legacy'],
      evidenceSha256: evidenceSha256('demo', ['legacy'], extraLive),
      engineVersionSource: 'probe',
      evidenceStatus: 'live',
    }] }, extraLedger);

    const extraPromoted = promote({
      candidateRoot: extraCand,
      liveRoot: extraLive,
      archiveRoot: extraArch,
      engine: 'demo',
      verdict: {
        blocking: [],
        engineVersionSource: 'probe',
        evaluation: makeEvalForSelftest(extraCand, 'demo', ['turn']),
      },
      stageExpected: stageStub,
      ledgerPath: extraLedger,
    });
    assert(
      existsSync(join(extraLive, 'demo', 'extra', 'wire.jsonl')),
      '同版本且不在候选内的 live 辅助场景必须保留在 live',
    );
    assert(
      !existsSync(join(extraArch, 'demo', '2.0.0', 'extra')),
      '同版本 live 辅助场景不得被归档',
    );
    assert(
      listEvidenceScenarios(extraLive, 'demo').join(',') === 'extra,turn',
      '晋级后 live 只应保留辅助场景与候选场景',
    );
    assert(
      readFileSync(join(extraLive, 'demo', 'turn', 'snapshot.json'), 'utf8').includes('"2.0.0"') &&
        readFileSync(join(extraLive, 'demo', 'turn', 'expected.json'), 'utf8') === '{"ok":true}\n',
      'candidate 必须写入 live 并采用 staging 重算的 expected.json',
    );
    assert(
      existsSync(join(extraArch, 'demo', '2.0.0', 'turn', 'wire.jsonl')),
      '候选场景即使与本次晋级同版本也必须照常归档旧三件套',
    );
    assert(
      existsSync(join(extraArch, 'demo', '1.0.0', 'legacy', 'wire.jsonl')),
      '旧版本 extra 场景仍必须归档',
    );
    assert(
      !extraPromoted.archived.some((item) => item.scenario === 'extra') &&
        extraPromoted.archived.some((item) => item.scenario === 'legacy' && item.version === '1.0.0') &&
        extraPromoted.archived.some((item) => item.scenario === 'turn' && item.version === '2.0.0'),
      'archived 返回值必须只含 legacy 与同名候选场景，不含同版本辅助场景',
    );
    const extraLiveEntries = readLedger(extraLedger).entries.filter(
      (item) => item.engine === 'demo' && (item.evidenceStatus ?? 'live') === 'live',
    );
    assert(
      extraLiveEntries.length === 1 &&
        extraLiveEntries[0].version === '2.0.0' &&
        extraLiveEntries[0].scenarios.join(',') === 'turn',
      'live 台账只允许包含本次候选场景（辅助场景不写台账）',
    );

    // 回归：**旧版本**辅助探针（不参与认证场景集、但承担 native 能力面证据）必须能
    // 经 preserveScenarios 保留在 live —— 否则一次升级就把能力面证据归档掉，下一次
    // doctor 的 native 缺口棘轮会因「工具自己弄丢证据」而红（agy 1.5.13→1.5.14 实测）。
    // 未声明的旧版本场景仍必须归档（保留通道只给辅助夹具，不给旧版正式场景）。
    const keepDir = join(temp, 'preserve-scope');
    const keepLive = join(keepDir, 'live');
    const keepCand = join(keepDir, 'cand');
    const keepArch = join(keepDir, 'arch');
    const keepLedger = join(keepDir, 'ledger.json');
    writeFixture(keepLive, 'demo', 'turn', { version: '1.0.0', provenance: 'probe', source: 'recorded' });
    writeFixture(keepLive, 'demo', 'probe', { version: '0.9.0', provenance: 'probe', source: 'recorded' });
    writeFixture(keepCand, 'demo', 'turn', {
      version: '2.0.0',
      provenance: 'probe',
      source: 'recorded',
      recordedAt: '2026-11-17T08:00:00.000Z',
    });
    writeLedger({ version: 1, entries: [{
      engine: 'demo',
      version: '1.0.0',
      scenarios: ['turn'],
      evidenceSha256: evidenceSha256('demo', ['turn'], keepLive),
      engineVersionSource: 'probe',
      evidenceStatus: 'live',
    }] }, keepLedger);

    const keepPromoted = promote({
      candidateRoot: keepCand,
      liveRoot: keepLive,
      archiveRoot: keepArch,
      engine: 'demo',
      verdict: {
        blocking: [],
        engineVersionSource: 'probe',
        evaluation: makeEvalForSelftest(keepCand, 'demo', ['turn']),
      },
      stageExpected: stageStub,
      ledgerPath: keepLedger,
      preserveScenarios: ['probe'],
    });
    assert(
      existsSync(join(keepLive, 'demo', 'probe', 'wire.jsonl')) &&
        readFileSync(join(keepLive, 'demo', 'probe', 'snapshot.json'), 'utf8').includes('"0.9.0"'),
      '声明为 preserveScenarios 的旧版本辅助探针必须原样留在 live（版本保持旧值）',
    );
    assert(
      !existsSync(join(keepArch, 'demo', '0.9.0', 'probe')),
      '被保留的旧版本辅助探针不得被归档',
    );
    assert(
      existsSync(join(keepArch, 'demo', '1.0.0', 'turn', 'wire.jsonl')),
      '未声明的旧版本正式场景仍必须归档（保留通道不得变成全景放行）',
    );
    assert(
      keepPromoted.preserved.length === 1 &&
        keepPromoted.preserved[0].scenario === 'probe' &&
        keepPromoted.preserved[0].version === '0.9.0' &&
        !keepPromoted.archived.some((item) => item.scenario === 'probe'),
      'preserved 返回值必须如实记录被保留的辅助探针，且不得混进 archived',
    );

    // 正式/全量拆分：候选里的辅助探针**写进 live**，但**不进台账正式集**与 sha。
    // 这是 T2 引擎（pi/opencode）一次默认全量晋级就能守住「辅助探针不冒充认证场景」的关键；
    // 反例（ledgerScenarios 越界）必须当场拒绝，不能让台账声明没写进 live 的场景。
    const splitDir = join(temp, 'formal-split');
    const splitLive = join(splitDir, 'live');
    const splitCand = join(splitDir, 'cand');
    const splitLedger = join(splitDir, 'ledger.json');
    writeFixture(splitCand, 'demo', 'turn', {
      version: '3.0.0',
      provenance: 'probe',
      source: 'recorded',
      recordedAt: '2026-11-18T08:00:00.000Z',
    });
    writeFixture(splitCand, 'demo', 'probe', {
      version: '3.0.0',
      provenance: 'probe',
      source: 'recorded',
      recordedAt: '2026-11-18T08:00:01.000Z',
    });
    // `readLedger` 对「文件缺失」是 fail-closed（不当成空台账），先落一份空台账。
    writeLedger({ version: 1, entries: [] }, splitLedger);
    const splitResult = promote({
      candidateRoot: splitCand,
      liveRoot: splitLive,
      archiveRoot: join(splitDir, 'arch'),
      engine: 'demo',
      verdict: {
        blocking: [],
        engineVersionSource: 'probe',
        evaluation: makeEvalForSelftest(splitCand, 'demo', ['turn', 'probe']),
      },
      stageExpected: stageStub,
      ledgerPath: splitLedger,
      ledgerScenarios: ['turn'],
    });
    assert(
      existsSync(join(splitLive, 'demo', 'probe', 'wire.jsonl')),
      '辅助探针必须仍写入 live（能力面证据不能因台账拆分而丢失）',
    );
    assert(
      splitResult.entry.scenarios.join(',') === 'turn',
      '台账只允许声明正式场景（辅助探针不得混入 entry.scenarios）',
    );
    assert(
      splitResult.entry.evidenceSha256 === evidenceSha256('demo', ['turn'], splitLive),
      'sha 必须与台账声明的正式集合同口径（认证测试按 entry.scenarios 重算）',
    );
    const splitWrite = readLedger(splitLedger).entries.find((entry) => entry.engine === 'demo');
    assert(splitWrite?.scenarios.join(',') === 'turn', '落盘台账条目同样只含正式场景');
    assert(
      splitResult.writtenScenarios.join(',') === 'probe,turn' && splitResult.ledgerScenarios.join(',') === 'turn',
      '返回值必须能区分「写入 live 的全集」与「台账声明的正式集」',
    );
    let splitRejected = false;
    try {
      promote({
        candidateRoot: splitCand,
        liveRoot: join(splitDir, 'live2'),
        archiveRoot: join(splitDir, 'arch2'),
        engine: 'demo',
        verdict: {
          blocking: [],
          engineVersionSource: 'probe',
          evaluation: makeEvalForSelftest(splitCand, 'demo', ['turn', 'probe']),
        },
        stageExpected: stageStub,
        ledgerPath: join(splitDir, 'ledger2.json'),
        ledgerScenarios: ['turn', 'not-in-candidate'],
      });
    } catch (err) {
      splitRejected = /候选之外/.test(err instanceof Error ? err.message : String(err));
    }
    assert(splitRejected, 'ledgerScenarios 含候选之外的场景必须被拒绝（台账不得声明未写入 live 的场景）');

    // 幂等：同一批再 append 不新增条目。
    const ledgerBefore = readLedger(ledgerPath);
    appendLedger(ledgerBefore.entries.find((entry) => entry.evidenceStatus === 'live'), ledgerPath);
    assert(readLedger(ledgerPath).entries.length === 2, '相同条目重复 append 必须幂等');

    // 负例 0：无 evaluation 必须被唯一写口拒绝（禁止 fail-open）。
    let rejected = false;
    try {
      promote({
        candidateRoot,
        liveRoot,
        archiveRoot,
        engine: 'demo',
        verdict: { blocking: [], engineVersionSource: 'probe' },
        stageExpected: stageStub,
        ledgerPath,
      });
    } catch {
      rejected = true;
    }
    assert(rejected, '缺少 verdict.evaluation 时必须拒绝晋级');

    // 负例 0b：evaluation=REVIEW 无审阅理由拒绝，候选缺失 recordedAt 拒绝。
    rejected = false;
    try {
      promote({
        candidateRoot,
        liveRoot,
        archiveRoot,
        engine: 'demo',
        verdict: {
          blocking: [],
          engineVersionSource: 'probe',
          evaluation: { ...makeEvalForSelftest(candidateRoot, 'demo', ['turn']), verdict: 'REVIEW' },
        },
        stageExpected: stageStub,
        ledgerPath,
      });
    } catch {
      rejected = true;
    }
    assert(rejected, 'REVIEW 缺少审阅理由必须拒绝晋级');

    const noRecordedAtRoot = join(temp, 'no-recorded-at');
    writeFixture(noRecordedAtRoot, 'demo', 'turn', {
      version: '2.0.0',
      provenance: 'probe',
      source: 'recorded',
      recordedAt: null,
    });
    rejected = false;
    try {
      promote({
        candidateRoot: noRecordedAtRoot,
        liveRoot,
        archiveRoot,
        engine: 'demo',
        verdict: {
          blocking: [],
          engineVersionSource: 'probe',
          evaluation: makeEvalForSelftest(noRecordedAtRoot, 'demo', ['turn']),
        },
        stageExpected: stageStub,
        ledgerPath,
      });
    } catch {
      rejected = true;
    }
    assert(rejected, '缺失真实 recordedAt 的候选必须被拒绝');

    // 负例 1：flag 来源拒绝。
    const flagRoot = join(temp, 'flag');
    writeFixture(flagRoot, 'demo', 'turn', { version: '2.0.0', provenance: 'flag', source: 'recorded' });
    rejected = false;
    try {
      promote({
        candidateRoot: flagRoot,
        liveRoot,
        archiveRoot,
        engine: 'demo',
        verdict: { blocking: [], evaluation: makeEvalForSelftest(flagRoot, 'demo', ['turn']) },
        stageExpected: stageStub,
        ledgerPath,
      });
    } catch {
      rejected = true;
    }
    assert(rejected, 'flag 来源的候选必须被拒绝');

    // 负例 2：blocking 非空拒绝。
    rejected = false;
    try {
      promote({
        candidateRoot,
        liveRoot,
        archiveRoot,
        engine: 'demo',
        verdict: { blocking: ['x'], evaluation: makeEvalForSelftest(candidateRoot, 'demo', ['turn']) },
        stageExpected: stageStub,
        ledgerPath,
      });
    } catch {
      rejected = true;
    }
    assert(rejected, 'blocking 非空的 verdict 必须被拒绝');

    // 负例 3：sha 不匹配拒绝。
    rejected = false;
    try {
      promote({
        candidateRoot,
        liveRoot,
        archiveRoot,
        engine: 'demo',
        verdict: {
          blocking: [],
          evidenceSha256: '0'.repeat(64),
          evaluation: makeEvalForSelftest(candidateRoot, 'demo', ['turn']),
        },
        stageExpected: stageStub,
        ledgerPath,
      });
    } catch {
      rejected = true;
    }
    assert(rejected, 'verdict sha 与现场不一致必须被拒绝');

    // 负例 4：改 expected 一个字节 → sha 变化（只哈希 wire 会漏）。
    const before = evidenceSha256('demo', ['turn'], candidateRoot);
    writeFileSync(join(candidateRoot, 'demo', 'turn', 'expected.json'), '{"ok":false}\n');
    assert(evidenceSha256('demo', ['turn'], candidateRoot) !== before, 'expected 被改后 sha 必须变化');

    // computeCodeRevision 必须覆盖 scripts/engine-recorders/*（修改子模块指纹必须变化）。
    const fakeRepo = join(temp, 'fake-repo');
    mkdirSync(join(fakeRepo, 'src', 'main', 'engine', 'kimi'), { recursive: true });
    mkdirSync(join(fakeRepo, 'scripts', 'engine-recorders'), { recursive: true });
    writeFileSync(join(fakeRepo, 'src', 'main', 'engine', 'kimi', 'index.ts'), 'export {};\n');
    writeFileSync(join(fakeRepo, 'scripts', 'engine-wire-recorder.mjs'), '// entry\n');
    writeFileSync(join(fakeRepo, 'scripts', 'engine-recorders', 'engines.mjs'), '// v1\n');
    const rev1 = computeCodeRevision('kimi', fakeRepo);
    writeFileSync(join(fakeRepo, 'scripts', 'engine-recorders', 'engines.mjs'), '// v2\n');
    const rev2 = computeCodeRevision('kimi', fakeRepo);
    assert(rev1.filesSha256 !== rev2.filesSha256, 'scripts/engine-recorders/* 变更必须刷新 computeCodeRevision');

    // 由夹具派生台账：保留真实 recordedAt（仅旧夹具无此字段时才 null），legacy 如实标 legacy-unknown。
    const fixtureRoot = join(temp, 'fixtures');
    writeFixture(fixtureRoot, 'demo', 'a', {
      version: '1.0.0',
      provenance: undefined,
      source: 'recorded',
      recordedAt: '2026-11-10T10:00:00.000Z',
    });
    writeFixture(fixtureRoot, 'demo', 'b', {
      version: '1.0.0',
      provenance: undefined,
      source: 'recorded',
      recordedAt: '2026-11-11T12:00:00.000Z',
    });
    writeFixture(fixtureRoot, 'other', 'c', {
      version: '9.9.9',
      provenance: 'probe',
      source: 'recorded',
      recordedAt: null,
    });
    const generated = generateLedgerFromFixtures(fixtureRoot);
    const demo = generated.entries.find((entry) => entry.engine === 'demo');
    assert(demo && demo.version === '1.0.0', '派生台账必须按版本分组');
    assert(demo.scenarios.join(',') === 'a,b', 'scenarios[] 必须覆盖该版本的全部场景');
    assert(demo.engineVersionSource === 'legacy-unknown', '缺来源字段的旧夹具必须标 legacy-unknown');
    assert(demo.recordedAt === '2026-11-11T12:00:00.000Z', '派生台账不得把已有 recordedAt 硬置 null');
    assert(generated.entries.find((e) => e.engine === 'other')?.recordedAt === null, '旧夹具无 recordedAt 时如实保留 null');

    // 事务化 promote：同步更新 engineCertification.ts，并在中途失败时完整回滚 live/archive/ledger/cert。
    const txTemp = join(temp, 'tx');
    const txLive = join(txTemp, 'live');
    const txCand = join(txTemp, 'cand');
    const txArch = join(txTemp, 'arch');
    const txLedger = join(txTemp, 'ledger.json');
    const txCert = join(txTemp, 'engineCertification.ts');
    writeFixture(txLive, 'demo', 'turn', { version: '1.0.0', provenance: 'probe', source: 'recorded' });
    writeFixture(txCand, 'demo', 'turn', {
      version: '2.0.0',
      provenance: 'probe',
      source: 'recorded',
      recordedAt: '2026-11-13T08:00:00.000Z',
    });
    const txLiveSha = evidenceSha256('demo', ['turn'], txLive);
    writeLedger({ version: 1, entries: [{ engine: 'demo', version: '1.0.0', scenarios: ['turn'], evidenceSha256: txLiveSha, engineVersionSource: 'probe', evidenceStatus: 'live' }] }, txLedger);
    const initCert = "export const ENGINE_CERTIFIED_VERSIONS: Partial<Record<string, readonly string[]>> = {\n  demo: ['1.0.0'],\n};\n";
    writeFileSync(txCert, initCert, 'utf8');

    let rolledBack = false;
    try {
      promote({
        candidateRoot: txCand,
        liveRoot: txLive,
        archiveRoot: txArch,
        engine: 'demo',
        verdict: {
          blocking: [],
          engineVersionSource: 'probe',
          evaluation: makeEvalForSelftest(txCand, 'demo', ['turn']),
        },
        stageExpected: stageStub,
        ledgerPath: txLedger,
        certificationPath: txCert,
        testFailAfterStep: 'cert',
      });
    } catch {
      rolledBack = true;
    }
    assert(rolledBack, '注入事务失败必须抛错');
    assert(readFileSync(join(txLive, 'demo', 'turn', 'snapshot.json'), 'utf8').includes('"1.0.0"'), '失败回滚后 live 必须恢复原版本');
    assert(listArchivedEvidence(txArch).length === 0, '失败回滚后不得残留本次归档');
    assert(readLedger(txLedger).entries.length === 1 && readLedger(txLedger).entries[0].version === '1.0.0', '失败回滚后台账必须恢复原样');
    assert(readFileSync(txCert, 'utf8') === initCert, '失败回滚后 engineCertification.ts 必须恢复原样');

    const txOk = promote({
      candidateRoot: txCand,
      liveRoot: txLive,
      archiveRoot: txArch,
      engine: 'demo',
      verdict: {
        blocking: [],
        engineVersionSource: 'probe',
        evaluation: makeEvalForSelftest(txCand, 'demo', ['turn']),
      },
      stageExpected: stageStub,
      ledgerPath: txLedger,
      certificationPath: txCert,
    });
    assert(txOk.certificationUpdated === true, '正常晋级必须同步更新 engineCertification.ts');
    assert(readFileSync(txCert, 'utf8').includes("demo: ['2.0.0']"), 'engineCertification.ts 必须更新为 2.0.0');
    assert(txOk.entry.recordedAt === '2026-11-13T08:00:00.000Z', '晋级条目必须写入真实 recordedAt');
    assert(txOk.entry.revision && 'filesSha256' in txOk.entry.revision, '晋级条目必须写入代码 revision');
    assert(txOk.rollbackCompatible === 'unknown', '未注册 replay 的 demo 引擎回滚兼容度不得伪造 true');
    assert(txOk.wireCompatible === 'unknown', '未注册 replay 的 demo 引擎 wire 兼容度不得伪造 true');

    // 观察期 probation -> 事故阻断转正 -> 零事故转正
    const probDir = join(temp, 'prob-tx');
    const probLive = join(probDir, 'live');
    const probCand = join(probDir, 'cand');
    const probArch = join(probDir, 'arch');
    const probLedger = join(probDir, 'ledger.json');
    const probCert = join(probDir, 'engineCertification.ts');
    writeFixture(probCand, 'demo', 'turn', {
      version: '3.0.0',
      provenance: 'probe',
      source: 'recorded',
      recordedAt: '2026-11-15T08:00:00.000Z',
    });
    writeLedger({ version: 1, entries: [] }, probLedger);
    writeFileSync(
      probCert,
      "export const ENGINE_CERTIFIED_VERSIONS: Partial<Record<string, readonly string[]>> = {\n  demo: [],\n};\nexport const ENGINE_PROBATION_VERSIONS: Partial<Record<string, readonly string[]>> = {};\n",
    );
    const probRes = promote({
      candidateRoot: probCand,
      liveRoot: probLive,
      archiveRoot: probArch,
      engine: 'demo',
      probation: true,
      verdict: {
        blocking: [],
        engineVersionSource: 'probe',
        evaluation: makeEvalForSelftest(probCand, 'demo', ['turn']),
      },
      stageExpected: stageStub,
      ledgerPath: probLedger,
      certificationPath: probCert,
    });
    assert(probRes.certificationState === 'probation', 'probation 晋级必须标为 probation');
    assert(readFileSync(probCert, 'utf8').includes("demo: ['3.0.0']"), 'probation 版本必须写入 ENGINE_PROBATION_VERSIONS');

    const fakeIncDir = join(probLive, 'demo', '_incidents', 'inc-1');
    mkdirSync(fakeIncDir, { recursive: true });
    writeFileSync(join(fakeIncDir, 'incident.json'), JSON.stringify({ engine: 'demo', engineVersion: '3.0.0' }));
    let gradBlocked = false;
    try {
      graduateProbation({ engine: 'demo', version: '3.0.0', ledgerPath: probLedger, certificationPath: probCert, snapshotsRoot: probLive });
    } catch (e) {
      gradBlocked = /观察期内存在事故记录/.test(String(e));
    }
    assert(gradBlocked, '观察期存在事故记录时必须拒绝转正');

    rmSync(fakeIncDir, { recursive: true, force: true });
    const gradOk = graduateProbation({ engine: 'demo', version: '3.0.0', ledgerPath: probLedger, certificationPath: probCert, snapshotsRoot: probLive });
    assert(gradOk.certificationState === 'certified', '零事故后转正必须成功');
    const finalCertText = readFileSync(probCert, 'utf8');
    assert(/ENGINE_CERTIFIED_VERSIONS[\s\S]*demo:\s*\['3\.0\.0'\]/.test(finalCertText), '转正后必须进入 ENGINE_CERTIFIED_VERSIONS');
    assert(!/ENGINE_PROBATION_VERSIONS[\s\S]*3\.0\.0/.test(finalCertText), '转正后必须移出 ENGINE_PROBATION_VERSIONS');

    // 归档回滚兼容验证 + staging 走 evalSpawnSync 写 expected.json（不绕过 staging 重算）。
    const rbRoot = join(temp, 'rollback-tx');
    const rbLive = join(rbRoot, 'live');
    const rbCand = join(rbRoot, 'cand');
    const rbArch = join(rbRoot, 'arch');
    const rbLedger = join(rbRoot, 'ledger.json');
    const rbTestFile = join(rbRoot, 'kimi.replay.test.ts');
    const rbVitest = join(rbRoot, 'vitest.mjs');
    mkdirSync(rbRoot, { recursive: true });
    writeFileSync(rbTestFile, '// stub test\n');
    writeFileSync(rbVitest, '// stub vitest\n');
    writeLedger({ version: 1, entries: [] }, rbLedger);
    writeFixture(rbLive, 'kimi', 'turn', { version: '2.7.2', provenance: 'probe', source: 'recorded' });
    writeFixture(rbCand, 'kimi', 'turn', { version: '2.8.0', provenance: 'probe', source: 'recorded' });

    const seenEvalEnvs = [];
    const seenStageEnvs = [];
    const rbSpawn = (_cmd, argv, opts) => {
      const env = opts?.env;
      if (env?.CS_SNAPSHOT === 'refresh' && env?.CS_SNAPSHOT_STAGE === '1' && env?.CS_SNAPSHOT_STAGE_ROOT) {
        seenStageEnvs.push(env);
        writeFileSync(join(env.CS_SNAPSHOT_STAGE_ROOT, 'kimi', 'turn', 'expected.json'), '{"staged":true}\n');
      } else {
        seenEvalEnvs.push(env);
      }
      const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
      if (outArg) writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
      return { status: 0, stdout: '', stderr: '' };
    };
    const okPromote = promote({
      candidateRoot: rbCand,
      liveRoot: rbLive,
      archiveRoot: rbArch,
      engine: 'kimi',
      verdict: {
        blocking: [],
        engineVersionSource: 'probe',
        evaluation: makeEvalForSelftest(rbCand, 'kimi', ['turn']),
      },
      ledgerPath: rbLedger,
      testFiles: { kimi: rbTestFile },
      vitestEntry: rbVitest,
      evalSpawnSync: rbSpawn,
    });
    assert(seenStageEnvs.length === 1, 'promote 必须先走隔离 staging 重算 expected.json');
    assert(okPromote.rollbackCompatible === true, '归档回放全部通过时 rollbackCompatible 必须为 true');
    assert(okPromote.wireCompatible === true, '归档回放全部通过时 wireCompatible 必须为 true');
    assert(okPromote.entry.rollbackCompatible === true, '台账条目必须落盘 rollbackCompatible=true');
    assert(okPromote.entry.wireCompatible === true, '台账条目必须落盘 wireCompatible=true');
    assert(okPromote.rollbackCheck?.status === 'compatible', 'status 必须为 compatible');
    assert(seenEvalEnvs.length === 1 && seenEvalEnvs[0]?.CS_SNAPSHOT === 'eval', '归档验证必须传 CS_SNAPSHOT=eval');
    assert(typeof seenEvalEnvs[0]?.CS_SNAPSHOT_ROOT === 'string' && seenEvalEnvs[0].CS_SNAPSHOT_ROOT.length > 0, '归档验证必须传 CS_SNAPSHOT_ROOT');
    assert(seenEvalEnvs[0]?.CS_REPLAY_PROBE_FLOOR === undefined, '版本满足下限时不传 CS_REPLAY_PROBE_FLOOR');

    // 组合 2：归档版本满足下限但 wire 回放失败 → rollbackCompatible=true, wireCompatible=false, status='wire-incompatible'
    writeFixture(rbCand, 'kimi', 'turn', { version: '2.9.0', provenance: 'probe', source: 'recorded' });
    const wireFailPromote = promote({
      candidateRoot: rbCand,
      liveRoot: rbLive,
      archiveRoot: rbArch,
      engine: 'kimi',
      verdict: {
        blocking: [],
        engineVersionSource: 'probe',
        rollbackCompatible: false,
        wireCompatible: true,
        evaluation: makeEvalForSelftest(rbCand, 'kimi', ['turn']),
      },
      stageExpected: stageStub,
      ledgerPath: rbLedger,
      verifyArchive: ({ version }) =>
        version === '2.7.2'
          ? { ok: false, failedScenarios: [{ scenario: 'turn', error: 'legacy wire broken' }] }
          : { ok: true },
    });
    assert(wireFailPromote.rollbackCompatible === true, '版本达标但 wire 失败时 rollbackCompatible 仍为 true');
    assert(wireFailPromote.wireCompatible === false, 'wire 失败时 wireCompatible 必须为 false');
    assert(wireFailPromote.entry.wireCompatible === false, '台账条目 wireCompatible 必须不可被 verdict 覆盖');
    assert(wireFailPromote.rollbackCheck?.status === 'wire-incompatible', 'rollbackCheck.status 必须为 wire-incompatible');

    // 组合 3 & 4：归档 1.5.2 < pi 1.6.0，wire 成功 → (false, true) unsupported-version；wire 失败 → (false, false) incompatible
    const piLive = join(rbRoot, 'pi-live');
    const piCand = join(rbRoot, 'pi-cand');
    const piArch = join(rbRoot, 'pi-arch');
    const piLedger = join(rbRoot, 'pi-ledger.json');
    const piTestFile = join(rbRoot, 'pi.replay.test.ts');
    writeFileSync(piTestFile, '// stub pi test\n');
    writeLedger({ version: 1, entries: [] }, piLedger);
    writeFixture(piLive, 'pi', 'turn', { version: '1.5.2', provenance: 'probe', source: 'recorded' });
    writeFixture(piCand, 'pi', 'turn', { version: '1.6.0', provenance: 'probe', source: 'recorded' });
    const piEvalEnvs = [];
    const piUnsupportedPromote = promote({
      candidateRoot: piCand,
      liveRoot: piLive,
      archiveRoot: piArch,
      engine: 'pi',
      verdict: {
        blocking: [],
        engineVersionSource: 'probe',
        evaluation: makeEvalForSelftest(piCand, 'pi', ['turn']),
      },
      stageExpected: stageStub,
      ledgerPath: piLedger,
      testFiles: { pi: piTestFile },
      vitestEntry: rbVitest,
      evalSpawnSync: (_cmd, argv, opts) => {
        piEvalEnvs.push(opts?.env);
        const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
        if (outArg) writeFileSync(outArg, JSON.stringify({ numPassedTests: 1, numFailedTests: 0 }));
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert(piUnsupportedPromote.rollbackCompatible === false, 'pi 1.5.2 < 1.6.0 时 rollbackCompatible 必须为 false');
    assert(piUnsupportedPromote.wireCompatible === true, 'pi 1.5.2 回放通过时 wireCompatible 必须为 true');
    assert(piUnsupportedPromote.rollbackCheck?.status === 'unsupported-version', 'status 必须为 unsupported-version');
    assert(piEvalEnvs[0]?.CS_REPLAY_PROBE_FLOOR === '1', '低于下限的归档回放必须显式注入 CS_REPLAY_PROBE_FLOOR=1');

    const piBothBad = verifyArchiveRollbackCompatibility({
      archiveRoot: piArch,
      engine: 'pi',
      testFiles: { pi: piTestFile },
      vitestEntry: rbVitest,
      evalSpawnSync: (_cmd, argv) => {
        const outArg = argv.find((a) => a.startsWith('--outputFile='))?.slice('--outputFile='.length);
        if (outArg) writeFileSync(outArg, JSON.stringify({ numPassedTests: 0, numFailedTests: 1 }));
        return { status: 1, stdout: '', stderr: 'pi wire fail' };
      },
    });
    assert(piBothBad.rollbackCompatible === false && piBothBad.wireCompatible === false, '低于下限且回放失败必须双 false');
    assert(piBothBad.status === 'incompatible', '双 false 状态必须为 incompatible');

    let badWireRejected = false;
    try {
      appendLedger(
        {
          engine: 'demo',
          version: '1.0.0',
          scenarios: ['turn'],
          evidenceSha256: 'a'.repeat(64),
          wireCompatible: 'maybe',
        },
        piLedger,
      );
    } catch (err) {
      badWireRejected = /wireCompatible/.test(err instanceof Error ? err.message : String(err));
    }
    assert(badWireRejected, 'assertEntryShape 必须拒绝非法 wireCompatible');

    // expectedDiff 门禁：rejectSemanticExpectedChange=true 时 SEMANTIC_CHANGED / NO_BASELINE 均阻断且不改 live；VALUE_ONLY 放行。
    const edCand = join(temp, 'ed-cand');
    const edLive = join(temp, 'ed-live');
    const edArch = join(temp, 'ed-arch');
    const edLedger = join(temp, 'ed-ledger.json');
    const emptyEdLedger = join(temp, 'ed-ledger-unused.json');
    writeFixture(edLive, 'kimi', 'turn', { version: '1.0.0', provenance: 'probe', source: 'recorded' });
    writeLedger({ version: 1, entries: [] }, edLedger);
    writeFileSync(
      join(edLive, 'kimi', 'turn', 'expected.json'),
      `${JSON.stringify({ eventTypes: ['turn.started', 'text.delta'], usage: { inputTokens: 10 }, messages: [{ kind: 'assistant', stopReason: 'end_turn', text: '<text:length=4>' }] })}\n`,
    );
    writeFixture(edCand, 'kimi', 'turn', { version: '1.0.1', provenance: 'probe', source: 'recorded' });
    let semanticBlocked = false;
    try {
      promote({
        candidateRoot: edCand,
        liveRoot: edLive,
        archiveRoot: edArch,
        engine: 'kimi',
        verdict: {
          blocking: [],
          engineVersionSource: 'probe',
          rejectSemanticExpectedChange: true,
          requireExpectedBaseline: true,
          evaluation: makeEvalForSelftest(edCand, 'kimi', ['turn']),
        },
        stageExpected: ({ stagedRoot: sRoot }) => {
          writeFileSync(
            join(sRoot, 'kimi', 'turn', 'expected.json'),
            `${JSON.stringify({ eventTypes: ['turn.started', 'tool.call'], usage: { inputTokens: 10 }, messages: [{ kind: 'assistant', stopReason: 'end_turn', text: '<text:length=4>' }] })}\n`,
          );
        },
        ledgerPath: emptyEdLedger,
        verifyRollback: 'skip',
      });
    } catch (err) {
      semanticBlocked = /SEMANTIC_CHANGED/.test(err instanceof Error ? err.message : String(err));
    }
    assert(semanticBlocked, 'rejectSemanticExpectedChange=true 时 SEMANTIC_CHANGED 必须阻断 promote');
    assert(!existsSync(emptyEdLedger), 'expectedDiff 阻断后绝不能写台账');
    assert(!existsSync(join(edArch, 'kimi', '1.0.0', 'turn')), 'expectedDiff 阻断后绝不能归档 live');

    const valueOkPromote = promote({
      candidateRoot: edCand,
      liveRoot: edLive,
      archiveRoot: edArch,
      engine: 'kimi',
      verdict: {
        blocking: [],
        engineVersionSource: 'probe',
        rejectSemanticExpectedChange: true,
        requireExpectedBaseline: true,
        evaluation: makeEvalForSelftest(edCand, 'kimi', ['turn']),
      },
      stageExpected: ({ stagedRoot: sRoot }) => {
        writeFileSync(
          join(sRoot, 'kimi', 'turn', 'expected.json'),
          `${JSON.stringify({ eventTypes: ['turn.started', 'text.delta'], usage: { inputTokens: 25 }, messages: [{ kind: 'assistant', stopReason: 'end_turn', text: '<text:length=12>' }] })}\n`,
        );
      },
      ledgerPath: edLedger,
      verifyRollback: 'skip',
    });
    assert(valueOkPromote.expectedDiff?.overallVerdict === 'VALUE_ONLY', 'VALUE_ONLY 应在严控模式下放行并写入 expectedDiff');

    // P0-1: promote() 对 staging 重算后的 capability-evidence 硬拦截（NATIVE_MAPPING_REGRESSION）
    const capLive = join(temp, 'cap-live');
    const capCand = join(temp, 'cap-cand');
    const capArch = join(temp, 'cap-arch');
    const capLedger = join(temp, 'cap-ledger.json');
    const claudeWire = [
      { channel: 'proc', direction: 'in', payload: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-p', name: 'Agent' }] } } },
      { channel: 'proc', direction: 'in', payload: { type: 'user', tool_use_result: { agentId: 'a-p', totalTokens: 100, totalDurationMs: 500, totalToolUseCount: 1 }, message: { content: [{ type: 'tool_result', tool_use_id: 'tu-p' }] } } },
    ];
    mkdirSync(join(capLive, 'claude', 'subagent'), { recursive: true });
    writeFileSync(join(capLive, 'claude', 'subagent', 'wire.jsonl'), `${claudeWire.map((x) => JSON.stringify(x)).join('\n')}\n`);
    writeFileSync(
      join(capLive, 'claude', 'subagent', 'snapshot.json'),
      JSON.stringify({ engineVersion: '1.0.0', engineVersionSource: 'probe', source: 'recorded', recordedAt: '2026-11-28T00:00:00Z' }),
    );
    writeFileSync(
      join(capLive, 'claude', 'subagent', 'expected.json'),
      JSON.stringify({ events: [{ type: 'tool.upsert', toolKind: 'task', content: { subagent: { stats: { totalTokens: 100, totalDurationMs: 500, totalToolUseCount: 1 } } } }] }),
    );
    mkdirSync(join(capCand, 'claude', 'subagent'), { recursive: true });
    writeFileSync(join(capCand, 'claude', 'subagent', 'wire.jsonl'), `${claudeWire.map((x) => JSON.stringify(x)).join('\n')}\n`);
    writeFileSync(
      join(capCand, 'claude', 'subagent', 'snapshot.json'),
      JSON.stringify({ engineVersion: '1.0.1', engineVersionSource: 'probe', source: 'recorded', recordedAt: '2026-11-28T01:00:00Z' }),
    );
    let promoteCapBlocked = false;
    let promoteCapMsg = '';
    try {
      promote({
        candidateRoot: capCand,
        liveRoot: capLive,
        archiveRoot: capArch,
        engine: 'claude',
        verdict: {
          blocking: [],
          engineVersionSource: 'probe',
          evaluation: makeEvalForSelftest(capCand, 'claude', ['subagent']),
        },
        stageExpected: ({ stagedRoot: sRoot }) => {
          writeFileSync(
            join(sRoot, 'claude', 'subagent', 'expected.json'),
            JSON.stringify({ events: [{ type: 'tool.upsert', toolKind: 'task', content: { subagent: {} } }] }),
          );
        },
        ledgerPath: capLedger,
        minSupported: {},
        verifyRollback: 'skip',
      });
    } catch (err) {
      promoteCapMsg = err instanceof Error ? err.message : String(err);
      promoteCapBlocked = /NATIVE_MAPPING_REGRESSION/.test(promoteCapMsg);
    }
    assert(promoteCapBlocked, `promote() 在 staging 丢 stats 映射时必须阻断 NATIVE_MAPPING_REGRESSION（实际：${promoteCapMsg}）`);
    assert(!existsSync(capLedger), 'capability-evidence 阻断 promote 后绝不能写台账');

    // sideChannelError：直接调用 promote() 遇损坏旁路必抛 SIDE_CHANNEL_ERROR 中止且不改台账/不归档 live
    const scErrLive = join(temp, 'sc-err-live');
    const scErrCand = join(temp, 'sc-err-cand');
    const scErrArch = join(temp, 'sc-err-arch');
    const scErrLedger = join(temp, 'sc-err-ledger.json');
    mkdirSync(join(scErrLive, 'claude', 'subagent'), { recursive: true });
    writeFileSync(join(scErrLive, 'claude', 'subagent', 'wire.jsonl'), `${claudeWire.map((x) => JSON.stringify(x)).join('\n')}\n`);
    writeFileSync(
      join(scErrLive, 'claude', 'subagent', 'snapshot.json'),
      JSON.stringify({ engineVersion: '1.0.0', engineVersionSource: 'probe', source: 'recorded', recordedAt: '2026-11-28T00:00:00Z' }),
    );
    writeFileSync(
      join(scErrLive, 'claude', 'subagent', 'expected.json'),
      JSON.stringify({ events: [{ type: 'tool.upsert', toolKind: 'task', content: { subagent: { stats: { totalTokens: 100, totalDurationMs: 500, totalToolUseCount: 1 } } } }] }),
    );
    mkdirSync(join(scErrCand, 'claude', 'subagent'), { recursive: true });
    writeFileSync(join(scErrCand, 'claude', 'subagent', 'wire.jsonl'), `${claudeWire.map((x) => JSON.stringify(x)).join('\n')}\n`);
    writeFileSync(
      join(scErrCand, 'claude', 'subagent', 'snapshot.json'),
      JSON.stringify({
        engineVersion: '1.0.2',
        engineVersionSource: 'probe',
        source: 'recorded',
        recordedAt: '2026-11-28T02:00:00Z',
        sideChannelError: {
          binding: 'antigravity.subagent.brain',
          code: 'SIDE_CHANNEL_PARTIAL_CORRUPT',
          malformedLines: 1,
          readErrors: 0,
          parsedRecords: 1,
        },
      }),
    );
    let sideErrBlocked = false;
    let sideErrMsg = '';
    try {
      promote({
        candidateRoot: scErrCand,
        liveRoot: scErrLive,
        archiveRoot: scErrArch,
        engine: 'claude',
        verdict: {
          blocking: [],
          engineVersionSource: 'probe',
          evaluation: makeEvalForSelftest(scErrCand, 'claude', ['subagent']),
        },
        stageExpected: ({ stagedRoot: sRoot }) => {
          writeFileSync(
            join(sRoot, 'claude', 'subagent', 'expected.json'),
            JSON.stringify({ events: [{ type: 'tool.upsert', toolKind: 'task', content: { subagent: { stats: { totalTokens: 100, totalDurationMs: 500, totalToolUseCount: 1 } } } }] }),
          );
        },
        ledgerPath: scErrLedger,
        minSupported: {},
        verifyRollback: 'skip',
      });
    } catch (err) {
      sideErrMsg = err instanceof Error ? err.message : String(err);
      sideErrBlocked = /SIDE_CHANNEL_ERROR/.test(sideErrMsg);
    }
    assert(sideErrBlocked, `promote() 遇到 sideChannelError 必须抛 SIDE_CHANNEL_ERROR 中止（实际：${sideErrMsg}）`);
    assert(!existsSync(scErrLedger), 'sideChannelError 阻断 promote 后绝不能写台账');
    assert(!existsSync(join(scErrArch, 'claude', '1.0.0')), 'sideChannelError 阻断 promote 后绝不能归档 live');
    assert(
      JSON.parse(readFileSync(join(scErrLive, 'claude', 'subagent', 'snapshot.json'), 'utf8')).engineVersion === '1.0.0',
      'sideChannelError 阻断 promote 后绝不能覆写 live',
    );

    // P2-7: appendLedger 对同 sha/revision 但不同 capabilityAudit 不得幂等跳过
    const auditLedgerPath = join(temp, 'audit-ledger.json');
    writeLedger({ version: 1, entries: [] }, auditLedgerPath);
    const baseEntry = {
      engine: 'kimi',
      version: '1.0.0',
      scenarios: ['basic-turn'],
      sha: 'a'.repeat(64),
      engineVersionSource: 'probe',
      capabilityAudit: { triggerLevel: 'required', reason: 'initial reason' },
    };
    appendLedger(baseEntry, auditLedgerPath);
    appendLedger({ ...baseEntry, capabilityAudit: { triggerLevel: 'required', reason: 'updated reason' } }, auditLedgerPath);
    const updatedAuditLedger = JSON.parse(readFileSync(auditLedgerPath, 'utf8'));
    const liveAuditEntry = updatedAuditLedger.entries.find((e) => e.evidenceStatus === 'live');
    assert(liveAuditEntry?.capabilityAudit?.reason === 'updated reason', 'appendLedger 必须识别 capabilityAudit 变更并更新 live 条目');

    // T1 常规升级与 subagent-stats 保留/丢失闸门（传入收紧 capBaselinePath）
    const t1Base = join(temp, 't1-cap-baseline.json');
    writeFileSync(t1Base, JSON.stringify({ version: 1, unproven: [] }));
    const kimiSubWire = [
      { channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'a-sub' } },
      { channel: 'ws', direction: 'in', payload: { type: 'turn.ended', agent_id: 'a-sub', turn: { turn_id: 't-sub', usage: { input_other: 90, output: 10 } } } },
    ];
    const kimiStatsWire = [
      { channel: 'ws', direction: 'in', payload: { type: 'task', kind: 'subagent', child_agent_id: 'a-stats' } },
      { channel: 'ws', direction: 'in', payload: { type: 'item.started', agent_id: 'a-stats', item: { type: 'tool_call', name: 'ReadFile' } } },
      { channel: 'ws', direction: 'in', payload: { type: 'turn.ended', agent_id: 'a-stats', turn: { turn_id: 't-stats', usage: { input_other: 80, output: 20 } } } },
    ];
    const setupT1Live = (root) => {
      mkdirSync(join(root, 'kimi', 'subagent'), { recursive: true });
      writeFileSync(join(root, 'kimi', 'subagent', 'wire.jsonl'), `${kimiSubWire.map((x) => JSON.stringify(x)).join('\n')}\n`);
      writeFileSync(
        join(root, 'kimi', 'subagent', 'snapshot.json'),
        JSON.stringify({ engineVersion: '1.0.0', engineVersionSource: 'probe', source: 'recorded', recordedAt: '2026-11-28T00:00:00Z' }),
      );
      writeFileSync(
        join(root, 'kimi', 'subagent', 'expected.json'),
        JSON.stringify({ messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100 } } }] }),
      );
      mkdirSync(join(root, 'kimi', 'subagent-stats'), { recursive: true });
      writeFileSync(join(root, 'kimi', 'subagent-stats', 'wire.jsonl'), `${kimiStatsWire.map((x) => JSON.stringify(x)).join('\n')}\n`);
      writeFileSync(
        join(root, 'kimi', 'subagent-stats', 'snapshot.json'),
        JSON.stringify({ engineVersion: '1.0.0', engineVersionSource: 'probe', source: 'recorded', recordedAt: '2026-11-28T00:00:00Z' }),
      );
      writeFileSync(
        join(root, 'kimi', 'subagent-stats', 'expected.json'),
        JSON.stringify({ messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100, totalToolUseCount: 1 } } }] }),
      );
    };
    const t1Cand = join(temp, 't1-cand');
    mkdirSync(join(t1Cand, 'kimi', 'subagent'), { recursive: true });
    writeFileSync(join(t1Cand, 'kimi', 'subagent', 'wire.jsonl'), `${kimiSubWire.map((x) => JSON.stringify(x)).join('\n')}\n`);
    writeFileSync(
      join(t1Cand, 'kimi', 'subagent', 'snapshot.json'),
      JSON.stringify({ engineVersion: '1.0.1', engineVersionSource: 'probe', source: 'recorded', recordedAt: '2026-11-28T01:00:00Z' }),
    );

    // ① preserveScenarios=['subagent-stats'] → 晋级成功且 live 保留 subagent-stats
    const t1LiveOk = join(temp, 't1-live-ok');
    const t1ArchOk = join(temp, 't1-arch-ok');
    const t1LedgerOk = join(temp, 't1-ledger-ok.json');
    setupT1Live(t1LiveOk);
    writeLedger({ version: 1, entries: [] }, t1LedgerOk);
    const t1Promoted = promote({
      candidateRoot: t1Cand,
      liveRoot: t1LiveOk,
      archiveRoot: t1ArchOk,
      engine: 'kimi',
      verdict: {
        blocking: [],
        engineVersionSource: 'probe',
        evaluation: makeEvalForSelftest(t1Cand, 'kimi', ['subagent']),
      },
      stageExpected: ({ stagedRoot: sRoot }) => {
        writeFileSync(
          join(sRoot, 'kimi', 'subagent', 'expected.json'),
          JSON.stringify({ messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100 } } }] }),
        );
      },
      preserveScenarios: ['subagent-stats'],
      capBaselinePath: t1Base,
      ledgerPath: t1LedgerOk,
      minSupported: {},
      verifyRollback: 'skip',
    });
    assert(
      t1Promoted.entry?.version === '1.0.1' &&
        existsSync(join(t1LiveOk, 'kimi', 'subagent-stats', 'wire.jsonl')) &&
        JSON.parse(readFileSync(join(t1LiveOk, 'kimi', 'subagent-stats', 'snapshot.json'), 'utf8')).engineVersion === '1.0.0' &&
        JSON.parse(readFileSync(join(t1LiveOk, 'kimi', 'subagent', 'snapshot.json'), 'utf8')).engineVersion === '1.0.1',
      'preserveScenarios=[subagent-stats] 下 T1 常规升级必须成功并保留 live 的 subagent-stats',
    );

    // ② preserveScenarios=[] → 抛错阻断（SOURCE_DROPPED_REGRESSION）且不改 live、不写台账
    const t1LiveFail = join(temp, 't1-live-fail');
    const t1ArchFail = join(temp, 't1-arch-fail');
    const t1LedgerFail = join(temp, 't1-ledger-fail.json');
    setupT1Live(t1LiveFail);
    let t1LossBlocked = false;
    let t1LossMsg = '';
    try {
      promote({
        candidateRoot: t1Cand,
        liveRoot: t1LiveFail,
        archiveRoot: t1ArchFail,
        engine: 'kimi',
        verdict: {
          blocking: [],
          engineVersionSource: 'probe',
          evaluation: makeEvalForSelftest(t1Cand, 'kimi', ['subagent']),
        },
        stageExpected: ({ stagedRoot: sRoot }) => {
          writeFileSync(
            join(sRoot, 'kimi', 'subagent', 'expected.json'),
            JSON.stringify({ messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100 } } }] }),
          );
        },
        preserveScenarios: [],
        capBaselinePath: t1Base,
        ledgerPath: t1LedgerFail,
        minSupported: {},
        verifyRollback: 'skip',
      });
    } catch (err) {
      t1LossMsg = err instanceof Error ? err.message : String(err);
      t1LossBlocked = /SOURCE_DROPPED_REGRESSION/.test(t1LossMsg);
    }
    assert(t1LossBlocked, `preserveScenarios=[] 丢失 subagent-stats 时 promote 必须阻断 SOURCE_DROPPED_REGRESSION（实际：${t1LossMsg}）`);
    assert(!existsSync(t1LedgerFail), 'subagent-stats 丢失阻断后绝不能写台账');
    assert(!existsSync(join(t1ArchFail, 'kimi', '1.0.0')), 'subagent-stats 丢失阻断后绝不能归档 live');
    assert(
      JSON.parse(readFileSync(join(t1LiveFail, 'kimi', 'subagent', 'snapshot.json'), 'utf8')).engineVersion === '1.0.0',
      'subagent-stats 丢失阻断后绝不能改写 live',
    );

    // ③ 即使基线仍豁免 kimi.totalToolUseCount，Step D（checkPostPromoteLoss: true）仍必须以 SOURCE_DROPPED_REGRESSION 独立阻断
    const t1ExemptBase = join(temp, 't1-cap-exempt-baseline.json');
    writeFileSync(t1ExemptBase, JSON.stringify({ version: 1, unproven: ['kimi.totalToolUseCount'] }));
    let t1ExemptBlocked = false;
    let t1ExemptMsg = '';
    try {
      promote({
        candidateRoot: t1Cand,
        liveRoot: t1LiveFail,
        archiveRoot: t1ArchFail,
        engine: 'kimi',
        verdict: {
          blocking: [],
          engineVersionSource: 'probe',
          evaluation: makeEvalForSelftest(t1Cand, 'kimi', ['subagent']),
        },
        stageExpected: ({ stagedRoot: sRoot }) => {
          writeFileSync(
            join(sRoot, 'kimi', 'subagent', 'expected.json'),
            JSON.stringify({ messages: [{ kind: 'tool_call', subagent: { stats: { totalTokens: 100 } } }] }),
          );
        },
        preserveScenarios: [],
        capBaselinePath: t1ExemptBase,
        ledgerPath: t1LedgerFail,
        minSupported: {},
        verifyRollback: 'skip',
      });
    } catch (err) {
      t1ExemptMsg = err instanceof Error ? err.message : String(err);
      t1ExemptBlocked = /SOURCE_DROPPED_REGRESSION/.test(t1ExemptMsg);
    }
    assert(t1ExemptBlocked, `基线仍豁免 kimi.totalToolUseCount 时 Step D 仍必须阻断 SOURCE_DROPPED_REGRESSION（实际：${t1ExemptMsg}）`);
    assert(!existsSync(t1LedgerFail), 'Step D 阻断后绝不能写台账');
    assert(!existsSync(join(t1ArchFail, 'kimi', '1.0.0')), 'Step D 阻断后绝不能归档 live');

    // 新增无基线场景（structural.skipped=true）：未带 new-baseline 接受（含错用 structural-change）必须阻断，
    // 带 accepted.kind==='new-baseline' 且带审阅理由时放行并把 accepted-new-baseline 记入台账 anomalies。
    const nbLive = join(temp, 'nb-live');
    const nbCand = join(temp, 'nb-cand');
    const nbArch = join(temp, 'nb-arch');
    const nbLedger = join(temp, 'nb-ledger.json');
    mkdirSync(join(nbLive, 'kimi', 'basic-turn'), { recursive: true });
    writeFileSync(join(nbLive, 'kimi', 'basic-turn', 'wire.jsonl'), '{"channel":"ws","direction":"in","payload":{"type":"turn.started"}}\n');
    writeFileSync(
      join(nbLive, 'kimi', 'basic-turn', 'snapshot.json'),
      JSON.stringify({ engineVersion: '1.0.0', engineVersionSource: 'probe', source: 'recorded', recordedAt: '2026-11-28T00:00:00Z' }),
    );
    writeFileSync(join(nbLive, 'kimi', 'basic-turn', 'expected.json'), '{"events":[]}\n');
    for (const sc of ['basic-turn', 'shell-error']) {
      mkdirSync(join(nbCand, 'kimi', sc), { recursive: true });
      writeFileSync(join(nbCand, 'kimi', sc, 'wire.jsonl'), '{"channel":"ws","direction":"in","payload":{"type":"turn.started"}}\n');
      writeFileSync(
        join(nbCand, 'kimi', sc, 'snapshot.json'),
        JSON.stringify({ engineVersion: '1.0.1', engineVersionSource: 'probe', source: 'recorded', recordedAt: '2026-11-28T01:00:00Z' }),
      );
    }
    const makeNbEval = (shellErrorStructural) => {
      const ev = makeEvalForSelftest(nbCand, 'kimi', ['basic-turn', 'shell-error']);
      ev.verdict = 'REVIEW';
      ev.scenarios = ev.scenarios.map((row) =>
        row.scenario === 'shell-error' ? { ...row, structural: shellErrorStructural } : row,
      );
      return ev;
    };
    for (const badStructural of [
      { skipped: true, reason: 'missing baseline' },
      { skipped: true, reason: 'missing baseline', accepted: { kind: 'structural-change', reason: 'wrong kind' } },
      { skipped: true, error: 'parse error', accepted: { kind: 'new-baseline', reason: 'should fail on error' } },
    ]) {
      let nbBlocked = false;
      try {
        promote({
          candidateRoot: nbCand,
          liveRoot: nbLive,
          archiveRoot: nbArch,
          engine: 'kimi',
          verdict: {
            blocking: [],
            engineVersionSource: 'probe',
            reviewReason: '已审阅 shell-error',
            anomalies: ['accepted-new-baseline: shell-error verified'],
            evaluation: makeNbEval(badStructural),
          },
          stageExpected: ({ stagedRoot: sRoot }) => {
            for (const sc of ['basic-turn', 'shell-error']) {
              writeFileSync(join(sRoot, 'kimi', sc, 'expected.json'), '{"events":[]}\n');
            }
          },
          ledgerPath: nbLedger,
          minSupported: {},
          verifyRollback: 'skip',
        });
      } catch (err) {
        nbBlocked = /结构判定阻断/.test(err instanceof Error ? err.message : String(err));
      }
      assert(nbBlocked, `未合法接受的 skipped 场景必须阻断 promote：${JSON.stringify(badStructural)}`);
      assert(!existsSync(nbLedger), 'skipped 阻断后绝不能写台账');
    }
    writeLedger({ version: 1, entries: [] }, nbLedger);
    const nbPromoted = promote({
      candidateRoot: nbCand,
      liveRoot: nbLive,
      archiveRoot: nbArch,
      engine: 'kimi',
      verdict: {
        blocking: [],
        engineVersionSource: 'probe',
        reviewReason: '已核对 basic-turn 与新增 shell-error 的 wire/expected 输出',
        anomalies: ['accepted-new-baseline: shell-error 新增场景经人工核验通过 (shell-error)'],
        evaluation: makeNbEval({
          skipped: true,
          reason: 'missing baseline',
          accepted: { kind: 'new-baseline', reason: 'shell-error 新增场景经人工核验通过' },
        }),
      },
      stageExpected: ({ stagedRoot: sRoot }) => {
        for (const sc of ['basic-turn', 'shell-error']) {
          writeFileSync(join(sRoot, 'kimi', sc, 'expected.json'), '{"events":[]}\n');
        }
      },
      ledgerPath: nbLedger,
      minSupported: {},
      verifyRollback: 'skip',
    });
    assert(
      nbPromoted.entry?.version === '1.0.1' &&
        nbPromoted.entry?.anomalies?.some((a) => a.startsWith('accepted-new-baseline:')) &&
        existsSync(join(nbLive, 'kimi', 'shell-error', 'expected.json')),
      '合法 accept-new-baseline 后 promote 应写活 shell-error 并记录 anomalies',
    );
    return true;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) {
    try {
      runSelftest();
      console.log('engine-evidence: selftest 通过');
      process.exit(0);
    } catch (err) {
      console.error(`engine-evidence: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }
  if (argv.includes('--generate')) {
    const ledger = generateLedgerFromFixtures();
    if (argv.includes('--write')) {
      if (existsSync(LEDGER_PATH) && !argv.includes('--force-bootstrap')) {
        console.error(
          'engine-evidence: 认证台账已存在，正常升级禁止使用 --generate --write（会丢失 superseded/revision/recordedAt 历史）；' +
            '请走 engine-doctor --promote --write；确实需要首次重建才加 --force-bootstrap。',
        );
        process.exit(2);
      }
      writeLedger(ledger);
      console.log(`engine-evidence: 已写入 ${LEDGER_PATH}（${ledger.entries.length} 条）`);
    } else {
      console.log(JSON.stringify(ledger, null, 2));
    }
    process.exit(0);
  }
  console.log(
    '用法：node scripts/engine-evidence.mjs --selftest | --generate [--write]\n' +
      '  promote / readLedger / appendLedger 供 engine-doctor 复用（禁止无 verdict 晋级）。',
  );
  process.exit(2);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
