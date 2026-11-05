#!/usr/bin/env node
/**
 * Rewrites the user-visible name on the surfaces the product definition misses.
 *
 * The fork ships as `bitfunny`. Product *identity* — app name, binary name,
 * bundle id, data namespace — comes from `products/bitfunny/product.jsonc`,
 * which the desktop build projects into the Tauri config and the Rust build
 * environment. What that projection cannot reach is prose: the strings the web
 * UI, the phone controller and the window titles hardcode. This script is the
 * only place that knows the upstream wording for those, so the fork keeps
 * upstream source untouched and `git merge upstream` stays conflict-free.
 *
 * Deliberately *not* rewritten:
 *   - URLs. `https://github.com/GCWing/OpenBitFun` is provenance, and brand
 *     strings inside URLs would point at pages that do not exist.
 *   - Product identity (`tauri.conf.json`, `package.json`, `products/`). Two
 *     mechanisms writing the same fields is how a build ends up half-branded.
 *   - Rust identifiers, comments, doc comments and internal error strings. They
 *     are not user-visible and rewriting thousands of them buys nothing.
 *   - `src/crates/services/legacy-migration/`. Those paths name the *upstream*
 *     app's data directory, which is exactly what that service migrates from.
 *
 * Usage:
 *   node scripts/relay-selfhost/apply-brand.mjs
 *   node scripts/relay-selfhost/apply-brand.mjs --brand acme
 *   node scripts/relay-selfhost/apply-brand.mjs --check
 *   node scripts/relay-selfhost/apply-brand.mjs --revert
 *   node scripts/relay-selfhost/apply-brand.mjs --list
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/**
 * The repository the *caller* is standing in, not the one this file happens to
 * live in: the tests run the script against throwaway fixture repos, and an
 * import-relative root made those runs rewrite the real working tree instead.
 */
let REPO_ROOT = process.cwd();

function resolveRepoRoot() {
  REPO_ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  }).trim();
}
const UPSTREAM_BRAND = 'OpenBitFun';
const UPSTREAM_PUBLISHER = 'OpenBitFun Team';
const DEFAULT_BRAND = 'bitfunny';

/**
 * Files whose *prose* is rewritten. Product identity — product name, binary
 * name, bundle id and data namespace — is owned by `products/bitfunny/`, which
 * the desktop build projects into the Tauri config, so this script must not
 * touch those. It only covers the strings the projection cannot reach.
 */
