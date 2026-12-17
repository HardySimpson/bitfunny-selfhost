import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'apply-relay-origin.mjs');

/** Builds a throwaway git repo shaped like the files the script rewrites. */
function fixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), 'relay-origin-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');

  mkdirSync(join(root, 'src/crates/contracts/product-domains/src'), { recursive: true });
  writeFileSync(
    join(root, 'src/crates/contracts/product-domains/src/account.rs'),
    'pub const DEFAULT_RELAY_URL: &str = "https://remote.openbitfun.com/relay?v=1.0.10";\n',
  );
  mkdirSync(join(root, 'src/web-ui'), { recursive: true });
  writeFileSync(
    join(root, 'src/web-ui/state.ts'),
    "export const OFFICIAL_RELAY_URL = 'https://remote.openbitfun.com/v/1.0.2';\n",
  );
  mkdirSync(join(root, 'src/mobile'), { recursive: true });
  writeFileSync(
    join(root, 'src/mobile/Settings.ets'),
    'const ok = /^https:\\/\\/remote\\.openbitfun\\.com\\/v\\/[^/]+\\/?$/.test(url);\n'
      + 'const attack = "https://user@remote.openbitfun.com/v/1.0.2";\n',
  );
  writeFileSync(
    join(root, 'docs.md'),
    'Legacy `/relay` deployments used https://remote.openbitfun.com/relay.\n',
  );
  writeFileSync(join(root, 'unrelated.txt'), 'no relay host here\n');
  git('add', '-A');
  git('commit', '-qm', 'fixture');
  return { root, git };
}

function run(root, ...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: 'utf8' });
}

test('rewrites the plain, embedded and regex-escaped host forms', () => {
  const { root } = fixtureRepo();
  const applied = run(root, '--host', 'relay.corp.example.net');
  assert.equal(applied.status, 0, applied.stderr);

  const rust = readFileSync(join(root, 'src/crates/contracts/product-domains/src/account.rs'), 'utf8');
  assert.match(rust, /https:\/\/relay\.corp\.example\.net\/relay\?v=1\.0\.10/);

  const ts = readFileSync(join(root, 'src/web-ui/state.ts'), 'utf8');
  assert.match(ts, /https:\/\/relay\.corp\.example\.net\/v\/1\.0\.2/);

  const ets = readFileSync(join(root, 'src/mobile/Settings.ets'), 'utf8');
  assert.match(ets, /relay\\\.corp\\\.example\\\.net/, 'regex-escaped host must stay escaped');
  assert.match(ets, /https:\/\/user@relay\.corp\.example\.net\/v\/1\.0\.2/, 'credential fixtures follow the host');

  const docs = readFileSync(join(root, 'docs.md'), 'utf8');
  assert.match(docs, /relay\.corp\.example\.net\/relay/, 'legacy path keeps its suffix');

  assert.equal(readFileSync(join(root, 'unrelated.txt'), 'utf8'), 'no relay host here\n');

  const checked = run(root, '--check');
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /DEFAULT_RELAY_URL = https:\/\/relay\.corp\.example\.net\/relay\?v=1\.0\.10/);
});

test('--check fails while the upstream host is still compiled in', () => {
  const { root } = fixtureRepo();
  const checked = run(root, '--check');
  assert.equal(checked.status, 1);
  assert.match(checked.stderr, /upstream relay host still present/);
});

test('--revert restores the committed revision', () => {
  const { root, git } = fixtureRepo();
  assert.equal(run(root, '--host', 'relay.corp.example.net').status, 0);
  const reverted = run(root, '--revert');
  assert.equal(reverted.status, 0, reverted.stderr);
  assert.equal(git('status', '--porcelain').trim(), '');
  assert.match(
    readFileSync(join(root, 'src/web-ui/state.ts'), 'utf8'),
    /https:\/\/remote\.openbitfun\.com\/v\/1\.0\.2/,
  );
  const again = run(root, '--revert');
  assert.equal(again.status, 1, 'a second revert has no record to act on');
});

test('--check passes only after a full rewrite', () => {
  const { root } = fixtureRepo();
  assert.equal(run(root, '--check').status, 1);
  assert.equal(run(root, '--host', 'relay.corp.example.net').status, 0);
  assert.equal(run(root, '--check').status, 0);
});

test('rejects hosts that are not a bare DNS name', () => {
  const { root } = fixtureRepo();
  for (const host of [
    'https://relay.corp.example.net',
    'relay.corp.example.net:443',
    'relay.corp.example.net/v/1.0.2',
    'relay.corp.example.net?x=1',
    'localhost',
    'relay..example.net',
    'remote.openbitfun.com',
    "relay.example.net'",
  ]) {
    const result = run(root, '--host', host);
    assert.equal(result.status, 1, `expected rejection for ${host}`);
    assert.match(result.stderr, /error:/);
  }
});

test('fails loudly when upstream removes the default constant', () => {
  const { root, git } = fixtureRepo();
  writeFileSync(
    join(root, 'src/crates/contracts/product-domains/src/account.rs'),
    '// constant moved elsewhere\n',
  );
  git('commit', '-qam', 'drop constant');
  const result = run(root, '--host', 'relay.corp.example.net');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /could not parse DEFAULT_RELAY_URL/);
});

test('never rewrites its own tooling or the release workflow guard', () => {
  const { root, git } = fixtureRepo();
  mkdirSync(join(root, 'scripts/relay-selfhost'), { recursive: true });
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  const tooling = 'const UPSTREAM = "remote.openbitfun.com";\n';
  const guard = 'if [[ "$host" == "remote.openbitfun.com" ]]; then exit 1; fi\n';
  writeFileSync(join(root, 'scripts/relay-selfhost/keep.mjs'), tooling);
  writeFileSync(join(root, '.github/workflows/release.yml'), guard);
  git('add', '-A');
  git('commit', '-qm', 'tooling');

  const applied = run(root, '--host', 'relay.corp.example.net');
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(readFileSync(join(root, 'scripts/relay-selfhost/keep.mjs'), 'utf8'), tooling);
  assert.equal(readFileSync(join(root, '.github/workflows/release.yml'), 'utf8'), guard);

  // The guard still holds the upstream host on purpose, so --check must not
  // treat it as a missed rewrite.
  const checked = run(root, '--check');
  assert.equal(checked.status, 0, checked.stderr);
});

test('a second run is a no-op instead of rewriting the previous result', () => {
  const { root } = fixtureRepo();
  assert.equal(run(root, '--host', 'relay.corp.example.net').status, 0);
  const again = run(root, '--host', 'relay.corp.example.net');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /nothing to do/);
});
