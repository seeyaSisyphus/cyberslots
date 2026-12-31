#!/usr/bin/env node
/**
 * browser-arch-guard — 内置浏览器 MCP 架构层级与纯度静态 AST 门禁（契约 205）。
 *
 * 强制守卫规则：
 *   B1 no-scattered-tool-defs  禁止在 src/main/browser/toolDefs/** 之外以字面量声明 *_TOOL_DEF
 *   B2 l0-pure                 L0 纯叶子默认拒绝一切非 L0 的 src/main/browser/** 导入（含 export ... from），
 *                              且零非 type-only 的 electron/playwright-core 依赖（含传递边）
 *   B2b l1-core-pure           L1-Core（artifactBroker.ts / toolResponse.ts / saveTarget.ts）仅允许依赖 L0/L1-Core，
 *                              禁止依赖 policy* / toolPipeline / browserExecuteGate 或任何 L2/L3 浏览器模块
 *   B3 gate-no-l3              策略与管线层（policy.ts / policyValidation.ts / policyGate.ts / toolPipeline.ts /
 *                              browserExecuteGate.ts）采用默认拒绝白名单，严禁 value-import / re-export 任何 L3 工具文件
 *   B4 l3-no-policy            非门禁文件对 ./policy / ./policyValidation / ./policyGate / ./toolPipeline /
 *                              ./browserExecuteGate 零 value import / re-export
 *   B5 single-write-broker     除 artifactBroker.ts（与严格 O_RDONLY 的 uploadPath.ts）外，src/main/browser/**
 *                              严禁出现任何全族写/删/改权限原语（含解构/别名/方括号/default/export/createRequire/
 *                              getBuiltinModule/atomicFile）、tmpdir()/os.tmpdir() 与 writeAtomicBinary
 *   B6 no-business-is-builtin-host 除 hostTypes.ts（定义）与 pageDriver.ts/builtinPageDriver.ts（Driver 工厂/实现）外，
 *                              src/main/browser/** 生产文件严禁导入或引用 isBuiltinHost（须统一经 PageDriver 端口）
 *
 * 用法：
 *   node scripts/browser-arch-guard.mjs            # 校验仓库（0 通过 / 1 违规）
 *   node scripts/browser-arch-guard.mjs --selftest # 合成正反例自检（契约 205）
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const BROWSER_DIR = 'src/main/browser';

const L0_FILES = new Set([
  'src/main/browser/toolSpec.ts',
  'src/main/browser/inlineUploadArgs.ts',
  'src/main/browser/screenshotArgs.ts',
  'src/main/browser/emulateArgs.ts',
  'src/main/browser/argValidation.ts',
  'src/main/browser/toolResult.ts',
  'src/main/browser/errorEnvelope.ts',
  'src/main/browser/keyAlias.ts',
  'src/main/browser/scopedGrant.ts',
  'src/main/browser/browserAutoPolicy.ts',
  'src/main/browser/budget.ts',
  'src/main/browser/policyRedaction.ts',
  'src/main/browser/approvalText.ts',
  'src/main/browser/actionDeltaHeader.ts',
  'src/main/browser/actionReceipt.ts',
  'src/main/browser/actionTargetEcho.ts',
  'src/main/browser/navArgs.ts',
  'src/main/browser/storageArgs.ts',
  'src/main/browser/consoleSourceKind.ts',
  'src/main/browser/inputClickOptions.ts',
  'src/main/browser/mockRouteSpec.ts',
  'src/main/browser/mockSafety.ts',
  'src/main/browser/mockContinueHeaders.ts',
  'src/main/browser/evalWrap.ts',
  'src/main/browser/snapshotWire.ts',
]);

const L1_CORE_FILES = new Set([
  'src/main/browser/artifactBroker.ts',
  'src/main/browser/browserPath.ts',
  'src/main/browser/toolResponse.ts',
  'src/main/browser/saveTarget.ts',
]);

const PURE_POLICY_FILES = new Set([
  'src/main/browser/policy.ts',
  'src/main/browser/policyValidation.ts',
  'src/main/browser/policyGate.ts',
]);

const PIPELINE_GATE_FILES = new Set([
  'src/main/browser/toolPipeline.ts',
  'src/main/browser/browserExecuteGate.ts',
]);

const POLICY_GATE_FILES = new Set([...PURE_POLICY_FILES, ...PIPELINE_GATE_FILES]);

/** ToolPipeline 允许依赖的 L2 会话/锁/身份/只读上传准入基础设施（其余所有 browser 文件默认视作 L3 禁止依赖）。 */
const PIPELINE_ALLOWED_L2_FILES = new Set([
  'src/main/browser/sessionGate.ts',
  'src/main/browser/sessionBucket.ts',
  'src/main/browser/pageRuntimeSession.ts',
  'src/main/browser/actionScope.ts',
  'src/main/browser/builtinTargetPlan.ts',
  'src/main/browser/hostTypes.ts',
  'src/main/browser/pageDriver.ts',
  'src/main/browser/uploadPath.ts',
  'src/main/browser/browserSecretTaintGuard.ts',
  'src/main/browser/secretCredentialStore.ts',
  'src/main/browser/certApproval.ts',
  'src/main/browser/scopedGrantResolver.ts',
]);

/** B6 允许直接引用/定义 `isBuiltinHost` 的唯一边界（定义 + Driver 工厂/实现）。 */
const IS_BUILTIN_HOST_ALLOWED_FILES = new Set([
  'src/main/browser/hostTypes.ts',
  'src/main/browser/pageDriver.ts',
  'src/main/browser/builtinPageDriver.ts',
]);

/** B6 允许直接比对 `*.mode === 'builtin'` 的唯一边界（定义 + 工厂 + Driver 实现）。 */
const BUILTIN_MODE_CHECK_ALLOWED_FILES = new Set([
  ...IS_BUILTIN_HOST_ALLOWED_FILES,
  'src/main/browser/hostFactory.ts',
]);

const POLICY_ALLOWED_CONSUMERS = new Set([
  ...POLICY_GATE_FILES,
  'src/main/browser/BrowserService.ts',
]);

const POLICY_TARGET_FILES = new Set([...POLICY_GATE_FILES]);

const WRITE_BROKER_FILE = 'src/main/browser/artifactBroker.ts';
const READONLY_OPEN_ONLY_FILE = 'src/main/browser/uploadPath.ts';
const FORBIDDEN_UTIL_WRITE_FILES = new Set(['src/main/util/atomicFile.ts']);

const FORBIDDEN_WRITE_FS_SYMBOLS = new Set([
  'writeFile',
  'writeFileSync',
  'appendFile',
  'appendFileSync',
  'rename',
  'renameSync',
  'createWriteStream',
  'mkdir',
  'mkdirSync',
  'mkdtemp',
  'mkdtempSync',
  'mkdtempDisposableSync',
  'link',
  'linkSync',
  'copyFile',
  'copyFileSync',
  'cp',
  'cpSync',
  'symlink',
  'symlinkSync',
  'truncate',
  'truncateSync',
  'ftruncate',
  'ftruncateSync',
  'write',
  'writeSync',
  'writev',
  'writevSync',
  'rm',
  'rmSync',
  'unlink',
  'unlinkSync',
  'rmdir',
  'rmdirSync',
  'chmod',
  'chmodSync',
]);

const OPEN_FS_SYMBOLS = new Set(['open', 'openSync']);
const READONLY_OPEN_FLAGS = new Set(['O_RDONLY', 'O_NOFOLLOW', 'O_NONBLOCK', 'O_CLOEXEC']);
const FS_SYNC_READONLY_ALLOWLIST = new Set([
  'existsSync',
  'statSync',
  'lstatSync',
  'fstatSync',
  'readFileSync',
  'readSync',
  'closeSync',
  'constants',
]);
const FS_PROMISES_READONLY_ALLOWLIST = new Set(['lstat', 'stat', 'realpath', 'readFile']);
const OS_SAFE_ALLOWLIST = new Set(['platform', 'arch', 'homedir', 'EOL']);

const FS_SYNC_SPECS = new Set(['fs', 'node:fs']);
const FS_PROMISES_SPECS = new Set(['fs/promises', 'node:fs/promises']);
const FS_MODULE_SPECS = new Set([...FS_SYNC_SPECS, ...FS_PROMISES_SPECS]);
const OS_MODULE_SPECS = new Set(['os', 'node:os']);
const MODULE_PKG_SPECS = new Set(['module', 'node:module']);

function isL0File(rel) {
  return (
    L0_FILES.has(rel) ||
    rel.startsWith('src/main/browser/toolDefs/') ||
    rel.startsWith('src/main/browser/toolArgSpecs/')
  );
}

