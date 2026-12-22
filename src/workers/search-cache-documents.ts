import { foldSearchText } from '../utils/channel-search';
import { SearchCacheError } from './search-cache-reader';
import { sourceIndexValue, type SourceIndex } from './search-source-index';
import type {
  SearchCachedChannels,
  SearchCachedNames,
  SearchCachedProgrammes,
  SearchDocumentSamples,
} from './tasks';

// Documents here hold folded values: ranking only ever sees folded text, so a
// sample that folds to the same values ranks the same.
export function verifySamples(documentAt: (item: number) => string[] | undefined, samples: SearchDocumentSamples): void {
  for (let i = 0; i < samples.indices.length; i++) {
    const actual = documentAt(samples.indices[i]);
    const expected = samples.documents[i];
    if (!actual || actual.length !== expected.length) {
      throw new SearchCacheError('sample_mismatch');
    }
    for (let field = 0; field < expected.length; field++) {
      if (actual[field] !== foldSearchText(expected[field])) {
        throw new SearchCacheError('sample_mismatch');
      }
    }
  }
}

function checkLength(index: SourceIndex, length: number): void {
  if (index.length !== length) throw new SearchCacheError('record_changed');
}

export function foldDocuments(documents: string[][]): string[][] {
  return documents.map(fields => fields.map(foldSearchText));
}

// Customization keeps the source values on `sourceName` / `sourceGroup`, so
// the index holds the uncustomized fields whatever was applied when the record
// was written; the main thread sends the customized documents as overrides.
export function cachedChannelDocuments(
  index: SourceIndex,
  request: SearchCachedChannels,
): string[][] {
  checkLength(index, request.length);
  const selection = request.selection;
  const documents: string[][] = new Array(selection.length);
  for (let i = 0; i < selection.length; i++) {
    const item = selection[i];
    if (item >= index.length) throw new SearchCacheError('selection_out_of_range');
    documents[i] = [sourceIndexValue(index, item, 0), sourceIndexValue(index, item, 1), ''];
  }
  if (request.overrideIndices.length !== request.overrides.length) {
    throw new SearchCacheError('override_invalid');
  }
  for (let i = 0; i < request.overrideIndices.length; i++) {
    const item = request.overrideIndices[i];
    if (item >= documents.length) throw new SearchCacheError('override_invalid');
    documents[item] = request.overrides[i].map(foldSearchText);
  }
  verifySamples(item => documents[item], request.samples);
  return documents;
}

export function cachedNameDocuments(
  index: SourceIndex,
  request: SearchCachedNames,
): string[] {
  checkLength(index, request.length);
  const selection = request.selection;
  const count = selection ? selection.length : index.length;
  const names: string[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const item = selection ? selection[i] : i;
    if (item >= index.length) throw new SearchCacheError('selection_out_of_range');
    names[i] = sourceIndexValue(index, item, 0);
  }
  verifyNameSamples(request.samples, item => names[item]);
  return names;
}

/** Checks the page's names of a whole record, in order, against the index without copying them out. */
export function checkWholeCachedNames(index: SourceIndex, request: SearchCachedNames): void {
  checkLength(index, request.length);
  verifyNameSamples(request.samples, item => (item >= 0 && item < index.length ? sourceIndexValue(index, item, 0) : undefined));
}

function verifyNameSamples(samples: SearchDocumentSamples, nameAt: (item: number) => string | undefined): void {
  for (let i = 0; i < samples.indices.length; i++) {
    const expected = samples.documents[i];
    if (expected.length !== 1 || nameAt(samples.indices[i]) !== foldSearchText(expected[0])) {
      throw new SearchCacheError('sample_mismatch');
    }
  }
}

export function checkProgrammeRuns(request: SearchCachedProgrammes): void {
  const runs = request.runChannels.length;
  if (request.runRecords.length !== runs
      || request.runIds.length !== runs
      || request.runCounts.length !== runs) {
    throw new SearchCacheError('runs_invalid');
  }
  for (let run = 0; run < runs; run++) {
    if (request.runRecords[run] >= request.records.length) {
      throw new SearchCacheError('runs_invalid');
    }
  }
}

interface RunLookup {
  positions: Map<string, number>;
  starts: Uint32Array;
}

// Where each channel id's programmes start in an EPG index.
const runLookups = new WeakMap<SourceIndex, RunLookup>();

export function runLookupOf(index: SourceIndex): RunLookup {
  let lookup = runLookups.get(index);
  if (lookup) return lookup;
  const ids = index.runIds ?? [];
  const counts = index.runCounts ?? new Uint32Array(0);
  lookup = { positions: new Map(), starts: new Uint32Array(ids.length) };
  let start = 0;
  for (let i = 0; i < ids.length; i++) {
    lookup.positions.set(ids[i], i);
    lookup.starts[i] = start;
    start += counts[i];
  }
  runLookups.set(index, lookup);
  return lookup;
}
