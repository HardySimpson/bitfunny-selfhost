import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  androidVersionCode,
  stampAndroid,
  stampIos,
} from './stamp-mobile-version.mjs';

const REPO_ROOT = new URL('../..', import.meta.url).pathname;
const ANDROID = join(REPO_ROOT, 'src/apps/mobile/android/app/build.gradle.kts');
const IOS = join(REPO_ROOT, 'src/apps/mobile/ios/OpenBitFun/Info.plist');

test('version codes rise with the release version', () => {
  assert.equal(androidVersionCode('1.0.8'), 10_008);
  assert.equal(androidVersionCode('1.0.9'), 10_009);
  assert.equal(androidVersionCode('1.10.0'), 11_000);
  assert.equal(androidVersionCode('2.0'), 20_000);
  assert.throws(() => androidVersionCode('1'), /unusable version/);
  assert.throws(() => androidVersionCode('x.y'), /unusable version/);
});

test('the Android project carries the release version after stamping', { skip: !fs.existsSync(ANDROID) }, () => {
  const stamped = stampAndroid(fs.readFileSync(ANDROID, 'utf8'), '1.0.8');
  assert.match(stamped, /versionCode = 10008/);
  assert.match(stamped, /versionName = "1\.0\.8"/);
  // Everything around the two fields stays byte-identical.
  const before = fs.readFileSync(ANDROID, 'utf8').split('\n');
  const after = stamped.split('\n');
  assert.equal(before.length, after.length);
  const changed = before.filter((line, index) => line !== after[index]);
  assert.equal(changed.length, 2);
});

test('the iOS plist carries the release version and a monotonic build number', { skip: !fs.existsSync(IOS) }, () => {
  const stamped = stampIos(fs.readFileSync(IOS, 'utf8'), '1.0.8');
  assert.match(stamped, /CFBundleShortVersionString<\/key>\s*<string>1\.0\.8<\/string>/);
  assert.match(stamped, /CFBundleVersion<\/key>\s*<string>10008<\/string>/);
});

test('a layout change fails loudly instead of shipping a placeholder version', () => {
  assert.throws(() => stampAndroid('<project/>', '1.0.8'), /upstream layout changed/);
  assert.throws(() => stampIos('<plist/>', '1.0.8'), /upstream layout changed/);
});
