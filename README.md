# FinTrack 2

מערכת אישית לניהול כספים, self-hosted. סורקת בנקים וכרטיסים לבד, סופרת כל שקל פעם אחת, מסבירה כל מספר, כל סיווג וכל קישור, ומתריעה מראש.

- **התחלה:** [docs/SETUP_GUIDE.md](docs/SETUP_GUIDE.md) – כל שלב, כל פקודה עם הסבר.
- **בדיקות:** `npm test` (מנוע הסיווג, סט זהב, ledger, FinQL עם אימות SQL↔JS, API, MCP, TMA).
- **הדגמה מקומית עם נתוני דמו:** `node scripts/dev-server.ts` ואז `cd apps/web && npx vite`.

## מבנה
```
packages/core      נרמול, סיווג מוסבר, קישורים, ledger, תזרים, בדיקות חריגה, תקציבים (קוד טהור)
packages/finql     שפת הסטטיסטיקות: parser, בדיקת טיפוסים, קומפיילר ל-SQL, מעריך JS בלתי תלוי
packages/app       שירותים עם DB: קליטה, סריקה אוטונומית, התראות, AI (Gemini), MCP, ייבוא מהמערכת הישנה
packages/db        סכמה, מיגרציות, נתוני ברירת מחדל (הכל ניתן לעריכה במסך)
packages/crypto    הצפנת שדות (AES-GCM), מעטפת פרטי בנק (RSA), אימות טלגרם
apps/api           Fastify + Mini App (פורט נפרד)      apps/worker   סריקה (israeli-bank-scrapers)
apps/web           React SPA + TMA                     apps/bot      בוט טלגרם (לא חובה)
apps/mcp           שרת MCP ל-Claude (בלי סודות)        apps/watchdog התראה על גישה לקונטיינרים
infra/             keygen, dbinit, squid, nginx, גיבוי, נעילת מפתחות ב-TPM
```
