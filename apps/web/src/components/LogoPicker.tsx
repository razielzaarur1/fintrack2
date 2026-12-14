import { chooseLogo, chosenLogo, LOGOS } from '../lib/logo.ts';
import { Card } from './ui.tsx';

/** Choosing loads the page again, so it waits while something on the page is not saved. */
export function LogoPicker({ unsaved = false }: { unsaved?: boolean }) {
  const now = chosenLogo();
  return (
    <Card title="הלוגו של האפליקציה">
      <p className="mb-3 text-sm text-secondary">הבחירה היא למכשיר הזה בלבד. כדאי לבחור לפני ההתקנה: באפליקציה שכבר מותקנת, האייקון במסך הבית יכול להישאר הישן עד שמסירים ומתקינים שוב.</p>
      {unsaved && <p className="mb-3 text-sm font-semibold">יש הגדרות שעוד לא נשמרו בלשוניות המסומנות ב-•. צריך לשמור או לבטל אותן לפני שבוחרים לוגו.</p>}
      <div className="flex flex-wrap gap-3" role="radiogroup" aria-label="הלוגו של האפליקציה">
        {LOGOS.map((id, i) => (
          <button key={id} type="button" role="radio" aria-checked={id === now} aria-label={`לוגו ${i + 1}`} disabled={unsaved} onClick={() => { if (id !== now) chooseLogo(id); }}
            className="rounded-[20px] border-2 p-1 transition disabled:opacity-50" style={{ borderColor: id === now ? 'var(--brand-a)' : 'transparent' }}>
            <img src={`/logos/${id}/icon.svg`} alt="" width={64} height={64} className="block" />
          </button>
        ))}
      </div>
    </Card>
  );
}
