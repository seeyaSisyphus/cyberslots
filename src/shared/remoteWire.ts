/**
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
