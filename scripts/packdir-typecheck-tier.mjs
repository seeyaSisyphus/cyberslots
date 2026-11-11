#!/usr/bin/env node
/**
 * packdir-typecheck-tier —— `pack:dir` 档「类型检查报错分级」的单一判据。
 *
 * 为什么需要（2026-11-10 实测）：`npm run pack:dir` 的打包前 `typecheck` 台阶里，产品代码
 * 与**测试文件**共用同一份 tsconfig（`mobile/tsconfig.json` 的 include 是 `src`，
 * `tsconfig.node.json` 把 `src/main` 与 `src/shared` 下的全部 .ts 都纳入，测试文件一起进来）。
 * 于是并行会话刚加的一条
 * 测试用例漏写参数类型（`TS7006`），就能把**开发自测产物**的打包整条挡住 ——
 * 而这条报错只关乎类型，测试本身在 vitest 里照常运行，产物根本不含 test 文件。
 *
 * 与既有两档闸口的关系（`scripts/dist.mjs` 的 `packDirTypecheck`）：治理/棘轮守卫与
 * `typecheck:tests` 已降为告警档，这里补的是同一族**最后一类假红**——「tsc 本体失败，
 * 但报错全落在测试文件」。判据只影响 `pack:dir` 档（发布态入口仍跑整条 `npm run typecheck`，
 * 一条测试报错也照样阻断发布）。
 *
 * 判据边界（刻意保守，宁可阻断也不静默放行）：
 *   · 只有**全部** `error TS####` 行都定位到 `*.test.*` / `*.spec.*` 文件才降级；
 *     出现任何一条产品代码 / 配置文件 / 无定位的全局错误（如 `error TS5053`）→ 阻断；
 *   · 认不出格式的输出（tsc 崩溃、别的子进程报错）→ 无错误行，按阻断处理；
 *   · 路径按 `path/to/x.test.tsx(12,34): error TS7006:` 解析，Windows 反斜杠路径同样识别；
 *     颜色转义先剥掉（`--pretty` 被强制开启时仍能解析）。
 *
 * 用法：
 *   node scripts/packdir-typecheck-tier.mjs --selftest   # 反例自检：判据改坏必须红
 *   import { classifyTypecheckFailure } from './packdir-typecheck-tier.mjs'
 */
import { isDirectExecution } from './module-main.mjs';

