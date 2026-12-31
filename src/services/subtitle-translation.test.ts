import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { VttCue } from '../utils/webvtt';

const { runText, contextTokens, outputCap } = vi.hoisted(() => ({
  runText: vi.fn(), contextTokens: vi.fn(() => 16000), outputCap: vi.fn(() => 0),
}));
vi.mock('./llm/llm-service', () => ({
  LlmService: { runText, contextTokens, outputCap },
}));
vi.mock('./storage-service', () => ({
  StorageService: { getOnlineSubtitleConfig: () => ({ preferredLanguage: '' }) },
}));

import { LlmError } from './llm/client';
import type { LlmTextTask } from './llm/llm-service';
import { ObservedSubtitles } from './observed-subtitles';
import { StreamingTranslation } from './streaming-translation';
import {
  batchOrder,
  englishName,
  formatLines,
  needsTranslation,
  parseLines,
  planBatches,
  replyTokens,
  sameTarget,
  SubtitleTranslation,
  targetCode,
} from './subtitle-translation';

type Outcome = { text: string; cached: boolean };

function cues(count: number, text = (i: number) => `Line ${i}`): VttCue[] {
  return Array.from({ length: count }, (_, i) => ({ start: i * 2, end: i * 2 + 1, text: text(i) }));
}

function inputLines(task: LlmTextTask): string[] {
  return task.user.split('\n').map(line => line.replace(/^\[\d+\] /, ''));
}

// Echoes each line back as "<text> (l2)", so a test can see which lines came back.
function translate(task: LlmTextTask): Promise<Outcome> {
  return Promise.resolve({ text: formatLines(inputLines(task).map(text => `${text} (l2)`)), cached: false });
}

function later(task: LlmTextTask): Promise<Outcome> {
  return new Promise(resolve => setTimeout(() => resolve(translate(task)), 0));
}

