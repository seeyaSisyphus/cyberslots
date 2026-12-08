#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE = 'scripts/perf-hygiene-baseline.json';
const EXEMPTIONS = 'scripts/perf-hygiene-exemptions.json';
const SOURCE_ROOTS = ['src/main', 'src/shared', 'src/renderer/src', 'mobile/src'];
const SYNC_FS = new Set(['readFileSync', 'writeFileSync', 'appendFileSync', 'statSync', 'lstatSync', 'readdirSync', 'existsSync', 'mkdirSync', 'rmSync', 'unlinkSync', 'renameSync', 'copyFileSync', 'realpathSync', 'readlinkSync']);
const ARRAY_MAKERS = new Set(['filter', 'map', 'slice', 'sort', 'values', 'keys']);
const RESIDENT_FIELDS = new Set(['tail', 'events', 'lineText', 'progressLines']);
const DETACHED_WRITERS = new Set(['detachDisplayText', 'cutDetachedText', 'appendBoundedTailWindow', 'cutEnd', 'cutText', 'cutTail']);
const CONVERSATION_RE = /^(?:ChatView|MessageList|MessageItem|MessageBubble|SideChat[^/]*|Race[^/]*|TurnParts|TurnRail|TurnStats|Stream[^/]*|Permission[^/]*|Question[^/]*|Plan[^/]*|BackgroundRail|Workflow[^/]*|TaskCard|[^/]*Transcript[^/]*|Export[^/]*|Composer|SessionUsageChip|LiveSessionCard|MissionControlQuickZoom|SessionStreamBody)\.tsx$/u;
const STORE_SELECTOR_RE = /^use[A-Za-z0-9_]*Store$/u;
const CACHE_NAME_RE = /(?:Cache|Buffer|History|Snapshot)$/u;
const ALLOW_RE = /perf-hygiene-allow\[(P[1-7])\]:\s*(\S.*)/u;
const ISO_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/u;
const EXEMPTION_RULE_RE = /^P[1-7]-[a-z0-9-]+$/u;
const ARRAY_RECEIVER_RE = /(?:events|items|messages|entries|records|rows|lists?|arrays?|lines|frames|ops|tasks|files|sessions|values|chunks)$/iu;
const ARRAY_RESIDENT_FIELDS = new Set(['events', 'progressLines']);

function posix(value) {
  return value.split(path.sep).join('/');
}

function collectFiles(root) {
  const out = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = posix(path.join(rel, entry.name));
      if (entry.isDirectory()) walk(child);
      else if (/\.(?:ts|tsx)$/u.test(entry.name) && !/\.(?:test|spec)\.[^.]+$/u.test(entry.name)) out.push(child);
    }
  };
  for (const rel of SOURCE_ROOTS) walk(rel);
  return out.sort();
}

function isHotSelectorPath(rel) {
  return /(?:^|\/)(?:sidebar|mission)(?:\/|$)/iu.test(rel) || /(?:Sidebar|MissionControl|TopRails)[^/]*\.tsx$/u.test(rel);
}

function isConversationPath(rel) {
  if (rel.startsWith('src/main/') || rel.startsWith('src/shared/')) return true;
  if (/(?:^|\/)chatStore[^/]*\.ts$/u.test(rel) || /(?:^|\/)remoteStore[^/]*\.ts$/u.test(rel)) return true;
  if (/(?:desktopEventProjector|pendingMessages|sessionCardSummary|messageFold|messageOps|messageWindow)\.ts$/u.test(rel)) return true;
  if (/^src\/renderer\/src\/components\/mission\/(?:useViewportHydration|useSessionCardModel)\.ts$/u.test(rel)) return true;
  return CONVERSATION_RE.test(path.basename(rel));
}

function shortRule(rule) {
  return rule.slice(0, 2);
}

function allowed(sf, node, rule) {
  const text = sf.getFullText();
  const line = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf)).line;
  const context = text.split(/\r?\n/u).slice(Math.max(0, line - 2), line + 1).join('\n');
  const match = context.match(ALLOW_RE);
  return Boolean(match && match[1] === shortRule(rule) && match[2]?.trim());
}

function propertyName(node) {
  return ts.isPropertyAccessExpression(node) ? node.name.text : ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text : undefined;
}

