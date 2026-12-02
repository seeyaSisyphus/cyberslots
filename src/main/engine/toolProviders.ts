import type { McpServerStdio } from '@agentclientprotocol/sdk';
import type { EngineId } from '@shared/types';
import type { HostMcpServerSpec } from './omp/hostToolsBridge';

export interface BrowserToolProvider {
  acpMcpServers(sessionId: string): McpServerStdio[];
  ompHostMcpServers?(sessionId: string): HostMcpServerSpec[];
  claudeMcpConfigPath(sessionId: string): string;
  codexConfigArgs(sessionId: string): string[];
  logDegraded(engine: EngineId): void;
  prewarm?(): void;
  releaseSession?(sessionId: string): Promise<void>;
  releaseOwnerForSession?(sessionId: string): void;
  turnEnded?(sessionId: string): void;
}

export type ComputerToolProvider = BrowserToolProvider;
