import type { Channel, Programme } from '../../types';
import type { SearchPostedGuide } from '../../workers/tasks';
import { EpgService } from '../epg-service';
import type { ProgramResult } from './search-engine';

interface Schedule {
  first: number;
  length: number;
  fields(index: number): string[];
  programme(index: number): Programme;
}

function locate(starts: number[], index: number): number {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (starts[mid] <= index) low = mid;
    else high = mid;
  }
  return low;
}

// The worker ranks in playlist order. Post each schedule once and translate
// only the requested hits from playlist positions to schedule positions.
export class PageProgrammes {
  private readonly schedules: Schedule[] = [];
  private readonly byId = new Map<string, { key: number; programme: Schedule['programme'] }>();
  private readonly origins = new Map<object, Map<string, number>>();
  private readonly expanders: Schedule['programme'][] = [];
  private readonly uniqueStarts: number[] = [];
  private readonly channels: number[] = [];
  private readonly scheduleIds: number[] = [];
  private readonly starts: number[] = [];
  readonly lists = new Map<string, Programme[]>();
  length = 0;
  unique = 0;

  constructor(private readonly playlist: Channel[] = []) {}

  add(id: string, channel: number): number {
    let entry = this.byId.get(id);
    if (!entry) {
      let key = this.schedules.length;
      let schedule: Schedule;
      const compact = EpgService.compactSchedule(id);
      if (compact) {
        let ids = this.origins.get(compact.origin);
        if (!ids) this.origins.set(compact.origin, ids = new Map());
        key = ids.get(compact.id) ?? key;
        if (compact.length) ids.set(compact.id, key);
        schedule = { first: this.unique, ...compact };
      } else {
        const list = EpgService.scanProgrammes(id) ?? [];
        this.lists.set(id, list);
        schedule = {
          first: this.unique, length: list.length,
          programme: i => list[i],
          fields: i => [list[i].title, list[i].category, list[i].description],
        };
      }
      if (!schedule.length) key = -1;
      else if (key === this.schedules.length) {
        this.schedules.push(schedule);
        this.uniqueStarts.push(this.unique);
        this.unique += schedule.length;
      }
      entry = { key, programme: schedule.programme };
      this.byId.set(id, entry);
    }
    const { key } = entry;
    if (key < 0) return 0;
    // Shifted aliases share searchable fields but have distinct playback times.
    this.expanders.push(entry.programme);
    this.channels.push(channel);
    this.scheduleIds.push(key);
    this.starts.push(this.length);
    const count = this.schedules[key].length;
    this.length += count;
    return count;
  }

  mapping(): SearchPostedGuide {
    return {
      channels: new Uint32Array(this.channels),
      schedules: new Uint32Array(this.scheduleIds),
      counts: Uint32Array.from(this.schedules, schedule => schedule.length),
    };
  }

  uniqueDocument(index: number): string[] {
    const schedule = this.schedules[locate(this.uniqueStarts, index)];
    return schedule.fields(index - schedule.first);
  }

  document(index: number): string[] {
    const run = locate(this.starts, index);
    const channel = this.playlist[this.channels[run]];
    const fields = this.schedules[this.scheduleIds[run]].fields(index - this.starts[run]);
    fields.push(channel.name, channel.group);
    return fields;
  }

  results(indices: number[]): ProgramResult[] {
    const hits: ProgramResult[] = [];
    for (const index of indices) {
      if (index < 0 || index >= this.length) continue;
      const run = locate(this.starts, index);
      const channelIndex = this.channels[run];
      const programme = this.expanders[run](index - this.starts[run]);
      hits.push({ channel: this.playlist[channelIndex], channelIndex, programme });
    }
    return hits;
  }
}
