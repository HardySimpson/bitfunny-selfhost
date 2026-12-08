#!/usr/bin/env node
// Verify that a Relay supports the Page content-update preconditions that the
// 1.0.9 clients require before they will touch an existing Page.
//
// A 1.0.9 client refuses to update Page content unless check-files returns
// `metadata_preconditions_supported: true`, because a content-only upload that
// restores stale title/visibility would silently undo another device's change.
// An older Relay answers that request without the flag and the client aborts
// with "upgrade the Relay before retrying".
//
// Usage:
//   node scripts/relay-selfhost/verify-page-preconditions.mjs \
//     --base-url https://relay.example.net/v/1.0.2 --token-file /tmp/session.json
//
// --token-file accepts the JSON returned by POST /api/auth/login (it reads
// `token`) or a file holding the bare token.
import { readFileSync } from 'node:fs';

function take(args, index, name) {
  const value = args[index];
  if (!value || value.startsWith('--')) throw new Error(`${name} needs a value`);
  return value;
}

const options = { slug: 'precondition-check', keep: false };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  switch (argv[i]) {
    case '--base-url': options.baseUrl = take(argv, i + 1, '--base-url').replace(/\/$/, ''); i += 1; break;
    case '--token-file': options.tokenFile = take(argv, i + 1, '--token-file'); i += 1; break;
    case '--token': options.token = take(argv, i + 1, '--token'); i += 1; break;
    case '--slug': options.slug = take(argv, i + 1, '--slug'); i += 1; break;
    case '--keep': options.keep = true; break;
    case '-h': case '--help':
      console.log('usage: verify-page-preconditions.mjs --base-url URL (--token TOKEN | --token-file FILE) [--slug NAME] [--keep]');
      process.exit(0);
      break;
    default: throw new Error(`unknown argument: ${argv[i]}`);
  }
}

if (!options.baseUrl) throw new Error('--base-url is required');
const token = options.token
  ?? (() => {
    if (!options.tokenFile) throw new Error('provide --token or --token-file');
    const raw = readFileSync(options.tokenFile, 'utf8').trim();
    try {
      const parsed = JSON.parse(raw);
      if (parsed.token) return parsed.token;
      throw new Error('no "token" field in the token file');
    } catch (error) {
      if (error instanceof SyntaxError) return raw;
      throw error;
    }
  })();

const results = [];
function record(ok, detail) {
  results.push({ ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${detail}`);
}

async function call(method, path, body) {
  const response = await fetch(`${options.baseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = text.slice(0, 200); }
  }
  return { status: response.status, body: parsed };
}

const html = Buffer.from('<!doctype html><meta charset=utf-8><title>preconditions</title><p>ok</p>');
const hash = (await import('node:crypto')).createHash('sha256').update(html).digest('hex');
const manifest = [{ path: 'index.html', hash, size: html.length }];
const uploadFile = { content: html.toString('base64'), hash };

// Start from a clean slate so a previous failed run cannot mask the result.
await call('DELETE', `/api/pages/${options.slug}`);

const created = await call('POST', '/api/pages/check-files', {
  slug: options.slug, create: true, files: manifest,
});
record(created.status === 200, `check-files(create) → HTTP ${created.status}`);

const uploaded = await call('POST', '/api/pages/upload-files', {
  slug: options.slug, upload_id: created.body?.upload_id ?? null,
  expected_generation: created.body?.expected_generation ?? null, create: true,
  title: 'Precondition check', visibility: 'public',
  files: { 'index.html': uploadFile }, finalize: true,
});
record(uploaded.status === 200, `upload-files(create) → HTTP ${uploaded.status}`);

const frozen = await call('POST', `/api/pages/${options.slug}/versions`, { title: 'Precondition check', note: 'preconditions' });
record(frozen.status === 200, `freeze version → HTTP ${frozen.status}`);
const versionId = frozen.body?.version_id ?? null;

const deployed = await call('POST', `/api/pages/${options.slug}/deploy`, { version_id: versionId });
record(deployed.status === 200, `deploy → HTTP ${deployed.status}`);

// This is the request the 1.0.9 client makes before any content update.
const update = await call('POST', '/api/pages/check-files', {
  slug: options.slug, create: false, files: manifest,
});
record(update.status === 200, `check-files(update) → HTTP ${update.status}`);
record(
  update.body?.metadata_preconditions_supported === true,
  `metadata_preconditions_supported = ${update.body?.metadata_preconditions_supported}`,
);
record(
  typeof update.body?.expected_generation === 'string' && update.body.expected_generation.length > 0,
  'expected_generation echoed for the update',
);

// A matching precondition must be accepted.
const matched = await call('POST', '/api/pages/upload-files', {
  slug: options.slug, upload_id: update.body?.upload_id ?? null,
  expected_generation: update.body?.expected_generation ?? null, create: false,
  title: 'Precondition check', visibility: 'public',
  expected_visibility: 'public', expected_title: 'Precondition check',
  files: { 'index.html': uploadFile }, finalize: false,
});
record(matched.status === 200, `upload-files(matching preconditions) → HTTP ${matched.status}`);

// A stale precondition must be refused, not silently applied.
const stale = await call('POST', '/api/pages/upload-files', {
  slug: options.slug, upload_id: update.body?.upload_id ?? null,
  expected_generation: update.body?.expected_generation ?? null, create: false,
  title: 'Precondition check', visibility: 'private',
  expected_visibility: 'private', expected_title: 'Precondition check',
  files: { 'index.html': uploadFile }, finalize: false,
});
record(stale.status === 409, `upload-files(stale visibility) → HTTP ${stale.status} (expected 409)`);

if (!options.keep) {
  const removed = await call('DELETE', `/api/pages/${options.slug}`);
  record(removed.status === 200, `cleanup delete → HTTP ${removed.status}`);
}

const failed = results.filter((item) => !item.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
