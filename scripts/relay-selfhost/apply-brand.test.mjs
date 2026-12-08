import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { replaceOutsideUrls, rewrite } from './apply-brand.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'apply-brand.mjs');

/**
 * A throwaway repo holding one file per surface this script owns, plus the two
 * it must leave alone: product identity and a repository URL.
 */
function fixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), 'fork-brand-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');

  const write = (relative, content) => {
    mkdirSync(dirname(join(root, relative)), { recursive: true });
    writeFileSync(join(root, relative), content);
  };

  // Owned by the product definition, so this script must never touch it.
  write(
    'src/apps/desktop/tauri.conf.json',
    '{\n  "productName": "OpenBitFun",\n  "identifier": "com.openbitfun.desktop"\n}\n',
  );
  write(
    'src/apps/desktop/src/appearance.rs',
    'let builder = WebviewWindowBuilder::new(app, "main", url)\n'
      + '    .title("OpenBitFun")\n'
      + '    .inner_size(1000.0, 700.0);\n'
      + '// OpenBitFun keeps its own default size here.\n',
  );
  write('src/web-ui/index.html', '<head>\n  <title>OpenBitFun - AI Code Assistant</title>\n</head>\n');
  write(
    'src/web-ui/src/locales/zh-CN.json',
    '{\n  "relay": "OpenBitFun 官方中继",\n'
      + '  "repo": "源码在 https://github.com/GCWing/OpenBitFun",\n'
      + '  "publisher": "OpenBitFun Team"\n}\n',
  );
  write(
    'src/mobile-web/src/pages/PairingPage.tsx',
    'export const hint = "Scan the code with OpenBitFun on your phone";\n'
      + 'const docs = "https://openbitfun.dev/docs";\n',
  );
  git('add', '-A');

  return { root };
}

function run(root, args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: 'utf8' });
}

test('URLs keep their upstream spelling while the prose around them is rebranded', () => {
  const text = 'See https://github.com/GCWing/OpenBitFun for source. OpenBitFun is MIT.';
  assert.equal(
    replaceOutsideUrls(text, 'OpenBitFun', 'bitfunny'),
    'See https://github.com/GCWing/OpenBitFun for source. bitfunny is MIT.',
  );
});

test('only the window title line changes, comments are left alone', () => {
  const { root } = fixtureRepo();
  const before = readFileSync(join(root, 'src/apps/desktop/src/appearance.rs'), 'utf8');
  const after = rewrite(before, [{ kind: 'branded-lines', line: /\.title\(/ }], 'bitfunny');
  assert.match(after, /\.title\("bitfunny"\)/);
  assert.match(after, /\/\/ OpenBitFun keeps its own default size/);
});

test('locale prose is rebranded but the repository URL is not', () => {
  const { root } = fixtureRepo();
  const before = readFileSync(join(root, 'src/web-ui/src/locales/zh-CN.json'), 'utf8');
  const after = rewrite(before, [{ kind: 'branded-text' }], 'bitfunny');
  assert.match(after, /"bitfunny 官方中继"/);
  assert.match(after, /"bitfunny Team"/);
  assert.match(after, /https:\/\/github\.com\/GCWing\/OpenBitFun/);
  assert.doesNotThrow(() => JSON.parse(after));
});

test('the phone controller keeps its documentation URL and drops the upstream name', () => {
  const { root } = fixtureRepo();
  const before = readFileSync(join(root, 'src/mobile-web/src/pages/PairingPage.tsx'), 'utf8');
  const after = rewrite(before, [{ kind: 'branded-text' }], 'bitfunny');
  assert.match(after, /with bitfunny on your phone/);
  assert.match(after, /https:\/\/openbitfun\.dev\/docs/);
});

test('product identity belongs to the product definition and is never rewritten', () => {
  const { root } = fixtureRepo();
  const applied = run(root, []);
  assert.equal(applied.status, 0, applied.stderr);

  const conf = readFileSync(join(root, 'src/apps/desktop/tauri.conf.json'), 'utf8');
  assert.match(conf, /"productName": "OpenBitFun"/);
  assert.match(conf, /"identifier": "com\.openbitfun\.desktop"/);

  const locale = readFileSync(join(root, 'src/web-ui/src/locales/zh-CN.json'), 'utf8');
  assert.match(locale, /"bitfunny 官方中继"/);
});

test('--check fails before branding and passes afterwards, and --revert restores upstream', () => {
  const { root } = fixtureRepo();
  assert.equal(run(root, ['--check']).status, 1);

  const applied = run(root, []);
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /branded \d+ file/);

  assert.equal(run(root, ['--check']).status, 0);

  const reverted = run(root, ['--revert']);
  assert.equal(reverted.status, 0, reverted.stderr);
  assert.match(
    readFileSync(join(root, 'src/web-ui/src/locales/zh-CN.json'), 'utf8'),
    /OpenBitFun 官方中继/,
  );
  assert.equal(run(root, ['--check']).status, 1);
});

test('a second run is a no-op instead of rebranding its own output', () => {
  const { root } = fixtureRepo();
  assert.equal(run(root, []).status, 0);
  const first = readFileSync(join(root, 'src/web-ui/src/locales/zh-CN.json'), 'utf8');
  assert.equal(run(root, []).status, 0);
  assert.equal(readFileSync(join(root, 'src/web-ui/src/locales/zh-CN.json'), 'utf8'), first);
});

test('a brand override drives the prose', () => {
  const { root } = fixtureRepo();
  const applied = run(root, ['--brand', 'acme']);
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(
    readFileSync(join(root, 'src/web-ui/src/locales/zh-CN.json'), 'utf8'),
    /"acme 官方中继"/,
  );
});

test('a brand that is not a lowercase slug is rejected', () => {
  const { root } = fixtureRepo();
  const rejected = run(root, ['--brand', 'Not A Slug']);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /lowercase slug/);
});

test('the device key derivation salt survives every rebrand', () => {
  // Every peer derives the device message key with this exact salt: the Rust
  // host, the Kotlin and HarmonyOS clients, and this web controller. A rebrand
  // that touched only one copy would stop the fork's own phone controller from
  // pairing with the fork's own desktop build.
  const line = "    return hkdf(sha256, shared, new TextEncoder().encode('OpenBitFun Relay v1.0.0 device key'), info, 32);";
  const outlined = rewrite(`${line}\n`, [{ kind: 'branded-text' }], 'bitfunny');
  assert.equal(outlined, `${line}\n`);

  const storage = "  localStorage.setItem('openbitfun.mobile.session', raw);";
  assert.equal(rewrite(`${storage}\n`, [{ kind: 'branded-text' }], 'bitfunny'), `${storage}\n`);

  // The same file's user-visible copy still rebrands.
  const copy = '  <p>OpenBitFun Remote</p>';
  assert.equal(rewrite(copy, [{ kind: 'branded-text' }], 'bitfunny'), '  <p>bitfunny Remote</p>');
});
