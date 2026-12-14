/**
 * Category icons: soft two-tone drawings on a pastel tile in the category's colour – one drawing per parent and
 * per sub-category. Which drawing a name gets is decided in lib/category-art.ts.
 */
import { ART_LABELS } from '../lib/category-art.ts';
import { GLYPHS } from '../lib/category-glyphs.ts';

export { artFor, ART_LABELS, searchArt, suggestArt } from '../lib/category-art.ts';

/** `color` = the category (or its parent's) colour. */
export function CategoryArt({ art, color = '#7d879c', size = 40, className = '', title }: { art: string; color?: string; size?: number; className?: string; title?: string }) {
  const paths = GLYPHS[art] ?? GLYPHS.tag!;
  return (
    <span className={`relative inline-grid shrink-0 place-items-center ${className}`} title={title ?? ART_LABELS[art]} style={{ width: size, height: size, borderRadius: size * 0.38, background: `color-mix(in oklab, ${color} 15%, var(--surface-1))` }}>
      <svg viewBox="0 0 256 256" width={size * 0.68} height={size * 0.68} aria-hidden="true" style={{ color: `color-mix(in oklab, ${color} 82%, var(--text-primary))` }}>
        {paths.map(([d, soft], i) => <path key={i} d={d} fill="currentColor" opacity={soft ? 0.28 : 1} />)}
      </svg>
    </span>
  );
}
