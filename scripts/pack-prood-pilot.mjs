#!/usr/bin/env node
// Build the two host packages from a committed tree without touching a checkout
// or changing the release version. Usage: node scripts/pack-prood-pilot.mjs <commit> <new-output-dir>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [ref, output] = process.argv.slice(2);
assert(ref && /^[a-f0-9]{7,40}$/.test(ref) && output, 'Expected a commit SHA and a new output directory');
const commit = execFileSync('git', ['rev-parse', '--verify', ref + '^{commit}'], { encoding: 'utf8' }).trim();
const version = '0.5.0-m4.' + commit.slice(0, 7);
const root = mkdtempSync(join(tmpdir(), 'timelinekit-pilot-'));
const packages = [];
try {
  const archive = join(root, 'source.tar');
  execFileSync('git', ['archive', '-o', archive, commit]);
  execFileSync('tar', ['xf', archive], { cwd: root });
  for (const args of [['install', '--frozen-lockfile'], ['build'], ['check:packages']]) {
    execFileSync('pnpm', args, { cwd: root, stdio: 'inherit' });
  }
  for (const name of ['core', 'element']) {
    const cwd = join(root, 'packages', name);
    const path = join(cwd, 'package.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    manifest.version = version;
    if (name === 'element') manifest.dependencies['@timelinekit/core'] = version;
    writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n');
    const [pack] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts'], { cwd, encoding: 'utf8' }));
    const files = new Set(pack.files.map(file => file.path));
    const verify = target => {
      if (typeof target === 'string') assert(files.has(target.slice(2)), 'Missing export ' + target);
      else Object.values(target).forEach(verify);
    };
    verify(manifest.exports);
    assert(files.has('LICENSE'));
    const data = readFileSync(join(cwd, pack.filename));
    packages.push({ name: manifest.name, version, tarball: pack.filename, bytes: data.length,
      sha256: createHash('sha256').update(data).digest('hex'), data });
  }
  mkdirSync(resolve(output));
  for (const pkg of packages) writeFileSync(join(output, pkg.tarball), pkg.data);
  const report = { commit, packages: packages.map(({ data, ...metadata }) => metadata) };
  writeFileSync(join(output, 'packages.json'), JSON.stringify(report, null, 2) + '\n');
} finally {
  rmSync(root, { recursive: true, force: true });
}
