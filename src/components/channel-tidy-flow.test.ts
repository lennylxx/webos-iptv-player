import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Channel, ChannelCustomization } from '../types';
import type { ReviewOptions } from './suggestion-review';
import type { TidyAiResult } from '../services/channel-tidy-ai';

const { storageMock, reviews, prompts, suggestTidy, isReady, showToast, runTask } = vi.hoisted(() => ({
  storageMock: {
    getChannelCustomization: vi.fn(() => null as ChannelCustomization | null),
    setChannelCustomization: vi.fn(),
    clearChannelCustomization: vi.fn(),
  },
  reviews: [] as ReviewOptions[],
  prompts: [] as Array<{ message: string; onConfirm: () => void; onCancel: () => void }>,
  suggestTidy: vi.fn(),
  isReady: vi.fn(() => false),
  showToast: vi.fn(),
  runTask: vi.fn(),
}));

vi.mock('../services/storage-service', () => ({ StorageService: storageMock }));
vi.mock('./toast', () => ({ showToast }));
vi.mock('../workers/app-worker-client', () => ({ runAppWorkerTask: runTask }));
vi.mock('../services/llm/llm-service', () => ({
  LlmService: { isReady, contextTokens: () => 8000, outputCap: () => 0 },
}));
vi.mock('../services/parental-control', () => ({
  ParentalControlService: { protects: () => false },
  liveParentalRequest: () => ({}),
}));
vi.mock('../services/channel-tidy-ai', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/channel-tidy-ai')>(),
  suggestTidy,
}));
vi.mock('./confirmation-prompt', () => ({
  ConfirmationPrompt: class {
    visible = false;
    show(options: { message: string; onConfirm: () => void; onCancel: () => void }): void {
      this.visible = true;
      // The prompt hides as it answers.
      prompts.push({
        message: options.message,
        onConfirm: () => { this.visible = false; options.onConfirm(); },
        onCancel: () => { this.visible = false; options.onCancel(); },
      });
    }
    hide(): void { this.visible = false; }
  },
}));
vi.mock('./suggestion-review', () => ({
  SuggestionReview: class {
    visible = false;
    show(options: ReviewOptions): void {
      this.visible = true;
      // The review hides before it tells its owner it closed.
      reviews.push({ ...options, onClose: () => { this.visible = false; options.onClose(); } });
    }
    update(patch: { items?: ReviewOptions['items']; notice?: string; action?: ReviewOptions['action'] | null }): void {
      const review = reviews[reviews.length - 1];
      if (patch.items) review.items = patch.items;
      if (patch.notice !== undefined) review.labels = { ...review.labels, notice: patch.notice || undefined };
      if (patch.action !== undefined) review.action = patch.action ?? undefined;
    }
    hide(): void { this.visible = false; }
  },
}));

import { ChannelTidyFlow, type ChannelTidyFlowOptions } from './channel-tidy-flow';
import { ChannelCustomizationService, groupKeyOf } from '../services/channel-customization';
import { planTidy } from '../services/channel-tidy';
import { channelKey } from '../utils/channel';
import { t, tp } from '../i18n';

function channel(name: string, url: string, group = '', playlist = 'p1'): Channel {
  return {
    id: '', name, logo: '', group, url, extras: null,
    playlistIds: [playlist], catchup: '', catchupSource: '', catchupDays: 0,
  };
}

let source: Channel[] = [];
let idle = true;
const groupKeys = vi.fn((): string[] => {
  const keys = new Set<string>();
  for (const ch of ChannelCustomizationService.applyTo(source, true)) keys.add(groupKeyOf(ch));
  for (const name of ChannelCustomizationService.customGroups) keys.add(name);
  return Array.from(keys);
});

let options: ChannelTidyFlowOptions;

function flow(): ChannelTidyFlow {
  options = {
    channels: () => ChannelCustomizationService.applyTo(source),
    groupKeys,
    listLabel: () => 'All',
    playlistName: id => `Playlist ${id}`,
    idle: () => idle,
    onChanged: vi.fn(),
    render: vi.fn(),
    refocus: vi.fn(),
  };
  return new ChannelTidyFlow(options);
}

