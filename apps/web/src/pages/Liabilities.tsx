import { useState } from 'react';
import { del, post } from '../lib/api.ts';
import { date } from '../lib/format.ts';
import { useApi } from '../lib/hooks.ts';
import { Badge, Card, Empty, Field, Meter, Money, Spinner } from '../components/ui.tsx';
import { CategoryName } from '../components/CategoryPicker.tsx';
import { PageTitle } from '../components/Shell.tsx';

interface Plan { id: string; merchant: string | null; account_name: string; deal_date: string; installments_total: number; installment_amount: string; paid_count: number | null; remaining: number; status: string; category_id: string | null; original_amount: string | null }

export function LiabilitiesPage() {
  const p = useApi<Plan[]>('/api/installments');
  if (!p.data) return <Spinner />;
  const open = p.data.filter((x) => x.status === 'open');
  const done = p.data.filter((x) => x.status !== 'open');
  const total = open.reduce((s, x) => s + x.remaining, 0);
  return (
    <div className="space-y-3">
      <PageTitle>התחייבויות</PageTitle>
      <Card><div className="text-xs text-muted">נותר לשלם בעסקאות תשלומים</div><div className="text-2xl font-semibold"><Money value={total} /></div><div className="text-xs text-muted">התשלומים העתידיים נכנסים לתחזית התזרים לפי חודש החיוב.</div></Card>
      {!p.data.length ? <Empty>אין עסקאות תשלומים</Empty> : (<>
        <div className="grid gap-3 md:grid-cols-2">{open.slice().sort((a, b) => b.remaining - a.remaining).map((x) => <PlanCard key={x.id} x={x} />)}</div>
        {done.length > 0 && (
          <details className="mt-2">
            <summary className="cursor-pointer text-sm text-secondary">עסקאות שהסתיימו ({done.length})</summary>
            <div className="mt-3 grid gap-3 opacity-75 md:grid-cols-2">{done.map((x) => <PlanCard key={x.id} x={x} />)}</div>
          </details>
        )}
      </>)}
    </div>
  );
}

function PlanCard({ x }: { x: Plan }) {
  const paid = x.paid_count ?? 0;
  return (
    <Card title={x.merchant ?? 'עסקה'} actions={<Badge tone={x.status === 'open' ? 'blue' : 'green'}>{x.status === 'open' ? 'פתוחה' : 'הסתיימה'}</Badge>}>
      <div className="text-sm">שולמו {paid} מתוך {x.installments_total} · <Money value={Number(x.installment_amount)} /> לחודש</div>
      {/* Progress of paying off – brand colour, not a warning colour (an almost-paid plan is good news). */}
      <div className="mt-2"><Meter parts={[{ value: (paid / x.installments_total) * 100, color: 'var(--brand-a)' }]} /></div>
      <div className="mt-1 flex justify-between text-xs text-muted"><span>{x.account_name} · נקנה ב-{date(x.deal_date)} · <CategoryName id={x.category_id} /></span><span>נותר <Money value={x.remaining} /></span></div>
    </Card>
  );
}