describe('streaming MKV translation', () => {
  function setup(assHeader?: string) {
    vi.useFakeTimers();
    const observed = new ObservedSubtitles([{ number: 1, name: '', language: 'l1', isDefault: true, isForced: false, assHeader }]);
    const onFailure = vi.fn();
    const stream = new StreamingTranslation(observed.tracks[0], 'l2', () => true, onFailure);
    const shown = new Set<VttCue>();
    const off = stream.subscribe((added, removed) => {
      if (removed) shown.delete(removed);
      added.forEach(cue => shown.add(cue));
    });
    stream.focus(0);
    stream.start();
    const append = (start: number, text: string, offset = start) =>
      observed.append([{ track: 1, offset, start, end: start + 2, text }]);
    return { stream, shown, off, append, onFailure };
  }

  it.each([false, true])('translates overlapping ASS layers once and preserves each style (late=%s)', async late => {
    const { append, shown, off } = setup('[Script Info]');
    runText.mockImplementation(translate);
    append(1, '0,0,Border,,0,0,0,,{\\bord3}Alpha', 1);
    if (late) await vi.runAllTimersAsync();
    append(1, '1,1,Fill,,0,0,0,,{\\bord0}Alpha', 2);
    append(3, '2,0,Default,,0,0,0,,Bravo', 3);
    await vi.runAllTimersAsync();
    expect(runText.mock.calls.map(([task]) => task.user)).toEqual(
      late ? ['[1] Alpha', '[1] Bravo'] : ['[1] Alpha\n[2] Bravo']);
    expect(Array.from(shown, cue => [cue.start, cue.end, cue.text])).toEqual([
      [1, 3, '0,0,Border,,0,0,0,,{\\bord3}Alpha (l2)'],
      [1, 3, '1,1,Fill,,0,0,0,,{\\bord0}Alpha (l2)'],
      [3, 5, '2,0,Default,,0,0,0,,Bravo (l2)'],
    ]);
    off();
  });

  it('stops after two unusable replies across arrivals and retries the originals on demand', async () => {
    const { stream, shown, off, append, onFailure } = setup();
    runText.mockResolvedValue({ text: 'Invalid', cached: false });
    for (const start of [1, 3, 5]) {
      append(start, 'Line ' + start);
      await vi.advanceTimersByTimeAsync(600);
    }
    expect(runText.mock.calls.map(([task]) => task.user)).toEqual(['[1] Line 1', '[1] Line 3']);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(stream.failed).toBe(true);
    expect(logged().join('\n')).toMatch(/event=subtitle\.translate\.incomplete reason=schema .*streaming=1/);
    expect(Array.from(shown, cue => cue.text)).toEqual(['Line 1', 'Line 3', 'Line 5']);
    runText.mockImplementation(translate);
    stream.start();
    await vi.runAllTimersAsync();
    expect(Array.from(shown, cue => cue.text)).toEqual(['Line 1 (l2)', 'Line 3 (l2)', 'Line 5 (l2)']);
    append(7, 'Another line');
    await vi.runAllTimersAsync();
    const events = logged().filter(line => line.includes('event=subtitle.translate.stream'));
    expect(events).toHaveLength(1);
    expect(events[0]).toContain('format=text applied=3 window=3');
    expect(events[0]).not.toContain('Line 1');
    off();
  });

  it('counts consecutive unusable replies inside a split streaming window', async () => {
    const { append, onFailure, off } = setup();
    outputCap.mockReturnValue(1);
    runText.mockImplementationOnce(translate).mockResolvedValue({ text: 'Invalid', cached: false });
    for (let i = 1; i <= 4; i++) append(i, 'Line ' + i);
    await vi.runAllTimersAsync();
    expect(runText).toHaveBeenCalledTimes(3);
    expect(onFailure).toHaveBeenCalledOnce();
    off();
  });

  it('prioritizes a seek over a delayed batch and ignores replies after deselection', async () => {
    const replies: Array<(value: Outcome) => void> = [];
    runText.mockImplementation(() => new Promise(resolve => replies.push(resolve)));
    const { stream, shown, off, append } = setup();
    append(1, 'Alpha');
    append(901, 'Bravo');
    await vi.advanceTimersByTimeAsync(500);
    stream.focus(900);
    await vi.advanceTimersByTimeAsync(500);
    expect(runText.mock.calls.map(([task]) => task.user)).toEqual(['[1] Alpha', '[1] Bravo']);
    replies[0]({ text: '[1] Old', cached: false });
    off();
    replies[1]({ text: '[1] Late', cached: false });
    await vi.runAllTimersAsync();
    expect(Array.from(shown, cue => cue.text)).toEqual(['Alpha', 'Bravo']);
  });

  it('coalesces a burst, escapes replies and drops evicted lines without a full track reload', async () => {
    const { stream, shown, off, append } = setup();
    runText.mockImplementation(translate);
    append(2, 'Bravo');
    append(0, 'Alpha');
    await vi.advanceTimersByTimeAsync(500);
    expect(runText.mock.calls[0][0].user).toBe('[1] Alpha\n[2] Bravo');
    expect(Array.from(shown, cue => cue.text)).toEqual(['Bravo (l2)', 'Alpha (l2)']);
    let reply!: (value: Outcome) => void;
    runText.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    append(4, 'Charlie');
    await vi.advanceTimersByTimeAsync(500);
    for (let i = 0; i < 512; i++) append(100 + i, 'Line ' + i);
    reply({ text: '[1] Old', cached: false });
    await vi.advanceTimersByTimeAsync(500);
    expect(shown.size).toBe(512);
    expect(Array.from(shown)[0].text).toBe('Line 0');
    runText.mockResolvedValueOnce({ text: '[1] <tag>&', cached: false });
    stream.advance(40);
    await vi.advanceTimersByTimeAsync(500);
    expect(Array.from(shown)[0].text).toBe('&lt;tag&gt;&amp;');
    off();
  });
});

function logged(): string[] {
  const lines = (method: 'warn' | 'log' | 'info') => vi.mocked(console[method]).mock.calls.map(args => args.join(' '));
  return [...lines('warn'), ...lines('log'), ...lines('info')];
}

function job(list: VttCue[], onLines = vi.fn<(indices: number[], texts: string[]) => void>(), position = () => 0): SubtitleTranslation {
  return new SubtitleTranslation(list, 'de', position, onLines);
}

