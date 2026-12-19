/**
 * Cuts the objects of a list out of a JSON text that arrives in pieces, one
 * object at a time, so a very long list never has to be held as one text.
 *
 * The list is the first array whose first element is an object: the "data" of
 * {"js":{"data":[{...},{...}]}}, or the "js" of {"js":[{...}]}. Each element
 * is handed over as its own JSON text. Whatever follows the list is ignored.
 * Quotes and escapes inside strings are respected, and a piece may end
 * anywhere, even in the middle of an object or a string.
 */
export class ObjectScanner {
  /** Whether the text began like JSON at all: plain text in its place is not a list. */
  jsonLike = false;

  private started = false;
  private depth = 0;
  private inString = false;
  private escaped = false;
  // Depth just inside an array that may be the list, until its first element says.
  private candidate = 0;
  private waitingFirst = false;
  // Depth just inside the list once found; 0 until then.
  private listDepth = 0;
  private done = false;
  private capturing = false;
  private parts: string[] = [];

  constructor(private readonly onObject: (text: string) => void) {}

  write(text: string): void {
    if (this.done) return;
    // A capture that began in an earlier piece continues from the start of this one.
    let start = this.capturing ? 0 : -1;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (c === 92) this.escaped = true; // backslash
        else if (c === 34) this.inString = false; // quote
        continue;
      }
      if (c === 32 || c === 10 || c === 13 || c === 9) continue;
      if (!this.started) {
        this.started = true;
        this.jsonLike = c === 123 || c === 91;
      }
      if (this.waitingFirst) {
        this.waitingFirst = false;
        // An object first: this array is the list, and the brace below is its first element.
        if (c === 123) this.listDepth = this.candidate;
      }
      if (c === 34) {
        this.inString = true;
      } else if (c === 123) { // {
        this.depth++;
        if (this.listDepth !== 0 && this.depth === this.listDepth + 1 && !this.capturing) {
          this.capturing = true;
          start = i;
        }
      } else if (c === 91) { // [
        this.depth++;
        if (this.listDepth === 0) {
          this.candidate = this.depth;
          this.waitingFirst = true;
        }
      } else if (c === 125) { // }
        if (this.capturing && this.depth === this.listDepth + 1) {
          this.parts.push(text.slice(start, i + 1));
          const object = this.parts.join('');
          this.parts = [];
          this.capturing = false;
          start = -1;
          this.depth--;
          this.onObject(object);
          continue;
        }
        this.depth--;
      } else if (c === 93) { // ]
        if (this.listDepth !== 0 && this.depth === this.listDepth) {
          this.done = true;
          return;
        }
        this.depth--;
      }
    }
    if (this.capturing) this.parts.push(text.slice(start));
  }
}
