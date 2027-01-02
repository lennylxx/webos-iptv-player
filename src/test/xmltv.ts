import { XMLTVStreamParser, type XMLTVParseOptions } from '../parsers/xmltv-parser';

// Tests and microbenchmarks already have the whole feed, including for an order retry.
export function parseXMLTVWithStats(text: string, options: XMLTVParseOptions = {}) {
  const parser = new XMLTVStreamParser(options);
  parser.write(text);
  const data = parser.finish();
  if (!parser.needsOrderRetry()) return { data, stats: parser.stats };

  const retry = new XMLTVStreamParser(parser.retryOptions(options));
  retry.write(text);
  return { data: retry.finish(), stats: retry.stats };
}
