import { spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { chromium } from 'playwright-core';

import { appendNdjson, errorSignature, nowId, readJson, ROOT, sleep, writeJsonAtomic } from './common.mjs';
import { processAlive, processIdentity, terminateProcessTree, terminateUnverifiedProcess } from './process.mjs';
import { ensureSyntheticProfile, freePort, harnessEnv, profilePaths, readLiveInstance } from './profile.mjs';
import { beginRun, finishRun, markRunCoverage, recordAction, recordArtifact, recordFailureArtifact, writeReport } from './recorder.mjs';

/**
 * @typedef {Object} MobileSimState
 * @property {string} runId
 * @property {string} url
 * @property {number} vitePid
 * @property {string} viteIdentity
 * @property {string} mode
 * @property {string | null} screenshot
 * @property {string} readySelector
 * @property {boolean} [paired]
 * @property {string} [deviceId]
 * @property {string} [evidenceRunId]
 * @property {string[]} [evidenceRunIds]
 * @property {string} [title]
 */

function stateFile(paths) {
  return join(paths.profileDir, 'mobile-sim.json');
}

export async function recordMobileCleanup(paths, state, errors) {
  const runIds = [...new Set(state?.evidenceRunIds ?? (state?.evidenceRunId ? [state.evidenceRunId] : []))];
  for (const runId of runIds) await recordMobileCleanupRun(paths, runId, errors);
}

async function recordMobileCleanupRun(paths, runId, errors) {
  const dir = join(paths.runsDir, runId);
  const manifestFile = join(dir, 'manifest.json');
  const manifest = await readJson(manifestFile, undefined);
  if (!manifest) return;
  const ok = errors.length === 0;
  manifest.cleanupOk = ok;
  manifest.cleanupAt = new Date().toISOString();
  manifest.failureReasons ??= [];
  manifest.failedActions ??= [];
  const reasons = errors.map((error) => `mobile:down:${errorSignature(error)}`);
  if (!ok) {
    manifest.ok = false;
    manifest.failureReasons.push(...reasons);
    if (!manifest.failedActions.includes('mobile:down')) manifest.failedActions.push('mobile:down');
    manifest.firstFailureAction ??= 'mobile:down';
    manifest.lastFailureAction = 'mobile:down';
  }
  await appendNdjson(join(dir, 'actions.ndjson'), {
    at: new Date().toISOString(),
    action: 'mobile:down',
    ok,
    runId,
    ...(reasons.length > 0 ? { reasons } : {}),
  });
  for (const error of errors) {
    await appendNdjson(join(dir, 'errors.ndjson'), {
      at: new Date().toISOString(),
      action: 'mobile:down',
      source: 'cleanup',
      signature: errorSignature(error),
      expected: false,
    });
  }
  await writeJsonAtomic(manifestFile, manifest);
  const run = { runId, dir, manifestFile, manifest, instance: { bootId: manifest.bootId }, paths };
  if (ok) await writeReport(run, manifest);
  else await finishRun(run, false);
}

async function waitHttp(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
    if (response?.ok) return;
    await sleep(200);
  }
  throw new Error(`Mobile PWA did not become ready: ${url}`);
}

async function lanSpkiFingerprint(paths) {
  const pem = await readFile(join(paths.userdata, 'remote-lan', 'cert.pem'), 'utf8');
  const certificate = new X509Certificate(pem);
  const spki = certificate.publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(spki).digest('base64');
}

async function revokeDevice(desktopInstance, deviceId) {
  if (!deviceId) return;
  const { withCdp, callApi } = await import('./cdp.mjs');
  const { errors } = await withCdp(desktopInstance, (desktopPage) => callApi(desktopPage, 'remoteRevokeDevice', [deviceId]));
  if (errors.length > 0) throw new AggregateError(errors.map((entry) => entry.error), `Desktop renderer failed while revoking ${deviceId}`);
}

async function stopVite(pid, identity) {
  if (!pid || !processAlive(pid)) return;
  if (!identity) throw new Error(`inconclusive: mobile Vite ${pid} has no persisted identity`);
  await terminateProcessTree(pid, identity);
}

