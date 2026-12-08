#!/usr/bin/env node
/**
 * Acceptance checks for a deployed Relay.
 *
 * Everything the clients depend on is asserted against a live endpoint rather
 * than against the source: the health contract, the auth gate, the Socket.IO
 * handshake and its WebSocket upgrade, the CORS decision the phone controller
 * relies on, the security headers, the controller shell, and the TLS chain the
 * operator actually serves.
 *
 * Usage:
 *   node scripts/relay-selfhost/accept-relay.mjs --base-url https://relay.example.com/v/1.0.2
 *   node scripts/relay-selfhost/accept-relay.mjs --base-url http://127.0.0.1:19702 --expect-pages disabled
 *   node scripts/relay-selfhost/accept-relay.mjs --base-url ... --json evidence.json
 *   node scripts/relay-selfhost/accept-relay.mjs --base-url https://www.example.com/v/1.0.2 \
 *     --expect-pages enabled --page-auth-origin https://www.example.com \
 *     --page-public-origin https://example.com
 *
 * Exit status is 1 when any check fails. `warn` results (Pages disabled by
 * configuration, for instance) do not fail the run but are reported.
 */
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import process from 'node:process';
import { URL } from 'node:url';

function parseArgs(argv) {
  const options = {
    baseUrl: process.env.RELAY_BASE_URL ?? '',
    expectVersion: process.env.RELAY_EXPECT_VERSION ?? '',
    expectPages: 'any',
    jsonPath: '',
    corsOrigin: '',
    pageAuthOrigin: '',
    pagePublicOrigin: '',
    timeoutMs: 15_000,
  };
  const take = (index, name) => {
    const value = argv[index];
    if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    switch (argv[index]) {
      case '--base-url': options.baseUrl = take(index + 1, '--base-url'); index += 1; break;
      case '--expect-version': options.expectVersion = take(index + 1, '--expect-version'); index += 1; break;
      case '--expect-pages': options.expectPages = take(index + 1, '--expect-pages'); index += 1; break;
      case '--cors-origin': options.corsOrigin = take(index + 1, '--cors-origin'); index += 1; break;
      case '--page-auth-origin': options.pageAuthOrigin = take(index + 1, '--page-auth-origin'); index += 1; break;
      case '--page-public-origin': options.pagePublicOrigin = take(index + 1, '--page-public-origin'); index += 1; break;
      case '--json': options.jsonPath = take(index + 1, '--json'); index += 1; break;
      default: throw new Error(`unknown argument: ${argv[index]}`);
    }
  }
  if (!options.baseUrl) throw new Error('--base-url is required (or set RELAY_BASE_URL)');
  if (!['any', 'disabled', 'enabled'].includes(options.expectPages)) {
    throw new Error('--expect-pages must be one of any, disabled, enabled');
  }
  if (options.expectPages === 'enabled' && !options.pageAuthOrigin) {
    throw new Error('--expect-pages enabled requires --page-auth-origin (for example https://auth.example.com)');
  }
  return options;
}

/** Trims a trailing slash so every check can concatenate paths uniformly. */
function normalizeBase(raw) {
  const url = new URL(raw);
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path;
  return url;
}

/**
 * Joins the Relay prefix with a path *and* its query.
 *
 * Two traps live here. Assigning a `?`-bearing string to `URL.pathname`
 * percent-encodes the question mark, which silently turned the Socket.IO
 * handshake into a 404. And a prefix of `/` must be treated as empty, because
 * `URL` always reports at least `/` — concatenating it produced `//health`.
 */
function urlFor(base, pathAndQuery) {
  const separator = pathAndQuery.indexOf('?');
  const path = separator === -1 ? pathAndQuery : pathAndQuery.slice(0, separator);
  const query = separator === -1 ? '' : pathAndQuery.slice(separator + 1);
  const prefix = base.pathname.replace(/\/+$/, '');
  const target = new URL(base.toString());
  target.pathname = `${prefix}${path}` || '/';
  target.search = query ? `?${query}` : '';
  return target;
}

