#!/usr/bin/env node
/**
 * Rewrites the compiled-in Relay endpoint of this fork.
 *
 * The product ships a single, non-configurable Relay endpoint. Self-hosting
 * therefore requires the endpoint to be replaced in every build target at once:
 * desktop (Rust + web-ui), mobile web, Android/iOS (KMP) and HarmonyOS. This
 * script is the only place that knows the upstream host, so upstream syncs stay
 * conflict-free: the fork keeps upstream source untouched and injects the
 * operator's host at build time.
 *
 * Only the host is rewritten. The path and the version query (`/relay?v=1.0.10`)
 * are left alone on purpose: the Relay serves whatever prefix the reverse proxy
 * strips, and the `v` parameter is the upstream service version the client
 * expects.
 *
 * Usage:
 *   node scripts/relay-selfhost/apply-relay-origin.mjs --host relay.example.com
 *   node scripts/relay-selfhost/apply-relay-origin.mjs --check
 *   node scripts/relay-selfhost/apply-relay-origin.mjs --revert
 *   node scripts/relay-selfhost/apply-relay-origin.mjs --list
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { dirname } from 'node:path';
import process from 'node:process';

const UPSTREAM_HOST = 'remote.openbitfun.com';
const UPSTREAM_HOST_ESCAPED = 'remote\\.openbitfun\\.com';
const HOST_PATTERN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Files that must keep the upstream host as a contrast value rather than have it
 * replaced: this tooling (which compares against it) and the release workflow
 * (whose guard rejects an upstream host being compiled in). Rewriting them made
 * a second run compare against the already-rewritten host, so `--check` passed
 * over the wrong needle.
 */
const NEVER_REWRITE = [
  'scripts/relay-selfhost/',
  '.github/workflows/release.yml',
  // The workflow was renamed from this path; keeping it here means an older
  // branch still gets the guard left intact.
  '.github/workflows/selfhost-release.yml',
  // Tests use the official endpoint as a label for their own local Relay
  // fixture. Rewriting it there silently retargets the browser suites at the
  // production Relay, where they can only time out. The suites that assert the
  // shipped constant read it from the module instead of a literal.
  'src/mobile-web/tests/',
];

function isExcluded(file) {
  return NEVER_REWRITE.some((entry) => file === entry || file.startsWith(entry));
}

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function git(args, options = {}) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
}

/** Tracked text files that contain the upstream host in either plain or regex-escaped form. */
function findAffectedFiles() {
  const files = new Set();
  for (const pattern of [UPSTREAM_HOST, UPSTREAM_HOST_ESCAPED]) {
    let out = '';
    try {
      out = git(['grep', '-I', '--full-name', '-l', '-F', '-e', pattern]);
    } catch (error) {
      // git grep exits 1 when nothing matches.
      if (error.status !== 1) throw error;
    }
    for (const line of out.split('\n')) {
      const file = line.trim();
      if (file && !isExcluded(file)) files.add(file);
    }
  }
  return [...files].sort();
}

function countOccurrences(text, needle) {
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * Where the last rewrite left its file list. Lives in the git directory, so a
 * fork that runs this in CI leaves no tracked state behind.
 */
function recordPath() {
  return git(['rev-parse', '--git-path', 'relay-selfhost-files']).trim();
}

function writeRecord(files) {
  const path = recordPath();
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, `${files.join('\n')}\n`);
}

