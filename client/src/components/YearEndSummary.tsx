import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Printer } from 'lucide-react'
import { api } from '@/lib/api'
import { useUrlState } from '@/lib/navigation'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

// Ledger → Year-End: one page for the partnership's year — hours, aircraft costs, monthly lease
// payments, fuel, and the maintenance done. Printable for taxes or reviewing the lease terms.

interface YearEnd {
  year: number; years: number[]
  flights: { flights: number; hours: number; hobbs: number; hours_start: number | null; hours_end: number | null; oil_qt: number; tks_gal: number }
  hours_by_member: { name: string; flights: number; hours: number; other_pilot_hours: number }[]
  costs: { total_hours: number; total_cost: number; fixed_cost: number; variable_cost: number; cost_per_hour: number; by_category: { category: string; total: number }[] }
  lease: { name: string; charged: number; paid: number }[]
  fuel: { gallons: number; cost: number; priced_gallons: number; priced_fills: number; fills: number; avg_price: number | null }
  maintenance: {
    invoices: { id: string; vendor: string; invoice_number: string; invoice_date: string | null; summary: string | null; total: number }[]
    invoice_total: number
    inspections: { title: string; done: string }[]
    squawks: { reported: number; resolved: number; open_now: number }
    logbook: { category: string; n: number }[]
  }
}

const dollars = (n: number) => '$' + Math.round(n).toLocaleString('en-US')
const money = (n: number) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const fmtDay = (d: string) => new Date(d + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
const label = (s: string) => s.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2 rounded-lg border bg-card p-3 break-inside-avoid">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h2>
      {children}
    </section>
  )
}

function Row({ k, v, bold, muted }: { k: React.ReactNode; v: React.ReactNode; bold?: boolean; muted?: boolean }) {
  return (
    <div className={cn('flex items-baseline justify-between gap-3 text-sm', bold && 'font-semibold', muted && 'text-muted-foreground')}>
      <span className="min-w-0">{k}</span><span className="shrink-0 tabular-nums">{v}</span>
    </div>
  )
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div className="min-w-0 rounded-lg border bg-card px-2.5 py-3">
      <p className="truncate text-lg font-bold tabular-nums">{value}</p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  )
}