function aiResult(patch: Partial<TidyAiResult>): TidyAiResult {
  return {
    checked: [], names: {}, genres: {}, same: [], batches: 1, failedBatches: 0, failure: null, ...patch,
  };
}

const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

const review = (): ReviewOptions => reviews[reviews.length - 1];

function rows(): Array<{ title: string; detail?: string; tags: string[] }> {
  return review().items.map(item => ({ title: item.title, detail: item.detail, tags: item.tags.map(tag => tag.label) }));
}

// Opens the review and runs Find with AI in it.
async function startAi(tidy: ChannelTidyFlow, result: TidyAiResult): Promise<void> {
  isReady.mockReturnValue(true);
  suggestTidy.mockResolvedValue(result);
  tidy.start();
  await flush();
  review().onAction!();
  prompts[prompts.length - 1].onConfirm();
  await flush();
}

const key = (ch: Channel): string => channelKey(ch);

beforeEach(() => {
  vi.clearAllMocks();
  reviews.length = 0;
  prompts.length = 0;
  idle = true;
  isReady.mockReturnValue(false);
  runTask.mockImplementation(async (_task: string, request: { channels: Parameters<typeof planTidy>[0] }) =>
    planTidy(request.channels));
  storageMock.getChannelCustomization.mockReturnValue(null);
  ChannelCustomizationService.reload();
});

