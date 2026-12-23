import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { appendNdjson, errorSignature, nowId, readJson, writeJsonAtomic } from './common.mjs';
import { harnessRequest } from './profile.mjs';

function logFlushFailureReasons(perf) {
  if (!perf || typeof perf !== 'object') return ['flush-response-missing'];
  const reasons = [];
  if (perf.degraded) reasons.push(String(perf.degraded));
  const renderer = perf.renderer;
  if (renderer?.degraded) reasons.push(String(renderer.degraded));
  const ack = renderer?.ack;
  if (ack && typeof ack === 'object') {
    for (const key of ['failedWrite', 'failedBuild', 'droppedOverLimit', 'failedBatches']) {
      const value = Number(ack[key] ?? 0);
      if (Number.isFinite(value) && value > 0) reasons.push(`${key}:${value}`);
    }
    for (const key of ['failedLogIds', 'droppedLogIds']) {
      if (Array.isArray(ack[key]) && ack[key].length > 0) reasons.push(`${key}:${ack[key].length}`);
    }
    if (ack.degraded) reasons.push(String(ack.degraded));
  }
  const stats = renderer?.stats;
  if (stats && typeof stats === 'object') {
    for (const key of ['droppedEntries', 'failedBatches', 'buffered']) {
      const value = Number(stats[key] ?? 0);
      if (Number.isFinite(value) && value > 0) reasons.push(`renderer.stats.${key}:${value}`);
    }
  }
  return reasons;
}

function logicalFailureReason(value) {
  if (!value || typeof value !== 'object') return undefined;
  if (value.blind === true) return 'blind';
  if (value.settled === false) return `settle-false:${value.reason ?? 'unknown'}`;
  if (value.ok === false) return 'ok-false';
  return undefined;
}

export async function beginRun(paths, instance, action, { newRun = false } = {}) {
  const previous = await readJson(paths.currentRunFile, undefined);
  const reusable = !newRun && previous?.profile === paths.profile && previous?.bootId === instance.bootId;
  const runId = reusable ? previous.runId : nowId('run');
  const dir = join(paths.runsDir, runId);
  await writeJsonAtomic(paths.currentRunFile, { profile: paths.profile, bootId: instance.bootId, runId, dir });
  const manifestFile = join(dir, 'manifest.json');
  const existing = await readJson(manifestFile, undefined);
  const manifest = existing ?? {
    runId,
    profile: paths.profile,
    bootId: instance.bootId,
    startedAt: new Date().toISOString(),
    os: process.platform,
    electron: instance.health?.electron ?? 'external',
    node: instance.health?.node ?? process.version,
    dpr: instance.health?.dpr ?? 0,
    zoomFactor: instance.health?.zoomFactor ?? 0,
    visibilityState: instance.health?.visibilityState ?? 'unknown',
    hmr: instance.health?.hmr ?? process.env.HMR_OFF !== '1',
    headless: instance.health?.headless ?? false,
    logRetentionDays: Number(process.env.CS_LOG_RETENTION_DAYS ?? 14),
    CS_LOG_LEVEL: process.env.CS_LOG_LEVEL || 'info',
    perfStrict: process.env.CS_PERF_STRICT === '1',
    profileDir: paths.profileDir,
    canonicalUserData: instance.canonicalUserData,
    degradedStreams: ['mobile', 'mobile-log-ack'],
    blind: [
      'popup:not-exercised',
      'pet:disabled-by-harness',
      'notify:not-exercised',
      'pet/notify IPC裸通道与fire-and-forget通道:not-observed',
      'mobile:unavailable',
      'mobileLogAck:not-connected',
    ],
    coverage: {
      main: { status: 'observed', via: 'cdp+ipc' },
      popup: { status: 'not-exercised', reason: 'no popup target was attached in this run' },
      pet: { status: 'disabled-by-harness', reason: 'PetWindow creation is disabled in Harness mode' },
      notify: { status: 'not-exercised', reason: 'no notification popup was triggered in this run' },
      petNotifyIpc: { status: 'unavailable', reason: 'raw fire-and-forget IPC channels are not invoke-safe' },
      mobile: { status: 'unavailable', reason: 'mobile simulation has not been attached' },
      mobileLogAck: { status: 'unavailable', reason: 'mobile logId ACK is not connected to the desktop control plane' },
    },
    mobile: 'unavailable',
    artifacts: [],
    artifactRecords: [],
    actions: [],
    failureReasons: [],
    failedActions: [],
    expectedFailures: [],
  };
  if (!manifest.actions.includes(action)) manifest.actions.push(action);
  await writeJsonAtomic(manifestFile, manifest);
  await Promise.all(
    ['actions.ndjson', 'errors.ndjson', 'perf.ndjson'].map((name) =>
      writeFile(join(dir, name), '', { encoding: 'utf8', flag: 'a' })),
  );
  const leaseDeadline = Date.now() + 60_000;
  for (;;) {
    try {
      await harnessRequest(instance, 'POST', '/trace/run', { runId });
      break;
    } catch (error) {
      if (String(error?.message ?? error).includes('in flight') && Date.now() < leaseDeadline) {
        await new Promise((resolveSleep) => setTimeout(resolveSleep, 100));
        continue;
      }
      const signature = errorSignature(error);
      manifest.ok = false;
      manifest.lastAction = action;
      manifest.lastActionOk = false;
      manifest.failureReasons = [...(manifest.failureReasons ?? []), `trace-run:${signature}`];
      manifest.failedActions = [...new Set([...(manifest.failedActions ?? []), action])];
      manifest.firstFailureAction ??= action;
      manifest.lastFailureAction = action;
      await appendNdjson(join(dir, 'actions.ndjson'), {
        at: new Date().toISOString(), action, ok: false, runId, reasons: [`trace-run:${signature}`],
      });
      await appendNdjson(join(dir, 'errors.ndjson'), {
        at: new Date().toISOString(), action, source: 'trace.run', signature, expected: false,
      });
      await writeJsonAtomic(manifestFile, manifest);
      await writeReport({ runId, dir, manifestFile, manifest, instance, paths }, manifest);
      throw error;
    }
  }
  return { runId, dir, manifestFile, manifest, instance, paths };
}

