/**
 * cliSpawnSpec — 引擎 CLI 启动规格公共契约（Stage 4 从 kimi/resolveKimi 抽离，消除 D5 跨引擎依赖）。
 */
import type { CliInstallType } from './cliInstallType';

export interface SpawnSpec {
  command: string;
  args: string[];
  /** Human-readable description for logs/diagnostics. */
  label: string;
  shell?: boolean;
  /** 安装形态（升级定位用，不参与 spawn）；各 resolver 统一产出。 */
  installType?: CliInstallType;
}