/** ANSI 颜色转义：`--pretty` 输出里会包裹错误行，不剥掉会解析失败。 */
const ANSI = /\u001b\[[0-9;]*m/gu;
/** 带定位的 tsc 报错：`<file>(<line>,<col>): error TS####: <msg>`。 */
const LOCATED_ERROR = /^(.*?)\((\d+),(\d+)\):\s*error\s+TS(\d+):/u;
/** 不带定位的全局 tsc 报错（配置冲突等）：`error TS####: ...`。 */
const GLOBAL_ERROR = /(?:^|\s)error\s+TS\d+:/u;
/** 测试文件后缀：`.test.ts` / `.test.tsx` / `.spec.ts` / `.spec.tsx`（含 mts/cts）。 */
const TEST_FILE = /\.(?:test|spec)\.(?:ts|tsx|mts|cts)$/iu;

/**
 * 把一次失败的类型检查输出分级。
 *
 * @param {string} output 子进程合并后的 stdout+stderr（tsc 的报错都在 stdout）。
 * @returns {{
 *   hasErrors: boolean,        // 是否解析到至少一条 `error TS####`
 *   errorFiles: string[],      // 每条报错定位到的文件（按出现顺序）
 *   testErrors: string[],      // 落在测试文件里的报错原文
 *   blocking: string[],        // 产品代码 / 配置文件 / 全局报错原文
 *   testOnly: boolean,         // true = 可降级为告警（有报错且全部在测试文件）
 * }}
 */
export function classifyTypecheckFailure(output) {
  const errorFiles = [];
  const testErrors = [];
  const blocking = [];
  for (const raw of String(output ?? '').split(/\r?\n/u)) {
    const line = raw.replace(ANSI, '').trimEnd();
    if (!line.trim()) continue;
    const located = LOCATED_ERROR.exec(line);
    if (located) {
      const file = located[1].trim();
      errorFiles.push(file);
      (TEST_FILE.test(file) ? testErrors : blocking).push(line.trim());
      continue;
    }
    // 无定位的 global 错误（tsconfig 冲突等）一律算阻断：它可能让整份类型检查失真。
    if (GLOBAL_ERROR.test(line)) blocking.push(line.trim());
  }
  const hasErrors = errorFiles.length > 0 || blocking.length > 0;
  return { hasErrors, errorFiles, testErrors, blocking, testOnly: hasErrors && blocking.length === 0 };
}

/**
 * 自检用例：每条都断言「判据必须这样判」，判据写松/写紧都会红。
 * 样例取自真实 tsc 输出形态（2026-11-10 实测 `typecheck:mobile` 报错行）。
 */
const SELFTEST_CASES = [
  {
    name: '仅测试文件报错 → 降级（真实 TS7006 行）',
    output:
      'mobile/src/components/workspace/WorkspaceFilesSheet.resolve.test.tsx(196,19): error TS7006: ' +
      "Parameter 'params' implicitly has an 'any' type.",
    expect: { testOnly: true, hasErrors: true, blocking: 0, testErrors: 1 },
  },
  {
    name: '产品代码报错 → 阻断',
    output: 'src/main/foo.ts(10,3): error TS2322: Type string is not assignable to type number.',
    expect: { testOnly: false, hasErrors: true, blocking: 1, testErrors: 0 },
  },
  {
    name: '产品 + 测试混报 → 阻断（不允许被测试错误掩盖）',
    output: [
      'src/main/foo.ts(1,1): error TS2322: bad.',
      'src/main/foo.test.ts(2,2): error TS7006: implicit any.',
    ].join('\n'),
    expect: { testOnly: false, hasErrors: true, blocking: 1, testErrors: 1 },
  },
  {
    name: '无报错行（例如子进程崩溃 / 非 tsc 输出）→ 不判降级',
    output: 'npm ERR! something bad happened\n  at blah\n',
    expect: { testOnly: false, hasErrors: false, blocking: 0, testErrors: 0 },
  },
  {
    name: '全局错误（无定位，如 tsconfig 冲突）→ 阻断',
    output: "error TS5053: Option 'a' cannot be specified with option 'b'.",
    expect: { testOnly: false, hasErrors: true, blocking: 1, testErrors: 0 },
  },
  {
    name: 'Windows 反斜杠测试文件路径 → 仍降级',
    output: 'mobile\\src\\a.spec.tsx(3,4): error TS7006: implicit any.',
    expect: { testOnly: true, hasErrors: true, blocking: 0, testErrors: 1 },
  },
  {
    name: '带 ANSI 颜色（--pretty）的测试报错 → 仍降级',
    output: '\u001b[96mmobile/src/a.test.ts\u001b[0m(1,1): \u001b[91merror\u001b[0m TS7006: implicit any.',
    expect: { testOnly: true, hasErrors: true, blocking: 0, testErrors: 1 },
  },
  {
    name: '配置文件名不含测试后缀（tsconfig.json 报错）→ 阻断',
    output: 'mobile/tsconfig.json(3,5): error TS1005: "," expected.',
    expect: { testOnly: false, hasErrors: true, blocking: 1, testErrors: 0 },
  },
];

/** 跑自检；返回退出码（0 通过 / 1 有用例失败）。 */
export function runSelftest() {
  let failed = 0;
  for (const testCase of SELFTEST_CASES) {
    const got = classifyTypecheckFailure(testCase.output);
    const want = testCase.expect;
    const ok =
      got.testOnly === want.testOnly &&
      got.hasErrors === want.hasErrors &&
      got.blocking.length === want.blocking &&
      got.testErrors.length === want.testErrors;
    if (!ok) failed += 1;
    const detail = `testOnly=${got.testOnly} hasErrors=${got.hasErrors} blocking=${got.blocking.length} testErrors=${got.testErrors.length}`;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${testCase.name}（${detail}）`);
    if (!ok) {
      console.log(`  期望 testOnly=${want.testOnly} hasErrors=${want.hasErrors} blocking=${want.blocking} testErrors=${want.testErrors}`);
      if (got.blocking.length) console.log(`  实际阻断行：\n    ${got.blocking.join('\n    ')}`);
      if (got.testErrors.length) console.log(`  实际测试行：\n    ${got.testErrors.join('\n    ')}`);
    }
  }
  console.log(`\n[packdir-typecheck-tier] selftest ${failed === 0 ? '通过' : `失败（${failed} 组）`}：${SELFTEST_CASES.length} 组用例`);
  return failed === 0 ? 0 : 1;
}

if (isDirectExecution(import.meta.url)) {
  const args = process.argv.slice(2);
  if (!args.includes('--selftest')) {
    console.error('[packdir-typecheck-tier] 只支持 --selftest');
    process.exit(2);
  }
  process.exitCode = runSelftest();
}