async function readPairingState(page) {
  return page.evaluate(async () => {
    const readIdb = () => new Promise((resolve) => {
      try {
        const request = indexedDB.open('cyberlots-remote', 1);
        request.onerror = () => resolve(null);
        request.onsuccess = () => {
          const db = request.result;
          try {
            const get = db.transaction('kv', 'readonly').objectStore('kv').get('cyberlots-remote');
            get.onsuccess = () => { db.close(); resolve(get.result ?? null); };
            get.onerror = () => { db.close(); resolve(null); };
          } catch {
            db.close();
            resolve(null);
          }
        };
      } catch {
        resolve(null);
      }
    });
    let raw = null;
    try { raw = localStorage.getItem('cyberlots-remote'); } catch { /* try the next storage tier */ }
    if (raw === null) raw = await readIdb();
    if (raw === null) {
      const entry = document.cookie.split('; ').find((item) => item.startsWith('cyberlots_remote_v1='));
      if (entry) {
        try { raw = decodeURIComponent(entry.slice('cyberlots_remote_v1='.length)); } catch { /* ignore malformed cookie */ }
      }
    }
    try {
      const parsed = raw ? JSON.parse(raw) : {};
      return {
        deviceId: typeof parsed?.state?.deviceId === 'string' ? parsed.state.deviceId : '',
        hasToken: Boolean(parsed?.state?.deviceToken),
        home: location.hash === '#home',
      };
    } catch {
      return { deviceId: '', hasToken: false, home: false };
    }
  });
}

async function waitForPairing(page, onDeviceId) {
  const deadline = Date.now() + 90_000;
  let pairErrors = [];
  let observedDeviceId = '';
  while (Date.now() < deadline) {
    const current = await readPairingState(page);
    if (current.deviceId && current.deviceId !== observedDeviceId) {
      observedDeviceId = current.deviceId;
      await onDeviceId(observedDeviceId);
    }
    if (current.deviceId && current.hasToken && current.home) {
      const homeReady = await page.locator('button[aria-label="设置"],button[aria-label="Settings"]').count();
      if (homeReady > 0) return current.deviceId;
    }
    pairErrors = await page.locator('.text-err').allTextContents().catch(() => []);
    if (pairErrors.length > 0) break;
    await sleep(250);
  }
  throw new Error(`Mobile pairing did not complete${pairErrors.length > 0 ? `: ${pairErrors.join(' | ').slice(0, 400)}` : ' (timeout)'}`);
}

async function launchMobileBrowser(args) {
  const { systemBrowserSpecs } = await import('./cdp.mjs');
  const specs = await systemBrowserSpecs();
  const errors = [];
  for (const spec of specs) {
    try {
      return await chromium.launch({ headless: true, executablePath: spec.exe, args });
    } catch (error) {
      errors.push(new Error(`${spec.label}: ${error?.message ?? error}`, { cause: error }));
    }
  }
  throw new AggregateError(errors, 'No installed Chrome/Edge/Chromium browser could start the mobile simulator');
}

/**
 * @param {{ profile?: string, screenshot?: boolean, pair?: boolean,
 *   onPage?: (page: import('playwright-core').Page, context: { desktopInstance: import('../../test/e2e/sdk/harness').HarnessInstance | undefined, paths: ReturnType<typeof profilePaths> }) => Promise<void> | void }} [options]
 * @returns {Promise<MobileSimState & { attached?: boolean }>}
 */