const RULES = [
  // The window title is what a user sees in the taskbar or dock.
  { path: 'src/apps/desktop/src/appearance.rs', kind: 'branded-lines', line: /\.title\(/ },
  { path: 'src/apps/desktop/src/webview_recovery.rs', kind: 'branded-lines', line: /\.title\(/ },
  { path: 'src/apps/desktop/src/frontend_workbench.rs', kind: 'branded-lines', line: /\.title\(/ },
  { path: 'src/web-ui/index.html', kind: 'branded-lines', line: /<title>/ },
  { path: 'src/mobile-web/index.html', kind: 'branded-lines', line: /<title>/ },
  // Everything the desktop UI and the phone controller say about themselves.
  { glob: 'src/web-ui/src/locales/', kind: 'branded-text' },
  { glob: 'src/mobile-web/src/', kind: 'branded-text' },
  // The native apps show their own label on the home screen. Only the label
  // lines are rewritten: package ids, bundle ids and HarmonyOS module names are
  // product identity and have to stay stable for upgrades.
  { path: 'src/apps/mobile/android/app/src/main/res/values/strings.xml', kind: 'branded-lines', line: /<string name="app_name">/ },
  { path: 'src/apps/mobile/ios/OpenBitFun/Info.plist', kind: 'branded-lines', line: /<string>OpenBitFun<\/string>/ },
  { path: 'src/apps/mobile/harmonyos/AppScope/resources/base/element/string.json', kind: 'branded-text' },
];

/** Text files that may carry branded prose, used by the glob rules. */
const TEXT_EXTENSIONS = ['.json', '.jsonc', '.ts', '.tsx', '.js', '.html'];

function git(args, options = {}) {
  return execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
}

/**
 * Lines that carry wire-protocol or storage identity rather than UI copy.
 *
 * The device message key is derived with an HKDF salt that every peer must
 * share byte for byte: the Rust host (`device_crypto.rs`), the Kotlin and
 * HarmonyOS clients and this web controller all use
 * `OpenBitFun Relay v1.0.0 device key`. Rebranding one copy silently stops the
 * fork's own phone controller from pairing with the fork's own desktop build,
 * which is why these lines are never rewritten.
 */
export const PROTOCOL_LINE = /Relay v\d+\.\d+\.\d+ device key|device-identity-|localStorage\.(?:setItem|getItem)\(\s*['"][\w.-]*openbitfun/i;

/**
 * Replaces `from` with `to` everywhere except inside URLs.
 *
 * A URL is recognised as `scheme://` followed by non-space characters, so
 * `https://github.com/GCWing/OpenBitFun` keeps its upstream spelling while the
 * sentence around it is rebranded.
 */
export function replaceOutsideUrls(text, from, to) {
  if (!text.includes(from)) return text;
  return text
    .split(/(\bhttps?:\/\/[^\s"'`<>)\]]+)/g)
    .map((chunk, index) => (index % 2 === 1 ? chunk : chunk.split(from).join(to)))
    .join('');
}

/** Rewrites only the lines matching `lineFilter`, leaving the rest byte-identical. */
function replaceOnMatchingLines(text, lineFilter, from, to) {
  return text
    .split('\n')
    .map((line) => (lineFilter.test(line) ? replaceOutsideUrls(line, from, to) : line))
    .join('\n');
}

/**
 * Globs are expanded from git rather than from disk so untracked build output
 * (`dist/`, `node_modules/`) can never be rewritten by accident.
 */
function listGlobFiles(prefix) {
  return git(['ls-files', '--', prefix])
    .split('\n')
    .filter(Boolean)
    .filter((file) => TEXT_EXTENSIONS.some((extension) => file.endsWith(extension)));
}

/** Expands the rules into concrete, de-duplicated file paths. */
function resolveTargets() {
  const targets = new Map();
  for (const rule of RULES) {
    if (rule.glob) {
      for (const file of listGlobFiles(rule.glob)) {
        if (!targets.has(file)) targets.set(file, []);
        targets.get(file).push(rule);
      }
      continue;
    }
    if (!fs.existsSync(join(REPO_ROOT, rule.path))) continue;
    if (!targets.has(rule.path)) targets.set(rule.path, []);
    targets.get(rule.path).push(rule);
  }
  return targets;
}

/** Computes the branded content of one file without writing anything. */
/**
 * Applies the brand while leaving protocol-bearing lines byte-identical, so a
 * rebrand can never change a derived key, a device identity file name or a
 * persisted storage key that other peers and future builds still reference.
 */
export function rewrite(text, rules, brand) {
  let next = text;
  for (const rule of rules) {
    switch (rule.kind) {
      case 'branded-lines':
        next = replaceOnMatchingLines(next, rule.line, UPSTREAM_BRAND, brand);
        break;
      case 'branded-text':
        next = rewriteWithoutProtocol(next, brand);
        break;
      default:
        throw new Error(`unknown rule kind: ${rule.kind}`);
    }
  }
  return next;
}

function rewriteWithoutProtocol(text, brand) {
  return text
    .split('\n')
    .map((line) => (PROTOCOL_LINE.test(line)
      ? line
      : replaceOutsideUrls(replaceOutsideUrls(line, UPSTREAM_BRAND, brand), UPSTREAM_PUBLISHER, brand)))
    .join('\n');
}

function parseArgs(argv) {
  const options = { mode: 'apply', brand: DEFAULT_BRAND };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') options.mode = 'check';
    else if (arg === '--revert') options.mode = 'revert';
    else if (arg === '--list') options.mode = 'list';
    else if (arg === '--brand') {
      options.brand = argv[index + 1];
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(options.brand ?? '')) {
    throw new Error(`brand must be a lowercase slug, got '${options.brand}'`);
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  resolveRepoRoot();

  if (options.mode === 'revert') {
    const paths = [...resolveTargets().keys()];
    if (paths.length > 0) git(['checkout', '--', ...paths]);
    console.log(`reverted ${paths.length} file(s) to upstream naming`);
    return;
  }

  const targets = resolveTargets();
  const pending = [];
  let changedFiles = 0;

  for (const [file, rules] of targets) {
    const absolute = join(REPO_ROOT, file);
    const before = fs.readFileSync(absolute, 'utf8');
    const after = rewrite(before, rules, options.brand);
    if (after === before) continue;

    const count = before.length - after.length === 0
      ? 'in place'
      : `${(before.match(/\bOpenBitFun\b/g) ?? []).length} branded token(s)`.trim();
    pending.push({ file, before, after, count });
    if (options.mode === 'list') console.log(`${file}  ${count}`);
  }

  if (options.mode === 'check') {
    if (pending.length === 0) {
      console.log(`brand check: every branded surface already says '${options.brand}'`);
      return;
    }
    for (const { file } of pending) console.error(`not branded: ${file}`);
    process.exit(1);
  }

  if (options.mode === 'list') {
    console.log(`\n${pending.length} file(s) would change`);
    return;
  }

  for (const { file, after } of pending) {
    fs.writeFileSync(join(REPO_ROOT, file), after);
    changedFiles += 1;
  }
  console.log(`branded ${changedFiles} file(s) as '${options.brand}'`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main();
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exit(1);
  }
}
