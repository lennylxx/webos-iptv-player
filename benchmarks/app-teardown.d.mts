export const TEARDOWN_QUERY: string;

export interface TeardownClient {
  call(method: string, params?: Record<string, unknown>): Promise<any>;
  on(method: string, listener: (event: any) => void): () => void;
}

export interface StoppedAppPage {
  appUrl: string;
  identifier: string;
}

export function stopAppPage(
  client: TeardownClient,
  evaluate: <T>(fn: () => T) => Promise<T>,
  options?: { timeoutMs?: number; commandTimeoutMs?: number; log?: (message: string) => void },
): Promise<StoppedAppPage>;

export function releaseAppPage(client: TeardownClient, stopped: StoppedAppPage, commandTimeoutMs?: number): Promise<void>;

export function withAppStopped<T>(
  client: TeardownClient,
  evaluate: <R>(fn: () => R) => Promise<R>,
  work: () => Promise<T>,
  options?: {
    action?: string;
    retry?: string;
    reload?: (appUrl: string) => Promise<void>;
    log?: (message: string) => void;
    commandTimeoutMs?: number;
  },
): Promise<T>;

export function checkDebuggerSupport(
  client: TeardownClient,
  options?: { minChromium?: number },
): Promise<number>;

export function automaticCleanup(options: {
  fixtureStarted: boolean;
  backupExists: () => Promise<boolean>;
  cleanup: () => Promise<unknown>;
  describe?: () => Promise<string>;
  failure?: Error | null;
  retry: string;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}): Promise<'skipped' | 'cleaned' | 'failed' | 'relaunch-failed'>;

export function waitForLoad(
  client: TeardownClient,
  action: () => Promise<unknown>,
  options?: { timeoutMs?: number; commandTimeoutMs?: number },
): Promise<void>;

export const COMMAND_TIMEOUT_MS: number;

export function bounded<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T>;

export function boundedCall(
  client: TeardownClient,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs?: number,
): Promise<any>;

export function navigateWithoutCache(
  client: TeardownClient,
  url: string,
  options?: { timeoutMs?: number; commandTimeoutMs?: number },
): Promise<void>;

export function errorMessage(error: unknown): string;

export function outcomeUnknown(error: unknown): boolean;
