import type { McpServerStdio } from '@agentclientprotocol/sdk';
import type { EngineId } from '@shared/types';

export interface BrowserToolProvider {
  acpMcpServers(sessionId: string): McpServerStdio[];
  claudeMcpConfigPath(sessionId: string): string;
  codexConfigArgs(sessionId: string): string[];
  logDegraded(engine: EngineId): void;
  prewarm?(): void;
  releaseSession?(sessionId: string): Promise<void>;
  releaseOwnerForSession?(sessionId: string): void;
  turnEnded?(sessionId: string): void;
}

export type ComputerToolProvider = BrowserToolProvider;
