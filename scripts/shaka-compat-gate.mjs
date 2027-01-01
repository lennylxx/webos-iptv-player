import { parse } from 'acorn';
import { ALLOWLIST, scanBundle } from './compat-gate.mjs';

const EXPECTED_RAW = new Map([
  ['finally', 3],
  ['BigInt', 17],
]);

function describe(violations) {
  return violations.map(({ name, count }) => `${name} x${count}`).join(', ') || 'none';
}

function expectViolations(label, violations, expected) {
  if (
    violations.length !== expected.size
    || violations.some(({ name, count }) => expected.get(name) !== count)
  ) {
    throw new Error(
      `Shaka compatibility assumptions changed in ${label}: `
      + `expected ${describe(Array.from(expected, ([name, count]) => ({ name, count })))}, `
      + `found ${describe(violations)}. Review the pinned Shaka bundle before updating this gate.`,
    );
  }
}

function children(node) {
  const result = [];
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item.type === 'string') result.push(item);
      }
    } else if (value && typeof value.type === 'string') {
      result.push(value);
    }
  }
  return result;
}

function hasBigIntAvailabilityCheck(node) {
  if (
    node.type === 'BinaryExpression'
    && node.operator === 'in'
    && node.left.type === 'Literal'
    && node.left.value === 'BigInt'
    && node.right.type === 'Identifier'
    && node.right.name === 'window'
  ) return true;
  return node.type === 'LogicalExpression' && node.operator === '&&'
    && (hasBigIntAvailabilityCheck(node.left) || hasBigIntAvailabilityCheck(node.right));
}

function validateBigIntGuards(ast, code) {
  // Pinned 5.4.0 DASH names. Only the guarded CENC locator (dq) may
  // enter the protobuf decoder. Reject new callers and escaped references.
  const decoders = new Set(['$p', 'aq', 'bq', 'cq']);
  const reviewed = new Set([...decoders, 'Zp', 'dq']);
  const declarations = new Set();
  const source = node => code.slice(node.start, node.end);
  let timelineCalls = 0;
  let decoderCalls = 0;
  function visit(node, parent, owner, guarded) {
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') {
      owner = node.type === 'FunctionDeclaration' ? node.id.name : null;
      guarded = false;
      if (reviewed.has(owner)) {
        if (declarations.has(owner)) throw new Error(`Duplicate session locator declaration: ${owner}.`);
        declarations.add(owner);
        if (owner === 'Zp' && source(node) !== 'function Zp(){return typeof BigInt==="function"}') {
          throw new Error('Shaka session locator BigInt availability check changed.');
        }
        if (owner === 'dq' && !source(node).startsWith('function dq(a,b,c){if(a!="cenc"||!Zp())return null;')) {
          throw new Error('Shaka session locator no longer returns before decoding without BigInt.');
        }
      }
    }
    if (node.type === 'Identifier' && reviewed.has(node.name)
        && !(parent.type === 'FunctionDeclaration' && parent.id === node)) {
      const direct = parent.type === 'CallExpression' && parent.callee === node;
      if (!direct || (decoders.has(node.name) && owner !== 'dq' && !decoders.has(owner))) {
        throw new Error(`Unreviewed Shaka session locator or decoder reference: ${node.name}.`);
      }
    }
    if (node.type === 'CallExpression' && node.callee.name === 'BigInt') {
      if (decoders.has(owner)) decoderCalls++;
      else if (guarded) timelineCalls++;
      else throw new Error('A Shaka DASH BigInt call is not controlled by a window availability check.');
    }
    for (const child of children(node)) {
      const checked = node.type === 'LogicalExpression' && node.operator === '&&'
        && child === node.right && hasBigIntAvailabilityCheck(node.left);
      visit(child, node, owner, guarded || checked);
    }
  }
  visit(ast, null, null, false);
  if (declarations.size !== reviewed.size || timelineCalls !== 2 || decoderCalls !== 15) {
    throw new Error('Shaka DASH timeline or session locator decoder changed. Review its BigInt guards.');
  }
}

export const SHAKA_COMPAT_ALLOWLIST = [
  ...ALLOWLIST,
  {
    name: 'finally',
    reason: 'polyfilled',
    note: 'Shaka installs its guarded Promise.prototype.finally polyfill before Player use.',
  },
  {
    name: 'BigInt',
    reason: 'guarded',
    note: 'The DASH timeline and CENC session locator check BigInt availability before use.',
  },
];

export function validateShakaBundle(code) {
  let ast;
  try {
    ast = parse(code, { ecmaVersion: 5, sourceType: 'script' });
  } catch (error) {
    throw new Error(`The Shaka DASH bundle is not valid ES5: ${error.message}`);
  }
  if (code.indexOf('application/msf') !== -1) {
    throw new Error('The Shaka DASH bundle unexpectedly includes the BigInt-dependent MSF parser.');
  }

  expectViolations('vendor bundle', scanBundle(code), EXPECTED_RAW);
  if (!code.includes('Promise.prototype.finally')) {
    throw new Error('The Shaka bundle no longer contains its Promise.prototype.finally polyfill.');
  }
  validateBigIntGuards(ast, code);
  const violations = scanBundle(code, { allowlist: SHAKA_COMPAT_ALLOWLIST });
  if (violations.length) {
    throw new Error(`Unreviewed Shaka compatibility violations: ${describe(violations)}.`);
  }
}
