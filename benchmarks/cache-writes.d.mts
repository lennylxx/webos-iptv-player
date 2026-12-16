export function installWriteProbe(report?: (text: string) => void): void;
export function trackWrites(phase: 'cold' | 'warm' | 'unchanged' | 'renewed' | 'changed'): {
  record(text: string): void;
  quiet(ms: number): boolean;
  report(workers: number): {
    cacheTx: number;
    userTx: number;
    writeRequests: number;
    userRequests: number;
    metadataPuts: number;
    bodyPuts: number;
    indexPuts: number;
    logicalWriteBytes: number;
    abortedTx: number;
    abortedRequests: number;
    transactions: Array<{
      realm: 'page' | 'worker';
      event: 'complete' | 'abort';
      stores: Record<string, { requests: number; puts: number; bytes: number }>;
    }>;
  };
};