function returnedExpressions(body) {
  if (!ts.isBlock(body)) return [body];
  const out = [];
  const visit = (node) => {
    if (ts.isReturnStatement(node) && node.expression) out.push(node.expression);
    ts.forEachChild(node, visit);
  };
  visit(body);
  return out;
}

function createsNewReference(expression) {
  const node = ts.isParenthesizedExpression(expression) ? expression.expression : expression;
  if (ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node)) return true;
  if (ts.isBinaryExpression(node) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
    return createsNewReference(node.right);
  }
  if (ts.isConditionalExpression(node)) return createsNewReference(node.whenTrue) || createsNewReference(node.whenFalse);
  if (!ts.isCallExpression(node)) return false;
  const name = propertyName(node.expression);
  return name !== undefined && ARRAY_MAKERS.has(name);
}

function isResidentField(node) {
  const name = ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : propertyName(node);
  return name !== undefined && RESIDENT_FIELDS.has(name);
}

function sliceCall(node, arrayTarget = false) {
  if (!ts.isCallExpression(node)) return false;
  const name = propertyName(node.expression);
  if (name === 'substring') return true;
  if (name !== 'slice' || node.arguments.length === 0 || arrayTarget) return false;
  const receiver = ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression) ? node.expression.expression : undefined;
  return !receiver || !(ts.isIdentifier(receiver) || ts.isPropertyAccessExpression(receiver) || ts.isElementAccessExpression(receiver)) || !ARRAY_RECEIVER_RE.test(ts.isIdentifier(receiver) ? receiver.text : propertyName(receiver) ?? '');
}

function detachedCall(node) {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && DETACHED_WRITERS.has(node.expression.text);
}

function retainedStringSlice(node, arrayTarget = false) {
  if (detachedCall(node)) return false;
  if (sliceCall(node, arrayTarget)) return true;
  let found = false;
  const visit = (child) => {
    if (found || detachedCall(child)) return;
    if (sliceCall(child, arrayTarget)) {
      found = true;
      return;
    }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(node, visit);
  return found;
}

function stringifyCall(node) {
  return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'JSON' && node.expression.name.text === 'stringify';
}

function nonScalarStringify(node) {
  if (!stringifyCall(node) || node.arguments.length === 0) return false;
  const arg = node.arguments[0];
  return !ts.isStringLiteral(arg) && !ts.isNumericLiteral(arg) && arg.kind !== ts.SyntaxKind.TrueKeyword && arg.kind !== ts.SyntaxKind.FalseKeyword && arg.kind !== ts.SyntaxKind.NullKeyword;
}

function invalidAllowDirectives(rel, sf) {
  const out = [];
  const lines = sf.getFullText().split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].includes('perf-hygiene-allow')) continue;
    const match = lines[index].match(ALLOW_RE);
    if (!match || !match[2]?.trim()) {
      out.push({ path: rel, rule: 'P0-invalid-allow-directive', signature: 'unbound perf-hygiene allow directive', line: index + 1 });
    }
  }
  return out;
}

