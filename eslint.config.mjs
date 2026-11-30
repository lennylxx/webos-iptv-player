import compat from 'eslint-plugin-compat';
import tsParser from '@typescript-eslint/parser';
import { ALLOWLIST, DENYLIST, REGEX_RULES } from './scripts/compat-gate.mjs';
import { focusRules, pointerEventRule } from './scripts/eslint-focus-rules.mjs';

const entryByKind = new Map(DENYLIST.map((entry) => [entry.kind, entry]));
const callOptions = DENYLIST.filter((entry) => entry.kind === 'call-option');
const polyfilled = new Set(
  ALLOWLIST.filter((entry) => entry.reason === 'polyfilled').map((entry) => entry.name),
);

function expressionName(node) {
  if (node.type === 'Identifier') return node.name;
  if (node.type !== 'MemberExpression') return undefined;
  if (node.computed && node.property.type === 'Literal') return node.property.value;
  return !node.computed && node.property.type === 'Identifier' ? node.property.name : undefined;
}

function objectProperty(node, name) {
  if (!node || node.type !== 'ObjectExpression') return undefined;
  return node.properties.find((property) =>
    property.type === 'Property'
    && ((property.key.type === 'Identifier' && property.key.name === name)
      || (property.key.type === 'Literal' && property.key.value === name)));
}

const unsupportedPatterns = {
  meta: { type: 'problem', schema: [] },
  create(context) {
    return {
      NewExpression(node) {
        const name = expressionName(node.callee);
        const type = objectProperty(node.arguments[1], 'type');
        if ((name === 'Worker' || name === 'SharedWorker')
            && type?.value.type === 'Literal'
            && type.value.value === 'module') {
          context.report({ node, message: entryByKind.get('worker-option').message });
        }
      },
      CallExpression(node) {
        const name = expressionName(node.callee);
        for (const option of callOptions) {
          if (name === option.call && objectProperty(node.arguments[option.arg], option.property)) {
            context.report({ node, message: option.message });
          }
        }
      },
    };
  },
};

// Focus handling lives in src/navigation/. The one inline disable left is a
// pointer listener that is not about focus, and it says why; an unused
// disable is an error, so deleting a site must delete its comment.
export const FOCUS_RULE_FILES = {
  files: ['src/**/*.ts'],
  ignores: ['src/**/*.test.ts', 'src/test/**', 'src/navigation/**'],
};
export const FOCUS_RULES = ['no-ring-writer', 'no-raw-pointer-listener', 'no-scroll-into-view'];

// webOS 4 ships Chromium 53. esbuild down-levels post-53 *syntax* (optional
// chaining, etc.) but it does NOT polyfill missing *APIs*, which would silently
// fail on a real webOS 4 TV. Three rules below close that gap, all keyed to the
// "browserslist" field in package.json (shared with the CSS gate):
//   - compat/compat        — flags missing global/static APIs (structuredClone, …)
//   - no-restricted-syntax — a denylist for prototype methods compat can't see
//   - unsupported-patterns — checks unsupported constructor/call option shapes
export default [
  {
    // shared/ runs in the app too, so it meets the same Chromium 53 gate.
    files: ['src/**/*.ts', 'shared/**/*.ts'],
    ignores: ['shared/**/*.test.ts'],
    plugins: {
      compat,
      'webos-compat': { rules: { 'unsupported-patterns': unsupportedPatterns, ...pointerEventRule } },
    },
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    settings: {
      // eslint-plugin-compat matches these against each rule's protoChainId
      // (from ast-metadata-inferer), which — despite the plugin's own README
      // example ("Array.prototype.push") — omits "prototype" for inferred
      // instance-method call sites: it's "String.padStart", not
      // "String.prototype.padStart" (verified against the installed
      // ast-metadata-inferer package data; the latter form silently matches
      // nothing).
      polyfills: [
        'AbortController',
        'Intl.PluralRules',
        'Object.entries',
        'Object.values',
        'String.padStart',
      ],
    },
    rules: {
      'compat/compat': 'error',
      // eslint-plugin-compat catches global/static APIs (structuredClone,
      // Promise.allSettled, …) but NOT prototype *instance* methods, because it
      // can't infer that `arr.flat()` is Array.prototype.flat from the AST. Close
      // that blind spot with a name-based denylist of distinctive post-53 methods.
      // (If a custom object legitimately has one of these names, disable per-line.)
      'no-restricted-syntax': [
        'error',
        ...DENYLIST.filter((e) => e.kind === 'method' && !polyfilled.has(e.name)).map((e) => ({
          selector: `CallExpression > MemberExpression[property.name='${e.name}']`,
          message: e.message,
        })),
        ...REGEX_RULES,
        {
          // A raw class write can't see a ring FocusRing parked, so a later
          // return of the keys would show two (see src/navigation/focus-ring.ts).
          selector: "CallExpression[callee.object.property.name='classList'][arguments.0.value='focused']",
          message: "Request the focus ring through a focus scope (navigation/focus-scope).",
        },
      ],
      'webos-compat/unsupported-patterns': 'error',
      'webos-compat/no-pointer-event': 'error',
    },
  },
  {
    // Tests run in Node under vitest, never on the webOS 4 WebView, so the
    // Chromium-53 compatibility gates don't apply to them.
    files: ['src/**/*.test.ts'],
    plugins: { compat },
    rules: {
      'compat/compat': 'off',
      'no-restricted-syntax': 'off',
    },
  },
  {
    // polyfills.ts intentionally installs APIs the compat gate bans; it is the
    // one place allowed to reference them.
    files: ['src/polyfills.ts'],
    plugins: { compat },
    rules: {
      'compat/compat': 'off',
      'no-restricted-syntax': 'off',
    },
  },
  {
    // shared/ is the contract between the app, the bundled service, and the
    // phone page; it reaches nothing outside itself.
    files: ['shared/**/*.ts'],
    ignores: ['shared/**/*.test.ts'],
    languageOptions: { parser: tsParser, ecmaVersion: 'latest', sourceType: 'module' },
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{ regex: '^(?!\\./[^/]+$)', message: 'shared/ imports only its siblings.' }],
      }],
    },
  },
  {
    ...FOCUS_RULE_FILES,
    plugins: { focus: { rules: focusRules } },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: Object.fromEntries(FOCUS_RULES.map((rule) => [`focus/${rule}`, 'error'])),
  },
];