function readRecord() {
  const path = recordPath();
  if (!fs.existsSync(path)) return null;
  return fs
    .readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function rewrite(host) {
  const files = findAffectedFiles();
  if (files.length === 0) {
    console.log('nothing to do: no file references the upstream relay host');
    return;
  }
  const escapedHost = host.replace(/\./g, '\\.');
  let total = 0;
  const report = [];
  const touched = [];
  for (const file of files) {
    const before = fs.readFileSync(file, 'utf8');
    // Escaped form first: the plain form is a substring of it.
    const after = before
      .split(UPSTREAM_HOST_ESCAPED).join(escapedHost)
      .split(UPSTREAM_HOST).join(host);
    if (after === before) continue;
    const changed = countOccurrences(before, UPSTREAM_HOST)
      + countOccurrences(before, UPSTREAM_HOST_ESCAPED);
    fs.writeFileSync(file, after);
    total += changed;
    touched.push(file);
    report.push(`  ${String(changed).padStart(2)}  ${file}`);
  }
  // Record before verification: a failed check must still leave a way back.
  writeRecord(touched);
  console.log(`rewrote ${total} relay-host reference(s) in ${report.length} file(s) to ${host}\n`);
  console.log(report.join('\n'));

  const leftover = findAffectedFiles();
  if (leftover.length > 0) {
    fail(`rewrite incomplete, still referencing ${UPSTREAM_HOST}:\n  ${leftover.join('\n  ')}`);
  }
  verifyDefaultRelayHost(host);
}

/** The Rust constant is what every runtime path ultimately reads; assert it moved. */
function verifyDefaultRelayHost(host) {
  const constantFile = 'src/crates/contracts/product-domains/src/account.rs';
  if (!fs.existsSync(constantFile)) {
    fail(`missing ${constantFile}; upstream moved DEFAULT_RELAY_URL, re-check the rewrite sites`);
  }
  const source = fs.readFileSync(constantFile, 'utf8');
  const match = /pub const DEFAULT_RELAY_URL: &str = "([^"]+)";/.exec(source);
  if (!match) fail(`could not parse DEFAULT_RELAY_URL in ${constantFile}`);
  const value = match[1];
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail(`DEFAULT_RELAY_URL is not an absolute URL: ${value}`);
  }
  if (parsed.hostname !== host) {
    fail(`DEFAULT_RELAY_URL host is ${parsed.hostname}, expected ${host}`);
  }
  if (parsed.protocol !== 'https:') fail(`DEFAULT_RELAY_URL must use https, found ${parsed.protocol}`);
  if (parsed.username || parsed.password || parsed.hash) {
    fail(`DEFAULT_RELAY_URL must not carry credentials or a fragment: ${value}`);
  }
  // Upstream 1.0.13 moved the service version from a path segment to a single
  // `v` query parameter (`/relay?v=1.0.10`). The rewrite only changes the host,
  // so the query must survive; reject anything other than that exact shape.
  const queryKeys = [...parsed.searchParams.keys()];
  if (queryKeys.length > 0) {
    const version = parsed.searchParams.get('v') ?? '';
    if (queryKeys.length !== 1 || queryKeys[0] !== 'v') {
      fail(`DEFAULT_RELAY_URL must only carry an optional v parameter: ${value}`);
    }
    if (!/^[A-Za-z0-9.-]{1,32}$/.test(version)) {
      fail(`DEFAULT_RELAY_URL has an invalid v parameter: ${value}`);
    }
  }
  console.log(`\nDEFAULT_RELAY_URL = ${value}`);
}

function check() {
  const files = findAffectedFiles();
  if (files.length === 0) {
    const constantFile = 'src/crates/contracts/product-domains/src/account.rs';
    const source = fs.readFileSync(constantFile, 'utf8');
    const match = /pub const DEFAULT_RELAY_URL: &str = "([^"]+)";/.exec(source);
    console.log(`ok: no upstream relay host remains; DEFAULT_RELAY_URL = ${match?.[1] ?? '?'}`);
    return;
  }
  console.error(`upstream relay host still present in ${files.length} file(s):`);
  for (const file of files) console.error(`  ${file}`);
  process.exit(1);
}

function list() {
  const files = findAffectedFiles();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    console.log(`${String(countOccurrences(text, UPSTREAM_HOST)).padStart(3)}  ${file}`);
  }
  console.log(`\n${files.length} file(s)`);
}

function revert() {
  const recorded = readRecord();
  if (!recorded) {
    fail(
      'no rewrite on record in this checkout; restore with `git restore -- <files>` if needed',
    );
  }
  if (recorded.length === 0) {
    console.log('nothing to revert: the last rewrite touched no file');
    return;
  }
  git(['restore', '--', ...recorded], { stdio: 'inherit' });
  fs.rmSync(recordPath(), { force: true });
  console.log(`reverted ${recorded.length} file(s) to the committed revision`);
}

function parseArgs(argv) {
  const args = { mode: 'apply', host: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') args.mode = 'check';
    else if (arg === '--revert') args.mode = 'revert';
    else if (arg === '--list') args.mode = 'list';
    else if (arg === '--host') args.host = argv[(i += 1)];
    else if (arg.startsWith('--host=')) args.host = arg.slice('--host='.length);
    else if (arg === '-h' || arg === '--help') args.mode = 'help';
    else fail(`unknown argument: ${arg}`);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

if (args.mode === 'help') {
  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0].replace(/^\/\*\*?/, ''));
  process.exit(0);
}
if (args.mode === 'list') {
  list();
  process.exit(0);
}
if (args.mode === 'check') {
  check();
  process.exit(0);
}
if (args.mode === 'revert') {
  revert();
  process.exit(0);
}

const host = (args.host ?? '').trim().toLowerCase();
if (!host) fail('--host is required (for example: --host relay.example.com)');
if (host === UPSTREAM_HOST) fail('--host must differ from the upstream relay host');
if (host.includes('/') || host.includes(':') || host.includes('@')) {
  fail('--host must be a bare hostname (no scheme, port, path or credentials)');
}
if (!HOST_PATTERN.test(host)) {
  fail(`--host is not a valid DNS hostname: ${host}`);
}

rewrite(host);