function scanSource(rel, text) {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const violations = invalidAllowDirectives(rel, sf);
  const namedSelectors = new Map();
  for (const statement of sf.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) namedSelectors.set(statement.name.text, statement);
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) {
          namedSelectors.set(declaration.name.text, declaration.initializer);
        }
        if (ts.isIdentifier(declaration.name) && declaration.initializer && ts.isNewExpression(declaration.initializer)) {
          const init = declaration.initializer;
          const cacheNamed = CACHE_NAME_RE.test(declaration.name.text);
          const managedArea = rel.startsWith('src/main/') || rel.startsWith('src/shared/') || /(?:^|\/)store\//u.test(rel);
          if (cacheNamed && managedArea && ts.isIdentifier(init.expression) && init.expression.text === 'Map') {
            const signature = declaration.getText(sf).replace(/\s+/gu, ' ').trim().slice(0, 240);
            const position = ts.getLineAndCharacterOfPosition(sf, declaration.getStart(sf));
            if (!allowed(sf, declaration, 'P7-top-level-unbounded-cache')) {
              violations.push({ path: rel, rule: 'P7-top-level-unbounded-cache', signature, line: position.line + 1 });
            }
          }
        }
      }
    }
  }
  const add = (rule, node) => {
    if (allowed(sf, node, rule)) return;
    const signature = node.getText(sf).replace(/\s+/gu, ' ').trim().slice(0, 240);
    const position = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf));
    violations.push({ path: rel, rule, signature, line: position.line + 1 });
  };
  const selectorFunctions = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (!rel.startsWith('src/main/config/') && rel.startsWith('src/main/') && ((ts.isPropertyAccessExpression(callee) && SYNC_FS.has(callee.name.text)) || (ts.isIdentifier(callee) && SYNC_FS.has(callee.text)))) add('P1-hot-sync-fs', node);
      if (ts.isIdentifier(callee) && STORE_SELECTOR_RE.test(callee.text)) {
        const first = node.arguments[0];
        if (first && (ts.isArrowFunction(first) || ts.isFunctionExpression(first))) selectorFunctions.push(first);
        else if (first && ts.isIdentifier(first) && namedSelectors.has(first.text)) selectorFunctions.push(namedSelectors.get(first.text));
      }
      if (!isConversationPath(rel) && ((ts.isIdentifier(callee) && callee.text === 'pinHistory') || propertyName(callee) === 'pinHistory')) add('P3-nonfocus-pin-history', node);
      if ((rel.startsWith('src/main/') || rel.startsWith('src/shared/')) && ts.isPropertyAccessExpression(callee) && callee.name.text === 'push' && isResidentField(callee.expression)) {
        for (const arg of node.arguments) if (retainedStringSlice(arg)) add('P4-parent-string-retained', arg);
      }
      if (ts.isPropertyAccessExpression(callee) && ['get', 'set', 'has', 'add'].includes(callee.name.text)) {
        const key = node.arguments[0];
        if (key && nonScalarStringify(key)) add('P5-object-stringify-cache-key', key);
      }
      if (rel.startsWith('src/main/')) {
        if (ts.isIdentifier(callee) && callee.text === 'setInterval' && rel !== 'src/main/system/managedRuntime.ts') add('P6-unmanaged-interval', node);
        if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'ipcMain' && callee.name.text === 'handle' && rel !== 'src/main/util/ipcHandle.ts' && rel !== 'src/main/webbrowser/externalCapture.ts') add('P6-unmanaged-ipc-handle', node);
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'send' && ts.isPropertyAccessExpression(callee.expression) && callee.expression.name.text === 'webContents' && rel !== 'src/main/util/ipcSend.ts') add('P6-unmanaged-renderer-send', node);
      }
    }
    if (ts.isBinaryExpression(node) && (rel.startsWith('src/main/') || rel.startsWith('src/shared/'))) {
      if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken && isResidentField(node.left) && retainedStringSlice(node.right, ARRAY_RESIDENT_FIELDS.has(propertyName(node.left) ?? ''))) add('P4-parent-string-retained', node.right);
    }
    if (ts.isPropertyAssignment(node) && (rel.startsWith('src/main/') || rel.startsWith('src/shared/')) && isResidentField(node.name) && retainedStringSlice(node.initializer, ARRAY_RESIDENT_FIELDS.has(ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : ''))) {
      add('P4-parent-string-retained', node.initializer);
    }
    if (ts.isTemplateExpression(node)) {
      const parent = node.parent;
      const cacheKey = ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) && /(?:key|cache)$/iu.test(parent.name.text);
      if (cacheKey) for (const span of node.templateSpans) if (nonScalarStringify(span.expression)) add('P5-object-stringify-cache-key', span.expression);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const selector of selectorFunctions) {
    for (const expression of returnedExpressions(selector.body)) {
      if (createsNewReference(expression)) add('P2-unstable-selector', expression);
      if (isHotSelectorPath(rel) && expression.getText(sf).includes('pathKey') && /sessions\s*\.\s*some\s*\(/u.test(expression.getText(sf))) add('P2-hot-path-scan', expression);
    }
  }
  if (!isConversationPath(rel)) {
    const visitMessages = (node) => {
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'messages' && !(ts.isIdentifier(node.expression) && ['inbox', 'args'].includes(node.expression.text))) add('P3-nonfocus-messages', node);
      ts.forEachChild(node, visitMessages);
    };
    visitMessages(sf);
  }
  return violations;
}

function keyOf(entry) {
  return `${entry.path}|${entry.rule}|${entry.signature}`;
}

function grouped(entries) {
  const map = new Map();
  for (const entry of entries) {
    const key = keyOf(entry);
    const current = map.get(key);
    if (current) current.count += entry.count ?? 1;
    else map.set(key, { path: entry.path, rule: entry.rule, signature: entry.signature, count: entry.count ?? 1 });
  }
  return map;
}

