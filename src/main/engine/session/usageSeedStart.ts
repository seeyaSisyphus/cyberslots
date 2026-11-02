import { usageSeedFromMessages } from '@shared/usageSeed';
import type { UnifiedMessage } from '@shared/types';

interface UsageSeedStartInput {
  getContextWindow: () => number | undefined;
  getBranchSeedTokens: () => number | undefined;
  getSnapshot: () => { used: number; size: number } | undefined;
  isCurrent: () => boolean;
  getRuntimeGen: () => number | undefined;
  findLastMessage: (accept: (message: UnifiedMessage) => boolean) => Promise<UnifiedMessage | undefined>;
  emit: (used: number, size: number) => void;
}

export async function runUsageSeedOnStart(input: UsageSeedStartInput): Promise<void> {
  let latest = input.getSnapshot();
  if (latest && latest.size > 0) return;
  const runtimeGen = input.getRuntimeGen() ?? 0;
  let seed = usageSeedFromMessages([], input.getContextWindow(), input.getBranchSeedTokens());
  if (!seed) {
    const message = await input.findLastMessage(
      (candidate) => usageSeedFromMessages([candidate], input.getContextWindow()) !== null,
    );
    latest = input.getSnapshot();
    if ((latest && latest.size > 0) || !input.isCurrent() || (input.getRuntimeGen() ?? 0) !== runtimeGen) return;
    seed = usageSeedFromMessages(message ? [message] : [], input.getContextWindow(), input.getBranchSeedTokens());
  }
  if (!seed) return;
  if (latest && latest.used > 0) seed = { ...seed, used: latest.used };
  input.emit(seed.used, seed.size);
}

export function maxTurnIdWithFallback(
  startupFacts: { degraded?: boolean },
  max: number,
  readMessages: () => UnifiedMessage[],
): number {
  if (startupFacts.degraded) {
    for (const message of readMessages()) if (message.turnId > max) max = message.turnId;
  }
  return max;
}
