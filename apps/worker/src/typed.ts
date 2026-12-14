/**
 * Before a login is sent: is what stands in the fields exactly what is stored? A page that redraws itself or takes the
 * focus while the scraper types swallows characters, and the bank then counts a wrong password. Used where every wrong
 * try counts. The values never leave this file; only yes or no does.
 */
interface TypingFrame {
  type: (selector: string, text: string, o?: unknown) => Promise<void>;
  $eval: (selector: string, fn: (...a: never[]) => unknown, ...args: unknown[]) => Promise<unknown>;
}

export const MISTYPED = 'מה שהוקלד באתר לא זהה לפרטים השמורים, ולכן לא נשלח כלום לבנק';

export function checkTyping(target: unknown, submit: string, onSame: () => void, retryMs = 1000): void {
  const page = target as { frames: () => TypingFrame[] };
  const frames = page.frames.bind(page);
  const guarded = new WeakSet<TypingFrame>();
  const guard = (f: TypingFrame) => {
    const type = f.type.bind(f);
    const $eval = f.$eval.bind(f);
    const fields = new Map<string, string>();
    const same = async (selector: string, text: string) => (await $eval(selector, ((e: { value: string }) => e.value) as never)) === text;
    f.type = async (selector, text, o) => {
      fields.set(selector, text);
      await type(selector, text, o);
      if (await same(selector, text)) return;
      await new Promise((r) => setTimeout(r, retryMs));
      await $eval(selector, ((e: { value: string }) => { e.value = ''; }) as never);
      await type(selector, text, o);
    };
    f.$eval = async (selector, fn, ...args) => {
      if (selector === submit && fields.size) {
        for (const [field, text] of fields) if (!(await same(field, text))) throw new Error(MISTYPED);
        onSame();
      }
      return $eval(selector, fn, ...args);
    };
  };
  page.frames = () => {
    const all = frames();
    for (const f of all) if (!guarded.has(f)) { guarded.add(f); guard(f); }
    return all;
  };
}
