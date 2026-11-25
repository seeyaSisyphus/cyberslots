import { expect } from 'vitest';

import type { UnifiedMessage } from '../../src/shared/types';
import { findSteerMorphologyAnomalies } from '../../src/shared/steerPolicy';
import { hasInFlightTurn } from '../../src/shared/turnFold';

function messageIndex(messages: readonly UnifiedMessage[], predicate: (message: UnifiedMessage) => boolean, label: string): number {
  const index = messages.findIndex(predicate);
  expect(index, label).toBeGreaterThanOrEqual(0);
  return index;
}

export function assertUserEchoPlacement(
  messages: readonly UnifiedMessage[],
  mode: 'split' | 'in-turn',
  expectTurnId: number,
  messageId?: string,
): void {
  const userIndex = messageIndex(
    messages,
    (message) => message.kind === 'user' && (messageId === undefined || message.id === messageId),
    `missing steer user echo ${messageId ?? ''}`.trim(),
  );
  const user = messages[userIndex]!;
  expect(user.turnId, `steer echo must belong to turn ${expectTurnId}`).toBe(expectTurnId);

  if (mode === 'split') {
    const previousEndIndex = messages.findLastIndex(
      (message, index) => index < userIndex && message.kind === 'turn_end' && message.turnId < expectTurnId,
    );
    expect(previousEndIndex, 'split steer echo must follow the previous turn_end').toBeGreaterThanOrEqual(0);
    expect(userIndex).toBeGreaterThan(previousEndIndex);
    return;
  }

  const nextOutputIndex = messages.findIndex(
    (message, index) =>
      index > userIndex &&
      message.turnId === expectTurnId &&
      (message.kind === 'text' || message.kind === 'thinking' || message.kind === 'tool_call'),
  );
  expect(nextOutputIndex, 'in-turn steer echo must precede subsequent engine output').toBeGreaterThan(userIndex);
  const previousBoundaryIndex = messages.findLastIndex(
    (message, index) =>
      index < userIndex &&
      message.turnId === expectTurnId &&
      message.kind === 'tool_call' &&
      message.status !== 'in_progress' &&
      message.status !== 'pending',
  );
  expect(previousBoundaryIndex, 'in-turn steer echo must follow a terminal tool boundary').toBeGreaterThanOrEqual(0);
  expect(userIndex).toBeGreaterThan(previousBoundaryIndex);
}

export function assertNoOrphanEcho(messages: readonly UnifiedMessage[]): void {
  const orphans = findSteerMorphologyAnomalies(messages).filter((anomaly) => anomaly.code === 'orphan-echo');
  expect(
    orphans.map((anomaly) => ({ id: anomaly.messageId, turnId: anomaly.turnId })),
    'orphan steer echo left before a sealed turn',
  ).toEqual([]);
}

export function assertTurnStatsOwnership(messages: readonly UnifiedMessage[]): void {
  const ends = messages.flatMap((message, index) =>
    message.kind === 'turn_end' ? [{ index, turnId: message.turnId, stopReason: message.stopReason }] : [],
  );
  for (let index = 1; index < ends.length; index += 1) {
    expect(
      ends[index]!.turnId,
      `turn_end order inversion at message ${ends[index]!.index}: ${ends[index - 1]!.turnId} -> ${ends[index]!.turnId}`,
    ).toBeGreaterThan(ends[index - 1]!.turnId);
  }
  const mislabeled = ends.filter((end) =>
    end.stopReason === 'background' &&
    messages.some((message) => message.kind === 'user' && message.turnId === end.turnId),
  );
  expect(mislabeled, 'user-driven steer continuation must not be labeled background').toEqual([]);
  expect(hasInFlightTurn([...messages]), 'stream tail must not retain an in-flight turn').toBe(false);
}
