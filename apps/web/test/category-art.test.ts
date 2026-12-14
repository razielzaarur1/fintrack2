import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SEED_CATEGORIES } from '../../../packages/db/src/seed-data.ts';
import { ART_LABELS, artFor, suggestArt } from '../src/lib/category-art.ts';
import { GLYPHS } from '../src/lib/category-glyphs.ts';

// Exactly what the database holds after installation (seed.ts): a sub-category inherits its parent's icon name.
const all = SEED_CATEGORIES.flatMap((p) => [{ name: p.name, icon: p.icon ?? 'tag' }, ...(p.children ?? []).map((c) => ({ name: c.name, icon: c.icon ?? p.icon ?? 'tag' }))]);

test('every installed category gets a drawing of its own', () => {
  const used = new Map<string, string>();
  const clashes: string[] = [];
  for (const c of all) {
    const k = artFor(c);
    assert.ok(GLYPHS[k], `${c.name}: no drawing "${k}"`);
    if (used.has(k)) clashes.push(`${used.get(k)} = ${c.name} (${k})`);
    used.set(k, c.name);
  }
  assert.deepEqual(clashes, []);
});

test('no two drawings are the same picture; your own pick wins; unknown new names do not all look alike', () => {
  const pictures = Object.values(GLYPHS).map((g) => JSON.stringify(g));
  assert.equal(new Set(pictures).size, pictures.length);
  assert.deepEqual(Object.keys(GLYPHS).sort(), Object.keys(ART_LABELS).sort());
  assert.equal(artFor({ name: 'דלק וטעינה', icon: 'art:paw' }), 'paw');
  assert.equal(artFor({ name: 'דלק וטעינה', icon: 'car' }), 'fuel');
  const unknown = ['אאא', 'בבבב', 'גגגגג', 'דדדדדד', 'zzz'].map((name) => artFor({ name }));
  assert.ok(new Set(unknown).size >= 3, unknown.join(','));
});

test('a new category gets a fitting drawing from its name, with fitting alternatives', () => {
  const cases: [string, string][] = [['תרומות', 'hand-coins'], ['כלבים', 'dog'], ['גלידה', 'ice-cream'], ['יוגה ופילאטיס', 'person-simple-tai-chi'], ['מורה פרטי', 'chalkboard-teacher'], ['צמיגים', 'tire'], ['יום הולדת', 'cake'], ['תוכנות', 'app-window'], ['חתונה', 'dress']];
  const wrong = cases.filter(([name, want]) => !suggestArt(name).keys.slice(0, 6).includes(want)).map(([name, want]) => `${name}: wanted ${want}, got ${suggestArt(name).keys.slice(0, 6).join(' ')}`);
  assert.deepEqual(wrong, []);
  const donations = suggestArt('תרומות').keys.slice(0, 8);
  for (const k of ['hand-coins', 'handheart', 'hand', 'donate']) assert.ok(donations.includes(k), `${k} offered for donations: ${donations}`);
  assert.equal(artFor({ name: 'תרומות' }), 'hand-coins');
  const all = suggestArt('משהו לא מוכר', 'בריאות וטיפוח');
  assert.equal(all.keys.length, Object.keys(GLYPHS).length, 'asking for others never runs out');
  assert.notEqual(artFor({ name: 'יום הולדת' }), 'donate');
});
