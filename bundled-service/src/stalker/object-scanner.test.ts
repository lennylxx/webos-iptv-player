import { describe, expect, it } from 'vitest';
import { ObjectScanner } from './object-scanner';

// A piece size of 1 puts a boundary after every character, the worst case.
const PIECE_SIZES = [1, 2, 3, 5, 7, 13, 64, 100000];

function scan(text: string, pieceSize: number): { objects: unknown[]; jsonLike: boolean } {
  const objects: unknown[] = [];
  const scanner = new ObjectScanner((object) => { objects.push(JSON.parse(object)); });
  for (let at = 0; at < text.length; at += pieceSize) scanner.write(text.slice(at, at + pieceSize));
  return { objects: objects, jsonLike: scanner.jsonLike };
}

// The same objects whatever the piece size.
function expectObjects(text: string, expected: unknown[]): void {
  for (const size of PIECE_SIZES) {
    expect(scan(text, size).objects, 'piece size ' + String(size)).toEqual(expected);
  }
}

describe('ObjectScanner', () => {
  it('cuts the list out of a data wrapper', () => {
    expectObjects('{"js":{"data":[{"id":"1","name":"One"},{"id":"2","name":"Two"}],"total_items":2}}',
      [{ id: '1', name: 'One' }, { id: '2', name: 'Two' }]);
  });

  it('cuts the list out of a bare array', () => {
    expectObjects('{"js":[{"id":"1"},{"id":"2"}]}', [{ id: '1' }, { id: '2' }]);
    expectObjects('[{"id":"1"}]', [{ id: '1' }]);
  });

  it('is not fooled by braces, brackets, quotes, and escapes inside strings', () => {
    const tricky = { id: '1', name: 'a}b{c]d[e"f\\g', note: '\\"}' };
    expectObjects('{"js":{"data":[' + JSON.stringify(tricky) + ',{"id":"2"}]}}', [tricky, { id: '2' }]);
  });

  it('keeps nested objects and arrays inside their channel', () => {
    const nested = { id: '1', cmds: [{ id: 'a', url: 'x' }, { id: 'b', list: [1, [2, { z: 3 }]] }], extra: { deep: { deeper: [] } } };
    expectObjects('{"js":{"data":[' + JSON.stringify(nested) + ',{"id":"2"}]}}', [nested, { id: '2' }]);
  });

  it('skips an array before the list that is not made of objects', () => {
    expectObjects('{"js":{"genres":["a","b"],"flags":[],"data":[{"id":"1"}]}}', [{ id: '1' }]);
  });

  it('ignores what follows the list, even another list', () => {
    expectObjects('{"js":{"data":[{"id":"1"}],"extra":[{"id":"9"}]},"more":[{"id":"8"}]}', [{ id: '1' }]);
  });

  it('keeps text that is not ASCII', () => {
    const arabic = { id: '1', name: 'قناة ┃ الأولى 4K' };
    expectObjects('{"js":{"data":[' + JSON.stringify(arabic) + ']}}', [arabic]);
  });

  it('copes with whitespace and line breaks between everything', () => {
    expectObjects('{ "js" : { "data" : [\n  { "id" : "1" } ,\r\n\t{ "id" : "2" }\n ] } }', [{ id: '1' }, { id: '2' }]);
  });

  it('finds no object in an empty list, but knows the text was JSON', () => {
    for (const size of PIECE_SIZES) {
      const result = scan('{"js":{"data":[],"total_items":0}}', size);
      expect(result.objects).toEqual([]);
      expect(result.jsonLike).toBe(true);
    }
  });

  it('says plain text is not JSON', () => {
    for (const size of PIECE_SIZES) {
      const result = scan('Authorization failed.', size);
      expect(result.objects).toEqual([]);
      expect(result.jsonLike).toBe(false);
    }
  });

  it('hands over an object only once it is complete', () => {
    const seen: string[] = [];
    const scanner = new ObjectScanner((object) => { seen.push(object); });
    scanner.write('{"js":{"data":[{"id":"1","na');
    expect(seen).toEqual([]);
    scanner.write('me":"One"},{"id":"2"');
    expect(seen).toEqual(['{"id":"1","name":"One"}']);
    scanner.write('}]}}');
    expect(seen).toEqual(['{"id":"1","name":"One"}', '{"id":"2"}']);
  });

  it('reads a long list without holding more than one object', () => {
    const count = 20000;
    let text = '{"js":{"data":[';
    for (let i = 1; i <= count; i++) text += (i > 1 ? ',' : '') + '{"id":"' + String(i) + '","name":"Ch ' + String(i) + '"}';
    text += ']}}';
    let seen = 0;
    let last = '';
    const scanner = new ObjectScanner((object) => { seen++; last = object; });
    for (let at = 0; at < text.length; at += 1000) scanner.write(text.slice(at, at + 1000));
    expect(seen).toBe(count);
    expect(JSON.parse(last)).toEqual({ id: String(count), name: 'Ch ' + String(count) });
  });
});