export async function mobileUp({ profile = 'default', screenshot = true, pair = false, onPage } = {}) {
  const paths = profilePaths(profile);
  await ensureSyntheticProfile(paths);
  const stateFilePath = stateFile(paths);
  const existing = await readJson(stateFilePath, undefined);
  let reuseVite;
  if (existing?.url && existing.vitePid && Number.isSafeInteger(existing.vitePid) && processAlive(existing.vitePid)) {
    if (!existing.viteIdentity) {
      throw new Error(`inconclusive: mobile Vite ${existing.vitePid} has no persisted identity`);
    }
    const current = await processIdentity(existing.vitePid);
    if (current !== existing.viteIdentity) {
      throw new Error(`inconclusive: mobile Vite ${existing.vitePid} identity mismatch`);
    }
    const alive = await fetch(existing.url, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
    if (alive?.ok && !pair && !onPage && !screenshot && !existing.deviceId) return { ...existing, attached: true, paired: false, screenshot: null };
    if (alive?.ok) reuseVite = existing;
    else await stopVite(existing.vitePid, existing.viteIdentity);
  }

  const desktopInstance = (pair || existing?.deviceId) ? await readLiveInstance(paths, { rendererReady: true }) : undefined;
  if ((pair || existing?.deviceId) && !desktopInstance) {
    throw new Error('A running desktop Harness is required to pair or revoke the previous mobile test device');
  }
  if (pair && desktopInstance.withRemote !== true) {
    throw new Error('Mobile pairing requires a desktop Harness started with --with-remote');
  }
  const port = reuseVite ? null : await freePort();
  const url = reuseVite?.url ?? `http://127.0.0.1:${port}/`;
  const env = reuseVite ? undefined : await harnessEnv(paths, port, port, false, { launcher: false });
  const vite = reuseVite ? undefined : spawn(process.execPath, [join(ROOT, 'mobile', 'node_modules', 'vite', 'bin', 'vite.js'), '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: join(ROOT, 'mobile'),
    env,
    detached: process.platform !== 'win32',
    stdio: 'ignore',
  });
  let viteIdentity = reuseVite?.viteIdentity;
  let retainedDeviceId = existing?.deviceId;
  let pairedDeviceId;
  let browser;
  let page;
  let mobileRun;
  let mobileRecordAttempted = false;
  if (desktopInstance) {
    mobileRun = await beginRun(paths, desktopInstance, pair ? 'mobile:pair' : 'mobile:up', { newRun: true });
  }
  try {
    if (retainedDeviceId) {
      await revokeDevice(desktopInstance, retainedDeviceId);
      retainedDeviceId = undefined;
    }
    if (vite) {
      viteIdentity = await processIdentity(vite.pid);
      if (!viteIdentity) throw new Error(`Cannot establish mobile Vite identity for pid ${vite.pid}`);
      await waitHttp(url);
    }
    const args = [];
    if (pair) {
      const { waitForRemoteReady } = await import('./remoteReady.mjs');
      await waitForRemoteReady(desktopInstance, paths);
      args.push(`--ignore-certificate-errors-spki-list=${await lanSpkiFingerprint(paths)}`);
    }
    if (process.platform === 'linux' && process.getuid?.() === 0) args.push('--no-sandbox');
    browser = await launchMobileBrowser(args);
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 1,
      isMobile: true,
      hasTouch: true,
      locale: 'zh-CN',
    });
    page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') pageErrors.push(message.text());
    });
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    if (!response?.ok()) throw new Error(`Mobile PWA navigation failed: HTTP ${response?.status() ?? 'unknown'}`);
    await page.waitForSelector('#root > *', { timeout: 60_000 });
    if (pageErrors.length > 0) throw new Error(`Mobile PWA renderer errors: ${pageErrors.join('; ')}`);
    /** @type {MobileSimState} */
    const state = {
      runId: nowId('mobile-sim'),
      url,
      vitePid: reuseVite?.vitePid ?? vite.pid,
      viteIdentity,
      mode: 'chromium-mobile-simulation (not a physical device)',
      screenshot: null,
      readySelector: '#root > *',
      paired: false,
      ...(mobileRun ? { evidenceRunId: mobileRun.runId } : {}),
      evidenceRunIds: [
        ...(existing?.evidenceRunIds ?? (existing?.evidenceRunId ? [existing.evidenceRunId] : [])),
        ...(mobileRun && existing?.evidenceRunId !== mobileRun.runId ? [mobileRun.runId] : []),
      ].filter((runId, index, all) => all.indexOf(runId) === index),
    };
    if (pair) {
      const { withCdp, callApi } = await import('./cdp.mjs');
      const { value: pairing } = await withCdp(desktopInstance, (desktopPage) => callApi(desktopPage, 'remoteGeneratePairing'));
      if (typeof pairing?.pairingCode !== 'string' || !pairing.pairingCode) {
        throw new Error('Desktop did not return a pairing code');
      }
      await page.locator('textarea').first().fill(pairing.pairingCode);
      await page.getByRole('button', { name: /开始连接|Connect/ }).click();
      pairedDeviceId = await waitForPairing(page, async (deviceId) => {
        pairedDeviceId = deviceId;
        retainedDeviceId = deviceId;
        await writeJsonAtomic(stateFilePath, { ...state, deviceId });
      });
      retainedDeviceId = pairedDeviceId;
      state.paired = true;
      state.deviceId = pairedDeviceId;
      await writeJsonAtomic(stateFilePath, state);
    }
    if (onPage) await onPage(page, { desktopInstance, paths });
    if (screenshot) {
      const dir = mobileRun ? join(mobileRun.dir, 'artifacts') : join(ROOT, '.dev', 'test-runs', state.runId, 'artifacts');
      await mkdir(dir, { recursive: true });
      const file = join(dir, 'mobile-sim.png');
      await page.screenshot({ path: file, fullPage: true });
      state.screenshot = mobileRun ? await recordArtifact(mobileRun, page, 'mobile-sim', { file, action: pair ? 'mobile:pair' : 'mobile:up' }) : file;
    }
    if (pageErrors.length > 0) throw new Error(`Mobile PWA renderer errors: ${pageErrors.join('; ')}`);
    state.title = await page.title();
    await writeJsonAtomic(stateFilePath, state);
    if (mobileRun) {
      mobileRecordAttempted = true;
      const recorded = await recordAction(mobileRun, pair ? 'mobile:pair' : 'mobile:up', async () => ({
        paired: state.paired,
        screenshot: state.screenshot,
      }));
      if (!recorded.ok) throw new Error(`Mobile evidence recording failed: ${(recorded.reasons ?? []).join(', ')}`);
    }
    await context.close();
    await browser.close();
    if (vite) vite.unref();
    if (mobileRun) {
      await markRunCoverage(mobileRun, 'mobile', {
        status: 'observed',
        via: state.mode,
        mobile: {
          status: 'observed',
          mode: state.mode,
          paired: state.paired === true,
          runId: state.runId,
          screenshot: state.screenshot,
          logAck: 'unavailable',
        },
      });
      await finishRun(mobileRun, true);
    }
    return state;
  } catch (error) {
    const cleanupErrors = [];
    if (mobileRun) {
      if (!mobileRecordAttempted) {
        mobileRecordAttempted = true;
        await recordAction(mobileRun, pair ? 'mobile:pair' : 'mobile:up', async () => { throw error; })
          .catch(() => undefined);
      }
      if (page) {
        await recordFailureArtifact(mobileRun, page, 'mobile-failure', { action: pair ? 'mobile:pair' : 'mobile:up' }).catch((cleanupError) => cleanupErrors.push(cleanupError));
      }
    }
    await browser?.close().catch((cleanupError) => cleanupErrors.push(cleanupError));
    if (pairedDeviceId) {
      await revokeDevice(desktopInstance, pairedDeviceId).then(
        () => { retainedDeviceId = undefined; },
        (cleanupError) => cleanupErrors.push(cleanupError),
      );
    }
    if (vite) {
      if (viteIdentity) await terminateProcessTree(vite.pid, viteIdentity).catch((cleanupError) => cleanupErrors.push(cleanupError));
      else if (vite.pid) await terminateUnverifiedProcess(vite.pid).catch((cleanupError) => cleanupErrors.push(cleanupError));
    }
    {
      const recovery = {
        ...(existing ?? {}),
        runId: existing?.runId ?? nowId('mobile-sim'),
        url,
        vitePid: reuseVite?.vitePid ?? vite?.pid,
        viteIdentity,
        mode: 'chromium-mobile-simulation (not a physical device)',
        screenshot: existing?.screenshot ?? null,
        readySelector: '#root > *',
        paired: false,
      };
      if (retainedDeviceId) recovery.deviceId = retainedDeviceId;
      else delete recovery.deviceId;
      await writeJsonAtomic(stateFilePath, recovery).catch((cleanupError) => cleanupErrors.push(cleanupError));
    }
    if (mobileRun) {
      await markRunCoverage(mobileRun, 'mobile', {
        status: 'degraded',
        reason: 'mobile-action-failed',
        mobile: { status: 'degraded', reason: 'mobile-action-failed', logAck: 'unavailable' },
      }).catch((cleanupError) => cleanupErrors.push(cleanupError));
      await finishRun(mobileRun, false).catch((cleanupError) => cleanupErrors.push(cleanupError));
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], 'Mobile Harness action and cleanup failed');
    }
    throw error;
  }
}