function baselineProblems(current, baselineEntries) {
  const before = grouped(baselineEntries);
  const problems = [];
  for (const [key, entry] of grouped(current)) {
    const allowed = before.get(key)?.count ?? 0;
    if (entry.count > allowed) problems.push(`${key}（${allowed} → ${entry.count}）`);
  }
  return problems;
}

function loadBaseline(root) {
  const file = path.join(root, BASELINE);
  if (!existsSync(file)) return { version: 1, entries: [], maxAllowDirectives: 0, history: [] };
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed.entries)) throw new Error(`${BASELINE}: entries 必须是数组`);
  return { ...parsed, maxAllowDirectives: parsed.maxAllowDirectives ?? 0, history: parsed.history ?? [] };
}

function validateExemptions(entries, now = Date.now()) {
  const problems = [];
  const seen = new Set();
  const valid = [];
  if (!Array.isArray(entries)) return { problems: [`${EXEMPTIONS}: entries 必须是数组`], valid };
  for (const [index, entry] of entries.entries()) {
    const label = entry?.path ? `${entry.path}#${index + 1}` : `#${index + 1}`;
    let ok = true;
    for (const field of ['path', 'rule', 'signature', 'owner', 'reason']) {
      if (typeof entry?.[field] !== 'string' || !entry[field].trim()) {
        problems.push(`${label}: 临时豁免缺少有效 ${field}`);
        ok = false;
      }
    }
    const expiry = typeof entry?.expiresAt === 'string' && ISO_RE.test(entry.expiresAt) ? Date.parse(entry.expiresAt) : NaN;
    if (!Number.isFinite(expiry)) {
      problems.push(`${label}: expiresAt 不是有效 ISO 日期`);
      ok = false;
    } else if (expiry <= now) {
      problems.push(`${label}: 临时豁免已过期（${entry.expiresAt}）`);
      ok = false;
    }
    if (typeof entry?.rule === 'string' && !EXEMPTION_RULE_RE.test(entry.rule)) {
      problems.push(`${label}: rule 必须是完整的规则绑定 ID`);
      ok = false;
    }
    const key = entry ? `${entry.path}|${entry.rule}|${entry.signature}` : label;
    if (seen.has(key)) {
      problems.push(`${label}: 重复临时豁免`);
      ok = false;
    }
    seen.add(key);
    if (ok) valid.push(entry);
  }
  return { problems, valid };
}

function loadExemptions(root) {
  const file = path.join(root, EXEMPTIONS);
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed.entries)) throw new Error(`${EXEMPTIONS}: entries 必须是数组`);
  return parsed.entries;
}

function applyExemptions(violations, exemptions) {
  const validKeys = new Set(exemptions.map((entry) => `${entry.path}|${entry.rule}|${entry.signature}`));
  return violations.filter((entry) => !validKeys.has(keyOf(entry)));
}

function scanRepository(root, now = Date.now()) {
  const files = collectFiles(root);
  const rawViolations = [];
  let allowDirectives = 0;
  for (const rel of files) {
    const text = readFileSync(path.join(root, rel), 'utf8');
    allowDirectives += (text.match(new RegExp(ALLOW_RE.source, 'gu')) ?? []).length;
    rawViolations.push(...scanSource(rel, text));
  }
  const exemptionResult = validateExemptions(loadExemptions(root), now);
  return {
    files,
    violations: applyExemptions(rawViolations, exemptionResult.valid),
    allowDirectives,
    exemptionProblems: exemptionResult.problems,
    exemptionCount: exemptionResult.valid.length,
  };
}

function assertScanFiles(files) {
  if (files.length === 0) throw new Error('扫描面为空（目录缺失或读取失败），拒绝假绿');
}

function repositoryProblems(scan, baseline) {
  const permanent = [
    ...scan.violations.filter((entry) => entry.rule === 'P0-invalid-allow-directive').map((entry) => `${keyOf(entry)}（非法泛注解不得豁免）`),
    ...baseline.entries.filter((entry) => entry.rule === 'P0-invalid-allow-directive').map((entry) => `${keyOf(entry)}（非法基线必须清除）`),
  ];
  const problems = [...scan.exemptionProblems, ...baselineProblems(scan.violations, baseline.entries), ...permanent];
  if (scan.allowDirectives > baseline.maxAllowDirectives) problems.push(`maxAllowDirectives 超限（${baseline.maxAllowDirectives} → ${scan.allowDirectives}）`);
  return problems;
}

