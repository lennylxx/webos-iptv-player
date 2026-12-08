import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NamedSchema } from './llm/types';

const { run, contextTokens, outputCap, concurrency } = vi.hoisted(() => ({
  outputCap: vi.fn(() => 0),
  concurrency: vi.fn(() => 1),
  run: vi.fn(),
  contextTokens: vi.fn(() => 16000),
}));
vi.mock('./llm/llm-service', () => ({ LlmService: { run, contextTokens, outputCap, concurrency } }));

import { LlmError } from './llm/client';
import { validate } from './llm/json';
import { planTidyBatches, suggestTidy, type TidyAiItem } from './channel-tidy-ai';

interface Task {
  user: string;
  schema: NamedSchema;
}

const item = (name: string, genre = false): TidyAiItem => ({ key: `k:${name}`, name, genre });
const task = (call: number): Task => run.mock.calls[call][0] as Task;
const reply = (value: unknown) => ({ value, dropped: 0, cached: false });

beforeEach(() => {
  run.mockReset();
  contextTokens.mockReturnValue(16000);
  outputCap.mockReturnValue(0);
  concurrency.mockReturnValue(1);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());

describe('planTidyBatches', () => {
  it('keeps names spelled alike in one batch past the item limit, within a little', () => {
    const names = [...Array.from({ length: 98 }, (_, i) => `Channel ${1000 + i}`), 'Zulu', 'Zulu HD', 'Zulu FHD', '|UK| Zulu', 'Zulu SD'];
    expect(planTidyBatches(names.map(name => item(name)), 16000).map(batch => batch.length)).toEqual([103]);
    const many = Array.from({ length: 130 }, () => item('Zulu'));
    expect(planTidyBatches(many, 16000).map(batch => batch.length)).toEqual([120, 10]);
  });

  it('orders by what the names spell, so variants of one channel share a batch', () => {
    const batches = planTidyBatches([item('Bravo'), item('|UK| Alpha'), item('Alpha HD')], 16000);
    expect(batches[0].map(entry => entry.name)).toEqual(['Alpha HD', '|UK| Alpha', 'Bravo']);
  });
});

describe('suggestTidy', () => {
  it('sends a schema without count-sized bounds, which Gemini rejects as too many states', async () => {
    run.mockResolvedValue(reply({ names: [], genres: [], same: [] }));
    await suggestTidy(Array.from({ length: 40 }, (_, i) => item(`Channel ${i}`)));
    const bounds = JSON.stringify(task(0).schema.schema).match(/"(maxItems|minItems|minimum|maximum)"/g);
    expect(bounds).toBeNull();
  });

  it('drops indices outside the batch now that the schema no longer bounds them', async () => {
    run.mockResolvedValue(reply({
      names: [{ i: 7, n: 'Alpha', c: 'high' }, { i: -1, n: 'Alpha', c: 'high' }],
      genres: [{ i: 1.5, g: 'news', c: 'high' }],
      same: [{ is: [0, 9], c: 'high' }],
    }));
    const result = await suggestTidy([item('◉ Alpha', true), item('Bravo', true)]);
    expect(result.names).toEqual({});
    expect(result.genres).toEqual({});
    expect(result.same).toEqual([]);
  });

  it('sends only names and the genre flag, and its schema accepts a full reply', async () => {
    run.mockResolvedValue(reply({ names: [], genres: [], same: [] }));
    await suggestTidy([item('Alpha', true), item('Bravo')]);
    const sent = JSON.parse(task(0).user) as { items: unknown[] };
    expect(sent.items).toEqual([{ i: 0, n: 'Alpha', g: 1 }, { i: 1, n: 'Bravo' }]);
    const full = {
      names: [{ i: 0, n: 'Alpha', c: 'high' }],
      genres: [{ i: 0, g: 'news', c: 'low' }],
      same: [{ is: [0, 1], c: 'high' }],
    };
    expect(validate(task(0).schema.schema, full)).toEqual({ value: full, dropped: 0 });
  });

  it('asks for no genres when no channel in the batch needs one', async () => {
    run.mockResolvedValue(reply({ names: [], same: [] }));
    const result = await suggestTidy([item('Alpha'), item('Bravo')]);
    const sent = run.mock.calls[0][0] as Task & { system: string };
    expect(JSON.parse(sent.user)).toEqual({ items: [{ i: 0, n: 'Alpha' }, { i: 1, n: 'Bravo' }] });
    expect(sent.system).not.toMatch(/genre/);
    expect(JSON.stringify(sent.schema.schema)).not.toMatch(/genre/);
    expect(validate(sent.schema.schema, { names: [], same: [] })).toBeTruthy();
    expect(result.checked).toHaveLength(2);
  });

  it('keeps only cleanups that drop parts, genres asked for, and disjoint sets', async () => {
    const items = [item('◉ Alpha ⁵⁰ᶠᵖˢ', true), item('Alpha One'), item('Bravo'), item('Charlie')];
    run.mockResolvedValue(reply({
      names: [{ i: 0, n: 'Alpha', c: 'high' }, { i: 2, n: 'Bravo Channel', c: 'high' }],
      genres: [{ i: 0, g: 'news', c: 'low' }, { i: 2, g: 'sports', c: 'high' }],
      same: [{ is: [0, 1], c: 'high' }, { is: [1, 3], c: 'low' }, { is: [2, 2], c: 'high' }],
    }));
    const result = await suggestTidy(items);
    expect(result.names).toEqual({ 'k:◉ Alpha ⁵⁰ᶠᵖˢ': { name: 'Alpha', likely: true } });
    expect(result.genres).toEqual({ 'k:◉ Alpha ⁵⁰ᶠᵖˢ': { genre: 'news', likely: false } });
    expect(result.same).toEqual([{ keys: ['k:◉ Alpha ⁵⁰ᶠᵖˢ', 'k:Alpha One'], likely: true }]);
    expect(result.checked).toHaveLength(4);
  });

  it('stops at a failure and keeps the batches before it', async () => {
    const many = Array.from({ length: 250 }, (_, i) => item(`Channel ${1000 + i}`));
    run.mockResolvedValueOnce(reply({ names: [], genres: [], same: [] }))
      .mockRejectedValueOnce(new LlmError('cap', 'limit'));
    const onBatch = vi.fn((result: { checked: string[] }) => result.checked.length);
    const result = await suggestTidy(many, { onBatch });
    // Once, for the batch that answered, with what it found so far.
    expect(onBatch).toHaveBeenCalledTimes(1);
    expect(onBatch.mock.results[0].value).toBe(100);
    expect(result.checked).toHaveLength(100);
    expect(result.failure).toBe('cap');
    expect(result.failedBatches).toBe(2);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('splits a batch whose reply was cut off instead of giving up on the rest', async () => {
    const many = Array.from({ length: 100 }, (_, i) => item(`Channel ${1000 + i}`));
    run.mockRejectedValueOnce(new LlmError('context', 'Reply is over its budget', 0, 0, 'output-cap'))
      .mockResolvedValue(reply({ names: [], genres: [], same: [] }));
    const result = await suggestTidy(many);
    expect(run.mock.calls.map(call => (JSON.parse((call[0] as Task).user) as { items: unknown[] }).items.length))
      .toEqual([100, 50, 50]);
    expect(result.checked).toHaveLength(100);
    expect(result.failure).toBeNull();
    expect(result.failedBatches).toBe(0);
    expect(result.batches).toBe(2);
  });

  it('sends as many batches at once as the endpoint takes', async () => {
    concurrency.mockReturnValue(2);
    const many = Array.from({ length: 300 }, (_, i) => item(`Channel ${1000 + i}`));
    const answers: Array<() => void> = [];
    run.mockImplementation(() => new Promise(resolve => answers.push(() => resolve(reply({ names: [], genres: [], same: [] })))));
    const finished = suggestTidy(many);
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(2);
    answers[0]();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
    answers[1]();
    answers[2]();
    const result = await finished;
    expect(result.checked).toHaveLength(300);
    expect(result.batches).toBe(3);
  });
  it('counts a batch cut off after another failed as failed, not as left to send', async () => {
    concurrency.mockReturnValue(2);
    const many = Array.from({ length: 300 }, (_, i) => item(`Channel ${1000 + i}`));
    let cutOff: (error: Error) => void = () => undefined;
    run.mockRejectedValueOnce(new LlmError('cap', 'limit'))
      .mockImplementationOnce(() => new Promise((_, reject) => { cutOff = reject; }));
    const onProgress = vi.fn<(done: number, total: number) => void>();
    const finished = suggestTidy(many, { onProgress });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    cutOff(new LlmError('context', 'Reply is over its budget', 0, 0, 'output-cap'));
    const result = await finished;
    expect(run).toHaveBeenCalledTimes(2);
    expect(result.failedBatches).toBe(result.batches);
    expect(onProgress).toHaveBeenLastCalledWith(0, result.batches);
  });

  it('sends the parts of a late split together and reports each finished batch', async () => {
    concurrency.mockReturnValue(2);
    const many = Array.from({ length: 200 }, (_, i) => item(`Channel ${1000 + i}`));
    let cutOff: (error: Error) => void = () => undefined;
    const answers: Array<() => void> = [];
    run.mockImplementationOnce(() => new Promise((_, reject) => { cutOff = reject; }))
      .mockResolvedValueOnce(reply({ names: [], same: [] }))
      .mockImplementation(() => new Promise(resolve => answers.push(() => resolve(reply({ names: [], same: [] })))));
    const onProgress = vi.fn<(done: number, total: number) => void>();
    const finished = suggestTidy(many, { onProgress });
    await vi.waitFor(() => expect(onProgress).toHaveBeenCalledWith(1, 2));
    cutOff(new LlmError('context', 'Reply is over its budget', 0, 0, 'output-cap'));
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(4));
    answers.forEach(answer => answer());
    const result = await finished;
    expect(result.checked).toHaveLength(200);
    expect(onProgress).toHaveBeenCalledWith(2, 3);
    expect(onProgress).toHaveBeenLastCalledWith(3, 3);
  });
  it('gives the parts of a cut-off batch and the later batches more than the budget it was cut off at', async () => {
    const many = Array.from({ length: 200 }, (_, i) => item(`Channel ${1000 + i}`));
    run.mockRejectedValueOnce(new LlmError('context', 'Reply is over its budget', 0, 0, 'output-cap', 0, 0, 9160))
      .mockResolvedValue(reply({ names: [], same: [] }));
    await suggestTidy(many);
    const budgets = run.mock.calls.map(call => (call[0] as { maxTokens: number }).maxTokens);
    expect(budgets).toEqual([80 + 45 * 100, 5038, 5038, 10076]);
  });

  it('raises the budget once for two batches cut off at the same budget together', async () => {
    concurrency.mockReturnValue(2);
    const many = Array.from({ length: 200 }, (_, i) => item(`Channel ${1000 + i}`));
    run.mockRejectedValueOnce(new LlmError('context', 'Reply is over its budget', 0, 0, 'output-cap', 0, 0, 9160))
      .mockRejectedValueOnce(new LlmError('context', 'Reply is over its budget', 0, 0, 'output-cap', 0, 0, 9160))
      .mockResolvedValue(reply({ names: [], same: [] }));
    await suggestTidy(many);
    const budgets = run.mock.calls.slice(2).map(call => (call[0] as { maxTokens: number }).maxTokens);
    expect(budgets).toEqual([5038, 5038, 5038, 5038]);
  });

  it('keeps the later batches as planned after a cut-off with an output cap known, so a rerun hits their cache', async () => {
    outputCap.mockReturnValue(8192);
    const many = Array.from({ length: 300 }, (_, i) => item(`Channel ${1000 + i}`));
    run.mockRejectedValueOnce(new LlmError('context', 'Reply is over its budget', 0, 0, 'output-cap', 0, 0, 8192))
      .mockResolvedValue(reply({ names: [], same: [] }));
    await suggestTidy(many);
    expect(run.mock.calls.map(call => (JSON.parse((call[0] as Task).user) as { items: unknown[] }).items.length))
      .toEqual([100, 50, 50, 100, 100]);
  });

  it('stops every batch in flight when the user cancels, and sends nothing after', async () => {
    concurrency.mockReturnValue(2);
    const controller = new AbortController();
    const many = Array.from({ length: 400 }, (_, i) => item(`Channel ${1000 + i}`));
    run.mockImplementation((sent: { signal: AbortSignal }) => new Promise((_, reject) => {
      sent.signal.addEventListener('abort', () => reject(new LlmError('cancelled', 'Canceled')));
    }));
    const onProgress = vi.fn<(done: number, total: number) => void>();
    const finished = suggestTidy(many, { signal: controller.signal, onProgress });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    controller.abort();
    const result = await finished;
    expect(run).toHaveBeenCalledTimes(2);
    expect(result.failure).toBe('cancelled');
    expect(result.failedBatches).toBe(result.batches);
    expect(onProgress).toHaveBeenLastCalledWith(0, 4);
  });
  it('sends one batch at a time to an endpoint that takes one', async () => {
    const many = Array.from({ length: 300 }, (_, i) => item(`Channel ${1000 + i}`));
    let inFlight = 0;
    let most = 0;
    run.mockImplementation(async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await Promise.resolve();
      inFlight--;
      return reply({ names: [], same: [] });
    });
    const onProgress = vi.fn<(done: number, total: number) => void>();
    const result = await suggestTidy(many, { onProgress });
    expect(most).toBe(1);
    expect(onProgress.mock.calls).toEqual([[0, 3], [1, 3], [1, 3], [2, 3], [2, 3], [3, 3], [3, 3]]);
    expect(result.checked).toHaveLength(300);
  });
  it('sends the halves of a batch too slow to answer, and ends the run when a half is too slow too', async () => {
    const many = Array.from({ length: 100 }, (_, i) => item(`Channel ${1000 + i}`));
    run.mockRejectedValueOnce(new LlmError('timeout', 'Timed out'))
      .mockResolvedValueOnce(reply({ names: [], same: [] }))
      .mockRejectedValueOnce(new LlmError('timeout', 'Timed out'));
    const result = await suggestTidy(many);
    expect(run.mock.calls.map(call => (JSON.parse((call[0] as Task).user) as { items: unknown[] }).items.length))
      .toEqual([100, 50, 50]);
    expect(result.checked).toHaveLength(50);
    expect(result.failure).toBe('timeout');
    expect(result.failedBatches).toBe(1);
  });

  it('marks a budget raised past the plan, so a server refusing it splits rather than lowers Context size', async () => {
    const many = Array.from({ length: 200 }, (_, i) => item(`Channel ${1000 + i}`));
    run.mockRejectedValueOnce(new LlmError('context', 'Reply is over its budget', 0, 0, 'output-cap', 0, 0, 9160))
      .mockResolvedValue(reply({ names: [], same: [] }));
    await suggestTidy(many);
    expect(run.mock.calls.map(call => (call[0] as { raisedBudget?: boolean }).raisedBudget)).toEqual([false, true, true, true]);
  });
  it('raises the budget once for replies that keep running on, not again at every split', async () => {
    const many = Array.from({ length: 200 }, (_, i) => item(`Channel ${1000 + i}`));
    run.mockRejectedValueOnce(new LlmError('context', 'Reply is over its budget', 0, 0, 'output-cap', 0, 0, 9160))
      .mockRejectedValueOnce(new LlmError('context', 'Reply is over its budget', 0, 0, 'output-cap', 0, 0, 10076))
      .mockResolvedValue(reply({ names: [], same: [] }));
    await suggestTidy(many);
    const budgets = run.mock.calls.map(call => (call[0] as { maxTokens: number }).maxTokens);
    // The last batch of 100 gets at most two and a half times its planned 4580.
    expect(budgets[budgets.length - 1]).toBe(11450);
  });
});