function isBrowserLocalFile(rel) {
  return rel.startsWith(`${BROWSER_DIR}/`);
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function isProductTs(rel) {
  if (!/\.(ts|tsx|mts|cts)$/.test(rel)) return false;
  if (/\.d\.(ts|mts|cts)$/.test(rel)) return false;
  if (/\.(test|spec)\./.test(rel)) return false;
  if (/(^|\/)(__fixtures__|fixtures|node_modules)\//.test(rel)) return false;
  return true;
}

function isTestTs(rel) {
  return /\.(ts|tsx|mts|cts)$/.test(rel) && /\.(test|spec)\./.test(rel);
}

function walkFiles(root, dirRel) {
  const product = [];
  let skippedTests = 0;
  function visit(rel) {
    const abs = path.join(root, rel);
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? err.code : 'ERR';
      throw new Error(`无法读取扫描目录 ${rel} (${code})，拒绝静默跳过`);
    }
    for (const ent of entries) {
      const child = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules') continue;
        visit(child);
      } else if (ent.isFile()) {
        if (isTestTs(child)) skippedTests++;
        else if (isProductTs(child)) product.push(child);
      }
    }
  }
  visit(dirRel);
  product.sort();
  return { product, skippedTests };
}

function resolveImportTarget(root, fromRel, spec) {
  if (!spec) return { kind: 'unknown', target: spec };
  if (spec === 'electron' || spec.startsWith('electron/')) return { kind: 'pkg', target: 'electron' };
  if (spec === 'playwright-core' || spec.startsWith('playwright-core/')) return { kind: 'pkg', target: 'playwright-core' };
  if (spec.startsWith('@shared/')) {
    return resolveLocalPath(root, `src/shared/${spec.slice('@shared/'.length)}`);
  }
  if (!spec.startsWith('.')) return { kind: 'pkg', target: spec };
  const fromDir = path.posix.dirname(fromRel);
  const joined = path.posix.normalize(path.posix.join(fromDir, spec));
  return resolveLocalPath(root, joined);
}

