import { useMemo, useState } from 'react';
import { useCategories, type Category } from '../lib/hooks.ts';
import { Icon } from './icons.tsx';
import { Modal } from './ui.tsx';
import { artFor, CategoryArt } from './CategoryArt.tsx';

/** A category's illustrated icon (falls back to a "?" tile when unclassified). */
export function CategoryIcon({ id, size = 38, className = '' }: { id: string | null | undefined; size?: number; className?: string }) {
  const { byId } = useCategories();
  const c = id ? byId.get(id) : null;
  const p = c?.parent_id ? byId.get(c.parent_id) : null;
  return <CategoryArt art={c ? artFor(c) : 'question'} color={c ? (p?.color ?? c.color) : '#7d879c'} size={size} className={className} title={c ? (p ? `${p.name} › ${c.name}` : c.name) : 'ללא סיווג'} />;
}

/**
 * Category picker: a sheet with big illustrated tiles. First the parent categories, tap one to see its
 * sub-categories (tap the parent tile inside to pick the parent itself). Search is there but never grabs focus,
 * so the phone keyboard does not jump up. Filters by direction so an expense category is not offered for income.
 */
export function CategoryPicker({ value, onPick, direction, compact = false }: { value: string | null; onPick: (id: string) => void; direction?: 'debit' | 'credit'; compact?: boolean }) {
  const { cats, byId } = useCategories();
  const [open, setOpen] = useState(false);
  const cur = value ? byId.get(value) : null;
  const parent = cur?.parent_id ? byId.get(cur.parent_id) : null;
  return (
    <>
      <button type="button" className={`input flex items-center justify-between gap-2 text-start ${compact ? '!py-1' : '!py-1.5 font-semibold'}`} onClick={() => setOpen(true)} aria-haspopup="dialog">
        <span className="flex min-w-0 items-center gap-2.5">
          <CategoryIcon id={value} size={compact ? 26 : 32} />
          <span className="min-w-0"><span className="block truncate">{cur ? cur.name : 'בחר קטגוריה'}</span>{parent && !compact && <span className="block truncate text-[11.5px] font-normal text-muted">{parent.name}</span>}</span>
        </span>
        <Icon name="arrowDown" size={16} className="shrink-0 text-muted" />
      </button>
      {open && <PickerSheet cats={cats} value={value} direction={direction} onClose={() => setOpen(false)} onPick={(id) => { setOpen(false); onPick(id); }} />}
    </>
  );
}

