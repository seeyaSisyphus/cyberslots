import type { AntigravityConfigSnapshot } from './antigravity';
import type {
  ClaudeConfigSnapshot,
  CodexConfigSnapshot,
  DshConfigSnapshot,
  KimiConfigSnapshot,
  OmpConfigSnapshot,
  OpencodeConfigSnapshot,
  PiConfigSnapshot,
  QoderConfigSnapshot,
} from './types';

export interface EngineConfigsSnapshot {
  kimi: KimiConfigSnapshot;
  codex: CodexConfigSnapshot;
  opencode: OpencodeConfigSnapshot;
  omp: OmpConfigSnapshot;
  antigravity: AntigravityConfigSnapshot;
  claude: ClaudeConfigSnapshot;
  dsh: DshConfigSnapshot;
  pi: PiConfigSnapshot;
  qoder: QoderConfigSnapshot;
}
