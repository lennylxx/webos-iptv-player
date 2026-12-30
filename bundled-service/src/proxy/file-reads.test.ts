import { expect, it, vi } from 'vitest';
import { FileReads, type FileRead } from './file-reads';

function request(queue: FileReads, range: string | null) {
  const read: FileRead = { range, start: vi.fn(), cancel: vi.fn(() => queue.release(read)) };
  queue.enqueue(read);
  return read;
}

it('queues a duplicate and HEAD, and drops a canceled waiter without blocking playback', () => {
  const queue = new FileReads();
  const playing = request(queue, 'bytes=0-');
  const duplicate = request(queue, 'bytes=0-');
  const head = request(queue, null);
  expect(playing.cancel).not.toHaveBeenCalled();
  expect(duplicate.start).not.toHaveBeenCalled();
  queue.release(duplicate);
  expect(head.start).not.toHaveBeenCalled();
  queue.release(playing);
  expect(head.start).toHaveBeenCalledOnce();
  expect(duplicate.start).not.toHaveBeenCalled();
});

it('releases queued reads when the entry proves to be a manifest', () => {
  const queue = new FileReads();
  const first = request(queue, 'bytes=0-');
  const second = request(queue, 'bytes=0-');
  queue.manifest();
  expect(second.start).toHaveBeenCalledOnce();
  expect(request(queue, 'bytes=20-').start).toHaveBeenCalledOnce();
  expect(first.cancel).not.toHaveBeenCalled();
});