/** @param {{ profile?: string, skipRevoke?: boolean, preserveState?: boolean }} [options] @returns {Promise<{ ok: true }>} */
export async function mobileDown({ profile = 'default', skipRevoke = false, preserveState = false } = {}) {
  const paths = profilePaths(profile);
  const stateFilePath = stateFile(paths);
  const state = await readJson(stateFilePath, undefined);
  const errors = [];
  if (state?.deviceId && !skipRevoke) {
    const desktopInstance = await readLiveInstance(paths, { rendererReady: true }).catch((error) => {
      errors.push(error);
      return undefined;
    });
    if (desktopInstance) await revokeDevice(desktopInstance, state.deviceId).catch((error) => errors.push(error));
    else errors.push(new Error(`Cannot revoke mobile test device ${state.deviceId}: desktop Harness is not running`));
  }
  if (state?.vitePid) await stopVite(state.vitePid, state.viteIdentity).catch((error) => errors.push(error));
  const strictCleanup = !skipRevoke && !preserveState;
  if (strictCleanup) {
    await recordMobileCleanup(paths, state, errors).catch((error) => errors.push(error));
  }
  if (errors.length > 0) throw new AggregateError(errors, 'Mobile Harness cleanup failed; state was preserved for retry');
  if (!preserveState) await rm(stateFilePath, { force: true });
  return { ok: true };
}
