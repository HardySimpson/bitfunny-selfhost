#!/usr/bin/env node
/**
 * Stamps the fork release version into the native mobile projects.
 *
 * The Android and iOS projects carry upstream's placeholder (`1.0.0`, build 1).
 * Shipping twenty releases all called 1.0.0 build 1 is not just cosmetic:
 * Android refuses to replace an installed package with the same versionCode, so
 * every later build would need an uninstall first. Both platforms are stamped
 * from the release version before they compile.
 *
 * Usage:
 *   node scripts/relay-selfhost/stamp-mobile-version.mjs --platform android --version 1.0.8
 *   node scripts/relay-selfhost/stamp-mobile-version.mjs --platform ios --version 1.0.8
 */
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const TARGETS = {
  android: 'src/apps/mobile/android/app/build.gradle.kts',
  ios: 'src/apps/mobile/ios/OpenBitFun/Info.plist',
};

/**
 * Android caps versionCode at 2100000000, and the fork only ever moves the
 * first three components, so `1.0.8` -> 10008 keeps room for ~9999 patches.
 */
export function androidVersionCode(version) {
  const parts = version.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length < 2 || parts.some((part) => !Number.isInteger(part) || part < 0)) {
    throw new Error(`unusable version: ${version}`);
  }
  const [major, minor, patch = 0] = parts;
  return major * 10_000 + minor * 100 + patch;
}

export function stampAndroid(source, version) {
  const code = androidVersionCode(version);
  const stamped = source
    .replace(/^(\s*versionCode = )\d+$/m, `$1${code}`)
    .replace(/^(\s*versionName = )"[^"]*"$/m, `$1"${version}"`);
  if (!stamped.includes(`versionCode = ${code}`) || !stamped.includes(`versionName = "${version}"`)) {
    throw new Error('Android version fields were not found; upstream layout changed');
  }
  return stamped;
}

export function stampIos(source, version) {
  const build = String(androidVersionCode(version));
  const stamped = source
    .replace(
      /(<key>CFBundleShortVersionString<\/key>\s*<string>)[^<]*(<\/string>)/,
      `$1${version}$2`,
    )
    .replace(/(<key>CFBundleVersion<\/key>\s*<string>)[^<]*(<\/string>)/, `$1${build}$2`);
  if (!stamped.includes(`<string>${version}</string>`) || !stamped.includes(`<string>${build}</string>`)) {
    throw new Error('iOS version fields were not found; upstream layout changed');
  }
  return stamped;
}

function main(argv) {
  const args = { platform: '', version: '', root: REPO_ROOT };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--platform') args.platform = argv[(index += 1)];
    else if (value === '--version') args.version = argv[(index += 1)];
    else if (value === '--root') args.root = argv[(index += 1)];
    else throw new Error(`unknown argument: ${value}`);
  }
  const target = TARGETS[args.platform];
  if (!target) throw new Error(`--platform must be one of ${Object.keys(TARGETS).join(', ')}`);
  if (!/^\d+\.\d+(\.\d+)?$/.test(args.version)) throw new Error(`--version looks wrong: ${args.version}`);

  // Upstream moved the native projects to OpenBitFun-Mobile; pass --root to
  // stamp a checkout of that repository instead of this one.
  const path = join(args.root, target);
  const source = fs.readFileSync(path, 'utf8');
  const stamped = args.platform === 'android'
    ? stampAndroid(source, args.version)
    : stampIos(source, args.version);
  fs.writeFileSync(path, stamped);
  console.log(`${path}: ${args.version}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`stamp-mobile-version: ${error.message}`);
    process.exit(1);
  }
}
