import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { chromium } from 'playwright-core';

import { assert, ROOT } from './common.mjs';

let bridgePromise;

async function bridge() {
  bridgePromise ??= (async () => {
    const esbuild = await import('esbuild');
    const outfile = join(ROOT, '.dev', 'harness-cache', 'bridge.mjs');
    await mkdir(join(ROOT, '.dev', 'harness-cache'), { recursive: true });
    await esbuild.build({
      entryPoints: [join(ROOT, 'scripts', 'harness', 'bridge-entry.ts')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      packages: 'external',
      alias: { '@shared': join(ROOT, 'src', 'shared') },
      outfile,
      logLevel: 'silent',
    });
    return import(`${pathToFileURL(outfile).href}?v=${Date.now()}`);
  })();
  return bridgePromise;
}

async function selectMainPage(browser) {
  const pages = browser.contexts().flatMap((context) => context.pages());
  const seen = [];
  for (const page of pages) {
    const url = page.url();
    seen.push(url);
    if (!url || url === 'about:blank' || url.includes('popup.html') || url.startsWith('devtools://') || url.startsWith('chrome://')) continue;
    const hasApi = await page.evaluate(() => typeof window.cyberslots === 'object' && window.cyberslots !== null).catch(() => false);
    if (hasApi) return page;
  }
  throw new Error(`No CyberSlots main renderer target found; pages=${seen.join(', ') || '(none)'}`);
}

export async function systemBrowserSpecs() {
  return (await bridge()).browserSpecs();
}

export async function withCdp(instance, fn) {
  assert(instance.cdpPort, 'CDP port is unavailable; start the Harness instance first');
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${instance.cdpPort}`, { timeout: 8000 });
  const errors = [];
  let cdp;
  try {
    const page = await selectMainPage(browser);
    const recentErrors = new Map();
    const recordError = (source, error, message) => {
      const text = String(message ?? '');
      const now = Date.now();
      const previous = recentErrors.get(text);
      if (previous && now - previous < 500) return;
      recentErrors.set(text, now);
      const normalized = error instanceof Error ? error : new Error(text || 'Renderer error');
      errors.push({ source, error: normalized });
    };
    page.on('pageerror', (error) => recordError('pageerror', error, error?.message ?? String(error)));
    cdp = await page.context().newCDPSession(page);
    await cdp.send('Runtime.enable').catch(() => undefined);
    const onException = (event) => {
      const details = event.exceptionDetails;
      const message =
        details?.exception?.description ??
        details?.exception?.value ??
        details?.text ??
        'Runtime.exceptionThrown';
      recordError('Runtime.exceptionThrown', new Error(String(message)), String(message));
    };
    cdp.on('Runtime.exceptionThrown', onException);
    try {
      const value = await fn(page, cdp, errors);
      return { value, errors };
    } catch (error) {
      error.harnessErrors = errors;
      throw error;
    } finally {
      cdp.off('Runtime.exceptionThrown', onException);
    }
  } finally {
    if (cdp) await cdp.detach().catch(() => undefined);
    await browser.close().catch(() => undefined);
  }
}

export async function callApi(page, method, args = []) {
  assert(!/^on[A-Z]/.test(method) && !['getPathForFile', 'logWrite', 'remoteQueueSync', 'remoteQueueConsumed', 'xagentComposerPresence'].includes(method), `Method is not invoke-safe: ${method}`);
  const result = await page.evaluate(async ({ methodName, methodArgs }) => {
    try {
      const target = window.cyberslots?.[methodName];
      if (typeof target !== 'function') return { ok: false, error: { name: 'TypeError', message: `Unknown CyberSlots API: ${methodName}` } };
      const value = await target(...methodArgs);
      return { ok: true, value };
    } catch (error) {
      return {
        ok: false,
        error: {
          name: error?.name ?? 'Error',
          message: error?.message ?? String(error),
          code: error?.code,
          stack: error?.stack,
        },
      };
    }
  }, { methodName: method, methodArgs: args });
  if (!result.ok) {
    const error = new Error(result.error?.message ?? `API ${method} failed`);
    error.name = result.error?.name ?? 'Error';
    const code = result.error?.code ?? /\[([A-Z][A-Z0-9_]+)\]/.exec(result.error?.message ?? '')?.[1];
    if (code !== undefined) error.code = code;
    throw error;
  }
  return result.value;
}

function axValue(value) {
  return value && typeof value === 'object' && 'value' in value ? value.value : value;
}

const snapshotStates = new WeakMap();

function snapshotStateFor(page, registry) {
  let state = snapshotStates.get(page);
  if (!state) {
    state = { registry, loaderId: '', backendByKey: new Map(), issuedFingerprints: new Map() };
    snapshotStates.set(page, state);
  } else if (state.registry !== registry) {
    state.registry = registry;
    state.backendByKey = new Map();
    state.issuedFingerprints = new Map();
  }
  return state;
}

async function collectSnapshot(page, state, isPasswordField) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const [{ nodes }, { frameTree }] = await Promise.all([
      cdp.send('Accessibility.getFullAXTree'),
      cdp.send('Page.getFrameTree'),
    ]);
    const loaderId = frameTree?.frame?.loaderId ?? 'unknown';
    const frameId = frameTree?.frame?.id ?? 'main';
    const { registry } = state;
    const persistedBundle = await page
      .evaluate(() => {
        let next = 0;
        try {
          next = Number(localStorage.getItem('__CS_HARNESS_UID_NEXT__') || 0);
        } catch {
          next = 0;
        }
        return { state: window.__CS_HARNESS_UID_STATE__ ?? null, next: Number.isSafeInteger(next) && next > 0 ? next : 0 };
      })
      .catch(() => null);
    let persisted = persistedBundle?.state;
    const storageNext = persistedBundle?.next ?? 0;
    const persistedNext = persisted && typeof persisted === 'object' && Number.isSafeInteger(persisted.next) && persisted.next > 0
      ? persisted.next
      : 0;
    registry.reserveNext(Math.max(storageNext, persistedNext));
    if (!persisted || typeof persisted !== 'object' || persisted.loaderId !== loaderId) {
      const carryNext = Math.max(registry.exportNext(), storageNext, persistedNext);
      persisted = { loaderId, entries: [], issued: [], next: carryNext };
      registry.reserveNext(carryNext);
      state.issuedFingerprints = new Map();
      state.backendByKey = new Map();
      registry.clear();
    } else if (state.loaderId !== loaderId) {
      state.issuedFingerprints = new Map();
      state.backendByKey = new Map();
      registry.clear();
    }
    state.loaderId = loaderId;
    if (Array.isArray(persisted.entries)) registry.restoreEntries(persisted.entries);
    if (state.issuedFingerprints.size === 0 && Array.isArray(persisted.issued)) {
      state.issuedFingerprints = new Map(persisted.issued);
    }
    const byId = new Map();
    const backendByKey = new Map();
    const seen = new Set();
    const issuedFingerprints = new Map(state.issuedFingerprints);
    const attrWhitelist = new Set([
      'checked', 'pressed', 'selected', 'disabled', 'expanded', 'required', 'readonly', 'focused', 'focusable',
      'level', 'autocomplete', 'placeholder', 'valuemin', 'valuemax', 'valuetext', 'orientation', 'modal',
      'current', 'haspopup', 'invalid', 'multiselectable', 'description', 'roledescription', 'ariaHidden', 'controls',
    ]);
    for (const ax of nodes.slice(0, 8000)) {
      if (ax.ignored) continue;
      const backendNodeId = ax.backendDOMNodeId;
      if (!backendNodeId) continue;
      const properties = Object.fromEntries((ax.properties ?? []).map((property) => [property.name, axValue(property.value)]));
      if (properties.ariaHidden === true || properties.ariaHidden === 'true') continue;
      const role = String(axValue(ax.role) ?? 'unknown');
      let inputType = properties.inputType ?? properties.type;
      if (!inputType && ['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(role)) {
        const described = await cdp.send('DOM.describeNode', { backendNodeId }).catch(() => undefined);
        const attrs = described?.node?.attributes ?? [];
        const typeIndex = attrs.indexOf('type');
        if (typeIndex >= 0) inputType = attrs[typeIndex + 1];
      }
      const key = `${frameId}@${loaderId}_${backendNodeId}`;
      const uid = registry.getOrAssign(key);
      const fingerprint = { role, name: String(axValue(ax.name) ?? ''), inputType };
      if (!issuedFingerprints.has(uid)) issuedFingerprints.set(uid, fingerprint);
      registry.setFingerprint(uid, fingerprint);
      seen.add(key);
      backendByKey.set(key, backendNodeId);
      const sensitive = isPasswordField(inputType, properties.protected);
      byId.set(ax.nodeId, {
        key,
        role,
        name: String(axValue(ax.name) ?? ''),
        ...(!sensitive && ax.value !== undefined ? { value: String(axValue(ax.value) ?? '') } : {}),
        sensitive,
        attrs: Object.fromEntries(Object.entries(properties).filter(([key, value]) => attrWhitelist.has(key) && ['string', 'number', 'boolean'].includes(typeof value))),
        children: [],
      });
    }
    const roots = [];
    for (const ax of nodes) {
      const node = byId.get(ax.nodeId);
      if (!node) continue;
      const parent = byId.get(ax.parentId);
      if (parent) parent.children.push(node);
      else roots.push(node);
    }
    registry.prune(seen);
    for (const uid of issuedFingerprints.keys()) {
      if (!registry.resolve(uid)) issuedFingerprints.delete(uid);
    }
    state.backendByKey = backendByKey;
    Object.defineProperty(backendByKey, 'issuedFingerprints', { value: issuedFingerprints, enumerable: false });
    Object.defineProperty(backendByKey, 'registry', { value: registry, enumerable: false });
    state.issuedFingerprints = issuedFingerprints;
    const persistedState = {
      loaderId,
      entries: registry.exportEntries(),
      issued: [...issuedFingerprints.entries()],
      next: registry.exportNext(),
    };
    await page
      .evaluate((value) => {
        window.__CS_HARNESS_UID_STATE__ = value;
        try {
          const prev = Number(localStorage.getItem('__CS_HARNESS_UID_NEXT__') || 0);
          if (!Number.isSafeInteger(prev) || value.next > prev) {
            localStorage.setItem('__CS_HARNESS_UID_NEXT__', String(value.next));
          }
        } catch {
          /* storage unavailable: page-global state still covers same-document calls */
        }
      }, persistedState)
      .catch(() => undefined);
    return { roots, collectedTruncated: nodes.length > 8000 };
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

export async function createUidRegistry() {
  const { UidRegistry } = await bridge();
  return new UidRegistry();
}

export async function snapshot(page, registry, options = {}) {
  const { isPasswordField, renderSnapshot } = await bridge();
  const state = snapshotStateFor(page, registry);
  const { roots, collectedTruncated } = await collectSnapshot(page, state, isPasswordField);
  const result = renderSnapshot(roots, state.registry, {
    maxChars: options.maxChars ?? 16_000,
    fullMaxChars: options.fullMaxChars ?? 60_000,
    valueMaxChars: options.valueMaxChars ?? 200,
    showBoxes: false,
    includeValues: options.includeValues === true,
    ...(options.targetUid ? { targetUid: options.targetUid } : {}),
  });
  const output = { ...result, truncated: result.truncated || result.fullTruncated === true || collectedTruncated };
  Object.defineProperty(output, 'backendByKey', { value: state.backendByKey, enumerable: false });
  Object.defineProperty(output, 'issuedFingerprints', { value: state.issuedFingerprints, enumerable: false });
  return output;
}

export async function searchCurrentSnapshot(current, query, options = {}) {
  const { searchSnapshot } = await bridge();
  const result = searchSnapshot(current.fullText ?? current.text, query, {
    regex: options.regex === true,
    contextLines: options.contextLines ?? 3,
    maxChars: options.maxChars ?? 8000,
  });
  return { ...result, truncated: current.truncated === true, fullTruncated: current.fullTruncated === true || current.truncated === true };
}

export async function findInSnapshot(page, registry, query, options = {}) {
  const current = await snapshot(page, registry, options);
  return searchCurrentSnapshot(current, query, options);
}

async function backendForUid(page, registry, backendByKey, uid) {
  const liveRegistry = backendByKey.registry ?? registry;
  const state = snapshotStateFor(page, liveRegistry);
  const { isPasswordField } = await bridge();
  await collectSnapshot(page, state, isPasswordField);
  const numericUid = Number(uid);
  const key = liveRegistry.resolve(numericUid);
  assert(key, `Stale uid=${uid}; element is no longer present, take a fresh snapshot`);
  const current = liveRegistry.fingerprintOf(numericUid);
  const issued = state.issuedFingerprints.get(numericUid);
  assert(
    current && issued && current.role === issued.role && current.name === issued.name && current.inputType === issued.inputType,
    `Stale uid=${uid}; element identity changed, take a fresh snapshot`,
  );
  const backendNodeId = state.backendByKey.get(key);
  assert(backendNodeId, `No DOM node for uid=${uid}`);
  return backendNodeId;
}

async function clickBackend(page, backendNodeId) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => undefined);
    const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId });
    const points = model?.content;
    assert(Array.isArray(points) && points.length === 8, `No clickable box for backendNodeId=${backendNodeId}`);
    const x = (points[0] + points[2] + points[4] + points[6]) / 4;
    const y = (points[1] + points[3] + points[5] + points[7]) / 4;
    await page.mouse.click(x, y);
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

export async function act(page, registry, backendByKey, action, args = []) {
  const { settleDomQuietDetailed } = await bridge();
  if (action === 'click' || action === 'fill') {
    const backendNodeId = await backendForUid(page, registry, backendByKey, args[0]);
    await clickBackend(page, backendNodeId);
    if (action === 'fill') {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
      await page.keyboard.insertText(String(args[1] ?? ''));
    }
  } else if (action === 'press') {
    await page.keyboard.press(String(args[0] ?? 'Enter'));
  } else if (action === 'click-css') {
    await page.click(String(args[0]), { timeout: 5000 });
  } else if (action === 'fill-css') {
    await page.locator(String(args[0])).fill(String(args[1] ?? ''), { timeout: 5000 });
  } else if (action === 'evaluate') {
    return page.evaluate(String(args[0]));
  } else {
    throw new Error(`Unknown action: ${action}`);
  }
  const quiet = await settleDomQuietDetailed(page, 600);
  if (!quiet.settled) throw new Error(`DOM did not settle: ${quiet.reason}`);
  return { ok: true, quiet };
}

export async function layoutLint(page, selector) {
  const { buildInjectableLintScript } = await import('../lib/layoutLintCore.mjs');
  const zoomFactor = await callApi(page, 'appZoomGet');
  if (typeof zoomFactor !== 'number' || !Number.isFinite(zoomFactor) || zoomFactor <= 0) {
    throw new Error('appZoomGet unavailable; refusing to run layout lint with unknown zoom');
  }
  const health = {
    ...(await page.evaluate(() => ({
      visibilityState: document.visibilityState,
      dpr: window.devicePixelRatio,
    }))),
    zoomFactor,
  };
  await page.evaluate(buildInjectableLintScript());
  const result = await page.evaluate(
    ({ sel, zoomFactor }) => {
      const root = sel ? document.querySelector(sel) : document.body;
      if (!root) return { ok: false, error: `selector not found: ${sel}`, violations: [], staleExemptions: [], stats: {} };
      return window.__CS_LAYOUT_LINT__(root, { zoomFactor });
    },
    { sel: selector, zoomFactor: health.zoomFactor },
  );
  const a1Implemented = Number.isInteger(result?.stats?.columnGroups);
  return {
    ...result,
    health,
    A1: a1Implemented ? 'implemented' : 'unavailable',
  };
}

export async function screenshot(page, file) {
  await mkdir(dirname(file), { recursive: true });
  await page.screenshot({ path: file, fullPage: false });
  return file;
}
