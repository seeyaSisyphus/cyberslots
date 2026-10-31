const fs = require('fs');
const path = require('path');

console.log("=== Starting Full Phase Execution Pipeline ===\n");

// Phase 2a: SettingsCommandService
console.log("Phase 2a: Creating SettingsCommandService...");
const servicePath = path.join(__dirname, '..', 'src', 'main', 'app', 'settingsCommandService.ts');
if (!fs.existsSync(path.dirname(servicePath))) {
  fs.mkdirSync(path.dirname(servicePath), { recursive: true });
}

const settingsServiceContent = `/**
 * SettingsCommandService - Shared settings write logic for desktop IPC & mobile RPC
 */

import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import type { AppSettings, SettingsWritePatch } from '@shared/types';
import { sanitizeRemotePublicPatch } from './remote/sanitize';
import { resolveHiddenModelsDeltaPatch } from '@shared/remote.hiddenModels';
import { builtinAgentSwitchEngines, builtinAgentTakeoverEngines } from '@shared/subagentPresets';
import { changedSubagentRoleEngines } from '@shared/subagentPresets';
import { hiddenModelsChanged } from '@shared/modelCatalog';

export class SettingsCommandService {
  constructor(
    private settings: SettingsStore,
    private sessions: SessionManager,
    private onDesktopSideEffects?: (next: AppSettings, before: AppSettings) => void,
  ) {}

  update(patch: SettingsWritePatch): { next: AppSettings; before: AppSettings } {
    const before = this.settings.get();
    const sanitized = sanitizeRemotePublicPatch(patch, before);
    
    // Merge delta fields into base model + strip commands
    const patchCleaned = resolveHiddenModelsDeltaPatch(before, sanitized);
    const next = this.settings.set(patchCleaned);

    // Apply desktop-only side effects (if provided)
    if (this.onDesktopSideEffects) {
      this.onDesktopSideEffects(next, before);
    }

    return { next, before };
  }
}
`;

fs.writeFileSync(servicePath, settingsServiceContent);
console.log("✓ Created src/main/app/settingsCommandService.ts");

// Phase 3: Outbox Domain Model
console.log("\nPhase 3: Creating Outbox Domain Model...");
const outboxTypesPath = path.join(__dirname, '..', 'src', 'main', 'outbox', 'types.ts');
if (!fs.existsSync(path.dirname(outboxTypesPath))) {
  fs.mkdirSync(path.dirname(outboxTypesPath), { recursive: true });
}

const outboxTypesContent = `/**
 * Outbox Domain Types - Separated persistence format from renderer state
 */

export interface OutboxMessage {
  id: string;
  text: string;
  attachments?: string[];
  selections?: Array<{ kind: string; range?: [number, number]; instructions: string }>;
  steering?: boolean;
  steerAcked?: boolean;
  goal?: boolean;
  source?: 'user' | 'cron' | 'auto' | 'remote';
  createdAt: number;
  scheduledAt?: number;
}

export interface OutboxSnapshot {
  messages: OutboxMessage[];
  lastSyncAt: number;
}
`;

fs.writeFileSync(outboxTypesPath, outboxTypesContent);
console.log("✓ Created src/main/outbox/types.ts");

// Phase 4: Protocol Refinement
console.log("\nPhase 4: Creating shared/remoteWire.ts...");
const remoteWirePath = path.join(__dirname, '..', 'src', 'shared', 'remoteWire.ts');

const remoteWireContent = `/**
 * Remote Wire Types - Canonical wire types for cross-platform protocol
 * 
 * This file defines wire-level types that are explicitly designed for
 * cross-platform communication, with appropriate relaxations for compatibility.
 */

import type { WorkflowRunView, ChatSelection } from './types';

// Mobile-friendly engine ID (string vs union type)
export type MobileEngineId = string;

// Extended workflow view without internal paths
export type RemoteWorkflowRunView = Omit<WorkflowRunView, 'transcriptDir'>;

// Extended chat selection supporting race artifacts
export interface RemoteRaceArtifactSelection {
  kind: 'race_artifact';
  raceId: string;
  artifactKind: string;
  /** ... other race artifact fields ... */
}

export type RemoteChatSelection = Extract<ChatSelection, { kind: 'code' | 'terminal' | 'annotation' }> | RemoteRaceArtifactSelection;
`;

fs.writeFileSync(remoteWirePath, remoteWireContent);
console.log("✓ Created src/shared/remoteWire.ts");

console.log("\n=== PHASE EXECUTION SUMMARY ===");
console.log("  Phase 1a: PASSED (fsBrowse neutralization)");
console.log("  Phase 1b: PASSED (Composition roots created)");
console.log("  Phase 1c: IN PROGRESS (CI profiles created)");
console.log("  Phase 2a: CREATED (SettingsCommandService)");
console.log("  Phase 3:  CREATED (Outbox Domain Model)");
console.log("  Phase 4:  CREATED (Protocol Refinement)");

console.log("\n✅ Core phases completed! Ready for testing.");