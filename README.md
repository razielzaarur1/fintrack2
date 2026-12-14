<div align="center">

<img src="apps/web/public/logos/f/icon-192.png" width="96" alt="FinTrack logo">

# FinTrack 2

**מערכת אישית לניהול כספים, שרצה על השרת שלך.**
סורקת את הבנקים וכרטיסי האשראי לבד, סופרת כל שקל פעם אחת, מסבירה כל מספר, כל סיווג וכל קישור, ומתריעה מראש.

### [🚀 לאתר ההדגמה החי](https://razielzaarur1.github.io/fintrack2/)

<sub>כל הנתונים באתר ההדגמה בדויים: "בנק הדגמה", כרטיסים ועסקים מומצאים, 26 חודשים של תנועות.</sub>

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-20232A?logo=react&logoColor=61DAFB)
![Fastify](https://img.shields.io/badge/Fastify-000000?logo=fastify&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-2496ED?logo=docker&logoColor=white)
![Telegram](https://img.shields.io/badge/Telegram-26A5E4?logo=telegram&logoColor=white)
![Tests](https://img.shields.io/badge/tests-332%20passing-2ea44f)

</div>

<div dir="rtl">

![מסך הבית](docs/screenshots/home.png)

## למה FinTrack

- **הכל אוטומטי.** סריקה של הבנקים וחברות האשראי פעמיים ביום, בשעות משתנות. אין להקליד תנועות.
- **כל מספר מוסבר.** ליד כל סכום, גרף ותחזית יש "איך חושב?", שמראה בדיוק מאילו תנועות ואיך הגיע המספר.
- **כל שקל נספר פעם אחת.** חיוב כרטיס האשראי בעו"ש מקושר לתנועות של הכרטיס, העברות בין חשבונות לא נספרות כהוצאה, ותנועה ממתינה שהבנק שינה את שמה נספרת פעם אחת.
- **סיווג שקוף.** קודם אלגוריתם וכללים שאתה קובע, ו-AI רק בסוף. כל סיווג מראה למה הוא נבחר, ואפשר לתקן ולהפוך את התיקון לכלל.
- **מסתכלת קדימה.** תחזית תזרים לפי חיובים קבועים, תשלומים, חיובי כרטיס ומשכורת צפויה, עם התרעה מראש לפני שהיתרה יורדת מתחת לגבול.
- **בעברית, מימין לשמאל, בטלפון ובמחשב.** עיצוב כהה ובהיר, אפליקציה שמותקנת בטלפון, והתראות דרך טלגרם או push.

## מסכים

| | |
|:-:|:-:|
| ![סיכום חודש](docs/screenshots/month.png) | ![תנועות](docs/screenshots/transactions.png) |
| **סיכום חודש:** כמה נשאר, מה נכנס, על מה יצא, מול החודש הרגיל | **תנועות:** חיפוש, סינון, סימון, תשלומים, ייצוא CSV |
| ![ניתוח](docs/screenshots/analytics.png) | ![תזרים](docs/screenshots/cashflow.png) |
| **ניתוח:** קצב הוצאות, קבוע מול משתנה, הכנסות מול הוצאות | **תזרים וקבועים:** תחזית יתרה עם שפל צפוי והסבר |
| ![תקציבים](docs/screenshots/budgets.png) | ![טיולים](docs/screenshots/trips.png) |
| **תקציבים ויעדים** | **טיולים:** כל ההוצאות של נסיעה במקום אחד |

<div align="center">

**בטלפון**

<img src="docs/screenshots/mobile-home.png" width="250" alt="בית בטלפון"> &nbsp; <img src="docs/screenshots/mobile-month.png" width="250" alt="סיכום חודש בטלפון"> &nbsp; <img src="docs/screenshots/mobile-transactions.png" width="250" alt="תנועות בטלפון">

</div>

## יכולות עיקריות

| תחום | מה יש |
|---|---|
| **חיבור לבנקים** | בנקים וחברות אשראי ישראליים דרך [israeli-bank-scrapers](https://github.com/eshaham/israeli-bank-scrapers), סריקה אוטומטית, ייבוא היסטוריה |
| **סיווג** | כללים, למידה מתיקונים, תור בדיקה לתנועות לא ודאיות, הסבר לכל החלטה |
| **קישורים** | חיוב כרטיס ↔ תנועות הכרטיס, העברות בין חשבונות, החזרים, תשלומים |
| **תזרים** | חיובים קבועים, הכנסות צפויות, תחזית עד חצי שנה, התרעה לפני חריגה |
| **תקציבים ויעדים** | תקציב לקטגוריה, יעדי חיסכון, מעקב לאורך החודש |
| **התחייבויות** | עסקאות תשלומים: כמה נותר ומתי, ישירות בתחזית התזרים |
| **ממצאים** | בדיקות אוטומטיות: כפילויות, יתרה שלא מסתדרת, דף חיוב שלא תואם, עמלות, פער המרה, סיווג חשוד. כל ממצא מסביר את עצמו ומציע פעולה |
| **FinQL** | שפת שאילתות לסטטיסטיקות, מתורגמת ל-SQL ונבדקת מול מעריך JS בלתי תלוי |
| **AI** | Gemini לסיווג קשה ולשאלות בשפה חופשית; Claude דרך שרת MCP |
| **התראות** | בוט טלגרם, Mini App בטלגרם, ו-push לטלפון |
| **משתמשים נוספים** | אתר נפרד לבני משפחה, עם הרשאות צפייה ועריכה |

## ארכיטקטורה

```mermaid
flowchart LR
  subgraph Clients
    W[אתר React] 
    T[Telegram Mini App]
    C[Claude / MCP]
  end
  W & T --> N[nginx]
  C --> N
  N --> A[API · Fastify]
  N --> M[MCP server]
  A --> D[(PostgreSQL)]
  M --> D
  K[worker · תזמון סריקות] --> S[scraper · Chromium]
  K --> D
  B[בוט טלגרם] --> A
```

```
packages/core      נרמול, סיווג מוסבר, קישורים, ledger, תזרים, בדיקות חריגה, תקציבים (קוד טהור)
packages/finql     שפת הסטטיסטיקות: parser, בדיקת טיפוסים, קומפיילר ל-SQL, מעריך JS בלתי תלוי
packages/app       שירותים עם DB: קליטה, סריקה אוטונומית, התראות, AI, MCP, ייבוא
packages/db        סכמה, מיגרציות, נתוני ברירת מחדל (הכל ניתן לעריכה במסך)
packages/crypto    הצפנת שדות ופרטי בנק
apps/api           Fastify + Mini App          apps/worker   תזמון וסריקה
apps/web           React SPA + TMA             apps/bot      בוט טלגרם (לא חובה)
apps/mcp           שרת MCP ל-Claude            apps/watchdog ניטור
demo-site/         אתר ההדגמה הסטטי (נתונים בדויים, רץ כולו בדפדפן)
infra/             nginx, יצירת מפתחות, אתחול DB, גיבוי
```

**טכנולוגיות:** TypeScript, Node 22, React + Vite + Tailwind, Fastify, PostgreSQL, Docker Compose.
פרטי הבנק נשמרים מוצפנים, וכל שירות רץ בקונטיינר משלו עם ההרשאות שהוא צריך בלבד.

## התקנה

דרוש שרת Linux עם Docker ו-Docker Compose.

```bash
git clone https://github.com/razielzaarur1/fintrack2.git
cd fintrack2
docker compose -p ft2 up -d --build
```

ההמשך (תעודה, הגדרה ראשונה, בוט טלגרם, חיבור בנקים, Claude) מפורט שלב אחר שלב, עם הסבר לכל פקודה, ב-**[docs/SETUP_GUIDE.md](docs/SETUP_GUIDE.md)**.

## פיתוח

```bash
npm install
npm test                                   # 332 בדיקות: סיווג, סט זהב, ledger, FinQL, API, MCP, TMA
node scripts/dev-server.ts                 # שרת פיתוח עם נתוני דמו
cd apps/web && npx vite                    # האתר
```

### אתר ההדגמה

```bash
cd demo-site && ../node_modules/.bin/vite build    # הפלט: demo-site/dist
```

אותם מסכים בדיוק של `apps/web`, כשה-API מוחלף בשרת מדומה שרץ בדפדפן. פרטים ב-[demo-site/README.md](demo-site/README.md).

</div>
