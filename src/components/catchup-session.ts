// One play() of a catch-up program, until another play(), playVod(), or
// stop() ends it.
export class CatchupSession {
  // The element still has the previous stream's clock, or was emptied after failure.
  heldClock: { position: number; duration: number } | null = null;
  offset = 0;
  // The program position the current part of a catch-up from an offset was
  // asked from.
  partFrom = 0;
  // A resume seek the native player has not landed yet, in program time.
  resumeTarget: number | null = null;
  // After a missed retry, keep its landing time until playback moves on.
  seekRetry: 'pending' | number | null = null;
  sourceIndex = 0;
  variantConfirmed = false;
  // Whether this catch-up ever played, to tell an archive that has nothing.
  played = false;
  // A paused catch-up of the program on air that failed was asked for again once.
  pausedRetry = false;
  // A seek in a catch-up from an offset reloads the stream; a paused one
  // stays paused.
  restartPaused = false;

  constructor(
    // An unbounded catch-up URL plays on into live, and one for a program
    // still on air ends at the time it was requested; either starts at
    // `offset` seconds of the program, so position = offset + currentTime.
    readonly fromOffset: boolean,
    // Its URL ends at the time it was requested, so the stream ends before
    // the program does and the next part needs another request.
    readonly capped: boolean,
  ) {}
}