function PickerSheet({ cats, value, direction, onPick, onClose }: { cats: Category[]; value: string | null; direction?: 'debit' | 'credit'; onPick: (id: string) => void; onClose: () => void }) {
  const ok = (c: Category) => !c.archived_at && (!direction || c.stats_behavior === 'exclude' || (direction === 'credit' ? true : c.stats_behavior !== 'income'));
  const byId = useMemo(() => new Map(cats.map((c) => [c.id, c])), [cats]);
  const cur = value ? byId.get(value) : null;
  const [rootId, setRootId] = useState<string | null>(cur ? (cur.parent_id ?? cur.id) : null);
  const [q, setQ] = useState('');
  const [searching, setSearching] = useState(false);
  const roots = cats.filter((c) => !c.parent_id && ok(c));
  // Income first when picking for money that came in.
  if (direction === 'credit') roots.sort((a, b) => Number(b.stats_behavior === 'income') - Number(a.stats_behavior === 'income'));
  const root = rootId ? byId.get(rootId) : null;
  const kids = root ? cats.filter((c) => c.parent_id === root.id && ok(c)) : [];
  const found = q.trim() ? cats.filter((c) => ok(c) && (c.name.includes(q.trim()) || (c.parent_id && byId.get(c.parent_id)?.name.includes(q.trim())))) : [];
  const Tile = ({ c, sub, onClick }: { c: Category; sub?: string; onClick: () => void }) => {
    const p = c.parent_id ? byId.get(c.parent_id) : null;
    const sel = c.id === value;
    return (
      <button type="button" onClick={onClick} className="flex flex-col items-center gap-1.5 rounded-2xl p-2 text-center transition hover:surface-2 active:scale-[0.97]" style={sel ? { background: 'color-mix(in oklab, var(--brand-a) 14%, transparent)', boxShadow: 'inset 0 0 0 2px var(--brand-a)' } : undefined}>
        <CategoryArt art={artFor(c)} color={p?.color ?? c.color} size={52} />
        <span className="line-clamp-2 text-[12.5px] font-medium leading-tight">{c.name}</span>
        {sub && <span className="-mt-1 line-clamp-1 text-[10.5px] text-muted">{sub}</span>}
      </button>
    );
  };
  return (
    <Modal open wide onClose={onClose} title={
      root && !q ? <button type="button" className="inline-flex items-center gap-2" onClick={() => setRootId(null)}><span className="text-[var(--brand-a)]">→</span><CategoryArt art={artFor(root)} color={root.color} size={28} />{root.name}</button> : 'בחירת קטגוריה'
    }>
      <div className="mb-3 flex items-center gap-2">
        {searching ? <input className="input" placeholder="חיפוש קטגוריה…" value={q} onChange={(e) => setQ(e.target.value)} /> : <button type="button" className="btn-outline !py-1.5 text-[13px]" onClick={() => setSearching(true)}><Icon name="search" size={15} />חיפוש</button>}
        {searching && <button type="button" className="btn-ghost !px-2" onClick={() => { setSearching(false); setQ(''); }} aria-label="סגור חיפוש"><Icon name="x" size={16} /></button>}
      </div>
      {q.trim() ? (
        found.length ? <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-5">{found.map((c) => <Tile key={c.id} c={c} sub={c.parent_id ? byId.get(c.parent_id)?.name : undefined} onClick={() => onPick(c.id)} />)}</div> : <div className="p-6 text-center text-sm text-muted">לא נמצאה קטגוריה</div>
      ) : root ? (
        <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-5">
          {kids.map((c) => <Tile key={c.id} c={c} onClick={() => onPick(c.id)} />)}
          <Tile c={root} sub="כל הקטגוריה" onClick={() => onPick(root.id)} />
        </div>
      ) : (
        <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-5">
          {roots.map((r) => {
            const n = cats.filter((c) => c.parent_id === r.id && ok(c)).length;
            return <Tile key={r.id} c={r} sub={n ? `${n} תתי קטגוריות ›` : undefined} onClick={() => (n ? setRootId(r.id) : onPick(r.id))} />;
          })}
        </div>
      )}
    </Modal>
  );
}

export function CategoryName({ id }: { id: string | null | undefined }) {
  const { byId } = useCategories();
  const c = id ? byId.get(id) : null;
  if (!c) return <span className="text-muted">ללא סיווג</span>;
  const parent = c.parent_id ? byId.get(c.parent_id) : null;
  return <span className="inline-flex items-center gap-1.5"><CategoryArt art={artFor(c)} color={parent?.color ?? c.color} size={20} />{c.name}</span>;
}

/** Category as a small tag chip (list rows). */
export function CategoryTag({ id }: { id: string | null | undefined }) {
  const { byId } = useCategories();
  const c = id ? byId.get(id) : null;
  const parent = c?.parent_id ? byId.get(c.parent_id) : null;
  return (
    <span className="inline-flex max-w-[12rem] items-center gap-1 rounded-[7px] border hairline surface-2 px-2 py-px text-[11.5px] font-medium text-secondary">
      <CategoryArt art={c ? artFor(c) : 'question'} color={c ? (parent?.color ?? c.color) : '#7d879c'} size={16} /><span className="truncate">{c ? c.name : 'ללא סיווג'}</span>
    </span>
  );
}

export function useCategoryColor(): (id: string | null | undefined) => string {
  const { byId } = useCategories();
  return (id) => { const c = id ? byId.get(id) : null; if (!c) return 'var(--text-muted)'; const p = c.parent_id ? byId.get(c.parent_id) : null; return p?.color ?? c.color; };
}