beforeEach(() => {
  runText.mockReset();
  contextTokens.mockReset();
  contextTokens.mockReturnValue(16000);
  outputCap.mockReset();
  outputCap.mockReturnValue(0);
  vi.useRealTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

describe('planBatches', () => {
  it('splits by line count and keeps the same batches for the same cues', () => {
    const list = cues(100);
    const batches = planBatches(list, 16000);
    expect(batches.map(batch => batch.length)).toEqual([40, 40, 20]);
    expect(planBatches(list, 16000)).toEqual(batches);
    // A larger context still sends at most 40 lines a batch.
    expect(planBatches(list, 128000)).toEqual(batches);
    expect(planBatches(cues(100, () => '字'.repeat(80)), 128000).map(batch => batch.length)).toEqual([40, 40, 20]);
  });

  it('starts a new batch when the context budget runs out', () => {
    // Budget (1400 - 600) / 4 = 200; each line costs 64.
    const batches = planBatches(cues(9, () => '字'.repeat(60)), 1400);
    expect(batches.map(batch => batch.length)).toEqual([3, 3, 3]);
  });
});

describe('replyTokens', () => {
  it('leaves room for the reply within a small context', () => {
    expect(replyTokens(800, 4096)).toBe(2400);
    expect(replyTokens(874, 4096)).toBe(2622);
    expect(replyTokens(100, 16000)).toBe(2048);
    expect(replyTokens(3000, 3500)).toBe(256);
  });
});

describe('batchOrder', () => {
  it('starts at the playback position, then fills in the lines before it', () => {
    const list = cues(100);
    const batches = planBatches(list, 2000);
    const order = batchOrder(batches, list, list[50].start);
    const first = batches.findIndex(batch => batch.indexOf(50) >= 0);
    expect(order[0]).toBe(first);
    expect(order.slice().sort((a, b) => a - b)).toEqual(batches.map((_, i) => i));
    expect(order[batches.length - first]).toBe(first - 1);
  });

  it('starts at the last batch past the end', () => {
    const list = cues(50);
    expect(batchOrder(planBatches(list, 16000), list, 1e6)).toEqual([1, 0]);
  });
});

describe('needsTranslation', () => {
  it('groups Latin American Spanish sources with the regional target, not European Spanish', () => {
    expect(needsTranslation('es-MX', 'es-419')).toBe(false);
    expect(sameTarget('es-419', 'es-AR')).toBe(true);
    expect(needsTranslation('es-MX', 'es-ES')).toBe(true);
  });

  it('compares base languages, Chinese scripts, and offers an unknown one', () => {
    expect(needsTranslation('ger', 'de')).toBe(false);
    expect(needsTranslation('en', 'de')).toBe(true);
    expect(needsTranslation('', 'de')).toBe(true);
    expect(needsTranslation('zh-TW', 'zh-CN')).toBe(true);
    expect(needsTranslation('zh-Hans', 'zh-CN')).toBe(false);
    expect(needsTranslation('zh', 'zh-CN')).toBe(false);
  });
});

describe('sameTarget', () => {
  it('distinguishes explicit variants but lets a base language match its region', () => {
    expect(sameTarget('pt', 'pt-BR')).toBe(true);
    expect(sameTarget('l1-AA', 'l1-BB')).toBe(false);
    expect(sameTarget('l1-AA', 'l1-aa')).toBe(true);
    expect(englishName('pt-BR')).toBe('Brazilian Portuguese');
    expect(sameTarget('zh-CN', 'zh-TW')).toBe(false);
  });
});

describe('targetCode', () => {
  it('keeps distinct regional and script tags while abbreviating Chinese scripts', () => {
    expect(targetCode('de')).toBe('DE');
    expect(targetCode('pt-BR')).toBe('PT-BR');
    expect(targetCode('pt-PT')).toBe('PT-PT');
    expect(targetCode('sr-Cyrl')).not.toBe(targetCode('sr-Latn'));
    expect(targetCode('zh-CN')).toBe('简中');
    expect(targetCode('zh-TW')).toBe('繁中');
    expect(targetCode('zh-Hant')).toBe('繁中');
  });
});

describe('formatLines / parseLines', () => {
  it('numbers lines, carries line breaks as <br>, and reads them back', () => {
    expect(formatLines(['Alpha', 'Bravo\nCharlie'])).toBe('[1] Alpha\n[2] Bravo<br>Charlie');
    expect(parseLines('```\n[1] A\n[2] B <br/> C\n```', 2)).toEqual(new Map([[1, 'A'], [2, 'B\nC']]));
  });

  it('keeps the first of a repeated number and drops numbers out of range or empty', () => {
    const reply = 'Sure:\n[1] A\n[1] B\n[3] ignored\n[2]  \n';
    expect(parseLines(reply, 2)).toEqual(new Map([[1, 'A']]));
  });

  it('reads full-width brackets and a colon after the number', () => {
    expect(parseLines('【1】甲\n［2］：乙\n[3]: 丙', 3)).toEqual(new Map([[1, '甲'], [2, '乙'], [3, '丙']]));
  });

  it('joins an unnumbered line to the one above', () => {
    expect(parseLines('[1] A\nmore\n[2] B', 2)).toEqual(new Map([[1, 'A\nmore'], [2, 'B']]));
  });
});

describe('SubtitleTranslation', () => {
  it('sends only numbered cue text and applies the translated lines', async () => {
    runText.mockImplementation(translate);
    const onLines = vi.fn<(indices: number[], texts: string[]) => void>();
    const translation = job(cues(3), onLines);

    expect(await translation.start()).toEqual({ error: null });

    const task = runText.mock.calls[0][0] as LlmTextTask;
    expect(task.user).toBe('[1] Line 0\n[2] Line 1\n[3] Line 2');
    expect(task.system).toContain('German');
    expect(task.priority).toBe('foreground');
    expect(task.finishStarted).toBe(true);
    expect(task.accept?.('[1] A\n[2] B')).toBe(true);
    expect(task.accept?.('[1] A')).toBe(false);
    expect(onLines).toHaveBeenCalledWith([0, 1, 2], ['Line 0 (l2)', 'Line 1 (l2)', 'Line 2 (l2)']);
    expect(translation.complete).toBe(true);
    expect(translation.percent).toBe(100);
    expect(logged().join('\n')).toMatch(/event=subtitle\.translate\.start target=de lines=3 batches=1 remaining=1 resume=false/);
    expect(logged().join('\n')).toMatch(/event=subtitle\.translate\.done done=3 kept=0 cached=0 requested=1 total=3/);
  });

  it('asks to keep tag markers only for a batch that has them, and logs the extra fields', async () => {
    runText.mockImplementation(translate);
    const ass = (text: string): SubtitleTranslation => new SubtitleTranslation([{ start: 0, end: 1, text }], 'de', () => 0, vi.fn(), () => {},
      { start: ['format=ass', 'skipped=2'], finish: () => ['tags_dropped=0'] });
    await ass('A <x1/>B').start();
    await ass('A <i>B</i>').start();
    await ass('A B').start();
    await job(cues(1, () => 'A B')).start();

    const systems = runText.mock.calls.map(([task]) => (task as LlmTextTask).system);
    const keep = 'Keep tags such as <i>, </i> and <x1/> exactly, moving them with the words they mark.';
    expect(systems.map(system => system.includes(keep))).toEqual([true, true, false, false]);
    // Prompts without markers stay as they were, so their cached batches still match.
    expect(systems[3]).toBe([
      'You translate film and TV subtitles into German.',
      'Each input line is one subtitle: its number in square brackets, then its text. <br> marks a line break within a subtitle.',
      'Reply with one line per subtitle, in the same order, each starting with the same number in square brackets. Write nothing else.',
      'Never merge, split, skip, or reorder subtitles. Keep <br>, formatting tags such as <i>, and leading dashes.',
      'Write natural, concise subtitles. Keep names as they are, and copy a subtitle already in German unchanged.',
    ].join('\n'));
    expect(systems[2]).toBe(systems[3]);
    expect(logged().join('\n')).toMatch(/event=subtitle\.translate\.start target=de lines=1 batches=1 remaining=1 resume=false format=ass skipped=2/);
    expect(logged().join('\n')).toMatch(/event=subtitle\.translate\.done done=1 .* total=1 tags_dropped=0/);
  });

  it('keeps the original for lines missing from a usable reply', async () => {
    runText.mockResolvedValueOnce({ text: '[1] A\n[2] B', cached: true });
    const onLines = vi.fn<(indices: number[], texts: string[]) => void>();
    const translation = job(cues(3), onLines);

    expect(await translation.start()).toEqual({ error: null });

    expect(onLines).toHaveBeenCalledWith([0, 1], ['A', 'B']);
    expect(translation.complete).toBe(true);
    expect(logged().join('\n')).toMatch(/event=subtitle\.translate\.incomplete reason=lines_kept failed_batches=0 done=2 kept=1 cached=1 requested=0 total=3/);
  });

  it('stops when the first replies are unusable and retries them on the next start', async () => {
    runText.mockResolvedValue({ text: 'I cannot help with that.', cached: false });
    const onLines = vi.fn<(indices: number[], texts: string[]) => void>();
    const translation = job(cues(200), onLines);

    expect((await translation.start()).error?.reason).toBe('schema');
    expect(onLines).not.toHaveBeenCalled();
    expect(translation.percent).toBe(0);
    expect(logged().join('\n')).toMatch(/event=subtitle\.translate\.incomplete reason=schema failed_batches=\d+ done=0/);

    runText.mockReset();
    runText.mockImplementation(translate);
    expect(await translation.start()).toEqual({ error: null });
    expect(translation.complete).toBe(true);
  });

  it('leaves retrying a throttled batch to the AI client instead of sending it again', async () => {
    vi.useFakeTimers();
    runText
      .mockRejectedValueOnce(new LlmError('rate', 'HTTP 429', 429, 5000))
      .mockImplementation(translate);
    const translation = job(cues(3));

    const pending = translation.start();
    await vi.advanceTimersByTimeAsync(60000);

    expect((await pending).error?.reason).toBe('rate');
    expect(runText).toHaveBeenCalledTimes(1);
    expect(logged().join('\n')).not.toMatch(/subtitle\.translate\.retry/);
  });

  it('sends a batch too long for the model again in halves, and fails only a single line that still overflows', async () => {
    runText.mockImplementation((task: LlmTextTask) => (inputLines(task).length > 20
      ? Promise.reject(new LlmError('context', 'HTTP 400', 400))
      : translate(task)));
    const onLines = vi.fn<(indices: number[], texts: string[]) => void>();
    const translation = job(cues(40), onLines);
    expect(await translation.start()).toEqual({ error: null });
    expect(runText.mock.calls.map(call => inputLines(call[0] as LlmTextTask).length)).toEqual([40, 20, 20]);
    expect(onLines.mock.calls[0][0]).toHaveLength(40);

    runText.mockReset();
    runText.mockRejectedValue(new LlmError('context', 'HTTP 400', 400));
    expect((await job(cues(1)).start()).error?.reason).toBe('context');
    expect(runText).toHaveBeenCalledTimes(1);
  });

  it('sizes batches still to send for a Context size an overflow lowered mid-run, so they don\'t overflow first', async () => {
    const long = (i: number) => `${'word '.repeat(20)}${i}`;
    let overflows = 0;
    runText.mockImplementation(async (task: LlmTextTask) => {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (contextTokens() === 16000 || inputLines(task).length > 15) {
        contextTokens.mockReturnValue(2048);
        overflows++;
        throw new LlmError('context', 'HTTP 400', 400);
      }
      return translate(task);
    });
    const translation = job(cues(120, long));
    expect(await translation.start()).toEqual({ error: null });
    // The two batches already out overflow; nothing sent after that does.
    expect(overflows).toBe(2);
    expect(translation.complete).toBe(true);
  });

  it('counts a single cue cut off at the output cap as an unusable batch and goes on, while a batch splits', async () => {
    // Like the AI client: a batch of several lines may be split, a single line gets its cut-off reply.
    runText.mockImplementation((task: LlmTextTask) => {
      if (task.splittable && inputLines(task).length > 20) return Promise.reject(new LlmError('context', 'Reply is over the output cap', 0, 0, 'output-cap'));
      if (!task.splittable) return Promise.resolve({ text: '', cached: false });
      return translate(task);
    });
    const onLines = vi.fn<(indices: number[], texts: string[]) => void>();
    const translation = job(cues(41), onLines);
    expect(await translation.start()).toEqual({ error: null });
    expect(onLines.mock.calls.reduce((sum, call) => sum + call[0].length, 0)).toBe(40);
    expect(logged().join('\n')).toMatch(/event=subtitle\.translate\.incomplete reason=unusable_reply failed_batches=1/);
  });

  it('uses no line of a reply cut off at its budget, and asks a batch of several again in halves', async () => {
    runText.mockImplementation((task: LlmTextTask) => (inputLines(task).length === 1
      ? Promise.resolve({ text: '[1] Hallo, wie ge', cached: false, truncated: true })
      : translate(task)));
    const onLines = vi.fn<(indices: number[], texts: string[]) => void>();
    expect(await job(cues(1), onLines).start()).toEqual({ error: null });
    expect(onLines).not.toHaveBeenCalled();
    expect(logged().join('\n')).toMatch(/event=subtitle\.translate\.incomplete reason=unusable_reply failed_batches=1/);

    runText.mockReset();
    runText.mockImplementationOnce(() => Promise.resolve({ text: '[1] Lin', cached: false, truncated: true })).mockImplementation(translate);
    const halves = vi.fn<(indices: number[], texts: string[]) => void>();
    expect(await job(cues(4), halves).start()).toEqual({ error: null });
    expect(runText.mock.calls.map(call => inputLines(call[0] as LlmTextTask).length)).toEqual([4, 2, 2]);
    expect(halves.mock.calls[0][0]).toHaveLength(4);
  });

  it('splits a batch whose reply would pass the model\'s output cap', async () => {
    outputCap.mockReturnValue(300);
    runText.mockImplementation(translate);
    const translation = job(cues(40));
    expect(await translation.start()).toEqual({ error: null });
    const sizes = runText.mock.calls.map(call => inputLines(call[0] as LlmTextTask).length);
    expect(Math.max(...sizes)).toBeLessThan(40);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(40);
  });

  it('plans the unfinished batches again for a Context size lowered since the last run', async () => {
    const long = (i: number) => `${'word '.repeat(20)}${i}`;
    const translation = job(cues(41, long));
    runText.mockRejectedValue(new LlmError('cap', 'Daily cap reached'));
    expect((await translation.start()).error?.reason).toBe('cap');
    const before = inputLines(runText.mock.calls[0][0] as LlmTextTask).length;
    expect(before).toBe(40);

    contextTokens.mockReturnValue(2048);
    runText.mockReset();
    runText.mockImplementation(translate);
    expect(await translation.start()).toEqual({ error: null });
    const sizes = runText.mock.calls.map(call => inputLines(call[0] as LlmTextTask).length);
    expect(Math.max(...sizes)).toBeLessThan(40);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(41);
    expect(translation.complete).toBe(true);
  });

  it('skips a batch the content policy blocks and translates the rest', async () => {
    runText
      .mockRejectedValueOnce(new LlmError('blocked', 'HTTP 400', 400))
      .mockImplementation(translate);
    const translation = job(cues(120));

    expect(await translation.start()).toEqual({ error: null });
    expect(runText).toHaveBeenCalledTimes(3);
    expect(logged().join('\n')).toMatch(/event=subtitle\.translate\.incomplete reason=unusable_reply failed_batches=1/);
  });

  it('stops at a failure the AI client gave up on, timeouts and dropped connections too, and at once on a daily cap', async () => {
    vi.useFakeTimers();
    runText.mockRejectedValue(new LlmError('http', 'HTTP 503', 503, 0, 'overloaded'));
    const translation = job(cues(3));

    const pending = translation.start();
    await vi.advanceTimersByTimeAsync(30000);
    expect((await pending).error?.status).toBe(503);
    expect(runText).toHaveBeenCalledTimes(1);

    for (const reason of ['timeout', 'network'] as const) {
      runText.mockReset();
      runText.mockRejectedValue(new LlmError(reason, 'Request failed'));
      const again = translation.start();
      await vi.advanceTimersByTimeAsync(30000);
      expect((await again).error?.reason).toBe(reason);
      expect(runText).toHaveBeenCalledTimes(1);
    }

    runText.mockReset();
    runText.mockRejectedValue(new LlmError('cap', 'Daily cap reached'));
    expect((await translation.start()).error?.reason).toBe('cap');
    expect(runText).toHaveBeenCalledTimes(1);
  });

  it('ends a failed run at once instead of waiting out another batch still out', async () => {
    vi.useFakeTimers();
    runText
      .mockImplementationOnce(() => new Promise((_, reject) => setTimeout(() => reject(new LlmError('auth', 'HTTP 401', 401)), 10)))
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementation(translate);
    const translation = job(cues(200));

    const pending = translation.start();
    await vi.advanceTimersByTimeAsync(100);

    expect((await pending).error?.reason).toBe('auth');
    expect(runText).toHaveBeenCalledTimes(2);
  });

  it('stays quiet when a batch sent before a stop fails afterwards', async () => {
    const replies: Array<() => void> = [];
    runText.mockImplementation(() => new Promise<Outcome>((_, reject) => {
      replies.push(() => reject(new LlmError('http', 'HTTP 503', 503)));
    }));
    const translation = job(cues(200));

    const pending = translation.start();
    await vi.waitFor(() => expect(runText).toHaveBeenCalledTimes(2));
    translation.stop();
    expect((await pending).error?.reason).toBe('cancelled');
    replies.forEach(reply => reply());
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(logged().join('\n')).not.toMatch(/translate\.incomplete|translate\.done/);
    // The late failures leave nothing behind: the next run starts clean and finishes.
    runText.mockReset();
    runText.mockImplementation(translate);
    expect(await translation.start()).toEqual({ error: null });
    expect(translation.complete).toBe(true);
  });

  it('reports a failure at once while another sent batch is still out', async () => {
    runText
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockRejectedValueOnce(new LlmError('http', 'HTTP 400', 400));
    const translation = job(cues(200));

    expect((await translation.start()).error?.status).toBe(400);
    expect(translation.running).toBe(false);
  });

  it('resumes after a stop only once the sent batches are in, without asking for them again', async () => {
    const replies: Array<() => void> = [];
    runText.mockImplementation((task: LlmTextTask) => new Promise<Outcome>((resolve) => {
      replies.push(() => resolve(translate(task)));
    }));
    const translation = job(cues(200));
    const first = translation.start();
    await vi.waitFor(() => expect(runText).toHaveBeenCalledTimes(2));
    translation.stop();
    expect((await first).error?.reason).toBe('cancelled');

    runText.mockImplementation(translate);
    const second = translation.start();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(runText).toHaveBeenCalledTimes(2);

    replies.forEach(reply => reply());
    expect(await second).toEqual({ error: null });
    expect(runText).toHaveBeenCalledTimes(5);
    expect(translation.complete).toBe(true);
  });

  it('neither sends nor keeps a blank cue', async () => {
    runText.mockImplementation(translate);
    const onLines = vi.fn<(indices: number[], texts: string[]) => void>();
    const translation = job(cues(3, i => (i === 1 ? ' ' : `Line ${i}`)), onLines);

    expect(await translation.start()).toEqual({ error: null });

    expect((runText.mock.calls[0][0] as LlmTextTask).user).toBe('[1] Line 0\n[2] Line 2');
    expect(onLines).toHaveBeenCalledWith([0, 2], ['Line 0 (l2)', 'Line 2 (l2)']);
    expect(translation.percent).toBe(100);
    expect(logged().join('\n')).toMatch(/event=subtitle\.translate\.done done=3 kept=0/);
  });

  it('takes the batch at the current position next, so a seek is translated first', async () => {
    let position = 0;
    const list = cues(200);
    const order: string[] = [];
    runText.mockImplementation((task: LlmTextTask) => {
      order.push(inputLines(task)[0]);
      if (order.length === 1) position = list[170].start;
      return later(task);
    });
    const translation = job(list, undefined, () => position);

    await translation.start();

    // The second worker already reads the new position; then the batches before it follow.
    expect(order.slice(0, 3)).toEqual(['Line 0', 'Line 160', 'Line 120']);
  });

  it('lets sent batches finish after a stop, and reports the stop as cancelled', async () => {
    const replies: Array<() => void> = [];
    runText.mockImplementation((task: LlmTextTask) => new Promise<Outcome>((resolve) => {
      replies.push(() => resolve(translate(task)));
    }));
    const onLines = vi.fn<(indices: number[], texts: string[]) => void>();
    const translation = job(cues(200), onLines);

    const pending = translation.start();
    expect(translation.start()).toBe(pending);
    await vi.waitFor(() => expect(runText).toHaveBeenCalledTimes(2));
    translation.stop();
    expect(translation.running).toBe(false);
    replies.forEach(reply => reply());

    expect((await pending).error?.reason).toBe('cancelled');
    expect(runText).toHaveBeenCalledTimes(2);
    expect(onLines).toHaveBeenCalledTimes(2);
    expect(logged().join('\n')).not.toMatch(/incomplete|translate\.done/);
  });
});