export async function recordAction(run, action, fn, { expectError } = {}) {
  const startedAt = new Date().toISOString();
  const started = performance.now();
  let value;
  let failure;
  let hasFailure = false;
  const errors = [];
  try {
    value = await fn(errors);
  } catch (error) {
    failure = error;
    hasFailure = true;
  }
  const ms = Math.round((performance.now() - started) * 10) / 10;
  const expected = Boolean(
    expectError && hasFailure && String(failure?.message ?? failure).includes(expectError),
  );
  const seenErrorSignatures = new Set();
  for (const item of errors) {
    const signature = errorSignature(item.error);
    if (seenErrorSignatures.has(signature)) continue;
    seenErrorSignatures.add(signature);
    await appendNdjson(join(run.dir, 'errors.ndjson'), {
      at: new Date().toISOString(),
      action,
      source: item.source,
      signature,
      expected: false,
    });
  }
  if (hasFailure) {
    await appendNdjson(join(run.dir, 'errors.ndjson'), {
      at: new Date().toISOString(),
      action,
      source: 'action',
      signature: errorSignature(failure),
      expected,
    });
  }
  const perf = await harnessRequest(run.instance, 'POST', '/logs/flush', {}).catch((error) => ({
    degraded: error?.message ?? String(error),
  }));
  await appendNdjson(join(run.dir, 'perf.ndjson'), { at: new Date().toISOString(), action, ms, ...perf });
  const manifest = await readJson(run.manifestFile, run.manifest);
  const degraded = new Set(manifest.degradedStreams ?? []);
  if (perf.degraded || perf.renderer?.degraded) degraded.add('renderer');
  if (perf.mobile?.unavailable) degraded.add('mobile-log-ack');
  manifest.degradedStreams = [...degraded].sort();

  const failureReasons = [];
  if (seenErrorSignatures.size > 0) failureReasons.push(`renderer-errors:${seenErrorSignatures.size}`);
  if (expectError && !expected) failureReasons.push(hasFailure ? 'expected-error-mismatch' : 'expected-error-missing');
  if (hasFailure && !expected) failureReasons.push(`action:${errorSignature(failure)}`);
  const logicalReason = logicalFailureReason(value);
  if (logicalReason) failureReasons.push(`logical:${logicalReason}`);
  const logReasons = logFlushFailureReasons(perf);
  for (const reason of logReasons) failureReasons.push(`logs:${reason}`);
  for (const reason of logReasons) {
    await appendNdjson(join(run.dir, 'errors.ndjson'), {
      at: new Date().toISOString(),
      action,
      source: 'logs.flush',
      signature: `LogFlush:${reason}`,
      expected: false,
    });
  }
  if (logicalReason) {
    await appendNdjson(join(run.dir, 'errors.ndjson'), {
      at: new Date().toISOString(),
      action,
      source: 'logical',
      signature: `Logical:${logicalReason}`,
      expected: false,
    });
  }

  const health = await harnessRequest(run.instance, 'GET', '/health').catch(() => undefined);
  if (!health) {
    failureReasons.push('health:unavailable');
    await appendNdjson(join(run.dir, 'errors.ndjson'), {
      at: new Date().toISOString(),
      action,
      source: 'health',
      signature: 'Health:unavailable',
      expected: false,
    });
  } else {
    run.instance.health = health;
    manifest.dpr = health.dpr ?? manifest.dpr;
    manifest.zoomFactor = health.zoomFactor ?? manifest.zoomFactor;
    manifest.visibilityState = health.visibilityState ?? manifest.visibilityState;
  }

  const actionOk = failureReasons.length === 0 && (!hasFailure || expected);
  await appendNdjson(join(run.dir, 'actions.ndjson'), {
    at: startedAt,
    action,
    ms,
    ok: actionOk,
    runId: run.runId,
    ...(expectError ? { expectedError: expectError, expected } : {}),
    ...(hasFailure ? { error: errorSignature(failure) } : {}),
    ...(failureReasons.length > 0 ? { reasons: failureReasons } : {}),
  });
  await harnessRequest(run.instance, 'POST', '/trace/mark', {
    runId: run.runId,
    actionId: action,
    phase: 'end',
    name: action,
    ms,
    ok: actionOk,
  }).catch(() => undefined);

  manifest.lastAction = action;
  manifest.lastActionOk = actionOk;
  manifest.ok = manifest.ok === false ? false : actionOk;
  manifest.errorCount = (manifest.errorCount ?? 0) + failureReasons.length;
  manifest.failureReasons ??= [];
  manifest.failedActions ??= [];
  manifest.expectedFailures ??= [];
  if (failureReasons.length > 0) {
    manifest.failureReasons.push(...failureReasons.map((reason) => `${action}:${reason}`));
    if (!manifest.failedActions.includes(action)) manifest.failedActions.push(action);
    manifest.firstFailureAction ??= action;
    manifest.lastFailureAction = action;
  }
  if (expected) {
    manifest.expectedFailures.push({ action, signature: errorSignature(failure), matcher: expectError });
  }
  manifest.updatedAt = new Date().toISOString();
  await writeJsonAtomic(run.manifestFile, manifest);
  await writeReport(run, manifest);
  if (hasFailure && !expected) throw failure;
  return { value, error: failure, expected, perf, ok: actionOk, reasons: failureReasons };
}

