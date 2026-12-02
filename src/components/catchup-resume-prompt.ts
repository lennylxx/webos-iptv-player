import type { Action } from '../types';
import { Focus, type FocusScope, type Via } from '../navigation/focus-scope';
import type { ScopeId } from '../navigation/scope-ids';
import { html } from '../utils/dom';
import { morph } from '../utils/morph';
import { t } from '../i18n';
import { formatPosition, formatTime } from '../utils/time';

type PromptKey = 'live' | 'resume' | 'start-over' | 'cancel';

interface ResumeHandlers {
  onResume: () => void;
  onStartOver: () => void;
  onCancel: () => void;
}

interface LiveHandlers {
  onLive: () => void;
  onStartOver: () => void;
  onCancel: () => void;
  // Offered with the position it resumes from, when there is one.
  onResume?: () => void;
}

const LABELS: Record<PromptKey, 'epg.watchLive' | 'common.resume' | 'prompt.startOver' | 'common.cancel'> = {
  live: 'epg.watchLive',
  resume: 'common.resume',
  'start-over': 'prompt.startOver',
  cancel: 'common.cancel',
};

export class CatchupResumePrompt {
  private el: HTMLElement | null = null;
  private handlers: ResumeHandlers | null = null;
  private onLive: (() => void) | null = null;
  private keys: PromptKey[] = ['resume', 'start-over', 'cancel'];
  private focusIdx = 0;
  private title = '';
  private position = 0;
  // The program on air's start: its resume point reads in clock time, as
  // the player shows that program.
  private startMs: number | null = null;
  private scope: FocusScope | null = null;

  // `id` names the focus scope, registered on the first show.
  constructor(private readonly id: ScopeId) {}

  get visible(): boolean {
    return this.el !== null && !this.el.classList.contains('hidden');
  }

  /** Asks about a program on air: watch it live, resume it from `position`
   *  when `onResume` is given, or start it over. */
  showLive(title: string, position: number, startMs: number, handlers: LiveHandlers): void {
    const { onLive, onResume } = handlers;
    this.open(title, position, ['live', ...(onResume ? ['resume' as const] : []), 'start-over', 'cancel'],
      { ...handlers, onResume: onResume ?? (() => {}) }, onLive, startMs);
  }

  show(title: string, position: number, handlers: ResumeHandlers): void {
    this.open(title, position, ['resume', 'start-over', 'cancel'], handlers, null, null);
  }

  private open(
    title: string,
    position: number,
    keys: PromptKey[],
    handlers: ResumeHandlers,
    onLive: (() => void) | null,
    startMs: number | null,
  ): void {
    if (!this.scope) {
      this.scope = Focus.register({
        id: this.id,
        root: () => this.el,
        restrict: 'self-only',
        onAction: (action) => this.handleAction(action),
        defaultKey: () => this.keys[this.focusIdx],
      });
    }
    this.handlers = handlers;
    this.onLive = onLive;
    this.keys = keys;
    this.focusIdx = 0;
    this.title = title;
    this.position = position;
    this.startMs = startMs;
    if (!this.el) {
      this.el = document.createElement('div');
      this.el.className = 'catchup-resume-prompt';
      // Self-activates on click; mark so the global click handler skips it.
      this.el.setAttribute('data-self-activate', '');
      this.bindEvents();
    }
    // Last in <body>, so it paints above a prompt of its tier shown before it.
    document.body.appendChild(this.el);
    this.el.classList.remove('hidden');
    this.render();
    Focus.push(this.scope);
    this.moveTo(this.focusIdx, 'key');
  }

  hide(): void {
    this.el?.classList.add('hidden');
    this.handlers = null;
    if (this.scope) Focus.pop(this.scope);
  }

  handleAction(action: Action): void {
    if (!this.visible) return;
    switch (action) {
      case 'left':
        if (this.focusIdx > 0) this.moveTo(this.focusIdx - 1, 'key');
        break;
      case 'right':
        if (this.focusIdx < this.keys.length - 1) this.moveTo(this.focusIdx + 1, 'key');
        break;
      case 'select':
        this.activate(this.focusIdx);
        break;
      case 'back':
        this.doCancel();
        break;
      default:
        break;
    }
  }

  private moveTo(idx: number, via: Via): void {
    this.focusIdx = idx;
    this.scope?.focus(this.keys[idx], via);
    Focus.flush();
  }

  private activate(idx: number): void {
    const h = this.handlers;
    const onLive = this.onLive;
    const key = this.keys[idx];
    this.hide();
    if (key === 'live') onLive?.();
    else if (key === 'resume') h?.onResume();
    else if (key === 'start-over') h?.onStartOver();
    else h?.onCancel();
  }

  private doCancel(): void {
    const h = this.handlers;
    this.hide();
    h?.onCancel();
  }

  private render(): void {
    if (!this.el) return;
    morph(this.el, html`
      <div class="catchup-resume-dialog">
        <p class="catchup-resume-message">${this.keys.indexOf('resume') < 0 ? this.title : t('prompt.resume', {
          title: this.title,
          position: this.startMs === null ? formatPosition(this.position)
            : formatTime(new Date(this.startMs + this.position * 1000)),
        })}</p>
        <div class="catchup-resume-buttons">
          ${this.keys.map(key => html`<button class="catchup-resume-btn" data-focusable
                  data-key="${key}" data-action="${key}">${t(LABELS[key])}</button>`)}
        </div>
      </div>
    `);
  }

  private bindEvents(): void {
    this.el!.addEventListener('nav:hover', (e: Event) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-action]');
      const idx = btn ? this.keys.indexOf(btn.dataset.action as PromptKey) : -1;
      if (idx >= 0) this.moveTo(idx, 'pointer');
    });

    // Hit-test the button under the pointer.
    this.el!.addEventListener('click', (e: MouseEvent) => {
      const hit = document.elementFromPoint(e.clientX, e.clientY);
      const btn = hit?.closest<HTMLElement>('[data-action]');
      if (!btn) return;
      const idx = this.keys.indexOf(btn.dataset.action as PromptKey);
      if (idx >= 0) this.activate(idx);
    });
  }
}
