/**
 * stubAdapters — 为「能力快照对账」构造**真实的**适配器实例（不 spawn、不连网）。
 *
 * 为什么不用 mock：对账断言的是「`projectSessionCapabilities` 与旧 `!!adapter.x`
 * 逐字段相等」，而旧推导读的是**真实原型上的方法存在性**。mock 会把两边都抹平
 * （都成了 stub 的字段），对账退化成自证。故这里构造真类，只把「起进程/连网」
 * 所需的依赖换成空桩 —— 与各 adapter 自己的单测同一手法。
 *
 * ⚠ 构造期版本门会在这里生效（claude 未给 cliEntry 时 `claudeSupportsGoalCommand`
 * 的判定）—— 那正是我们要如实反映的「实例实况」。
 */

import { ClaudeAdapter } from '../src/main/engine/claude/ClaudeAdapter';
import { CodexAdapter } from '../src/main/engine/codex/CodexAdapter';
import { DshAdapter } from '../src/main/engine/dsh/DshAdapter';
import { KimiKapAdapter } from '../src/main/engine/kimi/KimiKapAdapter';
import { OmpAdapter } from '../src/main/engine/omp/OmpAdapter';
import { OpencodeAdapter } from '../src/main/engine/opencode/OpencodeAdapter';
import { PiAdapter } from '../src/main/engine/pi/PiAdapter';
import { QoderAdapter } from '../src/main/engine/qoder/QoderAdapter';
import { AntigravityAdapter } from '../src/main/engine/antigravity/AntigravityAdapter';
import type { FacetedEngineAdapter } from '../src/main/engine/EngineAdapter';
import type { EngineId } from '@shared/types';

/**
 * 引擎 → 造一个「构造完成但未 start」的适配器。
 *
 * 键集 = `EngineId`（`omp` 已是其成员，见 `@shared/engineCapabilities` 的同源说明）。
 *
 * 键集 = `EngineId`（全量 `Record`：新增引擎漏填即编译报错）。
 */
export function buildStubAdapters(): Record<EngineId, () => FacetedEngineAdapter> {
  return {
    kimi: () => new KimiKapAdapter({ host: {} as never, cwd: '.' }, () => undefined),
    codex: () => new CodexAdapter({ cwd: '.' }, () => undefined),
    opencode: () => new OpencodeAdapter({ cwd: '.' }, {} as never, {} as never, () => undefined),
    'omp': () => new OmpAdapter({ cwd: '.' }, () => undefined),
    antigravity: () => new AntigravityAdapter({ cwd: '.' }, () => undefined),
    claude: () => new ClaudeAdapter({ cwd: '.' }, () => undefined),
    dsh: () =>
      new DshAdapter(
        { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' },
        { onCatalogSignal: () => () => {}, subscribeSubagent: () => () => undefined } as never,
        () => undefined,
      ),
    // Pi：构造期不起进程、不探测版本（都在 start() 里）——未 start 的实例即可反映
    // 「原型上有哪些能力方法」。
    pi: () => new PiAdapter({ cwd: '.', sessionDir: '/tmp/pi-sessions', permissionMode: 'default', turnTimeoutMin: 0 }, () => undefined),
    // Qoder：构造期不起进程（spawn/initialize 都在 start()）；未 start 的实例即可
    // 反映原型上的能力方法（fork / setContextWindow / setModel / setMode / setPlanMode）。
    qoder: () => new QoderAdapter({ cwd: '.', permissionMode: 'default', turnTimeoutMin: 0 }, () => undefined),
  };
}
