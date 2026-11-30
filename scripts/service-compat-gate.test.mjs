import { describe, expect, it } from 'vitest';
import { scanServiceSource } from './service-compat-gate.mjs';

describe('service compatibility gate', () => {
  it('rejects syntax that Node.js 0.12 cannot parse', () => {
    const violations = scanServiceSource(`
      const run = async ({ value = 1 }) => \`\${value}\`;
      for (const item of items) run(item);
    `);

    expect(violations.map(item => item.name)).toEqual(expect.arrayContaining([
      'const declaration',
      'arrow function',
      'destructuring',
      'default binding value',
      'template literal',
      'for...of statement',
    ]));
  });

  it('rejects unsupported runtime APIs outside the compatibility module', () => {
    const violations = scanServiceSource(`
      Buffer.from('a');
      crypto_1.randomInt(0, 10);
      value.padStart(2, '0');
      fs.mkdirSync(dir, { recursive: true });
      new Map();
    `);

    expect(violations.map(item => item.name)).toEqual([
      'unsupported API Buffer.from',
      'unsupported method randomInt',
      'unsupported method padStart',
      'recursive fs.mkdirSync option',
      'unsupported constructor Map',
    ]);
  });

  it('rejects the APIs Node.js 0.12 lacks that came with Node.js 4', () => {
    const violations = scanServiceSource(`
      Object.assign({}, a);
      Array.from(list);
      Array.of(1);
      name.repeat(2);
      list.fill(0);
      text.codePointAt(0);
      new Proxy(target, {});
    `);

    expect(violations.map(item => item.name)).toEqual(expect.arrayContaining([
      'unsupported API Object.assign',
      'unsupported API Array.from',
      'unsupported API Array.of',
      'unsupported method repeat',
      'unsupported method fill',
      'unsupported method codePointAt',
      'unsupported constructor Proxy',
    ]));
  });

  it('rejects regular expressions that Node.js 0.12 cannot compile', () => {
    const violations = scanServiceSource(`
      var a = /x/u, b = /x/y, c = /x/s, d = /x/d, e = /[a]/v;
      var f = /(?<=a)b/, g = /(?<!a)b/, h = /(?<n>x)\\k<n>/, i = /(?<\\u0061>x)/;
      var j = /(?i:a)/, k = /(?-i:a)/, l = /(?ims-:a)/;
      var ok = /(?:a)(?=b)(?!c)[<]/gim;
    `);

    expect(violations.map(item => item.name)).toEqual([
      ...Array(5).fill('regular expression flag u, y, s, d, or v'),
      ...Array(7).fill('lookbehind, named group, or inline modifier in a regular expression'),
    ]);
  });

  it('checks a RegExp built from string constants', () => {
    const violations = scanServiceSource(`
      var a = new RegExp('x', 'y'), b = RegExp('(?<=a)b'), c = new RegExp("(?i:a)");
      var ok = new RegExp('(?:a)' + suffix, flags), ok2 = new RegExp(pattern, 'gim');
    `);

    expect(violations.map(item => item.name)).toEqual([
      'regular expression flag u, y, s, d, or v',
      'lookbehind, named group, or inline modifier in a regular expression',
      'lookbehind, named group, or inline modifier in a regular expression',
    ]);
  });

  it('allows ES5 output and guarded native APIs in compat.js', () => {
    expect(scanServiceSource(`
      var nativeFrom = Buffer.from;
      var output = nativeFrom ? nativeFrom(value) : new Buffer(value);
      fs.mkdirSync(dir, { recursive: true });
    `, 'compat.js')).toEqual([]);
  });
});