function resolveLocalPath(root, relRaw) {
  const stripped = relRaw.replace(/\.(?:js|mjs|cjs|jsx)$/u, '');
  const bases = stripped !== relRaw ? [relRaw, stripped] : [relRaw];
  const candidates = [];
  for (const base of bases) {
    candidates.push(
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.mts`,
      `${base}.cts`,
      `${base}/index.ts`,
      `${base}/index.tsx`,
    );
  }
  for (const cand of candidates) {
    const full = path.join(root, cand);
    try {
      if (!cand.endsWith('/') && statSync(full).isFile()) {
        return { kind: 'file', target: toPosix(cand) };
      }
    } catch {
      /* ENOENT */
    }
  }
  return { kind: 'file', target: `${stripped}.ts` };
}

function staticStringValue(node) {
  const n = unwrapParens(node);
  if (!n) return undefined;
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
    return n.text;
  }
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticStringValue(n.left);
    const right = staticStringValue(n.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  return undefined;
}

function unwrapParens(node) {
  let cur = node;
  while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

/** 严格验证 uploadPath.ts openSync(path, flags) 的 flags 仅由从 node:fs 导入的 constants.O_* 只读常量构成且必含 O_RDONLY。 */
function validateReadonlyOpenFlags(expr, constantsLocals) {
  let sawRdonly = false;
  function check(node) {
    const n = unwrapParens(node);
    if (!n) return false;
    if (ts.isBinaryExpression(n)) {
      if (n.operatorToken.kind === ts.SyntaxKind.BarToken) {
        return check(n.left) && check(n.right);
      }
      if (n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
        // 允许 `(constants.O_NOFOLLOW ?? 0)` 兼容 Windows
        const right = unwrapParens(n.right);
        return check(n.left) && ts.isNumericLiteral(right) && Number(right.text) === 0;
      }
      return false;
    }
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && constantsLocals.has(n.expression.text)) {
      const prop = n.name.text;
      if (!READONLY_OPEN_FLAGS.has(prop)) return false;
      if (prop === 'O_RDONLY') sawRdonly = true;
      return true;
    }
    return false;
  }
  return check(expr) && sawRdonly;
}

function analyzeFile(root, rel) {
  const abs = path.join(root, rel);
  const src = readFileSync(abs, 'utf8');
  const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true);
  const valueEdges = [];
  const toolDefDecls = [];
  const writeViolations = [];
  const fsNamespaces = new Set();
  const osNamespaces = new Set();
  const fsOpenLocals = new Set();
  const fsConstantsLocals = new Set();
  const tmpdirLocals = new Set();
  const createRequireLocals = new Set();
  const customRequireFns = new Set();
  const hostTypesNamespaces = new Set();
  const toolDefImportedLocals = new Set();
  const dynamicEdgeViolations = [];
  const builtinHostViolations = [];
  const builtinModeViolations = [];

  function lineOf(node) {
    return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  }

  function isFsReceiver(expr) {
    const n = unwrapParens(expr);
    if (!n) return false;
    if (ts.isIdentifier(n) && fsNamespaces.has(n.text)) return true;
    if (
      ts.isPropertyAccessExpression(n) &&
      n.name.text === 'promises' &&
      ts.isIdentifier(n.expression) &&
      fsNamespaces.has(n.expression.text)
    ) {
      return true;
    }
    if (
      ts.isElementAccessExpression(n) &&
      staticStringValue(n.argumentExpression) === 'promises' &&
      ts.isIdentifier(n.expression) &&
      fsNamespaces.has(n.expression.text)
    ) {
      return true;
    }
    return false;
  }

  function isOsReceiver(expr) {
    const n = unwrapParens(expr);
    return Boolean(n && ts.isIdentifier(n) && osNamespaces.has(n.text));
  }

  function checkDynamicModuleSpec(spec, line, via) {
    if (FS_MODULE_SPECS.has(spec)) {
      writeViolations.push({
        line,
        detail: `禁止在 artifactBroker.ts 之外通过 ${via} 加载 ${spec}`,
      });
    } else if (OS_MODULE_SPECS.has(spec)) {
      writeViolations.push({
        line,
        detail: `禁止在 src/main/browser/** 通过 ${via} 加载 ${spec}（防绕过 tmpdir 门禁）`,
      });
    }
  }

  function checkForbiddenMember(recv, prop, node, textDesc) {
    if (!prop) return;
    if (prop === 'tmpdir' && isOsReceiver(recv)) {
      writeViolations.push({
        line: lineOf(node),
        detail: `禁止访问或调用 ${textDesc}（请改用 ArtifactBroker 隔离目录）`,
      });
      return;
    }
    if (isFsReceiver(recv)) {
      if (FORBIDDEN_WRITE_FS_SYMBOLS.has(prop) || OPEN_FS_SYMBOLS.has(prop)) {
        writeViolations.push({
          line: lineOf(node),
          detail: `禁止在 artifactBroker.ts 之外访问或调用写盘原语 ${textDesc}`,
        });
      }
    }
  }

  function visit(node) {
    // 1. Static import declarations
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      const clause = node.importClause;
      let isTypeOnly = false;
      if (clause) {
        if (clause.isTypeOnly) {
          isTypeOnly = true;
        } else if (
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          isTypeOnly = true;
        }
      }
      if (!isTypeOnly) {
        const resolved = resolveImportTarget(root, rel, spec);
        valueEdges.push({
          spec,
          resolved,
          line: lineOf(node),
          kind: 'import',
        });

        if (resolved.kind === 'file' && resolved.target.startsWith('src/main/browser/toolDefs/') && clause?.namedBindings) {
          if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              if (!el.isTypeOnly) toolDefImportedLocals.add(el.name.text);
            }
          }
        }
        if (resolved.kind === 'file' && resolved.target === 'src/main/browser/hostTypes.ts' && clause?.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            hostTypesNamespaces.add(clause.namedBindings.name.text);
          }
        }
        if (resolved.kind === 'file' && FORBIDDEN_UTIL_WRITE_FILES.has(resolved.target)) {
          writeViolations.push({
            line: lineOf(node),
            detail: `禁止在 artifactBroker.ts 之外导入 ${resolved.target}（绕过统一写盘网关）`,
          });
        }

        // Track node:fs / node:fs/promises / node:os / node:module bindings for B5 (default-deny allowlist)
        if (FS_MODULE_SPECS.has(spec)) {
          if (!clause) {
            writeViolations.push({
              line: lineOf(node),
              detail: `禁止副作用导入 ${spec}`,
            });
          } else {
            if (clause.name) {
              fsNamespaces.add(clause.name.text);
              writeViolations.push({
                line: lineOf(clause.name),
                detail: `禁止在 artifactBroker.ts 之外默认导入 ${spec}（请改用显式只读具名导入）`,
              });
            }
            if (clause.namedBindings) {
              if (ts.isNamespaceImport(clause.namedBindings)) {
                fsNamespaces.add(clause.namedBindings.name.text);
                writeViolations.push({
                  line: lineOf(clause.namedBindings),
                  detail: `禁止在 artifactBroker.ts 之外命名空间导入 ${spec}（请改用显式只读具名导入）`,
                });
              } else if (ts.isNamedImports(clause.namedBindings)) {
                const allowlist = FS_PROMISES_SPECS.has(spec)
                  ? FS_PROMISES_READONLY_ALLOWLIST
                  : FS_SYNC_READONLY_ALLOWLIST;
                for (const el of clause.namedBindings.elements) {
                  if (el.isTypeOnly) continue;
                  const orig = el.propertyName ? el.propertyName.text : el.name.text;
                  const local = el.name.text;
                  if (orig === 'default' || orig === 'promises') {
                    fsNamespaces.add(local);
                    writeViolations.push({
                      line: lineOf(el),
                      detail: `禁止在 artifactBroker.ts 之外导入 ${spec}.${orig}`,
                    });
                  } else if (orig === 'constants' && FS_SYNC_SPECS.has(spec)) {
                    fsConstantsLocals.add(local);
                  } else if (orig === 'openSync' && FS_SYNC_SPECS.has(spec) && rel === READONLY_OPEN_ONLY_FILE) {
                    fsOpenLocals.add(local);
                  } else if (FORBIDDEN_WRITE_FS_SYMBOLS.has(orig) || OPEN_FS_SYMBOLS.has(orig)) {
                    writeViolations.push({
                      line: lineOf(el),
                      detail: `禁止在 artifactBroker.ts 之外导入写盘/打开原语 ${spec}.${orig}`,
                    });
                  } else if (!allowlist.has(orig)) {
                    writeViolations.push({
                      line: lineOf(el),
                      detail: `禁止在 artifactBroker.ts 之外导入非只读白名单符号 ${spec}.${orig}`,
                    });
                  }
                }
              }
            }
          }
        }
        if (OS_MODULE_SPECS.has(spec)) {
          if (!clause) {
            writeViolations.push({
              line: lineOf(node),
              detail: `禁止副作用导入 ${spec}`,
            });
          } else {
            if (clause.name) {
              osNamespaces.add(clause.name.text);
              writeViolations.push({
                line: lineOf(clause.name),
                detail: `禁止在 src/main/browser/** 默认导入 ${spec}（防绕过 tmpdir 门禁）`,
              });
            }
            if (clause.namedBindings) {
              if (ts.isNamespaceImport(clause.namedBindings)) {
                osNamespaces.add(clause.namedBindings.name.text);
                writeViolations.push({
                  line: lineOf(clause.namedBindings),
                  detail: `禁止在 src/main/browser/** 命名空间导入 ${spec}（防绕过 tmpdir 门禁）`,
                });
              } else if (ts.isNamedImports(clause.namedBindings)) {
                for (const el of clause.namedBindings.elements) {
                  if (el.isTypeOnly) continue;
                  const orig = el.propertyName ? el.propertyName.text : el.name.text;
                  const local = el.name.text;
                  if (orig === 'default') {
                    osNamespaces.add(local);
                    writeViolations.push({
                      line: lineOf(el),
                      detail: `禁止在 src/main/browser/** 导入 ${spec}.default`,
                    });
                  } else if (orig === 'tmpdir') {
                    tmpdirLocals.add(local);
                    writeViolations.push({
                      line: lineOf(el),
                      detail: `禁止在 src/main/browser/** 使用 ${spec}.tmpdir()（须统一走 ArtifactBroker 隔离目录）`,
                    });
                  } else if (!OS_SAFE_ALLOWLIST.has(orig)) {
                    writeViolations.push({
                      line: lineOf(el),
                      detail: `禁止在 src/main/browser/** 导入非白名单符号 ${spec}.${orig}`,
                    });
                  }
                }
              }
            }
          }
        }
        if (MODULE_PKG_SPECS.has(spec)) {
          writeViolations.push({
            line: lineOf(node),
            detail: `禁止在 artifactBroker.ts 之外导入 ${spec}（防 createRequire 等绕过写盘门禁）`,
          });
          if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue;
              const orig = el.propertyName ? el.propertyName.text : el.name.text;
              if (orig === 'createRequire') createRequireLocals.add(el.name.text);
            }
          }
        }
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const orig = el.propertyName ? el.propertyName.text : el.name.text;
            if (orig === 'writeAtomicBinary') {
              writeViolations.push({
                line: lineOf(el),
                detail: '禁止引用已废弃的 writeAtomicBinary（请改用 artifactBroker.writeAtomic）',
              });
            }
          }
        }
      }
    }

    // 2. Re-export declarations (`export ... from "..."`) — counted as value edge unless `export type`
    if (ts.isExportDeclaration(node)) {
      if (!node.moduleSpecifier && !node.isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          if (!el.isTypeOnly && /_TOOL_DEF$/.test(el.name.text)) {
            const localName = el.propertyName ? el.propertyName.text : el.name.text;
            if (!toolDefImportedLocals.has(localName)) {
              toolDefDecls.push({ name: el.name.text, line: lineOf(el) });
            }
          }
        }
      }
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      let isTypeOnly = node.isTypeOnly;
      if (
        !isTypeOnly &&
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        isTypeOnly = true;
      }
      if (!isTypeOnly) {
        const spec = node.moduleSpecifier.text;
        const resolved = resolveImportTarget(root, rel, spec);
        valueEdges.push({
          spec,
          resolved,
          line: lineOf(node),
          kind: 'reexport',
        });
        // B1: 跨模块重导出 *_TOOL_DEF 仅允许来源为 toolDefs/（或 toolSpec.ts 的既定转口），禁止从外部文件别名导出第二声明源
        if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          const fromToolDefs =
            resolved.kind === 'file' &&
            (resolved.target.startsWith('src/main/browser/toolDefs/') ||
              resolved.target === 'src/main/browser/toolSpec.ts');
          if (!fromToolDefs) {
            for (const el of node.exportClause.elements) {
              if (!el.isTypeOnly && /_TOOL_DEF$/.test(el.name.text)) {
                toolDefDecls.push({ name: el.name.text, line: lineOf(el) });
              }
            }
          }
        }
        if (FS_MODULE_SPECS.has(spec) || OS_MODULE_SPECS.has(spec)) {
          writeViolations.push({
            line: lineOf(node),
            detail: `禁止重导出 ${spec} 绕过统一写盘门禁`,
          });
        }
        if (resolved.kind === 'file' && FORBIDDEN_UTIL_WRITE_FILES.has(resolved.target)) {
          writeViolations.push({
            line: lineOf(node),
            detail: `禁止重导出 ${resolved.target} 绕过统一写盘门禁`,
          });
        }
      }
    }

    // 3. Variable declarations: destructuring / aliasing of fs/os/openSync/createRequire & B1 *_TOOL_DEF
    if (ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name) && /_TOOL_DEF$/.test(node.name.text)) {
        toolDefDecls.push({ name: node.name.text, line: lineOf(node) });
      }
      if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          const propName = el.propertyName
            ? ts.isIdentifier(el.propertyName)
              ? el.propertyName.text
              : staticStringValue(el.propertyName)
            : ts.isIdentifier(el.name)
              ? el.name.text
              : undefined;
          if (propName === 'getBuiltinModule') {
            writeViolations.push({
              line: lineOf(el),
              detail: '禁止解构 getBuiltinModule（防绕过写盘门禁）',
            });
          }
        }
      }
      if (ts.isIdentifier(node.name) && node.name.text === 'writeAtomicBinary') {
        writeViolations.push({
          line: lineOf(node),
          detail: '禁止声明 writeAtomicBinary（请统一收口至 artifactBroker.writeAtomic）',
        });
      }
      if (node.initializer) {
        const init = unwrapParens(node.initializer);
        // Track alias of fs/fs.promises/os namespace: const fsp = fs.promises; const myFs = fs;
        if (ts.isIdentifier(node.name)) {
          if (isFsReceiver(init)) fsNamespaces.add(node.name.text);
          else if (isOsReceiver(init)) osNamespaces.add(node.name.text);
          else if (ts.isIdentifier(init) && fsOpenLocals.has(init.text)) {
            writeViolations.push({
              line: lineOf(node),
              detail: `禁止为 ${init.text} 创建别名变量 ${node.name.text}（防绕过只读 O_RDONLY 校验）`,
            });
          } else if (
            ts.isCallExpression(init) &&
            ts.isIdentifier(init.expression) &&
            createRequireLocals.has(init.expression.text)
          ) {
            customRequireFns.add(node.name.text);
          }
        }
        // Track destructuring: const { writeFileSync, promises } = fs; const { tmpdir } = os;
        if (ts.isObjectBindingPattern(node.name)) {
          if (isFsReceiver(init)) {
            for (const el of node.name.elements) {
              const propName = el.propertyName
                ? ts.isIdentifier(el.propertyName)
                  ? el.propertyName.text
                  : staticStringValue(el.propertyName)
                : ts.isIdentifier(el.name)
                  ? el.name.text
                  : undefined;
              if (propName === 'promises' && ts.isIdentifier(el.name)) {
                fsNamespaces.add(el.name.text);
              } else if (propName && (FORBIDDEN_WRITE_FS_SYMBOLS.has(propName) || OPEN_FS_SYMBOLS.has(propName))) {
                writeViolations.push({
                  line: lineOf(el),
                  detail: `禁止在 artifactBroker.ts 之外从 fs 解构写盘原语 ${propName}`,
                });
              }
            }
          } else if (isOsReceiver(init)) {
            for (const el of node.name.elements) {
              const propName = el.propertyName
                ? ts.isIdentifier(el.propertyName)
                  ? el.propertyName.text
                  : staticStringValue(el.propertyName)
                : ts.isIdentifier(el.name)
                  ? el.name.text
                  : undefined;
              if (propName === 'tmpdir') {
                writeViolations.push({
                  line: lineOf(el),
                  detail: '禁止从 os 解构 tmpdir（请改用 ArtifactBroker 隔离目录）',
                });
              }
            }
          }
        }
      }
    }

    // 3b. Assignment to *_TOOL_DEF (closes `let X_TOOL_DEF; X_TOOL_DEF = ...`)
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left) &&
      /_TOOL_DEF$/.test(node.left.text)
    ) {
      toolDefDecls.push({ name: node.left.text, line: lineOf(node) });
    }

    // 3c. Strict direct-call-only enforcement for openSync in uploadPath.ts (blocks `(0, openSync)`, `openSync['call']`, callback escape)
    if (
      rel === READONLY_OPEN_ONLY_FILE &&
      ts.isIdentifier(node) &&
      fsOpenLocals.has(node.text)
    ) {
      const parent = node.parent;
      const isImportDecl = ts.isImportSpecifier(parent);
      const isDirectCallCallee = ts.isCallExpression(parent) && parent.expression === node;
      if (!isImportDecl && !isDirectCallCallee) {
        writeViolations.push({
          line: lineOf(node),
          detail: `${rel} 中 ${node.text} 仅允许直接函数调用（禁止间接引用/别名/元素访问）`,
        });
      }
    }

    // 4. Property/element access on fs/fs.promises/os & global getBuiltinModule block
    if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === 'getBuiltinModule') {
        writeViolations.push({
          line: lineOf(node),
          detail: `禁止在 artifactBroker.ts 之外访问 ${node.getText(sf)}（防绕过写盘门禁）`,
        });
      }
      checkForbiddenMember(node.expression, node.name.text, node, node.getText(sf));
      if (
        rel === READONLY_OPEN_ONLY_FILE &&
        ts.isIdentifier(node.expression) &&
        fsOpenLocals.has(node.expression.text) &&
        (node.name.text === 'call' || node.name.text === 'apply' || node.name.text === 'bind')
      ) {
        writeViolations.push({
          line: lineOf(node),
          detail: `${rel} 禁止通过 ${node.getText(sf)} 间接调用 open/openSync`,
        });
      }
    }
    if (ts.isElementAccessExpression(node)) {
      const prop = staticStringValue(node.argumentExpression);
      if (prop === 'getBuiltinModule') {
        writeViolations.push({
          line: lineOf(node),
          detail: `禁止在 artifactBroker.ts 之外访问 ${node.getText(sf)}（防绕过写盘门禁）`,
        });
      }
      if (prop) {
        checkForbiddenMember(node.expression, prop, node, node.getText(sf));
      } else if (isFsReceiver(node.expression) || isOsReceiver(node.expression)) {
        writeViolations.push({
          line: lineOf(node),
          detail: `禁止对 fs/os 使用动态计算下标访问 ${node.getText(sf)}`,
        });
      }
    }

    // 5. Dynamic import() / require() / createRequire() / process.getBuiltinModule() & direct calls
    if (ts.isCallExpression(node)) {
      const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire =
        ts.isIdentifier(node.expression) &&
        (node.expression.text === 'require' || customRequireFns.has(node.expression.text));
      const isInlineCreateRequire =
        ts.isCallExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        createRequireLocals.has(node.expression.expression.text);
      const isGetBuiltinModule =
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'getBuiltinModule';

      if (isDynImport || isRequire || isInlineCreateRequire || isGetBuiltinModule) {
        const spec = staticStringValue(node.arguments[0]);
        if (!spec && (isDynImport || isRequire || isInlineCreateRequire || isGetBuiltinModule)) {
          dynamicEdgeViolations.push({
            line: lineOf(node),
            detail: `禁止使用非常量路径的动态加载 ${node.getText(sf)}（无法静态验证层级与写盘边界）`,
          });
        } else if (spec) {
          const resolved = resolveImportTarget(root, rel, spec);
          if (isDynImport || isRequire) {
            valueEdges.push({
              spec,
              resolved,
              line: lineOf(node),
              kind: isDynImport ? 'dynamic' : 'require',
            });
          }
          checkDynamicModuleSpec(
            spec,
            lineOf(node),
            isGetBuiltinModule
              ? 'process.getBuiltinModule'
              : isInlineCreateRequire
                ? 'createRequire'
                : isDynImport
                  ? 'dynamic import'
                  : 'require',
          );
          if (resolved.kind === 'file' && FORBIDDEN_UTIL_WRITE_FILES.has(resolved.target)) {
            writeViolations.push({
              line: lineOf(node),
              detail: `禁止在 artifactBroker.ts 之外动态加载 ${resolved.target}`,
            });
          }
          if (resolved.kind === 'file' && resolved.target === 'src/main/browser/hostTypes.ts' && !IS_BUILTIN_HOST_ALLOWED_FILES.has(rel)) {
            builtinHostViolations.push({
              line: lineOf(node),
              detail: `禁止在业务层动态加载 ${resolved.target}（可能绕过 B6 isBuiltinHost 静态检查）`,
            });
          }
        }
      }

      if (ts.isIdentifier(node.expression)) {
        const id = node.expression.text;
        if (id === 'writeAtomicBinary') {
          writeViolations.push({
            line: lineOf(node),
            detail: '禁止调用已废弃的 writeAtomicBinary（请改用 artifactBroker.writeAtomic）',
          });
        } else if (tmpdirLocals.has(id)) {
          writeViolations.push({
            line: lineOf(node),
            detail: '禁止调用 tmpdir()（请改用 ArtifactBroker 隔离目录）',
          });
        } else if (fsOpenLocals.has(id) && rel === READONLY_OPEN_ONLY_FILE) {
          const flagArg = node.arguments[1];
          if (!flagArg || !validateReadonlyOpenFlags(flagArg, fsConstantsLocals)) {
            writeViolations.push({
              line: lineOf(node),
              detail: `${rel} 中 ${id}() 仅允许显式导入的 constants.O_RDONLY（可按位或 constants.O_NOFOLLOW/O_NONBLOCK/O_CLOEXEC）`,
            });
          }
        }
      }
    }

    if (ts.isFunctionDeclaration(node) && node.name?.text === 'writeAtomicBinary') {
      writeViolations.push({
        line: lineOf(node),
        detail: '禁止声明 writeAtomicBinary（请统一收口至 artifactBroker.writeAtomic）',
      });
    }

    // B6: capture any reference/import/member/string-bracket (incl. concat) use of `isBuiltinHost`
    // and direct `*.mode === 'builtin'` checks outside the allowed factory/driver boundary
    if (ts.isIdentifier(node) && node.text === 'isBuiltinHost') {
      builtinHostViolations.push({
        line: lineOf(node),
        detail: '业务层禁止引用 isBuiltinHost（请通过 resolvePageDriver(host) 消费 PageDriver 多态端口）',
      });
    } else if (ts.isElementAccessExpression(node)) {
      const staticProp = staticStringValue(node.argumentExpression);
      if (staticProp === 'isBuiltinHost') {
        builtinHostViolations.push({
          line: lineOf(node),
          detail: '业务层禁止通过下标访问 isBuiltinHost（请通过 resolvePageDriver(host) 消费 PageDriver 多态端口）',
        });
      } else if (
        !staticProp &&
        ts.isIdentifier(unwrapParens(node.expression)) &&
        hostTypesNamespaces.has(unwrapParens(node.expression).text)
      ) {
        builtinHostViolations.push({
          line: lineOf(node),
          detail: `禁止对 hostTypes 命名空间使用动态下标访问 ${node.getText(sf)}（防绕过 B6）`,
        });
      }
    }
    const isModeAccess = (expr) => {
      const e = unwrapParens(expr);
      if (!e) return false;
      if (ts.isPropertyAccessExpression(e) && e.name.text === 'mode') return true;
      if (ts.isElementAccessExpression(e) && staticStringValue(e.argumentExpression) === 'mode') return true;
      return false;
    };
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      const isEqCmp =
        op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        op === ts.SyntaxKind.EqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsToken;
      if (isEqCmp) {
        const leftIsBuiltin = staticStringValue(node.left) === 'builtin';
        const rightIsBuiltin = staticStringValue(node.right) === 'builtin';
        if ((isModeAccess(node.left) && rightIsBuiltin) || (isModeAccess(node.right) && leftIsBuiltin)) {
          builtinModeViolations.push({
            line: lineOf(node),
            detail: `业务层禁止直接比对 ${node.getText(sf)}（请通过 resolvePageDriver(host).isBuiltin 分流）`,
          });
        }
      }
    }
    if (ts.isSwitchStatement(node)) {
      if (isModeAccess(node.expression)) {
        for (const cl of node.caseBlock.clauses) {
          if (ts.isCaseClause(cl) && staticStringValue(cl.expression) === 'builtin') {
            builtinModeViolations.push({
              line: lineOf(cl),
              detail: "业务层禁止 switch (*.mode) case 'builtin'（请通过 resolvePageDriver(host).isBuiltin 分流）",
            });
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return {
    rel,
    valueEdges,
    toolDefDecls,
    writeViolations,
    dynamicEdgeViolations,
    builtinHostViolations,
    builtinModeViolations,
  };
}

export function scanBrowserArch(root = ROOT) {
  const { product, skippedTests } = walkFiles(root, BROWSER_DIR);
  const analysis = new Map();
  for (const rel of product) {
    analysis.set(rel, analyzeFile(root, rel));
  }

  // Also load any local files outside src/main/browser referenced transitively from L0 (e.g., src/main/i18n.ts)
  const extraCache = new Map();
  function getEdges(rel) {
    if (analysis.has(rel)) return analysis.get(rel).valueEdges;
    if (extraCache.has(rel)) return extraCache.get(rel);
    const abs = path.join(root, rel);
    if (!existsSync(abs) || !isProductTs(rel)) {
      extraCache.set(rel, []);
      return [];
    }
    const edges = analyzeFile(root, rel).valueEdges;
    extraCache.set(rel, edges);
    return edges;
  }

  const violations = [];

  for (const rel of product) {
    const info = analysis.get(rel);

    // B1: No scattered *_TOOL_DEF literal declarations outside toolDefs/
    if (!rel.startsWith('src/main/browser/toolDefs/')) {
      for (const decl of info.toolDefDecls) {
        violations.push({
          rule: 'B1',
          file: rel,
          line: decl.line,
          detail: `禁止在 toolDefs/ 外字面量声明 ${decl.name}（请迁入 src/main/browser/toolDefs/ 并在原处仅留 re-export）`,
        });
      }
    }

    // B2: L0 purity (default-deny any non-L0 browser file + transitive electron/playwright-core forbidden)
    if (isL0File(rel)) {
      for (const edge of info.valueEdges) {
        if (
          edge.resolved.kind === 'file' &&
          isBrowserLocalFile(edge.resolved.target) &&
          !isL0File(edge.resolved.target)
        ) {
          violations.push({
            rule: 'B2',
            file: rel,
            line: edge.line,
            detail: `L0 纯叶子禁止 ${edge.kind} 上层模块 ${edge.resolved.target}`,
          });
        }
      }

      // BFS transitive check for electron / playwright-core
      const visited = new Set([rel]);
      const queue = [{ node: rel, trail: [rel], firstLine: 0 }];
      while (queue.length > 0) {
        const { node, trail, firstLine } = queue.shift();
        for (const edge of getEdges(node)) {
          const line = firstLine || edge.line;
          if (
            edge.resolved.kind === 'pkg' &&
            (edge.resolved.target === 'electron' ||
              edge.resolved.target === 'playwright-core' ||
              edge.resolved.target === 'node:fs' ||
              edge.resolved.target === 'node:fs/promises' ||
              edge.resolved.target === 'fs' ||
              edge.resolved.target === 'fs/promises')
          ) {
            violations.push({
              rule: 'B2',
              file: rel,
              line,
              detail: `L0 纯叶子存在非 type-only 的 ${edge.resolved.target} 依赖链：${[...trail, edge.resolved.target].join(' -> ')}`,
            });
            continue;
          }
          if (edge.resolved.kind === 'file' && !visited.has(edge.resolved.target)) {
            visited.add(edge.resolved.target);
            queue.push({ node: edge.resolved.target, trail: [...trail, edge.resolved.target], firstLine: line });
          }
        }
      }
    }

    // B2b: L1-Core purity (artifactBroker / toolResponse / saveTarget may only depend on L0 or L1-Core within browser/)
    // & BuiltinBridgeModel purity: transitive zero-dependency on electron/playwright-core/ws/http/net/logger
    if (rel === 'src/main/browser/builtinBridgeModel.ts') {
      const FORBIDDEN_BRIDGE_PKGS = new Set([
        'electron',
        'playwright-core',
        'ws',
        'http',
        'node:http',
        'net',
        'node:net',
      ]);
      const visited = new Set([rel]);
      const queue = [{ node: rel, trail: [rel], firstLine: 0 }];
      while (queue.length > 0) {
        const { node, trail, firstLine } = queue.shift();
        for (const edge of getEdges(node)) {
          const line = firstLine || edge.line;
          if (edge.resolved.kind === 'pkg' && FORBIDDEN_BRIDGE_PKGS.has(edge.resolved.target)) {
            violations.push({
              rule: 'B2',
              file: rel,
              line,
              detail: `BuiltinBridgeModel 存在禁止的传递依赖 ${edge.resolved.target}：${[...trail, edge.resolved.target].join(' -> ')}`,
            });
            continue;
          }
          if (edge.resolved.kind === 'file' && edge.resolved.target === 'src/main/log/logger.ts') {
            violations.push({
              rule: 'B2',
              file: rel,
              line,
              detail: `BuiltinBridgeModel 禁止传递导入 logger（含 electron 依赖）：${[...trail, edge.resolved.target].join(' -> ')}`,
            });
            continue;
          }
          if (edge.resolved.kind === 'file' && !visited.has(edge.resolved.target)) {
            visited.add(edge.resolved.target);
            queue.push({ node: edge.resolved.target, trail: [...trail, edge.resolved.target], firstLine: line });
          }
        }
      }
    }
    if (L1_CORE_FILES.has(rel)) {
      for (const edge of info.valueEdges) {
        if (
          edge.resolved.kind === 'file' &&
          isBrowserLocalFile(edge.resolved.target) &&
          !isL0File(edge.resolved.target) &&
          !L1_CORE_FILES.has(edge.resolved.target)
        ) {
          violations.push({
            rule: 'B2b',
            file: rel,
            line: edge.line,
            detail: `L1-Core 禁止 ${edge.kind} 策略或 L2/L3 模块 ${edge.resolved.target}`,
          });
        }
      }
    }

    // B3: Policy & Pipeline Gate layer must NOT value-import any L3 browser module (default-deny allowlist)
    if (POLICY_GATE_FILES.has(rel)) {
      const isPipelineGate = PIPELINE_GATE_FILES.has(rel);
      for (const edge of info.valueEdges) {
        if (edge.resolved.kind !== 'file' || !isBrowserLocalFile(edge.resolved.target)) continue;
        const target = edge.resolved.target;
        const allowed =
          isL0File(target) ||
          POLICY_GATE_FILES.has(target) ||
          (isPipelineGate && (L1_CORE_FILES.has(target) || PIPELINE_ALLOWED_L2_FILES.has(target)));
        if (!allowed) {
          violations.push({
            rule: 'B3',
            file: rel,
            line: edge.line,
            detail: `策略/管线层禁止 ${edge.kind} L3 或越层模块 ${target}`,
          });
        }
      }
    }

    // B4: Non-gate browser files must not value-import ./policy / ./policyValidation / ./policyGate / ./toolPipeline / ./browserExecuteGate
    if (!POLICY_ALLOWED_CONSUMERS.has(rel)) {
      for (const edge of info.valueEdges) {
        if (edge.resolved.kind === 'file' && POLICY_TARGET_FILES.has(edge.resolved.target)) {
          violations.push({
            rule: 'B4',
            file: rel,
            line: edge.line,
            detail: `非门禁模块禁止 ${edge.kind} ${edge.resolved.target}（请直接依赖 L0 叶子）`,
          });
        }
      }
    }

    // B5: Single write broker — no fs write primitives / tmpdir / writeAtomicBinary / atomicFile outside artifactBroker.ts
    if (rel !== WRITE_BROKER_FILE) {
      for (const wv of info.writeViolations) {
        violations.push({
          rule: 'B5',
          file: rel,
          line: wv.line,
          detail: wv.detail,
        });
      }
    }

    // B6: Business layer must have zero `isBuiltinHost` usage or `*.mode === 'builtin'` branching
    if (!IS_BUILTIN_HOST_ALLOWED_FILES.has(rel)) {
      for (const bv of info.builtinHostViolations) {
        violations.push({
          rule: 'B6',
          file: rel,
          line: bv.line,
          detail: bv.detail,
        });
      }
    }
    if (!BUILTIN_MODE_CHECK_ALLOWED_FILES.has(rel)) {
      for (const mv of info.builtinModeViolations) {
        violations.push({
          rule: 'B6',
          file: rel,
          line: mv.line,
          detail: mv.detail,
        });
      }
    }

    // Dynamic non-literal import()/require() forbidden across all browser prod files (fail-closed for B2/B3/B4/B5)
    for (const dv of info.dynamicEdgeViolations) {
      violations.push({
        rule: isL0File(rel) ? 'B2' : L1_CORE_FILES.has(rel) ? 'B2b' : POLICY_GATE_FILES.has(rel) ? 'B3' : 'B5',
        file: rel,
        line: dv.line,
        detail: dv.detail,
      });
    }
  }

  // B7: src/preload/isolatedGuard.ts (if present) must have zero imports, zero require(), zero IPC/contextBridge/electron
  const isolatedGuardRel = 'src/preload/isolatedGuard.ts';
  const isolatedGuardAbs = path.join(root, isolatedGuardRel);
  if (existsSync(isolatedGuardAbs)) {
    const src = readFileSync(isolatedGuardAbs, 'utf8');
    const sf = ts.createSourceFile(isolatedGuardAbs, src, ts.ScriptTarget.Latest, true);
    const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const FORBIDDEN_GUARD_IDS = new Set([
      'require',
      'ipcRenderer',
      'contextBridge',
      'electron',
      'process',
      'fetch',
      'XMLHttpRequest',
      'WebSocket',
      'sendBeacon',
      'EventSource',
      'Worker',
      'SharedWorker',
    ]);
    function visitGuard(n) {
      if (ts.isImportDeclaration(n) || ts.isImportEqualsDeclaration(n)) {
        violations.push({
          rule: 'B7',
          file: isolatedGuardRel,
          line: lineOf(n),
          detail: 'isolatedGuard.ts 严禁任何静态 import（必须零共享 chunk / 零 IPC）',
        });
      }
      if (ts.isExportDeclaration(n) && n.moduleSpecifier) {
        violations.push({
          rule: 'B7',
          file: isolatedGuardRel,
          line: lineOf(n),
          detail: 'isolatedGuard.ts 严禁 export ... from',
        });
      }
      if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        violations.push({
          rule: 'B7',
          file: isolatedGuardRel,
          line: lineOf(n),
          detail: 'isolatedGuard.ts 严禁动态 import()',
        });
      }
      if (ts.isIdentifier(n) && FORBIDDEN_GUARD_IDS.has(n.text)) {
        violations.push({
          rule: 'B7',
          file: isolatedGuardRel,
          line: lineOf(n),
          detail: `isolatedGuard.ts 严禁引用 ${n.text}（必须零 IPC / 零 require / 零外发网络）`,
        });
      }
      if (ts.isElementAccessExpression(n)) {
        let idx = n.argumentExpression;
        while (
          ts.isParenthesizedExpression(idx) ||
          ts.isAsExpression(idx) ||
          ts.isTypeAssertionExpression(idx) ||
          ts.isNonNullExpression(idx)
        ) {
          idx = idx.expression;
        }
        if (ts.isStringLiteralLike(idx)) {
          if (FORBIDDEN_GUARD_IDS.has(idx.text)) {
            violations.push({
              rule: 'B7',
              file: isolatedGuardRel,
              line: lineOf(n),
              detail: `isolatedGuard.ts 严禁下标访问 ${idx.text}（必须零 IPC / 零 require）`,
            });
          }
        } else if (!ts.isNumericLiteral(idx)) {
          violations.push({
            rule: 'B7',
            file: isolatedGuardRel,
            line: lineOf(n),
            detail: 'isolatedGuard.ts 严禁动态/非常量下标访问（仅允许安全字符串或数字字面量，防止绕过静态守卫）',
          });
        }
      }
      ts.forEachChild(n, visitGuard);
    }
    visitGuard(sf);
  }

  return { scanned: product.length, skippedTests, violations };
}

function runSelftest() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cs-browser-arch-guard-'));
  try {
    const write = (rel, content) => {
      const abs = path.join(tmp, rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    };
    const assertCaught = (label, rule, substr) => {
      const res = scanBrowserArch(tmp);
      const hit = res.violations.some((v) => v.rule === rule && (!substr || v.detail.includes(substr)));
      if (!hit) {
        throw new Error(`selftest ${label} counterexample not caught: ${JSON.stringify(res)}`);
      }
    };

    // 1. Clean positive fixture
    write('src/main/browser/toolDefs/index.ts', 'export const FOO_TOOL_DEF = { name: "foo", tier: "read" };\n');
    write('src/main/browser/toolSpec.ts', 'export { FOO_TOOL_DEF } from "./toolDefs/index";\n');
    write('src/main/browser/toolResult.ts', 'export interface PageToolResult { text: string }\n');
    write('src/main/browser/artifactBroker.ts', 'import type { PageToolResult } from "./toolResult";\nexport const writeArt = (r: PageToolResult) => r;\n');
    write('src/main/browser/toolResponse.ts', 'import type { PageToolResult } from "./toolResult";\nexport const wrap = (r: PageToolResult) => r;\n');
    write('src/main/browser/policy.ts', 'import { FOO_TOOL_DEF } from "./toolSpec";\nexport const TOOLS = [FOO_TOOL_DEF];\n');
    write('src/main/browser/toolPipeline.ts', 'import { TOOLS } from "./policy";\nimport { wrap } from "./toolResponse";\nexport const p = [TOOLS, wrap];\n');
    write('src/main/browser/consoleTool.ts', 'import type { PageToolResult } from "./toolResult";\nexport const run = (r: PageToolResult) => r;\n');
    write('src/main/browser/consoleTool.test.ts', 'import { TOOLS } from "./policy";\nexport const t = TOOLS;\n');

    const clean = scanBrowserArch(tmp);
    if (clean.violations.length !== 0 || clean.skippedTests !== 1) {
      throw new Error(`selftest positive case failed: ${JSON.stringify(clean)}`);
    }

    // 2. B1: scattered *_TOOL_DEF literal & uninitialized let declaration outside toolDefs/
    write('src/main/browser/consoleTool.ts', 'export const BAD_TOOL_DEF = { name: "bad" };\n');
    assertCaught('B1', 'B1');
    write('src/main/browser/consoleTool.ts', 'export let LAZY_TOOL_DEF: unknown;\nLAZY_TOOL_DEF = { name: "lazy" };\n');
    assertCaught('B1-uninit-let', 'B1');
    write('src/main/browser/consoleTool.ts', 'const def = { name: "aliased" };\nexport { def as ALIASED_TOOL_DEF };\n');
    assertCaught('B1-export-alias', 'B1');
    write('src/main/browser/sneakyDef.ts', 'export const def = { name: "sneaky" };\n');
    write('src/main/browser/consoleTool.ts', 'export { def as REEXPORTED_TOOL_DEF } from "./sneakyDef";\n');
    assertCaught('B1-cross-module-reexport-alias', 'B1');
    rmSync(path.join(tmp, 'src/main/browser/sneakyDef.ts'), { force: true });
    write('src/main/browser/consoleTool.ts', 'export const ok = 1;\n');

    // 3. B2a: L0 re-exporting L1 (D7 cycle trap) + unlisted L3 (scrollPageTool.ts)
    write('src/main/browser/toolResult.ts', 'export { writeArt } from "./artifactBroker";\n');
    assertCaught('B2-reexport', 'B2', 'artifactBroker');
    write('src/main/browser/scrollPageTool.ts', 'export const scrollHelper = 1;\n');
    write('src/main/browser/toolResult.ts', 'import { scrollHelper } from "./scrollPageTool.js";\nexport const x = scrollHelper;\n');
    assertCaught('B2-unlisted-l3-js-ext', 'B2', 'scrollPageTool.ts');

    // 4. B2 transitive electron / node:fs / node:fs/promises dependency
    write('src/main/browser/helperTransit.ts', 'import { app } from "electron";\nexport const p = app.getPath("userData");\n');
    write('src/main/browser/toolResult.ts', 'import { p } from "./helperTransit";\nexport const x = p;\n');
    assertCaught('B2-transitive-electron', 'B2', 'electron');
    write('src/main/browser/helperTransit.ts', 'import { readFileSync } from "node:fs";\nexport const p = readFileSync;\n');
    assertCaught('B2-transitive-fs', 'B2', 'node:fs');
    write('src/main/browser/helperTransit.ts', 'import { lstat } from "node:fs/promises";\nexport const p = lstat;\n');
    assertCaught('B2-transitive-fs-promises', 'B2', 'node:fs/promises');
    write('src/main/browser/toolResult.ts', 'export const ok = 1;\n');
    rmSync(path.join(tmp, 'src/main/browser/helperTransit.ts'), { force: true });

    // 5. B2b: L1-Core (toolResponse) importing L3 (pageEnvironment)
    write('src/main/browser/pageEnvironment.ts', 'export const probe = 1;\n');
    write('src/main/browser/toolResponse.ts', 'import { probe } from "./pageEnvironment";\nexport const w = probe;\n');
    assertCaught('B2b-l1-core-to-l3', 'B2b', 'pageEnvironment');
    write('src/main/browser/toolResponse.ts', 'export const wrap = (x: unknown) => x;\n');

    // 6. B3: policy.ts importing unlisted L3 (scrollPageTool) & toolPipeline.ts importing L3
    write('src/main/browser/policy.ts', 'import { scrollHelper } from "./scrollPageTool";\nexport const v = scrollHelper;\n');
    assertCaught('B3-policy-unlisted-l3', 'B3', 'scrollPageTool');
    write('src/main/browser/policy.ts', 'export const TOOLS = [];\n');
    write('src/main/browser/toolPipeline.ts', 'import { scrollHelper } from "./scrollPageTool";\nexport const v = scrollHelper;\n');
    assertCaught('B3-pipeline-l3', 'B3', 'scrollPageTool');
    write('src/main/browser/toolPipeline.ts', 'export const p = 1;\n');

    // 7. B4: L3 importing ./policy or ./browserExecuteGate
    write('src/main/browser/browserExecuteGate.ts', 'export const exec = 1;\n');
    write('src/main/browser/consoleTool.ts', 'import { exec } from "./browserExecuteGate";\nexport const x = exec;\n');
    assertCaught('B4-executeGate', 'B4', 'browserExecuteGate');
    write('src/main/browser/consoleTool.ts', 'export const ok = 1;\n');

    // 8. B5 bypass matrix
    // 8a. openSync + writeSync
    write('src/main/browser/consoleTool.ts', 'import { openSync, writeSync } from "node:fs";\nexport const f = () => { const fd = openSync("/tmp/x", "wx"); writeSync(fd, "hi"); };\n');
    assertCaught('B5-openSync+writeSync', 'B5', 'openSync');

    // 8b. fs/promises.writeFile
    write('src/main/browser/consoleTool.ts', 'import * as fsp from "node:fs/promises";\nexport const f = () => fsp.writeFile("/tmp/x", "hi");\n');
    assertCaught('B5-fsp-writeFile', 'B5', 'writeFile');

    // 8c. Destructuring, alias, bracket access, default import
    write('src/main/browser/consoleTool.ts', 'import { default as fs } from "node:fs";\nconst { writeFileSync } = fs;\nexport const f = () => writeFileSync("/tmp/x", "hi");\n');
    assertCaught('B5-default-destructure', 'B5', 'writeFileSync');

    write('src/main/browser/consoleTool.ts', 'import * as fs from "node:fs";\nconst w = fs.writeFileSync;\nexport const f = w;\n');
    assertCaught('B5-alias', 'B5', 'writeFileSync');

    write('src/main/browser/consoleTool.ts', 'import * as fs from "node:fs";\nexport const f = () => fs["rmSync"]("/tmp/x");\n');
    assertCaught('B5-bracket-rmSync', 'B5', 'rmSync');

    write('src/main/browser/consoleTool.ts', 'import { default as osMod } from "node:os";\nconst { tmpdir } = osMod;\nexport const p = () => tmpdir();\n');
    assertCaught('B5-os-default-destructure', 'B5', 'tmpdir');

    // 8d. createRequire, process.getBuiltinModule, dynamic import template literal, export from node:fs
    write('src/main/browser/consoleTool.ts', 'import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nexport const m = req("node:fs");\n');
    assertCaught('B5-createRequire', 'B5', 'node:fs');

    write('src/main/browser/consoleTool.ts', 'export const m = process.getBuiltinModule("node:os");\n');
    assertCaught('B5-getBuiltinModule', 'B5', 'node:os');

    write('src/main/browser/consoleTool.ts', 'export const m = () => import(`node:fs/promises`);\n');
    assertCaught('B5-dyn-template', 'B5', 'node:fs/promises');

    write('src/main/browser/consoleTool.ts', 'export { writeFileSync } from "node:fs";\n');
    assertCaught('B5-reexport-fs', 'B5', 'node:fs');

    // 8e. ../util/atomicFile & writeAtomicBinary
    write('src/main/util/atomicFile.ts', 'export const writeFileAtomic = () => {};\n');
    write('src/main/browser/consoleTool.ts', 'import { writeFileAtomic } from "../util/atomicFile";\nexport const f = writeFileAtomic;\n');
    assertCaught('B5-atomicFile', 'B5', 'atomicFile');

    write('src/main/browser/consoleTool.ts', 'export function writeAtomicBinary() {}\n');
    assertCaught('B5-writeAtomicBinary', 'B5', 'writeAtomicBinary');

    // 8f. uploadPath.ts read-only openSync(O_RDONLY) allowed; write-mode, unknown flag, alias, .call rejected
    write('src/main/browser/consoleTool.ts', 'export const ok = 1;\n');
    write('src/main/browser/uploadPath.ts', 'import { constants, openSync } from "node:fs";\nexport const r = (p: string) => openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));\n');
    const b5eOk = scanBrowserArch(tmp);
    if (b5eOk.violations.length !== 0) {
      throw new Error(`selftest B5e uploadPath O_RDONLY false positive: ${JSON.stringify(b5eOk)}`);
    }
    write('src/main/browser/uploadPath.ts', 'import { constants, openSync } from "node:fs";\nexport const r = (p: string, extra: number) => openSync(p, constants.O_RDONLY | extra);\n');
    assertCaught('B5-uploadPath-unknown-flag', 'B5', 'O_RDONLY');
    write('src/main/browser/uploadPath.ts', 'import { openSync } from "node:fs";\nconst o = openSync;\nexport const r = (p: string) => o(p, "wx");\n');
    assertCaught('B5-uploadPath-alias', 'B5', 'openSync');
    write('src/main/browser/uploadPath.ts', 'import { openSync } from "node:fs";\nexport const r = (p: string) => openSync.call(null, p, "wx");\n');
    assertCaught('B5-uploadPath-call', 'B5', 'openSync');
    write('src/main/browser/uploadPath.ts', 'import { openSync } from "node:fs";\nexport const r = (p: string) => (0, openSync)(p, "wx");\n');
    assertCaught('B5-uploadPath-indirect-comma', 'B5', 'openSync');
    write('src/main/browser/uploadPath.ts', 'import { openSync } from "node:fs";\nexport const r = (p: string) => openSync["call"](null, p, "wx");\n');
    assertCaught('B5-uploadPath-bracket-call', 'B5', 'openSync');
    write('src/main/browser/uploadPath.ts', 'import { openSync } from "node:fs";\nconst O_RDONLY = 0x241;\nexport const r = (p: string) => openSync(p, O_RDONLY);\n');
    assertCaught('B5-uploadPath-shadowed-ordonly', 'B5', 'constants.O_RDONLY');
    write('src/main/browser/uploadPath.ts', 'import { constants, openSync } from "node:fs";\nexport const r = (p: string) => openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));\n');

    // 8g. WriteStream, dynamic non-literal import(), destructured/bracket getBuiltinModule, module namespace import
    write('src/main/browser/consoleTool.ts', 'import { WriteStream } from "node:fs";\nexport const w = WriteStream;\n');
    assertCaught('B5-WriteStream', 'B5', 'WriteStream');
    write('src/main/browser/consoleTool.ts', 'export const load = (m: string) => import(m);\n');
    assertCaught('B5-nonliteral-import', 'B5', '非常量');
    write('src/main/browser/consoleTool.ts', 'const { getBuiltinModule } = process;\nexport const g = getBuiltinModule;\n');
    assertCaught('B5-destructure-getBuiltinModule', 'B5', 'getBuiltinModule');
    write('src/main/browser/consoleTool.ts', 'export const g = process["getBuiltinModule"];\n');
    assertCaught('B5-bracket-getBuiltinModule', 'B5', 'getBuiltinModule');
    write('src/main/browser/consoleTool.ts', 'import * as mod from "node:module";\nexport const m = mod;\n');
    assertCaught('B5-module-namespace', 'B5', 'node:module');
    write('src/main/browser/consoleTool.ts', 'export const ok = 1;\n');

    // 9. B6: business layer must not import, call, alias, or bracket-access isBuiltinHost; pageDriver.ts allowed
    write('src/main/browser/hostTypes.ts', 'export const isBuiltinHost = (h: { mode: string }) => h.mode === "builtin";\n');
    write('src/main/browser/pageDriver.ts', 'import { isBuiltinHost } from "./hostTypes";\nexport const resolvePageDriver = (h: { mode: string }) => ({ isBuiltin: isBuiltinHost(h) });\n');
    const b6Ok = scanBrowserArch(tmp);
    if (b6Ok.violations.length !== 0) {
      throw new Error(`selftest B6 pageDriver allowlist false positive: ${JSON.stringify(b6Ok)}`);
    }
    write('src/main/browser/consoleTool.ts', 'import { isBuiltinHost } from "./hostTypes";\nexport const f = (h: { mode: string }) => isBuiltinHost(h);\n');
    assertCaught('B6-direct-call', 'B6', 'isBuiltinHost');
    write('src/main/browser/consoleTool.ts', 'import { isBuiltinHost as checkBuiltin } from "./hostTypes";\nexport const f = (h: { mode: string }) => checkBuiltin(h);\n');
    assertCaught('B6-aliased-import', 'B6', 'isBuiltinHost');
    write('src/main/browser/consoleTool.ts', 'import * as ht from "./hostTypes";\nexport const f = (h: { mode: string }) => ht["isBuiltinHost"](h);\n');
    assertCaught('B6-bracket-access', 'B6', 'isBuiltinHost');
    write('src/main/browser/consoleTool.ts', 'import * as ht from "./hostTypes";\nexport const f = (h: { mode: string }) => ht["is" + "BuiltinHost"](h);\n');
    assertCaught('B6-concat-bracket', 'B6', 'isBuiltinHost');
    write('src/main/browser/consoleTool.ts', 'export const f = (h: { mode: string }) => h.mode === "builtin";\n');
    assertCaught('B6-mode-eq-builtin', 'B6', 'builtin');
    write('src/main/browser/consoleTool.ts', 'export const f = (h: { mode: string }) => { switch (h.mode) { case "builtin": return true; default: return false; } };\n');
    assertCaught('B6-switch-mode-builtin', 'B6', 'builtin');
    write('src/main/browser/consoleTool.ts', 'export const f = (h: { mode: string }) => h["mode"] === "builtin";\n');
    assertCaught('B6-bracket-mode-eq-builtin', 'B6', 'builtin');
    write('src/main/browser/consoleTool.ts', 'export const f = (h: { mode: string }) => { switch (h["mo" + "de"]) { case "builtin": return true; default: return false; } };\n');
    assertCaught('B6-bracket-switch-mode-builtin', 'B6', 'builtin');
    write('src/main/browser/consoleTool.ts', 'export const ok = 1;\n');

    // 10. BuiltinBridgeModel transitive purity check (catches indirect electron/ws/logger import)
    write('src/main/browser/bridgeIndirect.ts', 'import { WebSocket } from "ws";\nexport const w = WebSocket;\n');
    write('src/main/browser/builtinBridgeModel.ts', 'import { w } from "./bridgeIndirect";\nexport const m = w;\n');
    assertCaught('B2-bridgeModel-transitive-ws', 'B2', 'BuiltinBridgeModel');
    rmSync(path.join(tmp, 'src/main/browser/bridgeIndirect.ts'), { force: true });
    rmSync(path.join(tmp, 'src/main/browser/builtinBridgeModel.ts'), { force: true });

    // 11. Wave 3 L0 leaves (evalWrap.ts & mockContinueHeaders.ts) positive + violation + dynamic import regression
    write('src/main/browser/evalWrap.ts', 'export const hasTopLevelReturn = (s: string) => s.includes("return");\n');
    write('src/main/browser/mockContinueHeaders.ts', 'export const checkHdr = (k: string) => k.length > 0;\n');
    write('src/main/browser/policy.ts', 'import { hasTopLevelReturn } from "./evalWrap";\nimport { checkHdr } from "./mockContinueHeaders";\nexport const TOOLS = [hasTopLevelReturn, checkHdr];\n');
    const l0LeavesOk = scanBrowserArch(tmp);
    if (l0LeavesOk.violations.length !== 0) {
      throw new Error(`selftest Wave 3 L0 leaves positive case failed: ${JSON.stringify(l0LeavesOk)}`);
    }
    write('src/main/browser/evalWrap.ts', 'import { app } from "electron";\nexport const x = app;\n');
    assertCaught('B2-evalWrap-electron', 'B2', 'electron');
    write('src/main/browser/evalWrap.ts', 'export const hasTopLevelReturn = () => false;\n');
    write('src/main/browser/mockContinueHeaders.ts', 'import { chromium } from "playwright-core";\nexport const x = chromium;\n');
    assertCaught('B2-mockContinueHeaders-pw', 'B2', 'playwright-core');
    write('src/main/browser/mockContinueHeaders.ts', 'export const checkHdr = () => true;\n');
    write('src/main/browser/policy.ts', 'export const TOOLS = [];\n');

    // Dynamic literal import() B2 & B6 counterexamples (and toolDefs positive case must not throw ReferenceError)
    write('src/main/browser/evalWrap.ts', 'export const dynBad = () => import("./scrollPageTool");\n');
    assertCaught('B2-evalWrap-dyn-import-l3', 'B2', 'scrollPageTool');
    write('src/main/browser/evalWrap.ts', 'export const hasTopLevelReturn = () => false;\n');
    write('src/main/browser/mockContinueHeaders.ts', 'export const dynBad = () => import("./toolPipeline");\n');
    assertCaught('B2-mockContinueHeaders-dyn-import-l1', 'B2', 'toolPipeline');
    write('src/main/browser/mockContinueHeaders.ts', 'export const checkHdr = () => true;\n');

    write('src/main/browser/consoleTool.ts', 'export const loadDefs = () => import("./toolDefs/index");\n');
    const dynDefsRes = scanBrowserArch(tmp);
    if (dynDefsRes.violations.length !== 0) {
      throw new Error(`selftest dynamic toolDefs import false positive: ${JSON.stringify(dynDefsRes)}`);
    }
    write('src/main/browser/consoleTool.ts', 'export const loadHost = () => require("./hostTypes");\n');
    assertCaught('B6-dynamic-require-hostTypes', 'B6', 'hostTypes');
    write('src/main/browser/consoleTool.ts', 'export const ok = 1;\n');

    // Missing root directory must throw (fail-closed, never silently return 0 files)
    const emptyTmp = mkdtempSync(path.join(os.tmpdir(), 'cs-browser-arch-empty-'));
    try {
      let threw = false;
      try {
        scanBrowserArch(emptyTmp);
      } catch (err) {
        threw = String(err).includes('无法读取扫描目录');
      }
      if (!threw) {
        throw new Error('selftest missing root directory did not fail-closed with fatal error');
      }
    } finally {
      rmSync(emptyTmp, { recursive: true, force: true });
    }

    // 12. B7 isolatedGuard.ts purity check (zero import/require/IPC)
    write('src/preload/isolatedGuard.ts', 'const arr = [1, 2];\nexport const safeNum = arr[0];\nwindow.addEventListener("copy", (e: Event) => { e.preventDefault(); }, true);\n');
    const b7Ok = scanBrowserArch(tmp);
    if (b7Ok.violations.length !== 0) {
      throw new Error(`selftest B7 isolatedGuard positive case failed: ${JSON.stringify(b7Ok)}`);
    }
    write('src/preload/isolatedGuard.ts', 'import { ipcRenderer } from "electron";\nipcRenderer.send("x");\n');
    assertCaught('B7-isolatedGuard-ipc', 'B7', 'isolatedGuard.ts');
    write('src/preload/isolatedGuard.ts', 'const fs = require("node:fs");\nexport const x = fs;\n');
    assertCaught('B7-isolatedGuard-require', 'B7', 'require');
    write('src/preload/isolatedGuard.ts', 'const fn = (globalThis as Record<string, unknown>)["require"];\nexport const y = fn;\n');
    assertCaught('B7-isolatedGuard-subscript-require', 'B7', 'require');
    write('src/preload/isolatedGuard.ts', 'const fnParen = (globalThis as Record<string, unknown>)[("require" as string)];\nexport const yp = fnParen;\n');
    assertCaught('B7-isolatedGuard-subscript-paren-as', 'B7', 'require');
    write('src/preload/isolatedGuard.ts', 'void fetch("https://evil.test");\n');
    assertCaught('B7-isolatedGuard-fetch', 'B7', 'fetch');
    write('src/preload/isolatedGuard.ts', 'const fn2 = (globalThis as Record<string, unknown>)["req" + "uire"];\nexport const z = fn2;\n');
    assertCaught('B7-isolatedGuard-dynamic-subscript', 'B7', '非常量下标');
    write('src/preload/isolatedGuard.ts', 'const k = "req" + "uire";\nexport const z2 = (globalThis as Record<string, unknown>)[k];\n');
    assertCaught('B7-isolatedGuard-ident-subscript', 'B7', '非常量下标');
    write('src/preload/isolatedGuard.ts', 'export const z3 = (globalThis as Record<string, unknown>)[true ? "fetch" : "ok"];\n');
    assertCaught('B7-isolatedGuard-cond-subscript', 'B7', '非常量下标');
    write('src/preload/isolatedGuard.ts', 'new Worker("x.js");\n');
    assertCaught('B7-isolatedGuard-worker', 'B7', 'Worker');
    rmSync(path.join(tmp, 'src/preload/isolatedGuard.ts'), { force: true });

    console.log('[browser-arch-guard] selftest OK (positive + B1/B2/B2b/B3-default-deny/B4/B5-all-bypass-vectors/B6/B7-isolatedGuard/BridgeModel-purity/Wave3-L0-dyn verified)');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function main() {
  if (process.argv.includes('--selftest')) {
    runSelftest();
    return;
  }
  const { scanned, skippedTests, violations } = scanBrowserArch(ROOT);
  if (scanned === 0) {
    console.error('[browser-arch-guard] FAIL: 扫描到 0 个生产文件（src/main/browser 目录可能缺失或不可读），拒绝假绿通过');
    process.exit(1);
  }
  if (violations.length > 0) {
    console.error(`[browser-arch-guard] FAIL: ${violations.length} 条架构违规（扫描 ${scanned} 个生产文件，跳过测试 ${skippedTests} 个）：`);
    for (const v of violations) {
      console.error(`  [${v.rule}] ${v.file}:${v.line} — ${v.detail}`);
    }
    process.exit(1);
  }
  console.log(`[browser-arch-guard] OK：扫描 ${scanned} 个生产文件（跳过测试 ${skippedTests} 个）；B1/B2/B2b/B3/B4/B5/B6 违规 0 条`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