/** Re-points the Relay prefix at another origin that serves the Pages content. */
function urlOnOrigin(base, origin) {
  const target = new URL(base.toString());
  const other = new URL(origin);
  target.protocol = other.protocol;
  target.host = other.host;
  return target;
}

/**
 * Sends a GET with a caller-chosen Host header.
 *
 * fetch() refuses to set Host (a forbidden header), yet the Relay routes Page
 * sign-in by host, so any assertion on the isolated auth origin has to use the
 * raw transport.
 */
function requestWithHost(base, path, host, options) {
  return new Promise((resolve, reject) => {
    const target = urlFor(base, path);
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      timeout: options.timeoutMs,
      headers: { Host: host },
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => { clearTimeout(timer); resolve({ status: response.statusCode, headers: response.headers, body }); });
    });
    const timer = setTimeout(() => request.destroy(new Error('host-routed request timed out')), options.timeoutMs);
    request.on('error', (error) => { clearTimeout(timer); reject(error); });
    request.end();
  });
}

async function request(base, path, { method = 'GET', headers = {} } = {}, options) {
  const target = urlFor(base, path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await fetch(target, { method, headers, signal: controller.signal, redirect: 'manual' });
    const body = await response.text();
    return { response, body, target };
  } finally {
    clearTimeout(timer);
  }
}

/** Sends a raw upgrade request and reports the status line the server answers with. */
function requestUpgrade(base, path, options) {
  return new Promise((resolve, reject) => {
    const target = urlFor(base, path);
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      timeout: options.timeoutMs,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        Origin: target.origin,
      },
    });
    request.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode, headers: response.headers });
    });
    request.on('response', (response) => {
      response.resume();
      resolve({ status: response.statusCode, headers: response.headers });
    });
    request.on('timeout', () => {
      request.destroy(new Error('upgrade request timed out'));
    });
    request.on('error', reject);
    request.end();
  });
}

/** Reads the served certificate and reports validity plus the names it covers. */
function inspectCertificate(base, options) {
  return new Promise((resolve, reject) => {
    if (base.protocol !== 'https:') {
      resolve({ skipped: true, detail: 'plain HTTP base URL' });
      return;
    }
    const socket = tls.connect({
      host: base.hostname,
      port: Number(base.port || 443),
      servername: base.hostname,
      timeout: options.timeoutMs,
    });
    socket.on('secureConnect', () => {
      const certificate = socket.getPeerCertificate();
      socket.end();
      if (!certificate || !certificate.valid_to) {
        reject(new Error('server presented no certificate'));
        return;
      }
      resolve({
        skipped: false,
        authorized: socket.authorized,
        authorizationError: socket.authorizationError ?? '',
        subject: certificate.subject?.CN ?? '',
        san: certificate.subjectaltname ?? '',
        validTo: certificate.valid_to,
        daysRemaining: Math.floor((new Date(certificate.valid_to) - Date.now()) / 86_400_000),
      });
    });
    socket.on('timeout', () => socket.destroy(new Error('TLS handshake timed out')));
    socket.on('error', reject);
  });
}

function check(id, description, run) {
  return { id, description, run };
}

