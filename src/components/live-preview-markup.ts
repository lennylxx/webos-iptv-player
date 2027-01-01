import { CONFIG } from '../config';
import { t } from '../i18n';
import { EpgService } from '../services/epg-service';
import type { Channel, LivePlaybackSnapshot, Programme } from '../types';
import { html, raw, type Safe } from '../utils/dom';
import { morph } from '../utils/morph';
import { addDisplayDays, displayDayKey, formatDayLabel, formatPosition, formatTime } from '../utils/time';
import { PLAY_ICON } from './icons';
import { liveBadge } from './live-badge';
import { liveSource, programTitle, programView } from './program-translation';

// The live preview's markup, which Live and the Guide share.

export interface LivePrograms {
  program: Programme | null;
  upcoming: Programme[];
}

export function previewPrograms({ channel, catchup }: LivePlaybackSnapshot): LivePrograms {
  if (catchup) {
    const { info } = catchup;
    return {
      program: {
        start: new Date(info.start * 1000), stop: new Date(info.end * 1000),
        title: info.title, description: info.description, icon: info.icon, category: '',
      },
      upcoming: [],
    };
  }
  const epgId = EpgService.findChannelId(channel, true);
  return {
    program: epgId ? EpgService.getNowPlaying(epgId) : null,
    upcoming: epgId
      ? EpgService.getUpcoming(epgId, CONFIG.PLAYER.LIVE_PREVIEW_UPCOMING_COUNT)
          .filter(item => item.stop.getTime() > item.start.getTime())
      : [],
  };
}

/** What covers the picture until it plays, or why it doesn't; '' while it plays. */
export function livePreviewMessage(state: LivePlaybackSnapshot): string {
  return state.status === 'loading' ? t('common.loading')
    : state.status === 'buffering' ? t('preview.connecting')
    : state.status === 'error' ? state.failure ?? t('player.streamError') : '';
}

/** Over the picture: the message, or the LIVE badge where `badge` asks for one. */
export function livePreviewOverlay(state: LivePlaybackSnapshot, badge = true): Safe {
  const message = livePreviewMessage(state);
  return html`
        ${message || !badge || state.catchup ? '' : liveBadge('live-preview-badge', 'preview-badge')}
        ${message ? html`
          <div class="live-preview-message"
               data-key="preview-message">${message}</div>` : ''}`;
}

export function livePreviewHeading(channel: Channel, now: Date, controls: Safe | '' = ''): Safe {
  return html`
      <div class="live-preview-heading" data-key="preview-heading">
        <span class="live-preview-channel">${channel.name}</span>
        ${controls}
        <time class="live-preview-clock" datetime="${formatTime(now)}">${formatTime(now)}</time>
      </div>`;
}

/** The Guide's window for the picture, which shows through it: only what stands over it has a background. */
export function guidePreviewSlot(playing: boolean, content: Safe): Safe {
  return html`
      <div class="epg-preview-slot ${playing ? '' : 'is-idle'}" data-key="epg-preview"
           ${raw(playing ? 'data-hover-target' : '')} aria-label="${t('preview.fullScreen')}">${content}</div>`;
}

export function guidePreviewIdle(content: Safe = html`${raw(PLAY_ICON)}`): Safe {
  return html`<div class="epg-preview-idle" data-key="idle">${content}</div>`;
}

export function livePreviewProgress(program: Programme, now: Date): Safe {
  const length = program.stop.getTime() - program.start.getTime();
  return progressBar(program.title, now.getTime() - program.start.getTime(), length);
}

function progressBar(title: string, position: number, duration: number): Safe {
  const fraction = duration > 0 ? Math.max(0, Math.min(1, position / duration)) : 0;
  return html`
          <div class="live-preview-progress" data-key="progress" role="progressbar" aria-label="${title}"
               aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(fraction * 100)}">
            <div style="width:${fraction * 100}%"></div>
          </div>`;
}

type Replay = NonNullable<LivePlaybackSnapshot['catchup']>;

function replayProgress({ info, position, duration }: Replay): Safe {
  return html`
    <div class="live-preview-schedule">
      <span>${t('common.catchup')}</span>
      <span>${formatPosition(position)} / ${formatPosition(duration)}</span>
    </div>
    ${progressBar(info.title, position, duration)}`;
}

export function replayPreview(replay: Replay): Safe {
  return html`<div class="preview-replay" data-key="replay">${replayProgress(replay)}</div>`;
}

export function updateReplayProgress(root: HTMLElement, replay: Replay, position: number, duration: number): void {
  if (Math.floor(replay.position) === Math.floor(position) && replay.duration === duration) return;
  replay.position = position;
  replay.duration = duration;
  const el = root.querySelector<HTMLElement>('.preview-replay');
  if (el) morph(el, replayProgress(replay));
}

