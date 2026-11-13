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
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const LEDGER_PATH = join(HERE, 'engine-certification-ledger.json');
export const DEFAULT_SNAPSHOTS_ROOT = resolve(HERE, '..', 'test', 'snapshots');

/** 认证证据三件套：缺一不可，按此顺序喂同一个 sha256。 */
export const EVIDENCE_FILES = ['wire.jsonl', 'expected.json', 'snapshot.json'];

const SHA256_HEX = /^[0-9a-f]{64}$/;
const EVIDENCE_STATUSES = new Set(['live', 'superseded', 'evicted']);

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
  if (
    existingLive !== undefined &&
    (existingLive.evidenceSha256 ?? existingLive.sha) === (entry.evidenceSha256 ?? entry.sha) &&
    [...existingLive.scenarios].sort().join('\u0000') === scenarios.join('\u0000')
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
    evidenceStatus: 'live',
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
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, 'wire.jsonl')))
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
export function promote({
  candidateRoot,
  liveRoot,
  archiveRoot = undefined,
  engine,
  verdict,
  ledgerPath = LEDGER_PATH,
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
  const { scenarios, version } = assertCandidate(candidateRoot, engine, verdict);
  const sha = evidenceSha256(engine, scenarios, candidateRoot);
  if (typeof verdict.evidenceSha256 === 'string' && verdict.evidenceSha256 !== sha) {
    throw new Error(`verdict.evidenceSha256 与候选证据不一致（verdict ${verdict.evidenceSha256}，现场 ${sha}）`);
  }

  const archive = archiveRoot ?? join(liveRoot, '_archive');
  const archived = [];
  for (const scenario of scenarios) {
    const liveDir = join(liveRoot, engine, scenario);
    if (!existsSync(liveDir)) continue;
    const meta = readScenarioMeta(liveDir);
    const oldVersion = meta?.engineVersion ?? 'unknown';
    const target = join(archive, engine, oldVersion, scenario);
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
    cpSync(join(candidateRoot, engine, scenario), target, { recursive: true });
  }

  const liveSha = evidenceSha256(engine, scenarios, liveRoot);
  if (liveSha !== sha) throw new Error('晋级后重算 sha 与候选不一致（写盘过程被篡改）');

  const firstMeta = readScenarioMeta(join(liveRoot, engine, scenarios[0]));
  const entry = {
    engine,
    version,
    scenarios,
    evidenceSha256: liveSha,
    recordedAt: firstMeta?.recordedAt ?? null,
    engineVersionSource: 'probe',
    sanitizerPolicy: firstMeta?.sanitizerPolicy ?? 'unknown',
    anomalies: verdict.anomalies ?? [],
    evidenceStatus: 'live',
  };
  const appended = appendLedger(entry, ledgerPath);
  // 跨版本晋级也要让旧 live 失效；appendLedger 只处理同 engine+version，
  // 单靠它会留下“旧版本仍 live、但现场已被新版本覆盖”的假证据。
  const archivedVersions = new Set(archived.map((item) => item.version));
  const promotedScenarios = new Set(scenarios);
  let superseded = false;
  const entries = appended.entries.map((item) => {
    if (
      item.engine === engine &&
      item.version !== version &&
      archivedVersions.has(item.version) &&
      (item.evidenceStatus ?? 'live') === 'live' &&
      item.scenarios.every((scenario) => promotedScenarios.has(scenario))
    ) {
      superseded = true;
      return { ...item, evidenceStatus: 'superseded' };
    }
    return item;
  });
  const ledger = superseded ? writeLedger({ ...appended, entries }, ledgerPath) : appended;
  return {
    entry,
    ledger,
    archived,
    manifestLine: `  ${engine}: ['${version}'],`,
    nextSteps: ['把 manifestLine 同批写进 src/shared/engineCertification.ts', 'npx vitest run test/engineCertification.snapshots.test.ts'],
  };
}

/**
 * 由现有夹具派生台账（只读夹具，不伪造 probe）：
 *   · snapshot.json 没写 engineVersionSource 的旧夹具 → `legacy-unknown`；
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
        engineVersionSource: meta.engineVersionSource ?? 'legacy-unknown',
      };
      if (group.engineVersionSource !== (meta.engineVersionSource ?? 'legacy-unknown')) {
        throw new Error(`${engine.name}@${version} 的来源字段在同一版本内不一致`);
      }
      group.scenarios.push(scenario);
      groups.set(key, group);
    }
  }
  const entries = [...groups.values()]
    .map((group) => {
      const scenarios = group.scenarios.sort();
      const anomalies =
        group.engine === 'omp' && group.version === '18.14.0' ? ['approval-options-tokenized'] : [];
      return {
        engine: group.engine,
        version: group.version,
        scenarios,
        evidenceSha256: evidenceSha256(group.engine, scenarios, root),
        recordedAt: null,
        engineVersionSource: group.engineVersionSource,
        sanitizerPolicy:
          anomalies.length > 0 ? 'legacy-tokenized-approval-v1' : 'legacy-unknown-v0',
        anomalies,
        evidenceStatus: 'live',
      };
    })
    .sort((a, b) => `${a.engine}@${a.version}`.localeCompare(`${b.engine}@${b.version}`));
  return { version: 1, entries };
}

// ------------------------------------------------------------------ selftest

function writeFixture(root, engine, scenario, { version, provenance, source, expected = '{"ok":true}\n' }) {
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
      },
      null,
      2,
    )}\n`,
  );
  return dir;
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

    // 已有 live：旧版本证据必须先归档，再写新 live，旧台账同时失效。
    writeFixture(liveRoot, 'demo', 'turn', { version: '1.0.0', provenance: 'probe', source: 'recorded' });
    writeFixture(candidateRoot, 'demo', 'turn', { version: '2.0.0', provenance: 'probe', source: 'recorded' });
    writeLedger({ version: 1, entries: [{
      engine: 'demo',
      version: '1.0.0',
      scenarios: ['turn'],
      evidenceSha256: evidenceSha256('demo', ['turn'], liveRoot),
      engineVersionSource: 'probe',
      evidenceStatus: 'live',
    }] }, ledgerPath);

    const sha = evidenceSha256('demo', ['turn'], candidateRoot);
    assert(sha !== evidenceSha256('demo', ['turn'], liveRoot), '候选与 live 的 sha 不应相同');

    const promoted = promote({
      candidateRoot,
      liveRoot,
      archiveRoot,
      engine: 'demo',
      verdict: { blocking: [], evidenceSha256: sha, engineVersionSource: 'probe' },
      ledgerPath,
    });
    assert(promoted.archived.length === 1, '旧 live 必须被归档');
    assert(
      readFileSync(join(liveRoot, 'demo', 'turn', 'snapshot.json'), 'utf8').includes('"2.0.0"'),
      '新 live 必须是候选版本',
    );
    const archived = listArchivedEvidence(archiveRoot);
    assert(archived.length === 1 && archived[0].version === '1.0.0', '归档枚举必须能看到旧版本');
    assert(readLedger(ledgerPath).entries.length === 2, '跨版本晋级必须保留旧条目并追加新条目');
    assert(readLedger(ledgerPath).entries[0].evidenceStatus === 'superseded', '归档旧版本必须转 superseded');
    assert(readLedger(ledgerPath).entries[1].engineVersionSource === 'probe', '晋级条目必须是 probe');
    assert(readLedger(ledgerPath).entries[1].evidenceStatus === 'live', '新版本必须是唯一 live');

    // 幂等：同一批再 append 不新增条目。
    const ledgerBefore = readLedger(ledgerPath);
    appendLedger(ledgerBefore.entries.find((entry) => entry.evidenceStatus === 'live'), ledgerPath);
    assert(readLedger(ledgerPath).entries.length === 2, '相同条目重复 append 必须幂等');

    // 负例 1：flag 来源拒绝。
    const flagRoot = join(temp, 'flag');
    writeFixture(flagRoot, 'demo', 'turn', { version: '2.0.0', provenance: 'flag', source: 'recorded' });
    let rejected = false;
    try {
      promote({ candidateRoot: flagRoot, liveRoot, archiveRoot, engine: 'demo', verdict: { blocking: [] }, ledgerPath });
    } catch {
      rejected = true;
    }
    assert(rejected, 'flag 来源的候选必须被拒绝');

    // 负例 2：blocking 非空拒绝。
    rejected = false;
    try {
      promote({ candidateRoot, liveRoot, archiveRoot, engine: 'demo', verdict: { blocking: ['x'] }, ledgerPath });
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
        verdict: { blocking: [], evidenceSha256: '0'.repeat(64) },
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

    // 由夹具派生台账：legacy 旧夹具如实标 legacy-unknown，不冒充 probe。
    const fixtureRoot = join(temp, 'fixtures');
    writeFixture(fixtureRoot, 'demo', 'a', { version: '1.0.0', provenance: undefined, source: 'recorded' });
    writeFixture(fixtureRoot, 'demo', 'b', { version: '1.0.0', provenance: undefined, source: 'recorded' });
    writeFixture(fixtureRoot, 'other', 'c', { version: '9.9.9', provenance: 'probe', source: 'recorded' });
    const generated = generateLedgerFromFixtures(fixtureRoot);
    const demo = generated.entries.find((entry) => entry.engine === 'demo');
    assert(demo && demo.version === '1.0.0', '派生台账必须按版本分组');
    assert(demo.scenarios.join(',') === 'a,b', 'scenarios[] 必须覆盖该版本的全部场景');
    assert(demo.engineVersionSource === 'legacy-unknown', '缺来源字段的旧夹具必须标 legacy-unknown');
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

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  main();
}
