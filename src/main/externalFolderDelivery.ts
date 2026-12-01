import type { ExternalFolderDelivery as ExternalFolderDeliveryPayload } from '@shared/ipc';

import {
  decideExternalFolderDelivery,
  initialDeliveryState,
  type DeliveryDecision,
  type DeliveryState,
  type ExternalFolderSource,
} from './externalFolderGate';

interface PendingExternalFolder extends ExternalFolderDeliveryPayload {
  source: ExternalFolderSource | null;
  sent: boolean;
}

export class ExternalFolderDeliveryQueue {
  private readonly pending: PendingExternalFolder[] = [];
  private nextId = 1;
  private deliveryState: DeliveryState = initialDeliveryState();

  constructor(
    private readonly onDuplicate?: (folder: string, reason: DeliveryDecision['reason'], elapsedMs?: number) => void,
  ) {}

  get size(): number {
    return this.pending.length;
  }

  enqueue(folder: string, source: ExternalFolderSource | null): void {
    this.pending.push({ id: this.nextId++, folder, source, sent: false });
  }

  flush(send: (delivery: ExternalFolderDeliveryPayload) => void): void {
    for (const next of [...this.pending]) {
      if (next.sent) continue;
      if (this.deliver(next, send) === 'failed') break;
    }
  }

  replayPending(send: (delivery: ExternalFolderDeliveryPayload) => void): void {
    for (const next of [...this.pending]) {
      if (this.deliver(next, send) === 'failed') break;
    }
  }

  private deliver(next: PendingExternalFolder, send: (delivery: ExternalFolderDeliveryPayload) => void): 'sent' | 'suppressed' | 'failed' {
    if (next.sent) {
      try {
        send({ id: next.id, folder: next.folder });
        return 'sent';
      } catch {
        return 'failed';
      }
    }
    const now = Date.now();
    const decision = decideExternalFolderDelivery(this.deliveryState, { folder: next.folder, source: next.source }, now);
    if (!decision.deliver) {
      this.remove(next.id);
      try {
        this.onDuplicate?.(next.folder, decision.reason, this.deliveryState.at > 0 ? now - this.deliveryState.at : undefined);
      } catch {
        // 日志/通知失败不改变投递事务。
      }
      return 'suppressed';
    }
    try {
      send({ id: next.id, folder: next.folder });
      this.deliveryState = decision.state;
      next.sent = true;
      return 'sent';
    } catch {
      return 'failed';
    }
  }

  ack(id: number): boolean {
    if (!Number.isInteger(id)) return false;
    return this.remove(id);
  }

  private remove(id: number): boolean {
    const index = this.pending.findIndex((item) => item.id === id);
    if (index < 0) return false;
    this.pending.splice(index, 1);
    return true;
  }
}