/** @param {{ failure?: boolean, expectedFailure?: boolean, file?: string, action?: string }} [options] */
export async function recordArtifact(run, page, name = 'artifact', options = {}) {
  const { failure = false, expectedFailure = false, file: requestedFile, action } = options;
  if (!page) return undefined;
  const slug = String(name).replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 80) || 'artifact';
  const file = requestedFile ?? join(run.dir, 'artifacts', `${slug}-${Date.now()}.png`);
  if (!requestedFile) {
    const { screenshot } = await import('./cdp.mjs');
    await screenshot(page, file);
  }
  const info = await stat(file);
  if (!info.isFile() || info.size <= 0) throw new Error(`Harness artifact is empty: ${file}`);
  const manifest = await readJson(run.manifestFile, run.manifest);
  const artifacts = new Set(manifest.artifacts ?? []);
  artifacts.add(file);
  manifest.artifacts = [...artifacts];
  manifest.artifactRecords ??= [];
  if (!manifest.artifactRecords.some((entry) => entry.file === file)) {
    manifest.artifactRecords.push({
      file,
      name: slug,
      at: new Date().toISOString(),
      action: action ?? manifest.lastAction ?? null,
      pageUrl: typeof page.url === 'function' ? page.url() : 'unknown',
      expectedFailure,
    });
  }
  if (failure && !expectedFailure) {
    manifest.ok = false;
    manifest.failureReasons ??= [];
    manifest.failedActions ??= [];
    const reason = `artifact:${slug}`;
    if (!manifest.failureReasons.some((entry) => entry.endsWith(reason))) manifest.failureReasons.push(reason);
    if (!manifest.failedActions.includes(slug)) manifest.failedActions.push(slug);
    manifest.firstFailureAction ??= slug;
    manifest.lastFailureAction = slug;
  }
  manifest.updatedAt = new Date().toISOString();
  await writeJsonAtomic(run.manifestFile, manifest);
  await writeReport(run, manifest);
  return file;
}