function selftest() {
  const cases = [
    ['P1 new feature', 'src/main/newFeature/a.ts', 'const x = fs.readFileSync(file);', 1],
    ['P1 annotation', 'src/main/newFeature/a.ts', '// perf-hygiene-allow[P1]: startup-only\nconst x = fs.readFileSync(file);', 0],
    ['P1 unbound annotation', 'src/main/newFeature/a.ts', '// perf-hygiene-allow: startup-only\nconst x = fs.readFileSync(file);', 2],
    ['P1 cold path', 'src/main/config/settings.ts', 'const x = fs.readFileSync(file);', 0],
    ['P2 any store', 'src/renderer/src/components/A.tsx', 'const x = useFooStore(s => s.items.filter(Boolean));', 1],
    ['P2 primitive', 'src/renderer/src/components/ScheduledView.tsx', 'const x = useChatStore(s => s.cronRuns.some(r => r.status === "running"));', 0],
    ['P2 primitive length', 'src/renderer/src/components/A.tsx', 'const x = useRemoteStore(s => s.sessions.filter(Boolean).length);', 0],
    ['P2 hot scan', 'src/renderer/src/components/sidebar/A.tsx', 'const x = useChatStore(s => s.sessions.some(x => pathKey(x.cwd) === key));', 1],
    ['P3 new panel', 'src/renderer/src/components/newPanel/Panel.tsx', 'const x = useChatStore(s => s.ui[id].messages);', 1],
    ['P3 allowed conversation', 'src/renderer/src/components/ChatView.tsx', 'const x = useChatStore(s => s.ui[id].messages);', 0],
    ['P3 member pinHistory', 'src/renderer/src/components/newPanel/Panel.tsx', 'useChatStore.getState().pinHistory(id);', 1],
    ['P3 identifier pinHistory', 'src/renderer/src/components/newPanel/Panel.tsx', 'const pinHistory = useChatStore(s => s.pinHistory); pinHistory(id);', 1],
    ['P3 inbox is not transcript', 'src/renderer/src/components/TowerRail.tsx', 'inbox.messages.map(render); args.messages.map(render);', 0],
    ['P3 settings not conversation', 'src/renderer/src/components/MessageSettingsDialog.tsx', 'const x = useChatStore(s => s.ui[id].messages);', 1],
    ['P4 shared array copy', 'src/shared/messageFold.ts', 'state.tail = items.slice();', 0],
    ['P4 bounded array slice', 'src/shared/messageFold.ts', 'state.events = events.slice(-50);', 0],
    ['P4 resident string slice', 'src/main/newFeature/b.ts', 'state.tail = input.slice(-40);', 1],
    ['P4 detached', 'src/main/newFeature/b.ts', 'state.tail = detachDisplayText(input.slice(-40));', 0],
    ['P4 push', 'src/main/newFeature/b.ts', 'state.tail.push(input.slice(-40));', 1],
    ['P4 chained retained slice', 'src/main/newFeature/b.ts', 'state.tail = input.slice(-40).trim();', 1],
    ['P4 object retained slice', 'src/main/newFeature/b.ts', 'const view = { tail: input.slice(-40) };', 1],
    ['P4 wrapped retained slice', 'src/main/newFeature/b.ts', 'state.tail = wrap(input.slice(-40));', 1],
    ['P4 arbitrary substring receiver', 'src/main/newFeature/b.ts', 'state.tail = buf.substring(0, 40);', 1],
    ['P4 arbitrary slice receiver', 'src/main/newFeature/b.ts', 'state.tail = str.slice(-40);', 1],
    ['P4 slice into lineText', 'src/main/newFeature/b.ts', 'state.lineText = s.slice(-40);', 1],
    ['P4 slice into tail buffer', 'src/main/newFeature/b.ts', 'state.tail.push(buf.slice(-40));', 1],
    ['P4 slice into text result', 'src/main/newFeature/b.ts', 'state.lineText = result.slice(-40);', 1],
    ['P4 bounded items slice', 'src/shared/messageFold.ts', 'state.events = items.slice(-50);', 0],
    ['P5 cache key', 'src/shared/messageFold.ts', 'cache.get(JSON.stringify(value));', 1],
    ['P5 journal allowed', 'src/main/engine/messageStore.ts', 'pending.push(JSON.stringify(op));', 0],
    ['P5 value stringify allowed', 'src/shared/messageFold.ts', 'cache.set(id, JSON.stringify(value));', 0],
    ['P6 interval', 'src/main/newFeature/b.ts', 'const timer = setInterval(fn, 1000);', 1],
    ['P6 managed interval', 'src/main/system/managedRuntime.ts', 'const timer = setInterval(fn, 1000);', 0],
    ['P6 ipc handle', 'src/main/newFeature/b.ts', 'ipcMain.handle("x", fn);', 1],
    ['P6 external capture', 'src/main/webbrowser/externalCapture.ts', 'ipcMain.handle("x", fn);', 0],
    ['P6 external capture exact path', 'src/main/nested/externalCapture.ts', 'ipcMain.handle("x", fn);', 1],
    ['P6 renderer send', 'src/main/newFeature/b.ts', 'win.webContents.send("x", value);', 1],
    ['P6 managed send', 'src/main/util/ipcSend.ts', 'win.webContents.send("x", value);', 0],
    ['P7 cache map', 'src/main/newFeature/b.ts', 'const fooCache = new Map();', 1],
    ['P7 initialized cache map', 'src/main/newFeature/b.ts', 'const fooCache = new Map([]);', 1],
    ['P7 authoritative map', 'src/main/newFeature/b.ts', 'const sessions = new Map();', 0],
    ['P7 scoped store map', 'mobile/src/store/demoStore.ts', 'const digestCache = new Map();', 1],
  ];
  const failures = [];
  for (const [label, rel, source, expected] of cases) {
    const actual = scanSource(rel, source).length;
    if (actual !== expected) failures.push(`${label}: expected ${expected}, got ${actual}`);
  }
  const before = [{ path: 'a.ts', rule: 'P1-hot-sync-fs', signature: 'x', count: 2 }];
  if (baselineProblems([{ path: 'a.ts', rule: 'P1-hot-sync-fs', signature: 'x', line: 1 }], before).length) failures.push('baseline tightening rejected');
  if (!baselineProblems([{ path: 'a.ts', rule: 'P1-hot-sync-fs', signature: 'x', line: 1 }, { path: 'a.ts', rule: 'P1-hot-sync-fs', signature: 'x', line: 2 }, { path: 'a.ts', rule: 'P1-hot-sync-fs', signature: 'x', line: 3 }], before).length) failures.push('baseline expansion accepted');
  const expired = validateExemptions([{ path: 'a.ts', rule: 'P1-hot-sync-fs', signature: 'x', owner: '', reason: '', expiresAt: '2020-01-01' }], Date.parse('2026-12-08'));
  if (expired.problems.length < 3) failures.push('invalid temporary exemption accepted');
  const invalidRule = validateExemptions([{ path: 'a.ts', rule: 'P1', signature: 'x', owner: 'me', reason: 'migration', expiresAt: '2099-01-01' }], Date.parse('2026-12-08'));
  if (!invalidRule.problems.some((problem) => problem.includes('rule')) || invalidRule.valid.length) failures.push('non-binding temporary rule accepted');
  const valid = validateExemptions([{ path: 'a.ts', rule: 'P1-hot-sync-fs', signature: 'x', owner: 'me', reason: 'migration', expiresAt: '2099-01-01' }], Date.parse('2026-12-08'));
  if (valid.problems.length || valid.valid.length !== 1) failures.push('valid temporary exemption rejected');
  const violation = { path: 'a.ts', rule: 'P1-hot-sync-fs', signature: 'x', line: 1 };
  if (applyExemptions([violation], valid.valid).length !== 0 || applyExemptions([violation], invalidRule.valid).length !== 1) failures.push('temporary exemptions not applied end-to-end');
  if (!repositoryProblems({ violations: [], allowDirectives: 2, exemptionProblems: [] }, { entries: [], maxAllowDirectives: 1 }).some((problem) => problem.includes('maxAllowDirectives'))) failures.push('maxAllowDirectives overflow accepted');
  if (!repositoryProblems({ violations: [], allowDirectives: 0, exemptionProblems: ['expired exemption'] }, { entries: [], maxAllowDirectives: 0 }).length) failures.push('invalid exemption accepted');
  if (!repositoryProblems({ violations: [], allowDirectives: 0, exemptionProblems: [] }, { entries: [{ path: 'a.ts', rule: 'P0-invalid-allow-directive', signature: 'x', count: 1 }], maxAllowDirectives: 0 }).length) failures.push('P0 baseline accepted');
  let emptyScanFailed = false;
  try { assertScanFiles([]); } catch { emptyScanFailed = true; }
  if (!emptyScanFailed) failures.push('empty scan was accepted');
  if (failures.length) {
    for (const failure of failures) console.error(`[perf-hygiene selftest] FAIL ${failure}`);
    return 1;
  }
  console.log(`[perf-hygiene] selftest OK（P1–P7 正反例 ${cases.length} 组 + 双态豁免 + 基线收紧/膨胀）`);
  return 0;
}

