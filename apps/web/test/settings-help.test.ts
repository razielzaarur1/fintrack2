import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultSettings } from '../../../packages/contracts/src/settings.ts';
import { GROUP_INTRO, HELP, INACTIVE } from '../src/lib/settings-help.ts';

test('every setting on the settings screen has an explanation', () => {
  const missing: string[] = [];
  const keys = new Set<string>();
  for (const [group, values] of Object.entries(defaultSettings())) {
    if (group === 'notifications') continue; // its own tab, one labelled row per notification type
    assert.ok(GROUP_INTRO[group], `no introduction for ${group}`);
    for (const k of Object.keys(values as object)) { keys.add(`${group}.${k}`); if (!HELP[`${group}.${k}`]) missing.push(`${group}.${k}`); }
  }
  assert.deepEqual(missing, []);
  assert.deepEqual([...Object.keys(HELP), ...Object.keys(INACTIVE)].filter((k) => !keys.has(k)), [], 'an explanation for a setting that does not exist');
});