/** @param {{ expected?: boolean, action?: string }} [options] */
export async function recordFailureArtifact(run, page, name = 'failure', options = {}) {
  const { expected = false, action } = options;
  return recordArtifact(run, page, name, { failure: true, expectedFailure: expected, action });
}

export async function markRunCoverage(run, target, { status = 'observed', via, reason, mobile } = {}) {
  const manifest = await readJson(run.manifestFile, run.manifest);
  manifest.coverage ??= {};
  manifest.coverage[target] = { status, ...(via ? { via } : {}), ...(reason ? { reason } : {}) };
  manifest.blind = (manifest.blind ?? []).filter((entry) => !entry.startsWith(`${target}:`));
  if (status !== 'observed' && reason) manifest.blind.push(`${target}:${reason}`);
  if (target === 'mobile') {
    manifest.mobile = mobile ?? { status, ...(via ? { via } : {}), ...(reason ? { reason } : {}) };
    const degraded = new Set(manifest.degradedStreams ?? []);
    if (status === 'observed') degraded.delete('mobile');
    else degraded.add('mobile');
    manifest.degradedStreams = [...degraded].sort();
  }
  manifest.updatedAt = new Date().toISOString();
  await writeJsonAtomic(run.manifestFile, manifest);
  await writeReport(run, manifest);
  return manifest;
}

export async function writeReport(run, manifest = run.manifest) {
  const { writeFile, mkdir } = await import('node:fs/promises');
  await mkdir(run.dir, { recursive: true });
  const text = [
    `# Harness run ${run.runId}`,
    '',
    `- profile: ${manifest.profile}`,
    `- bootId: ${manifest.bootId}`,
    `- actions: ${manifest.actions.join(', ')}`,
    `- run status: ${manifest.ok === false ? 'FAIL' : 'OK'}`,
    `- last action (informational): ${manifest.lastAction ?? '(none)'} (${manifest.lastActionOk === false ? 'FAIL' : 'OK'})`,
    `- first failure action: ${manifest.firstFailureAction ?? '(none)'}`,
    `- failure reasons: ${(manifest.failureReasons ?? []).join(' | ') || '(none)'}`,
    `- expected failures: ${(manifest.expectedFailures ?? []).map((entry) => `${entry.action} (${entry.signature})`).join(' | ') || '(none)'}`,
    `- degraded streams: ${(manifest.degradedStreams ?? []).join(', ') || '(none)'}`,
    `- mobile: ${typeof manifest.mobile === 'string' ? manifest.mobile : JSON.stringify(manifest.mobile ?? 'unavailable')}`,
    `- blind: ${(manifest.blind ?? []).join('; ') || '(none)'}`,
    `- artifacts: ${(manifest.artifacts ?? []).join(', ') || '(none)'}`,
    '',
    '核心产物：manifest.json / actions.ndjson / errors.ndjson / perf.ndjson / artifacts/。',
    '派生分析：node scripts/harness/analyze.mjs --run <runId>。',
    '',
  ].join('\n');
  await writeFile(join(run.dir, 'report.md'), text, 'utf8');
}

export async function finishRun(run, ok = true) {
  const manifest = await readJson(run.manifestFile, run.manifest);
  manifest.finishedAt = new Date().toISOString();
  manifest.failureReasons ??= [];
  manifest.failedActions ??= [];
  if (!ok && manifest.failureReasons.length === 0) manifest.failureReasons.push('run:explicit-failure');
  manifest.ok = manifest.ok === false ? false : ok;
  manifest.historySeq = (manifest.historySeq ?? 0) + 1;
  await writeJsonAtomic(run.manifestFile, manifest);
  await appendNdjson(join(run.paths?.runsDir ?? join(run.dir, '..'), 'history.jsonl'), {
    runId: run.runId,
    historySeq: manifest.historySeq,
    bootId: run.instance.bootId,
    profile: manifest.profile,
    ok: manifest.ok,
    finishedAt: manifest.finishedAt,
    actions: manifest.actions ?? [],
    environment: {
      os: manifest.os,
      electron: manifest.electron,
      node: manifest.node,
      dpr: manifest.dpr,
      zoomFactor: manifest.zoomFactor,
      visibilityState: manifest.visibilityState,
      mobile: manifest.mobile ?? 'unavailable',
      CS_LOG_LEVEL: manifest.CS_LOG_LEVEL,
      perfStrict: manifest.perfStrict,
      logRetentionDays: manifest.logRetentionDays ?? 14,
      hmr: manifest.hmr,
      headless: manifest.headless,
    },
  });
  await writeReport(run, manifest);
}