function writeBaseline(root, baseline, violations, allowDirectives, reason, acceptExpansion) {
  const entries = [...grouped(violations).values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b))).map((entry) => ({ ...entry, reason: 'grandfathered existing implementation' }));
  const history = [...(baseline.history ?? [])];
  if (acceptExpansion) history.push({ at: new Date().toISOString(), kind: 'accept-expansion', reason, entries: entries.length, allowDirectives });
  const maxAllowDirectives = acceptExpansion ? allowDirectives : Math.min(baseline.maxAllowDirectives ?? 0, allowDirectives);
  writeFileSync(path.join(root, BASELINE), `${JSON.stringify({ version: 1, entries, maxAllowDirectives, history }, null, 2)}\n`, 'utf8');
  return { entries, maxAllowDirectives };
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) process.exit(selftest());
  const update = args.includes('--update-baseline');
  const acceptExpansion = args.includes('--accept-expansion');
  const report = args.includes('--report');
  const reasonIndex = args.indexOf('--reason');
  const reason = reasonIndex >= 0 ? args[reasonIndex + 1] : undefined;
  const unknown = args.filter((arg, index) => arg !== '--update-baseline' && arg !== '--accept-expansion' && arg !== '--report' && arg !== '--reason' && index !== reasonIndex + 1);
  if (unknown.length) throw new Error(`未知参数：${unknown.join(' ')}`);
  if (acceptExpansion && !reason?.trim()) throw new Error('--accept-expansion 必须同时提供非空 --reason');
  if (update && acceptExpansion) throw new Error('--update-baseline 与 --accept-expansion 不得混用');
  const { files, violations, allowDirectives, exemptionProblems, exemptionCount } = scanRepository(ROOT);
  assertScanFiles(files);
  const baseline = loadBaseline(ROOT);
  const problems = repositoryProblems({ violations, allowDirectives, exemptionProblems }, baseline);
  console.log(`[perf-hygiene] 扫描 ${files.length} 个生产文件，检出 ${violations.length} 个语法落点，基线 ${baseline.entries.length} 个签名，规则绑定注解 ${allowDirectives}/${baseline.maxAllowDirectives}，临时豁免 ${exemptionCount} 条`);
  if (update || acceptExpansion) {
    if (acceptExpansion && (exemptionProblems.length > 0 || violations.some((entry) => entry.rule === 'P0-invalid-allow-directive'))) {
      console.error('[perf-hygiene] 拒绝扩面：非法泛注解、P0 基线或失效临时豁免不得被吞入基线');
      process.exit(1);
    }
    if (update && problems.length) {
      for (const problem of problems) console.error(`  ✗ ${problem}`);
      console.error('[perf-hygiene] 拒绝上调基线；规则扩面请显式使用 --accept-expansion --reason');
      process.exit(1);
    }
    const written = writeBaseline(ROOT, baseline, violations, allowDirectives, reason, acceptExpansion);
    console.log(`[perf-hygiene] 基线已写入 ${written.entries.length} 个签名，maxAllowDirectives=${written.maxAllowDirectives}${acceptExpansion ? '（显式扩容留痕）' : '（只减不增）'}`);
    return;
  }
  if (problems.length) {
    for (const problem of problems) console.error(`  ✗ ${problem}`);
    if (!report) process.exit(1);
  }
  console.log(`[perf-hygiene] ${report ? 'REPORT' : 'OK'}（无新增性能债；收紧旧债可运行 --update-baseline）`);
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) {
    console.error(`[perf-hygiene] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}

export { applyExemptions, baselineProblems, scanSource, validateExemptions };