export function minutesLeft(program: Programme, now: Date): string {
  return t('preview.timeLeft', {
    minutes: Math.max(0, Math.ceil((program.stop.getTime() - now.getTime()) / 60000)),
  });
}

function timeRange(program: Programme): string {
  return `${formatTime(program.start)}\u2013${formatTime(program.stop)}`;
}

function upcomingRows(upcoming: Programme[], now: Date, channel: Channel): Safe {
  let previousDay = displayDayKey(now);
  const tomorrow = displayDayKey(addDisplayDays(now, 1));
  return html`${upcoming.map(item => {
    const day = displayDayKey(item.start);
    const showDay = day !== previousDay;
    previousDay = day;
    const label = formatDayLabel(item.start);
    return html`
        ${showDay ? html`
          <div class="live-preview-day-separator" data-key="day:${day}">
            <span>${day === tomorrow ? t('common.tomorrow') : label.weekday}, ${label.date}</span>
          </div>` : ''}
        <div class="live-preview-program"
             data-key="program:${item.start.getTime()}:${item.stop.getTime()}">
          <time>${timeRange(item)}</time><span>${programTitle(programView(liveSource(channel), item))}</span>
        </div>`;
  })}`;
}

export function livePreviewDetails({ channel, catchup }: LivePlaybackSnapshot, { program, upcoming }: LivePrograms, now: Date): Safe {
  const length = program ? program.stop.getTime() - program.start.getTime() : 0;
  return html`
      <div class="live-preview-details" data-key="preview-details">
        ${program ? html`<h2 class="live-preview-title">${programTitle(programView(liveSource(channel), program))}</h2>` : ''}
        ${catchup ? replayPreview(catchup) : program && length > 0 ? html`
          <div class="live-preview-schedule">
            <time class="live-preview-time-range">${timeRange(program)}</time>
            <span class="live-preview-remaining">${minutesLeft(program, now)}</span>
          </div>
          ${livePreviewProgress(program, now)}` : ''}
        ${upcoming.length ? html`
          <div class="live-preview-upcoming">
            <h3>${t('player.upNext')}</h3>
            ${upcomingRows(upcoming, now, channel)}
          </div>` : program && !catchup ? html`<p class="live-preview-empty">${t('preview.noUpcoming')}</p>` : ''}
      </div>`;
}

/** Hides the upcoming rows that don't fit whole, with the day labels left without one. */
export function fitUpcoming(container: HTMLElement): void {
  const details = container.querySelector<HTMLElement>('.live-preview-details');
  const upcoming = container.querySelector<HTMLElement>('.live-preview-upcoming');
  if (!details || !upcoming) return;
  const bounds = details.getBoundingClientRect();
  if (bounds.height <= 0) return;
  let visible = 0;
  let lastVisible: HTMLElement | null = null;
  const rows = Array.from(upcoming.querySelectorAll<HTMLElement>('.live-preview-program'));
  const separators = Array.from(
    upcoming.querySelectorAll<HTMLElement>('.live-preview-day-separator'),
  );
  upcoming.style.display = '';
  for (const row of rows) {
    row.classList.remove('last-visible');
    row.style.display = '';
  }
  for (const separator of separators) separator.style.display = '';
  for (const row of rows) {
    if (row.getBoundingClientRect().bottom > bounds.bottom) row.style.display = 'none';
    else {
      visible++;
      lastVisible = row;
    }
  }
  lastVisible?.classList.add('last-visible');
  for (const separator of separators) {
    let sibling = separator.nextElementSibling;
    let hasVisibleProgram = false;
    while (sibling && !sibling.classList.contains('live-preview-day-separator')) {
      if (sibling.classList.contains('live-preview-program')
          && (sibling as HTMLElement).style.display !== 'none') {
        hasVisibleProgram = true;
        break;
      }
      sibling = sibling.nextElementSibling;
    }
    if (!hasVisibleProgram) separator.style.display = 'none';
  }
  if (!visible) upcoming.style.display = 'none';
}

/** What the fitted preview says: the program that airs, then the upcoming ones left on screen. */
export function shownPrograms(container: HTMLElement, { program, upcoming }: LivePrograms): Programme[] {
  const rows = container.querySelectorAll<HTMLElement>('.live-preview-upcoming .live-preview-program');
  return [program, ...upcoming.filter((_, i) => rows[i] && rows[i].style.display !== 'none')]
    .filter((text): text is Programme => !!text && !!text.title.trim());
}