function buildChecks(options, base) {
  const checks = [];

  checks.push(check('health', 'GET /health reports a healthy Relay', async () => {
    const { response, body } = await request(base, '/health', {}, options);
    if (response.status !== 200) return { ok: false, detail: `status ${response.status}` };
    const payload = JSON.parse(body);
    if (payload.status !== 'healthy') return { ok: false, detail: `status field ${payload.status}` };
    if (options.expectVersion && payload.version !== options.expectVersion) {
      return { ok: false, detail: `version ${payload.version}, expected ${options.expectVersion}` };
    }
    return { ok: true, detail: `version ${payload.version}` };
  }));

  checks.push(check('health-headers', 'Health responses carry the hardening headers', async () => {
    const { response } = await request(base, '/health', {}, options);
    const expected = {
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
      'referrer-policy': 'no-referrer',
      'strict-transport-security': 'max-age=31536000',
      'cache-control': 'no-store',
    };
    const missing = Object.entries(expected)
      .filter(([name, value]) => !(response.headers.get(name) ?? '').toLowerCase().includes(value.toLowerCase()))
      .map(([name]) => name);
    return missing.length === 0
      ? { ok: true, detail: 'all present' }
      : { ok: false, detail: `missing or wrong: ${missing.join(', ')}` };
  }));

  checks.push(check('controller-shell', 'The phone controller HTML is served at the prefix root', async () => {
    const { response, body } = await request(base, '/', {}, options);
    if (response.status !== 200) return { ok: false, detail: `status ${response.status}` };
    if (!/text\/html/.test(response.headers.get('content-type') ?? '')) {
      return { ok: false, detail: `content-type ${response.headers.get('content-type')}` };
    }
    const title = /<title>([^<]*)<\/title>/i.exec(body)?.[1] ?? '(no title)';
    const documentPresent = /<div id="root"|<script/i.test(body);
    return documentPresent
      ? { ok: true, detail: `title "${title.trim()}"` }
      : { ok: false, detail: 'HTML has no app root or script tag' };
  }));

  checks.push(check('root-redirect', 'The prefix without a trailing slash redirects', async () => {
    // A bare origin has no prefix to redirect into: the reverse proxy owns this
    // behaviour, and the Relay itself is mounted at `/`.
    if (base.pathname.replace(/\/+$/, '') === '') {
      return { warn: true, detail: 'no path prefix on this base URL; redirect is the proxy\'s responsibility' };
    }
    const { response } = await request(base, '', {}, options);
    if (response.status !== 308 && response.status !== 301) {
      return { ok: false, detail: `status ${response.status}, expected 308` };
    }
    const location = response.headers.get('location') ?? '';
    return location.endsWith('/')
      ? { ok: true, detail: `${response.status} -> ${location}` }
      : { ok: false, detail: `redirects to ${location}` };
  }));

  checks.push(check('auth-gate', 'Device APIs reject anonymous callers', async () => {
    const { response } = await request(base, '/api/devices', {}, options);
    return response.status === 401
      ? { ok: true, detail: '401 without a token' }
      : { ok: false, detail: `status ${response.status}, expected 401` };
  }));

  checks.push(check('cors-preflight', 'CORS preflight is answered for the controller origin', async () => {
    const origin = options.corsOrigin || base.origin;
    const { response } = await request(base, '/api/devices', {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    }, options);
    const allowed = response.headers.get('access-control-allow-origin');
    if (response.status >= 400) return { ok: false, detail: `status ${response.status}` };
    if (allowed !== origin && allowed !== '*') {
      return { ok: false, detail: `allow-origin ${allowed ?? '(none)'} for ${origin}` };
    }
    return { ok: true, detail: `${response.status} allow-origin ${allowed}` };
  }));

  checks.push(check('socketio-handshake', 'Socket.IO handshake offers the WebSocket upgrade', async () => {
    const { response, body } = await request(base, '/v1/updates/?EIO=4&transport=polling', {}, options);
    if (response.status !== 200) return { ok: false, detail: `status ${response.status}` };
    if (!body.startsWith('0{')) return { ok: false, detail: `unexpected engine.io packet: ${body.slice(0, 40)}` };
    const payload = JSON.parse(body.slice(1));
    const upgrades = payload.upgrades ?? [];
    return upgrades.includes('websocket')
      ? { ok: true, detail: `sid present, upgrades ${upgrades.join(',')}` }
      : { ok: false, detail: `upgrades ${JSON.stringify(upgrades)} without websocket` };
  }));

  checks.push(check('websocket-upgrade', 'The reverse proxy completes a WebSocket upgrade', async () => {
    const { status } = await requestUpgrade(base, '/v1/updates/?EIO=4&transport=websocket', options);
    return status === 101
      ? { ok: true, detail: '101 Switching Protocols' }
      : { ok: false, detail: `status ${status}, expected 101` };
  }));

  checks.push(check('pages-state', 'Published Pages behave as configured', async () => {
    const { response, body } = await request(base, '/p/acceptance-probe', {}, options);
    // The Relay answers 503 with this exact refusal while Pages are disabled, so
    // the status alone is not enough to prove the feature is on: any unrelated
    // 404 would look enabled.
    const disabled = response.status === 503 && /isolated public and sign-in origins/.test(body);
    if (options.expectPages === 'disabled') {
      return disabled
        ? { ok: true, detail: '503 as configured (isolated origins not set)' }
        : { ok: false, detail: `expected the 503 refusal, got ${response.status}: ${body.slice(0, 80)}` };
    }
    if (options.expectPages === 'enabled') {
      if (disabled) return { ok: false, detail: `still 503: ${body.slice(0, 80)}` };
      // The sign-in client is only mounted when Page sign-in is configured, and
      // it is host-scoped to the isolated auth origin.
      const auth = new URL(options.pageAuthOrigin);
      const script = await requestWithHost(base, '/api/page-auth/client.js', auth.host, options);
      if (script.status !== 200) {
        return { ok: false, detail: `page-auth client for ${auth.host} returned ${script.status}` };
      }
      if (!/javascript|ecmascript/i.test(script.headers['content-type'] ?? '')) {
        return { ok: false, detail: `page-auth client content-type was ${script.headers['content-type']}` };
      }
      // The content origin is a separate host in every real deployment, so
      // checking only the Relay origin would leave the public half untested.
      const details = [`page route ${response.status}`, `sign-in client served on ${auth.origin}`];
      if (options.pagePublicOrigin) {
        const publicOrigin = new URL(options.pagePublicOrigin);
        const publicBase = urlOnOrigin(base, options.pagePublicOrigin);
        const content = await request(publicBase, '/p/acceptance-probe', {}, options);
        if (content.response.status === 503 && /isolated public and sign-in origins/.test(content.body)) {
          return { ok: false, detail: `content origin ${publicBase.origin} refuses Page content (503)` };
        }
        const preflight = await request(base, '/api/pages/acceptance-probe', {
          method: 'OPTIONS',
          headers: {
            Origin: publicOrigin.origin,
            'Access-Control-Request-Method': 'GET',
          },
        }, options);
        const allow = preflight.response.headers.get('access-control-allow-origin');
        if (allow !== publicOrigin.origin) {
          return { ok: false, detail: `CORS for ${publicOrigin.origin} was ${allow ?? 'absent'}` };
        }
        details.push(`content on ${publicBase.origin} -> ${content.response.status}`);
        details.push(`preflight allows ${allow}`);
      }
      return { ok: true, detail: details.join(', ') };
    }
    return disabled
      ? { warn: true, detail: 'Pages disabled (needs its own public and sign-in origin)' }
      : { ok: true, detail: `status ${response.status}` };
  }));

  checks.push(check('tls', 'The served certificate is valid for the host', async () => {
    const certificate = await inspectCertificate(base, options);
    if (certificate.skipped) return { warn: true, detail: certificate.detail };
    if (!certificate.authorized) {
      return { ok: false, detail: `not authorized: ${certificate.authorizationError}` };
    }
    return {
      ok: true,
      detail: `${certificate.subject} valid ${certificate.daysRemaining}d (SAN ${certificate.san})`,
    };
  }));

  return checks;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const base = normalizeBase(options.baseUrl);
  const checks = buildChecks(options, base);

  console.log(`Relay acceptance against ${base.toString() || base.origin}\n`);
  const results = [];
  for (const item of checks) {
    let result;
    try {
      result = await item.run();
    } catch (error) {
      result = { ok: false, detail: error.message };
    }
    const verdict = result.warn ? 'WARN' : result.ok ? 'PASS' : 'FAIL';
    results.push({ id: item.id, description: item.description, verdict, detail: result.detail });
    console.log(`${verdict}  ${item.id.padEnd(20)} ${result.detail ?? ''}`);
  }

  const failed = results.filter((result) => result.verdict === 'FAIL');
  const warned = results.filter((result) => result.verdict === 'WARN');
  console.log(
    `\n${results.length - failed.length - warned.length} passed, ${failed.length} failed, ${warned.length} warnings`,
  );

  if (options.jsonPath) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      options.jsonPath,
      `${JSON.stringify({ baseUrl: base.toString(), at: new Date().toISOString(), results }, null, 2)}\n`,
    );
    console.log(`evidence written to ${options.jsonPath}`);
  }

  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exit(1);
});
