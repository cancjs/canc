import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

// Read regular files from the npm tarball without writing to disk.
export function readPackedFiles(bytes, entries) {
  const archive = gunzipSync(bytes);
  const files = new Map();
  const wanted = new Set(entries.map((entry) => 'package/' + entry));
  for (let offset = 0; offset + 512 <= archive.length;) {
    const name = archive
      .subarray(offset, offset + 100)
      .toString('utf8')
      .split('\0')[0];
    if (!name) break;
    const sizeField = archive
      .subarray(offset + 124, offset + 136)
      .toString('ascii')
      .replace(/\0.*$/, '')
      .trim();
    assert.match(sizeField, /^[0-7]+$/, 'invalid npm tar entry size');
    const size = Number.parseInt(sizeField, 8);
    const end = offset + 512 + size;
    assert.ok(Number.isSafeInteger(end) && end <= archive.length, 'truncated npm tar entry');
    if (wanted.has(name)) {
      assert.ok(!files.has(name), 'duplicate selected archive entry: ' + name);
      assert.ok([0, 48].includes(archive[offset + 156]), 'selected archive entry not regular: ' + name);
      files.set(name, archive.subarray(offset + 512, end));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return Object.fromEntries(
    entries.map((entry) => {
      const file = files.get('package/' + entry);
      assert.ok(file, 'missing selected archive entry: ' + entry);
      return [entry, file];
    }),
  );
}

function verifyArchiveManifest(files, candidate) {
  const actual = JSON.parse(files['package.json']);
  assert.equal(actual.name, candidate.name, 'candidate packed manifest name');
  assert.equal(actual.version, candidate.version, 'candidate packed manifest version');
}

export function candidateIdentity(directory, expectedName) {
  const { name, version } = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  assert.equal(name, expectedName, 'candidate source package name');
  assert.equal(typeof version, 'string', 'candidate source version type');
  assert.ok(version.length > 0, 'missing candidate source version');
  return { name, version, directory };
}

export function candidatePack(stdout, candidate, destination) {
  const rows = JSON.parse(stdout);
  assert.ok(Array.isArray(rows) && rows.length === 1, 'expected one candidate pack receipt');
  const receipt = rows[0];
  assert.equal(receipt.name, candidate.name, 'candidate archive name');
  assert.equal(receipt.version, candidate.version, 'candidate archive version');
  assert.equal(typeof receipt.filename, 'string');
  assert.equal(path.basename(receipt.filename), receipt.filename, 'candidate archive filename');
  const filename = path.join(destination, receipt.filename);
  const bytes = fs.readFileSync(filename);
  assert.equal(
    'sha512-' + createHash('sha512').update(bytes).digest('base64'),
    receipt.integrity,
    'candidate archive integrity',
  );
  verifyArchiveManifest(readPackedFiles(bytes, ['package.json']), candidate);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { ...candidate, filename, sha256, integrity: receipt.integrity };
}

export function verifyCandidateInstall(directory, candidate, entries) {
  assert.equal(fs.lstatSync(directory).isSymbolicLink(), false, 'workspace symlink ' + directory);
  const installRoot = path.resolve(directory, '../../..');
  const expected = path.join(fs.realpathSync.native(installRoot), path.relative(installRoot, directory));
  const normalize = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
  assert.equal(
    normalize(fs.realpathSync.native(directory)),
    normalize(expected),
    'candidate installation escaped physical root',
  );
  const actual = candidateIdentity(directory, candidate.name);
  assert.equal(actual.version, candidate.version, 'expected candidate package version');
  const bytes = fs.readFileSync(candidate.filename);
  assert.equal(
    'sha512-' + createHash('sha512').update(bytes).digest('base64'),
    candidate.integrity,
    'candidate archive changed',
  );
  assert.equal(createHash('sha256').update(bytes).digest('hex'), candidate.sha256, 'candidate archive SHA256 changed');
  const packed = readPackedFiles(bytes, ['package.json', ...entries]);
  verifyArchiveManifest(packed, candidate);
  for (const entry of entries) {
    const file = path.join(directory, entry);
    assert.ok(
      packed[entry].equals(fs.readFileSync(path.join(candidate.directory, entry))),
      'candidate packed entry differs from source: ' + entry,
    );
    assert.ok(packed[entry].equals(fs.readFileSync(file)), 'candidate installed entry differs: ' + entry);
  }
  return actual;
}