export function YearEndSummary() {
  const [yearParam, setYear] = useUrlState<string>('year', String(new Date().getFullYear()))
  const [data, setData] = useState<YearEnd | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    setError('')
    api.get<YearEnd>(`/ledger/year-end?year=${yearParam}`).then(setData).catch(e => setError(e.message))
  }, [yearParam])

  if (error) return <p className="p-4 text-sm text-destructive">{error}</p>
  if (!data) return <p className="p-4 text-sm text-muted-foreground">Loading…</p>

  const { flights, costs, fuel, maintenance: mx } = data
  const leaseCharged = data.lease.reduce((s, l) => s + l.charged, 0)
  const leasePaid = data.lease.reduce((s, l) => s + l.paid, 0)

  return (
    <div className="space-y-3 p-4">
      <div className="flex items-center justify-between gap-2 print:hidden">
        <div className="flex flex-wrap gap-2">
          {data.years.map(y => (
            <button key={y} type="button" onClick={() => setYear(String(y))}
              className={cn('rounded-full border px-3 py-1 text-xs transition-colors',
                String(y) === yearParam ? 'border-primary bg-primary/10 font-medium text-primary' : 'border-border text-muted-foreground hover:text-foreground')}>
              {y}
            </button>
          ))}
        </div>
        <Button size="sm" variant="outline" className="h-7 gap-1 text-xs" onClick={() => window.print()}>
          <Printer className="h-3.5 w-3.5" /> Print
        </Button>
      </div>
      <h1 className="hidden text-lg font-semibold print:block">{data.year} year-end summary</h1>
      {data.year === new Date().getFullYear() && <p className="text-xs text-muted-foreground">Year to date — the year isn’t over yet.</p>}

      <div className="grid grid-cols-3 gap-2">
        <Stat value={flights.hours.toFixed(1)} label="Hours flown" />
        <Stat value={dollars(costs.total_cost)} label="Aircraft costs" />
        <Stat value={costs.total_hours > 0 ? dollars(costs.cost_per_hour) : '—'} label="Per hour" />
      </div>

      <Section title="Flying">
        <Row k="Flights" v={flights.flights} />
        <Row k="Flight hours" v={flights.hours.toFixed(1)} />
        <Row k="Hobbs hours" v={flights.hobbs.toFixed(1)} />
        {flights.hours_start != null && flights.hours_end != null && (
          <Row k="Flight meter" v={`${flights.hours_start.toFixed(1)} → ${flights.hours_end.toFixed(1)}`} muted />
        )}
        {data.hours_by_member.length > 0 && <div className="pt-1 space-y-1">
          {data.hours_by_member.map(m => (
            <Row key={m.name} muted k={<>{m.name} · {m.flights} flight{m.flights === 1 ? '' : 's'}{m.other_pilot_hours > 0 && ` (${m.other_pilot_hours.toFixed(1)} hrs flown by another pilot)`}</>} v={`${m.hours.toFixed(1)} hrs`} />
          ))}
        </div>}
      </Section>

      <Section title="Aircraft costs">
        {costs.by_category.length === 0 ? <p className="text-sm text-muted-foreground">No costs recorded.</p> : <>
          {costs.by_category.map(c => <Row key={c.category} k={c.category} v={money(c.total)} />)}
          <div className="border-t pt-1"><Row k="Total" v={money(costs.total_cost)} bold /></div>
          {costs.total_hours > 0 && <Row k={`Per flight hour (${costs.total_hours.toFixed(1)} hrs)`} v={money(costs.cost_per_hour)} muted />}
        </>}
      </Section>

      {data.lease.length > 0 && (
        <Section title="Monthly lease payments">
          {data.lease.map(l => <Row key={l.name} k={l.name} v={`${money(l.paid)} paid of ${money(l.charged)}`} />)}
          {data.lease.length > 1 && <div className="border-t pt-1"><Row k="Total" v={`${money(leasePaid)} of ${money(leaseCharged)}`} bold /></div>}
        </Section>
      )}

      <Section title="Fuel & fluids">
        <Row k="Fuel added" v={`${fuel.gallons.toFixed(1)} gal · ${fuel.fills} fill${fuel.fills === 1 ? '' : 's'}`} />
        {fuel.priced_fills > 0
          ? <>
              <Row k={`Fuel cost (${fuel.priced_fills} of ${fuel.fills} fills priced)`} v={money(fuel.cost)} />
              {fuel.avg_price != null && <Row k="Average price, incl. taxes & fees" v={`${money(fuel.avg_price)}/gal`} muted />}
            </>
          : <Row k="Fuel cost" v="No receipts yet" muted />}
        <Row k="Oil added" v={`${flights.oil_qt.toFixed(1)} qt`} />
        <Row k="TKS fluid used" v={`${flights.tks_gal.toFixed(1)} gal`} />
      </Section>

      <Section title="Maintenance">
        {mx.invoices.length > 0 ? <>
          {mx.invoices.map(i => (
            <Row key={i.id}
              k={<Link to={`/invoices/${i.id}`} className="hover:underline">
                {i.invoice_date && <span className="text-muted-foreground">{fmtDay(i.invoice_date)} · </span>}
                {i.vendor} {i.invoice_number}{i.summary && <span className="block text-xs text-muted-foreground">{i.summary}</span>}
              </Link>}
              v={money(i.total)} />
          ))}
          <div className="border-t pt-1"><Row k="Invoices total" v={money(mx.invoice_total)} bold /></div>
        </> : <p className="text-sm text-muted-foreground">No invoices this year.</p>}
        {mx.inspections.length > 0 && <div className="pt-1 space-y-1">
          <p className="text-xs font-medium text-muted-foreground">Inspections & items completed</p>
          {mx.inspections.map(i => <Row key={i.title} k={i.title} v={fmtDay(i.done)} muted />)}
        </div>}
        <Row k="Squawks" v={`${mx.squawks.reported} reported · ${mx.squawks.resolved} resolved · ${mx.squawks.open_now} open now`} muted />
        {mx.logbook.length > 0 && (
          <Row k="Logbook entries" v={mx.logbook.map(l => `${l.n} ${label(l.category).toLowerCase()}`).join(' · ')} muted />
        )}
      </Section>
    </div>
  )
}
