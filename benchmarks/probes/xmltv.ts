import { CONFIG } from '../../src/config';
import { fetchAndParseXMLTV } from '../../src/parsers/xmltv-loader';
import { releaseHeldRecord } from '../../src/services/held-records';

export interface BenchmarkXMLTVOptions {
  channelIds?: string[];
  channelNames?: string[];
  retainChannelCatalog?: boolean;
}

export async function loadXMLTV(url: string, options: BenchmarkXMLTVOptions) {
  const retention = {
    maxProgrammes: CONFIG.EPG.MAX_RETAINED_PROGRAMMES,
    pastWeight: CONFIG.EPG.RETAINED_PAST_WEIGHT,
    holdForCache: true,
  };
  const filter = {
    channelIds: options.channelIds && new Set(options.channelIds),
    channelNames: options.channelNames && new Set(options.channelNames),
    retainChannelCatalog: options.retainChannelCatalog,
    maxProgrammes: retention.maxProgrammes,
    pastWeight: retention.pastWeight,
  };
  const started = performance.now();
  const { data, stats } = await fetchAndParseXMLTV(url, 120000, filter, retention.holdForCache);
  try {
    return {
      durationMs: performance.now() - started,
      retention,
      channels: Object.keys(data.programmes).length,
      catalogChannels: Object.keys(data.channels).length,
      programmes: stats.programmesKept,
      programmesSeen: stats.programmesSeen,
      droppedBudget: stats.droppedBudget,
      retained: data,
    };
  } finally {
    // The probe stops at decode, without the app's subsequent cache write.
    releaseHeldRecord(data);
  }
}
