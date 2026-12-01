import { describe, expect, it, vi } from 'vitest';

import { ExternalFolderDeliveryQueue } from './externalFolderDelivery';

const source = { bootId: 'boot-test', sweptDescendant: false };

describe('ExternalFolderDelivery', () => {
  it('未 ACK 事件可在重载后重放，ACK 后才真正出队', () => {
    const delivery = new ExternalFolderDeliveryQueue();
    const send = vi.fn();
    delivery.enqueue('/project', source);

    delivery.flush(send);
    expect(delivery.size).toBe(1);
    expect(send).toHaveBeenCalledWith({ id: 1, folder: '/project' });

    delivery.flush(send);
    expect(send).toHaveBeenCalledTimes(1);
    delivery.replayPending(send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith({ id: 1, folder: '/project' });

    expect(delivery.ack(1)).toBe(true);
    expect(delivery.size).toBe(0);
    delivery.flush(send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(delivery.ack(1)).toBe(false);
  });

  it('重复事件只抑制新项，不删除尚未 ACK 的原事件', () => {
    const onDuplicate = vi.fn();
    const delivery = new ExternalFolderDeliveryQueue(onDuplicate);
    const send = vi.fn();
    delivery.enqueue('/same', source);
    delivery.enqueue('/same', source);

    delivery.flush(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(delivery.size).toBe(1);
    expect(onDuplicate).toHaveBeenCalledWith('/same', expect.any(String), expect.any(Number));

    expect(delivery.ack(1)).toBe(true);
    delivery.flush(send);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('不同目录按 FIFO 投递并分别 ACK', () => {
    const delivery = new ExternalFolderDeliveryQueue();
    const send = vi.fn();
    delivery.enqueue('/one', source);
    delivery.enqueue('/two', source);
    delivery.flush(send);
    expect(send.mock.calls.map((call) => call[0])).toEqual([
      { id: 1, folder: '/one' },
      { id: 2, folder: '/two' },
    ]);

    expect(delivery.ack(1)).toBe(true);
    expect(delivery.size).toBe(1);
    delivery.flush(send);
    expect(send).toHaveBeenLastCalledWith({ id: 2, folder: '/two' });
    expect(delivery.ack(2)).toBe(true);
    expect(delivery.size).toBe(0);
  });

  it('重放保留 FIFO：未 ACK 旧项与新入队项只各发一次且不倒序', () => {
    const delivery = new ExternalFolderDeliveryQueue();
    const send = vi.fn();
    delivery.enqueue('/first', source);
    delivery.flush(send);
    delivery.enqueue('/second', source);
    delivery.replayPending(send);
    expect(send.mock.calls.map((call) => call[0])).toEqual([
      { id: 1, folder: '/first' },
      { id: 1, folder: '/first' },
      { id: 2, folder: '/second' },
    ]);
  });

  it('swept 回声首到即抑制，elapsedMs 不取纪元差', () => {
    const onDuplicate = vi.fn();
    const delivery = new ExternalFolderDeliveryQueue(onDuplicate);
    const send = vi.fn();
    delivery.enqueue('/echo', { bootId: 'swept-boot', sweptDescendant: true });
    delivery.flush(send);
    expect(send).not.toHaveBeenCalled();
    expect(delivery.size).toBe(0);
    expect(onDuplicate).toHaveBeenCalledWith('/echo', 'swept-descendant', undefined);
  });

  it('普通新事件不会重发未 ACK 旧项；发送异常保留重试资格', () => {
    const delivery = new ExternalFolderDeliveryQueue();
    const send = vi.fn();
    delivery.enqueue('/one', source);
    delivery.flush(send);
    delivery.enqueue('/two', source);
    delivery.flush(send);
    expect(send.mock.calls.map((call) => call[0])).toEqual([
      { id: 1, folder: '/one' },
      { id: 2, folder: '/two' },
    ]);

    const failing = new ExternalFolderDeliveryQueue();
    const failOnce = vi.fn()
      .mockImplementationOnce(() => { throw new Error('destroyed'); })
      .mockImplementation(() => undefined);
    failing.enqueue('/retry', source);
    failing.flush(failOnce);
    expect(failing.size).toBe(1);
    failing.flush(failOnce);
    expect(failOnce).toHaveBeenCalledTimes(2);
    expect(delivery.ack(1.5)).toBe(false);
    expect(delivery.ack(Number.NaN)).toBe(false);
    expect(delivery.ack(999)).toBe(false);
  });
});
