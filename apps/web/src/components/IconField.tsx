import { useMemo, useState } from 'react';
import { artFor, ART_LABELS, CategoryArt, searchArt, suggestArt } from './CategoryArt.tsx';
import { Icon } from './icons.tsx';

const PAGE = 8;

/**
 * The category's drawing in the editor. It follows the name by itself; below are drawings that fit the name, a
 * button for other suggestions, and the whole set with search. `value` is 'tag' (automatic) or 'art:<key>'.
 */
export function IconField({ name, parentName, color, value, onChange }: { name: string; parentName: string | null; color: string; value: string; onChange: (icon: string) => void }) {
  const [page, setPage] = useState(0);
  const [browse, setBrowse] = useState(false);
  const [q, setQ] = useState('');
  const { keys } = useMemo(() => suggestArt(name, parentName), [name, parentName]);
  const pages = Math.ceil(keys.length / PAGE);
  const offered = keys.slice((page % pages) * PAGE, (page % pages) * PAGE + PAGE);
  const current = value.startsWith('art:') ? value.slice(4) : name.trim() ? artFor({ name }) : 'tag';
  const found = browse ? searchArt(q) : [];
  const Choice = ({ art }: { art: string }) => (
    <button type="button" title={ART_LABELS[art]} aria-label={ART_LABELS[art]} aria-pressed={art === current} className="grid place-items-center rounded-2xl p-1" style={art === current ? { boxShadow: 'inset 0 0 0 2px var(--brand-a)' } : undefined} onClick={() => onChange(`art:${art}`)}>
      <CategoryArt art={art} color={color} size={42} />
    </button>
  );
  return (
    // Not a <label>: a tap on empty space must not press one of the buttons inside.
    <div>
      <span className="label">סמל</span>
      <div className="flex items-center gap-3">
        <CategoryArt art={current} color={color} size={52} />
        <div className="min-w-0 flex-1 text-xs text-muted">{value === 'tag' ? 'אוטומטי – מתעדכן לפי השם' : 'נבחר ידנית'}{ART_LABELS[current] ? ` · ${ART_LABELS[current]}` : ''}</div>
        {value !== 'tag' && <button type="button" className="btn-ghost !py-1.5 text-xs" onClick={() => onChange('tag')}>חזור לאוטומטי</button>}
      </div>
      <div className="mt-2 rounded-2xl surface-2 p-2">
        <div className="mb-1 px-1 text-xs text-muted">{page % pages === 0 ? 'הצעות לפי השם' : 'עוד הצעות'}</div>
        <div className="grid grid-cols-4 gap-1 sm:grid-cols-8">{offered.map((art) => <Choice key={art} art={art} />)}</div>
        <div className="mt-1.5 flex flex-wrap gap-2">
          <button type="button" className="btn-outline !py-1.5 text-xs" onClick={() => setPage((p) => p + 1)}><Icon name="undo" size={14} />הצע משהו אחר</button>
          <button type="button" className="btn-ghost !py-1.5 text-xs" onClick={() => setBrowse((b) => !b)}><Icon name="search" size={14} />{browse ? 'סגור' : `כל הסמלים (${Object.keys(ART_LABELS).length})`}</button>
        </div>
        {browse && (
          <div className="mt-2">
            <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="חיפוש סמל, למשל: כלב, מתנה, טיסה" />
            {found.length ? <div className="mt-2 grid max-h-72 grid-cols-5 gap-1 overflow-auto sm:grid-cols-8">{found.map((art) => <Choice key={art} art={art} />)}</div> : <div className="p-4 text-center text-xs text-muted">לא נמצא סמל</div>}
          </div>
        )}
      </div>
    </div>
  );
}