describe('ChannelTidyFlow', () => {
  it('saves a batch of applied suggestions once', async () => {
    source = [
      channel('Alpha HD', 'http://host/a', 'News'),
      channel('Bravo HD', 'http://host/b', 'News'),
      channel('Charlie HD', 'http://host/c', 'News'),
    ];
    flow().start();
    await flush();
    const opened = reviews[0];
    expect(opened.items).toHaveLength(3);
    storageMock.setChannelCustomization.mockClear();
    opened.onDecide(opened.items.map(item => item.key), 'accepted');
    expect(storageMock.setChannelCustomization).toHaveBeenCalledTimes(1);
    storageMock.setChannelCustomization.mockClear();
    opened.onDecide(opened.items.map(item => item.key), 'rejected');
    expect(storageMock.setChannelCustomization).toHaveBeenCalledTimes(1);
  });

  it('looks the groups up once per review, for its detail lines and every apply', async () => {
    source = [
      channel('Alpha Sports', 'http://host/a'),
      channel('Bravo Sports', 'http://host/b'),
      channel('Charlie Kids', 'http://host/c'),
      channel('Delta', 'http://host/d', 'Sports'),
    ];
    flow().start();
    await flush();
    expect(rows().map(row => row.detail)).toEqual(['Move to “Sports”', 'Move to “Sports”', 'Move to “Kids”']);
    expect(rows().map(row => row.tags)).toEqual([[], [], []]);
    review().onDecide(review().items.map(item => item.key), 'accepted');
    expect(groupKeys).toHaveBeenCalledTimes(1);
    expect(ChannelCustomizationService.overrideFor(key(source[0]))?.group).toBe('Sports');
    expect(ChannelCustomizationService.overrideFor(key(source[2]))?.group).toBe('Kids');
  });

  it('opens the review at once, offering Find with AI only when the AI is ready', async () => {
    source = [channel('Alpha HD', 'http://host/a', 'News')];
    flow().start();
    await flush();
    expect(prompts).toHaveLength(0);
    expect(review().action).toBeUndefined();
    review().onClose();
    expect(options.refocus).toHaveBeenCalledTimes(1);

    isReady.mockReturnValue(true);
    flow().start();
    await flush();
    expect(prompts).toHaveLength(0);
    expect(review().action).toEqual({ label: 'Find with AI', ai: true });
    expect(review().labels.notice).toBeUndefined();
  });

  it('opens an empty review when there is nothing to suggest, so Find with AI stays at hand', async () => {
    source = [
      channel('Alpha Sports', 'http://host/a'),
      channel('Delta', 'http://host/d', 'Sports'),
    ];
    ChannelCustomizationService.toggleGroupHidden('Sports');
    isReady.mockReturnValue(true);
    flow().start();
    await flush();
    // The genre's only group is hidden, and a new group of its name would be that one.
    expect(review().items).toEqual([]);
    expect(review().labels.empty).toBe('No suggestions');
    expect(review().action?.label).toBe('Find with AI');
    expect(showToast).not.toHaveBeenCalled();
  });

  it('confirms the request count, shows progress with Stop, and drops the action once the check ends', async () => {
    source = [channel('Alpha HD', 'http://host/a', 'News'), channel('Bravo ~VIP', 'http://host/b', 'News')];
    isReady.mockReturnValue(true);
    let finish: (result: TidyAiResult) => void = () => undefined;
    let progress: (done: number, total: number) => void = () => undefined;
    suggestTidy.mockImplementation((_items: unknown, { onProgress }: { onProgress: typeof progress }) => {
      progress = onProgress;
      return new Promise<TidyAiResult>((resolve) => { finish = resolve; });
    });
    flow().start();
    await flush();
    review().onAction!();
    expect(prompts[0].message).toBe(tp('parental.aiRequests', 1));
    expect(suggestTidy).not.toHaveBeenCalled();
    prompts[0].onCancel();
    expect(suggestTidy).not.toHaveBeenCalled();

    review().onAction!();
    prompts[1].onConfirm();
    expect(review().action).toEqual({ label: 'Checking with AI… 0/1', ai: true, stop: 'Stop' });
    expect(review().labels.notice).toBe('AI can make mistakes. Nothing changes until you choose Apply.');
    progress(0, 1);
    finish(aiResult({ checked: [key(source[1])], names: { [key(source[1])]: { name: 'Bravo', likely: true } } }));
    await flush();
    expect(review().action).toBeUndefined();
    expect(rows()).toEqual([
      { title: 'Alpha HD', detail: 'Rename to “Alpha”', tags: [] },
      { title: 'Bravo ~VIP', detail: 'Rename to “Bravo”', tags: ['Likely'] },
    ]);
    expect(review().items.map(item => item.section)).toEqual(['Built-in suggestions', 'AI suggestions']);
  });

  it('says in the review why an AI check fell short', async () => {
    source = [channel('Alpha HD', 'http://host/a', 'News')];
    const notice = (): string | undefined => review().labels.notice;
    await startAi(flow(), aiResult({ failure: 'quota' }));
    expect(notice()).toBe(`${t('parental.aiLimit')} ${t('channel.tidyAiNotice')}`);
    expect(review().action).toBeUndefined();
    review().onClose();

    suggestTidy.mockRejectedValue(new Error('down'));
    flow().start();
    await flush();
    review().onAction!();
    prompts[prompts.length - 1].onConfirm();
    await flush();
    expect(notice()).toBe(`${t('parental.aiUnavailable')} ${t('channel.tidyAiNotice')}`);
    expect(review().action).toBeUndefined();
  });

  it('adds each batch as it answers, keeping the rows already shown', async () => {
    source = [
      channel('Alpha HD', 'http://host/a', 'News'),
      channel('Bravo ~VIP', 'http://host/b', 'News'),
      channel('Charlie ~VIP', 'http://host/c', 'News'),
    ];
    isReady.mockReturnValue(true);
    let batch: (result: TidyAiResult) => void = () => undefined;
    let finish: (result: TidyAiResult) => void = () => undefined;
    suggestTidy.mockImplementation((_items: unknown, { onBatch }: { onBatch: typeof batch }) => {
      batch = onBatch;
      return new Promise<TidyAiResult>((resolve) => { finish = resolve; });
    });
    flow().start();
    await flush();
    review().onAction!();
    prompts[0].onConfirm();
    // Applied, a row keeps the name it was suggested for.
    review().onDecide([review().items[0].key], 'accepted');
    const first = aiResult({ names: { [key(source[1])]: { name: 'Bravo', likely: true } } });
    batch(first);
    expect(rows().map(row => row.title)).toEqual(['Alpha HD', 'Bravo ~VIP']);
    // Dismissed, Bravo's row stays on screen with its Undo.
    review().onDecide([review().items[1].key], 'rejected');
    const second = aiResult({
      names: { ...first.names, [key(source[2])]: { name: 'Charlie', likely: false } },
    });
    batch(second);
    expect(rows().map(row => row.title)).toEqual(['Alpha HD', 'Bravo ~VIP', 'Charlie ~VIP']);
    finish(second);
    await flush();
    expect(rows().map(row => row.title)).toEqual(['Alpha HD', 'Bravo ~VIP', 'Charlie ~VIP']);
  });

  it('drops a rule’s undecided row once the AI hides its channel, and keeps a decided one', async () => {
    source = [
      channel('Alpha One HD', 'http://host/a', 'News'),
      channel('Alpha 1 FHD', 'http://host/b', 'News'),
      channel('Bravo HD', 'http://host/c', 'News'),
      channel('Bravo Two 4K', 'http://host/d', 'News'),
    ];
    isReady.mockReturnValue(true);
    let batch: (result: TidyAiResult) => void = () => undefined;
    suggestTidy.mockImplementation((_items: unknown, { onBatch }: { onBatch: typeof batch }) => {
      batch = onBatch;
      return new Promise<TidyAiResult>(() => undefined);
    });
    flow().start();
    await flush();
    expect(rows().map(row => row.title)).toEqual(['Alpha One HD', 'Alpha 1 FHD', 'Bravo HD', 'Bravo Two 4K']);
    // The viewer dismisses Bravo HD's rename before the AI hides Bravo HD.
    review().onDecide([review().items[2].key], 'rejected');
    review().onAction!();
    prompts[0].onConfirm();
    batch(aiResult({
      same: [
        { keys: [key(source[0]), key(source[1])], likely: true },
        { keys: [key(source[3]), key(source[2])], likely: true },
      ],
    }));
    expect(rows().map(row => `${row.title}: ${row.detail}`)).toEqual([
      'Alpha 1 FHD: Rename to “Alpha 1”',
      'Bravo HD: Rename to “Bravo”',
      'Bravo Two 4K: Rename to “Bravo Two”',
      'Alpha One HD: Duplicate of “Alpha 1 FHD”',
      'Bravo HD: Duplicate of “Bravo Two 4K”',
    ]);
  });

  it('keeps an AI suggestion about a channel the review itself changed, and drops one changed elsewhere', async () => {
    source = [
      channel('Alpha HD', 'http://host/a', 'News'),
      channel('Alpha One 4K', 'http://host/b', 'News'),
      channel('Bravo ~VIP', 'http://host/c', 'News'),
    ];
    isReady.mockReturnValue(true);
    let finish: (result: TidyAiResult) => void = () => undefined;
    suggestTidy.mockReturnValue(new Promise<TidyAiResult>((resolve) => { finish = resolve; }));
    flow().start();
    await flush();
    // Applies the rules' renames, Alpha HD's among them.
    review().onDecide(review().items.map(item => item.key), 'accepted');
    review().onAction!();
    prompts[0].onConfirm();
    ChannelCustomizationService.rename(key(source[2]), 'Bravo Two');
    finish(aiResult({
      same: [{ keys: [key(source[0]), key(source[1])], likely: true }],
      names: { [key(source[2])]: { name: 'Bravo', likely: true } },
    }));
    await flush();
    expect(rows().filter(row => row.tags.length).map(row => `${row.title}: ${row.detail}`))
      .toEqual(['Alpha HD: Duplicate of “Alpha One 4K”']);
  });

  it('Stop keeps what the check found and offers Find with AI again', async () => {
    source = [channel('Alpha HD', 'http://host/a', 'News'), channel('Bravo ~VIP', 'http://host/b', 'News')];
    isReady.mockReturnValue(true);
    suggestTidy.mockImplementation((_items: unknown, { signal }: { signal: AbortSignal }) =>
      new Promise<TidyAiResult>((resolve) => {
        signal.addEventListener('abort', () => resolve(aiResult({
          failure: 'cancelled', checked: [key(source[1])], names: { [key(source[1])]: { name: 'Bravo', likely: true } },
        })));
      }));
    flow().start();
    await flush();
    review().onAction!();
    prompts[0].onConfirm();
    review().onAction!();
    await flush();
    expect(prompts).toHaveLength(1);
    expect(review().action).toEqual({ label: 'Find with AI', ai: true });
    expect(rows().map(row => row.title)).toEqual(['Alpha HD', 'Bravo ~VIP']);
    expect(review().labels.notice).toBe('AI can make mistakes. Nothing changes until you choose Apply.');
  });

  it('closing the review stops the AI check, and nothing it finds after shows', async () => {
    source = [channel('Alpha HD', 'http://host/a', 'News'), channel('Bravo ~VIP', 'http://host/b', 'News')];
    isReady.mockReturnValue(true);
    let signal: AbortSignal | null = null;
    let finish: (result: TidyAiResult) => void = () => undefined;
    suggestTidy.mockImplementation((_items: unknown, request: { signal: AbortSignal }) => {
      signal = request.signal;
      return new Promise<TidyAiResult>((resolve) => { finish = resolve; });
    });
    const tidy = flow();
    tidy.start();
    await flush();
    review().onAction!();
    prompts[0].onConfirm();
    const opened = review();
    opened.onClose();
    expect(signal!.aborted).toBe(true);
    expect(options.refocus).toHaveBeenCalledTimes(1);
    finish(aiResult({ names: { [key(source[1])]: { name: 'Bravo', likely: true } } }));
    await flush();
    expect(opened.items).toHaveLength(1);
    expect(reviews).toHaveLength(1);
    expect(tidy.label).toBe('Tidy up channels');
  });

  it('opens nothing when the plan ends while the list is busy, and plans again on the next press', async () => {
    source = [channel('Alpha HD', 'http://host/a', 'News')];
    const tidy = flow();
    idle = false;
    tidy.start();
    await flush();
    expect(reviews).toHaveLength(0);
    idle = true;
    tidy.start();
    await flush();
    expect(reviews).toHaveLength(1);
    expect(runTask).toHaveBeenCalledTimes(2);
  });

  it('keeps the other AI suggestions of a channel whose AI duplicate was dismissed', async () => {
    source = [
      channel('Alpha One ~VIP', 'http://host/a'),
      channel('Alpha 1 HD', 'http://host/b', 'News'),
    ];
    const tidy = flow();
    const result = aiResult({
      same: [{ keys: [key(source[0]), key(source[1])], likely: true }],
      names: { [key(source[0])]: { name: 'Alpha One', likely: true } },
    });
    await startAi(tidy, result);
    const hide = review().items.find(item => item.key.indexOf('hide|') === 0)!;
    review().onDecide([hide.key], 'rejected');
    review().onClose();

    await startAi(tidy, result);
    expect(rows().map(row => row.detail)).toEqual(['Rename to “Alpha 1”', 'Rename to “Alpha One”']);
  });

  it('removes a group the review made once its last channel moves back', async () => {
    source = [channel('Alpha Kids', 'http://host/a'), channel('Bravo Kids', 'http://host/b')];
    flow().start();
    await flush();
    const [first, second] = review().items.map(item => item.key);
    review().onDecide([first, second], 'accepted');
    expect(ChannelCustomizationService.customGroups).toEqual(['Kids']);
    review().onUndo(first, 'accepted');
    expect(ChannelCustomizationService.customGroups).toEqual(['Kids']);
    review().onUndo(second, 'accepted');
    expect(ChannelCustomizationService.customGroups).toEqual([]);
  });

  it('drops an AI rename that would take a name the list shows', async () => {
    source = [
      channel('Alpha ~VIP', 'http://host/a', 'News'),
      channel('Bravo ~VIP', 'http://host/b', 'News'),
      channel('Charlie HD', 'http://host/c', 'News'),
    ];
    await startAi(flow(), aiResult({
      names: {
        [key(source[0])]: { name: 'Charlie', likely: true },
        [key(source[1])]: { name: 'Bravo', likely: true },
      },
    }));
    expect(rows().map(row => `${row.title}: ${row.detail}`)).toEqual([
      'Charlie HD: Rename to “Charlie”',
      'Bravo ~VIP: Rename to “Bravo”',
    ]);
  });

  it('resets after a failed plan, says so, and leaves no rejection', async () => {
    runTask.mockRejectedValue(new Error('no worker'));
    source = [channel('Alpha HD', 'http://host/a', 'News')];
    const tidy = flow();
    const broken = vi.spyOn(ChannelCustomizationService, 'overrideFor').mockImplementation(() => {
      throw new Error('broken');
    });
    tidy.start();
    expect(tidy.label).toBe('Loading…');
    await flush();
    broken.mockRestore();
    expect(tidy.label).toBe('Tidy up channels');
    expect(showToast).toHaveBeenCalledWith('Couldn’t tidy up channels. Try again.');
    tidy.start();
    await flush();
    expect(reviews).toHaveLength(1);
  });

  it('keeps channels of two playlists apart and tells same-named rows apart', async () => {
    source = [
      channel('Alpha', 'http://host/a', 'News', 'p1'),
      channel('Alpha', 'http://host/b', 'News', 'p2'),
      channel('Bravo FHD', 'http://host/c', 'News', 'p1'),
      channel('Bravo SD', 'http://host/d', 'News', 'p1'),
    ];
    await startAi(flow(), aiResult({
      same: [{ keys: [key(source[0]), key(source[1])], likely: true }],
      names: {},
    }));
    expect(rows()).toEqual([
      { title: 'Bravo FHD', detail: 'Rename to “Bravo”', tags: [] },
      { title: 'Bravo SD', detail: 'Duplicate of “Bravo FHD”', tags: [] },
    ]);

    source = [
      channel('Kappa Sports', 'http://host/a', 'Other', 'p1'),
      channel('Kappa Sports', 'http://host/b', 'Misc', 'p2'),
    ];
    ChannelCustomizationService.reload();
    isReady.mockReturnValue(false);
    flow().start();
    await flush();
    expect(rows()).toEqual([
      { title: 'Kappa Sports', detail: 'Move to “Sports” · Other · Playlist p1', tags: [] },
      { title: 'Kappa Sports', detail: 'Move to “Sports” · Misc · Playlist p2', tags: [] },
    ]);
  });

  it('tells rows of one name apart only when they are different channels', async () => {
    source = [channel('Kappa ~VIP', 'http://host/a', 'Other', 'p1'), channel('Lima', 'http://host/b', 'Misc', 'p2')];
    await startAi(flow(), aiResult({
      names: { [key(source[0])]: { name: 'Kappa', likely: true } },
      genres: { [key(source[0])]: { genre: 'sports', likely: true } },
    }));
    expect(rows()).toEqual([
      { title: 'Kappa ~VIP', detail: 'Rename to “Kappa”', tags: ['Likely'] },
      { title: 'Kappa ~VIP', detail: 'Move to “Sports”', tags: ['Likely'] },
    ]);
  });

  it('never offers to hide the better stream once its name was cleaned up', async () => {
    source = [channel('Alpha HD', 'http://host/a', 'News'), channel('Alpha UHD', 'http://host/b', 'News')];
    const tidy = flow();
    tidy.start();
    await flush();
    expect(rows()).toEqual([
      { title: 'Alpha HD', detail: 'Duplicate of “Alpha UHD”', tags: [] },
      { title: 'Alpha UHD', detail: 'Rename to “Alpha”', tags: [] },
    ]);
    // The viewer keeps both streams and takes the new name.
    review().onDecide([review().items[0].key], 'rejected');
    review().onDecide([review().items[1].key], 'accepted');
    review().onClose();

    await startAi(tidy, aiResult({ same: [{ keys: [key(source[0]), key(source[1])], likely: true }] }));
    expect(rows().filter(row => row.title === 'Alpha')).toEqual([]);
  });

  it('never hides a channel the rules keep over its duplicates', async () => {
    source = [
      channel('Alpha HD', 'http://host/a', 'News'),
      channel('Alpha SD', 'http://host/b', 'News'),
      channel('Alpha One 4K', 'http://host/c', 'News'),
    ];
    // The rules hide Alpha SD as a duplicate of Alpha HD; the AI sets Alpha
    // HD with Alpha One 4K, whose quality it would otherwise keep.
    await startAi(flow(), aiResult({ same: [{ keys: [key(source[0]), key(source[2])], likely: true }] }));
    const hides = rows().filter(row => row.detail!.indexOf('Duplicate of') === 0);
    expect(hides).toEqual([
      { title: 'Alpha SD', detail: 'Duplicate of “Alpha HD”', tags: [] },
      { title: 'Alpha One 4K', detail: 'Duplicate of “Alpha HD”', tags: ['Likely'] },
    ]);
  });
});
