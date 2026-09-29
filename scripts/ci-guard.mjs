/**
 * ci-guard — 识别并剥离「开发壳注入的假 CI」。
 *
 * 本机开发壳（omp 的 bash 工具等）会给每个子 shell 注入 `CI=true`：对一次性命令
 * 是「非交互」提示，对构建链却是哑弹 ——
 *   - vitest 借它把内联快照更新锁成只读（`updateSnapshot: "none"`）、`watch`/`allowOnly` 反转；
 *   - electron-builder 借它切到发布分支（日志 "artifacts will be published if draft release
 *     exists"），并跳过写 `dist/builder-effective-config.yaml`；
 *   - vite 借它关掉清屏与交互快捷键。
 * 真 CI 与假 CI 的区别只在**是否自带 vendor 变量**（GITHUB_ACTIONS / GITLAB_CI /
 * JENKINS_URL…）。故判据不另抄一份变量清单（清单会随上游漂移），直接借
 * electron-builder 自己用的那个 `is-ci`：把 `CI` 摘掉后再问它 —— 仍判真就是真 CI
 * （原样保留），否则是开发壳注入的假信号。
 *
 * 结构：`applyCiPolicy` 是纯决策（是否仍判 CI 由调用方给），真探针 `stillCiWithoutCi` 是
 * 唯一的 IO 边界 —— `is-ci` 在首次 require 时即对当下环境求值并缓存，所以探针必须
 * 先摘 `CI` 再加载，且只能对**当前进程环境**求值一次。针对合成环境的判定要在子进程里做。
 */
import { createRequire } from 'node:module';

const requireRepo = createRequire(import.meta.url);

/**
 * 纯决策：给一份要交给子进程的环境，返回剥离结果。
 *
 * `stillCiWithoutCi` = 「这份环境里摘掉 `CI` 后，是否仍会被判定为 CI」。为真说明自带
 * vendor 信号 = 真 CI，原样返回；为假（或环境里本就没有 `CI`）才是假的，剥掉。
 * 只在环境里确有 `CI` 时才可能剥。
 */
export function applyCiPolicy(env, stillCiWithoutCi) {
  const next = { ...env };
  if (!next.CI || stillCiWithoutCi) return { env: next, stripped: null };
  const stripped = next.CI;
  delete next.CI;
  return { env: next, stripped };
}

let probeCache;

/**
 * 真探针：当前进程环境里，摘掉 `CI` 后是否仍判 CI（结果缓存，只读当前进程环境）。
 *
 * 从 `app-builder-lib` 解析，拿到的就是 electron-builder 将要加载的同一份 `is-ci`
 * 副本（根目录 hoisting 变化也不受影响）。探针不可用（依赖缺失/导出形态变化）时
 * 保守返回 true = 不剥：宁可留着假信号，也不误伤真 CI 的发布语义。
 */
export function stillCiWithoutCi() {
  if (probeCache !== undefined) return probeCache;
  const saved = process.env.CI;
  delete process.env.CI;
  try {
    const requireBuilder = createRequire(requireRepo.resolve('app-builder-lib/package.json'));
    probeCache = requireBuilder('is-ci') === true;
  } catch {
    probeCache = true;
  } finally {
    // 探针只临时摘一次，必须还原：否则会污染本进程后续的 spawn 环境。
    if (saved === undefined) delete process.env.CI;
    else process.env.CI = saved;
  }
  return probeCache;
}

/** 当前进程环境下的剥离结果（真探针驱动）。 */
export function applyCiPolicyForProcess(env) {
  return applyCiPolicy(env, stillCiWithoutCi());
}
