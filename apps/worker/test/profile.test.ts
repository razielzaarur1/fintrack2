import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearStaleProfileLock, PROFILE_LOCKS } from '../src/profile.ts';

test('locks left by a previous container are removed; the rest of the profile stays', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-profile-'));
  try {
    // As Chromium writes them: links to targets that do not exist.
    for (const name of PROFILE_LOCKS) fs.symlinkSync('old-container-19', path.join(dir, name));
    fs.mkdirSync(path.join(dir, 'Default'));
    fs.writeFileSync(path.join(dir, 'Default', 'Cookies'), 'keep');
    assert.deepEqual(clearStaleProfileLock(dir), PROFILE_LOCKS);
    assert.deepEqual(fs.readdirSync(dir), ['Default']);
    assert.equal(fs.readFileSync(path.join(dir, 'Default', 'Cookies'), 'utf8'), 'keep');
    assert.deepEqual(clearStaleProfileLock(dir), [], 'nothing to do the second time');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
