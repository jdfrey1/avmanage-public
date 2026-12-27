import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { FileText, Pencil, Trash2, Upload } from 'lucide-react'
import { api } from '@/lib/api'
import { useUrlState } from '@/lib/navigation'
import { useMemberColors, type MemberColor } from '@/lib/memberColors'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

// Ledger → Fuel: what fuel actually costs, built up from receipts forwarded to the shared email (or
// attached on a flight) and costs typed in on flights. Fuel burned and distance flown come from the
// Garmin data logs; cost per Hobbs hour, flight hour and nautical mile is gallons burned × the
// average price paid. Fuel receipts are information only; they never post to the ledger. Each flight,
// fuel stop and receipt is tagged with the member the flight is logged under, with totals by pilot.

interface Summary {
  priced_flights: number; priced_gallons: number; priced_cost: number; avg_price: number | null
  gallons_added: number; hours: number; flights: number
  economics: {
    flights: number; price: number | null; price_basis: 'period' | 'all-time'
    gallons: number; hobbs: number; flight_hrs: number; nm: number; cost: number | null
    gph_hobbs: number | null; gph_flight: number | null; nm_per_gal: number | null
    per_hobbs: number | null; per_flight_hr: number | null; per_nm: number | null
  }
  by_flight: {
    id: string; flight_date: string; route: string | null; pilot: string | null; pilot_id: string | null; hobbs: number | null; flight_hrs: number | null; gal: number; nm: number | null
    cost: number | null; per_hobbs: number | null; per_flight_hr: number | null; per_nm: number | null
  }[]
  by_pilot: { pilot: string | null; pilot_id: string | null; flights: number; hobbs: number; gal_burned: number | null; paid: number; avg_price: number | null }[]
  by_airport: { airport: string; vendor: string | null; fills: number; gallons: number; avg_price: number | null; last_date: string | null }[]
  needs_attention: number
  fills: { id: string; flight_date: string; route: string | null; pilot: string | null; pilot_id: string | null; gallons: number | null; cost: number | null; price: number | null; receipt_id: string | null }[]
}
interface Receipt {
  id: string; flight_id: string | null; source: 'email' | 'upload'; filename: string | null; receipt_date: string | null
  airport: string | null; vendor: string | null; gallons: number | null; price_per_gal: number | null; total: number | null
  status: 'matched' | 'unmatched' | 'error'; detail: string | null; has_file: boolean; flight_date: string | null; route: string | null; pilot: string | null; pilot_id: string | null
}

type Range = 'all' | 'ytd' | '12mo'
const RANGES: readonly Range[] = ['all', 'ytd', '12mo']
const RANGE_LABELS: Record<Range, string> = { all: 'All time', ytd: 'Year to date', '12mo': 'Last 12 months' }
const iso = (d: Date) => d.toLocaleDateString('en-CA')
function rangeQuery(r: Range) {
  const now = new Date()
  if (r === 'ytd') return `?start=${now.getFullYear()}-01-01&end=${iso(now)}`
  if (r === '12mo') { const s = new Date(now); s.setFullYear(now.getFullYear() - 1); return `?start=${iso(s)}&end=${iso(now)}` }
  return ''
}
const money = (n: number) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const opt = (n: number | null, f: (n: number) => string) => (n != null ? f(n) : '—')
const fmtShort = (d: string) => new Date(d + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
const firstName = (n: string | null) => n?.split(' ')[0] ?? '—'
// Long lists show the latest handful and scroll for the rest.
const SCROLL = 'max-h-60 overflow-y-auto overscroll-contain pr-1'
// The member's pill, in their color — the same as on Flights and Schedule.
function PilotTag({ name, color, small }: { name: string | null; color: MemberColor; small?: boolean }) {
  return name ? <Badge className={cn('shrink-0', small && 'px-1.5 py-0 text-[10px] leading-4', color.pill)}>{firstName(name)}</Badge> : null
}
const fmtDay = (d: string) => new Date(d + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })

function Stat({ value, label, sub }: { value: string; label: string; sub?: string }) {
  return (
    <div className="min-w-0 rounded-lg border bg-card px-2.5 py-3">
      <p className="truncate text-lg font-bold tabular-nums">{value}</p>
      <p className="text-xs text-muted-foreground">{label}</p>
      {sub && <p className="text-[11px] text-muted-foreground">{sub}</p>}
    </div>
  )
}

function ReceiptEditor({ r, fills, onDone }: { r: Receipt; fills: Summary['fills']; onDone: () => void }) {
  const [f, setF] = useState({
    receipt_date: r.receipt_date ?? '', airport: r.airport ?? '', vendor: r.vendor ?? '',
    gallons: r.gallons?.toString() ?? '', price_per_gal: r.price_per_gal?.toString() ?? '', total: r.total?.toString() ?? '',
    flight_id: r.flight_id ?? '',
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF(p => ({ ...p, [k]: e.target.value }))
  async function save() {
    setSaving(true); setError('')
    try { await api.patch(`/fuel/receipts/${r.id}`, { ...f, flight_id: f.flight_id || null }); onDone() }
    catch (err) { setError(err instanceof Error ? err.message : 'Failed to save') }
    finally { setSaving(false) }
  }
  return (
    <div className="space-y-2 rounded-md border bg-background p-2.5 text-xs">
      <div className="grid grid-cols-3 gap-2">
        <label className="space-y-0.5">Date<Input type="date" value={f.receipt_date} onChange={set('receipt_date')} className="h-7 text-xs" /></label>
        <label className="space-y-0.5">Airport<Input value={f.airport} onChange={set('airport')} className="h-7 text-xs" /></label>
        <label className="space-y-0.5">FBO<Input value={f.vendor} onChange={set('vendor')} className="h-7 text-xs" /></label>
        <label className="space-y-0.5">Gallons<Input type="number" step="0.01" value={f.gallons} onChange={set('gallons')} className="h-7 text-xs" /></label>
        <label className="col-span-2 space-y-0.5">Total $ (incl. taxes & fees)<Input type="number" step="0.01" value={f.total} onChange={set('total')} className="h-7 text-xs" /></label>
      </div>
      <label className="block space-y-0.5">Flight
        <select value={f.flight_id} onChange={set('flight_id')} className="h-7 w-full rounded-md border border-input bg-background px-1.5 text-xs">
          <option value="">Not attached to a flight</option>
          {fills.map(x => <option key={x.id} value={x.id}>{fmtDay(x.flight_date)} · {x.route ?? '—'}{x.gallons != null ? ` · ${x.gallons} gal` : ''}</option>)}
        </select>
      </label>
      {error && <p className="text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button size="sm" className="h-7 flex-1 text-xs" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</Button>
        <Button size="sm" variant="outline" className="h-7 text-xs" onClick={onDone}>Cancel</Button>
      </div>
    </div>
  )
}

export function FuelView() {
  const colorOf = useMemberColors()
  const [range, setRange] = useUrlState<Range>('frange', 'all', RANGES)
  const [summary, setSummary] = useState<Summary | null>(null)
  const [receipts, setReceipts] = useState<Receipt[]>([])
  const [editId, setEditId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  async function load() {
    const [s, r] = await Promise.all([api.get<Summary>(`/fuel/summary${rangeQuery(range)}`), api.get<Receipt[]>('/fuel/receipts')])
    setSummary(s); setReceipts(r)
  }
  useEffect(() => { load().catch(() => setMsg('Failed to load')) }, [range])

  async function upload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setBusy(true); setMsg('')
    try {
      const fd = new FormData(); fd.append('file', file)
      const r = await api.upload<Receipt>('/fuel/receipts', fd)
      setMsg(r.status === 'matched' ? 'Read and matched to a flight' : r.status === 'error' ? `Couldn’t read it: ${r.detail}` : 'Read — not matched to a flight yet; pick one below')
      await load()
    } catch (err) { setMsg(err instanceof Error ? err.message : 'Upload failed') }
    finally { setBusy(false) }
  }

  async function remove(r: Receipt) {
    if (!confirm('Delete this receipt? The flight’s fuel cost from it is cleared too.')) return
    await api.delete(`/fuel/receipts/${r.id}`); await load()
  }

  if (!summary) return <p className="p-4 text-sm text-muted-foreground">{msg || 'Loading…'}</p>
  const s = summary
  const e = s.economics

  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          {RANGES.map(r => (
            <button key={r} type="button" onClick={() => setRange(r)}
              className={cn('rounded-full border px-3 py-1 text-xs transition-colors',
                range === r ? 'border-primary bg-primary/10 font-medium text-primary' : 'border-border text-muted-foreground hover:text-foreground')}>
              {RANGE_LABELS[r]}
            </button>
          ))}
        </div>
        <Button size="sm" variant="outline" className="h-7 gap-1 text-xs" disabled={busy} onClick={() => fileRef.current?.click()}>
          <Upload className="h-3.5 w-3.5" /> {busy ? 'Reading…' : 'Add receipt'}
        </Button>
        <input ref={fileRef} type="file" accept="application/pdf,image/*" className="hidden" onChange={upload} />
      </div>
      {msg && <p className="text-xs text-muted-foreground">{msg}</p>}

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat value={opt(s.avg_price, money)} label="Avg $/gal"
          sub={s.avg_price != null ? 'incl. taxes & fees' : e.price != null ? `none this period · ${money(e.price)} all-time` : 'No prices yet'} />
        <Stat value={opt(e.per_hobbs, money)} label="Fuel $ / Hobbs hr" sub={opt(e.gph_hobbs, n => `${n.toFixed(1)} gal/hr`)} />
        <Stat value={opt(e.per_flight_hr, money)} label="Fuel $ / flight hr" sub={opt(e.gph_flight, n => `${n.toFixed(1)} gal/hr`)} />
        <Stat value={opt(e.nm_per_gal, n => n.toFixed(1))} label="nm / gal" sub="airborne GPS track" />
      </div>
      <p className="text-xs text-muted-foreground">
        {e.flights > 0 ? <>
          {e.gallons.toFixed(1)} gal burned on {e.flights} flight{e.flights === 1 ? '' : 's'} with Garmin logs —
          {' '}{e.hobbs.toFixed(1)} Hobbs hrs, {e.flight_hrs.toFixed(1)} flight hrs, {Math.round(e.nm).toLocaleString()} nm flown
          {e.cost != null && e.price != null && <> · ≈ {money(e.cost)} at {money(e.price)}/gal</>}.
          {' '}Hobbs includes taxi and run-up; distance is the GPS track while airborne.
        </> : 'No flights with Garmin data logs in this period.'}
        {' '}{s.gallons_added.toFixed(1)} gal added
        {s.priced_cost > 0 && <>; {money(s.priced_cost)} spent on {s.priced_gallons.toFixed(1)} priced gal</>}.
        Forward fuel receipts to the shared email, or attach one on a flight; costs can also be typed in on the flight.
      </p>

      {s.by_airport.length > 0 && (
        <div className="space-y-1.5">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">By airport</h2>
          <table className="w-full text-xs tabular-nums">
            <thead><tr className="align-bottom text-[11px] leading-tight text-muted-foreground">
              <th className="pb-1 text-left font-normal">Airport</th><th className="pb-1 pl-2 text-right font-normal">Fills</th>
              <th className="pb-1 pl-2 text-right font-normal">Gal</th><th className="pb-1 pl-2 text-right font-normal">Avg<br />$/gal</th>
              <th className="pb-1 pl-2 text-right font-normal">Last</th>
            </tr></thead>
            <tbody>{s.by_airport.map(a => (
              <tr key={a.airport} className="border-t">
                <td className="py-1">{a.airport}{a.vendor && <span className="text-muted-foreground"> · {a.vendor}</span>}</td>
                <td className="pl-2 text-right">{a.fills}</td>
                <td className="pl-2 text-right">{a.gallons?.toFixed(1) ?? '—'}</td>
                <td className="pl-2 text-right">{a.avg_price != null ? money(a.avg_price) : '—'}</td>
                <td className="whitespace-nowrap pl-2 text-right">{a.last_date ? fmtShort(a.last_date) : '—'}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}

      {s.by_pilot.length > 0 && (
        <div className="space-y-1.5">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">By pilot</h2>
          <table className="w-full text-xs tabular-nums">
            <thead><tr className="align-bottom text-[11px] leading-tight text-muted-foreground">
              <th className="pb-1 text-left font-normal">Pilot</th><th className="pb-1 pl-2 text-right font-normal">Flights</th>
              <th className="pb-1 pl-2 text-right font-normal">Hobbs</th><th className="pb-1 pl-2 text-right font-normal">Gal<br />used</th>
              <th className="pb-1 pl-2 text-right font-normal">Total<br />paid</th><th className="pb-1 pl-2 text-right font-normal">Avg<br />$/gal</th>
            </tr></thead>
            <tbody>{s.by_pilot.map(p => (
              <tr key={p.pilot ?? '?'} className="border-t">
                <td className="py-1"><PilotTag name={p.pilot} color={colorOf(p.pilot_id)} /></td>
                <td className="pl-2 text-right">{p.flights}</td>
                <td className="pl-2 text-right">{p.hobbs.toFixed(1)}</td>
                <td className="pl-2 text-right">{opt(p.gal_burned, n => n.toFixed(1))}</td>
                <td className="pl-2 text-right">{p.paid > 0 ? money(p.paid) : '—'}</td>
                <td className="pl-2 text-right">{opt(p.avg_price, money)}</td>
              </tr>
            ))}</tbody>
          </table>
          <p className="text-[11px] text-muted-foreground">
            Gallons used are burned in flight (Garmin logs). Total paid and average $/gal are from receipts and costs on each pilot’s flights, taxes and fees included.
          </p>
        </div>
      )}

      {s.by_flight.length > 0 && (
        <div className="space-y-1.5">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">By flight</h2>
          <div className={SCROLL}>
          <table className="w-full table-fixed text-xs tabular-nums">
            <thead className="sticky top-0 z-10 bg-background"><tr className="align-bottom text-[11px] leading-tight text-muted-foreground">
              <th className="pb-1 text-left font-normal">Flight</th>
              <th className="w-11 pb-1 pl-1 text-right font-normal">Gal</th>
              <th className="w-12 pb-1 pl-1 text-right font-normal">nm/<br />gal</th>
              <th className="w-14 pb-1 pl-1 text-right font-normal">$/Hobbs<br />hr</th>
              <th className="w-14 pb-1 pl-1 text-right font-normal">$/flight<br />hr</th>
            </tr></thead>
            <tbody>{s.by_flight.map(f => (
              <tr key={f.id} className="border-t align-middle">
                <td className="py-1.5 pr-2">
                  <Link to={`/flights/${f.id}/edit`} className="block truncate hover:underline" title={`${fmtDay(f.flight_date)} · ${f.route ?? ''}`}>{fmtShort(f.flight_date)} · {f.route ?? '—'}</Link>
                  <span className="block truncate text-[10px] text-muted-foreground">
                    {f.pilot && <><PilotTag name={f.pilot} color={colorOf(f.pilot_id)} small />{' '}</>}{opt(f.hobbs, n => `${n.toFixed(1)} Hobbs`)} · {opt(f.flight_hrs, n => `${n.toFixed(1)} flt`)} · {opt(f.nm, n => `${Math.round(n)} nm`)}
                    {f.cost != null && ` · ≈ ${money(f.cost)}`}
                  </span>
                </td>
                <td className="pl-1 text-right">{f.gal.toFixed(1)}</td>
                <td className="pl-1 text-right">{f.nm != null && f.gal > 0 ? (f.nm / f.gal).toFixed(1) : '—'}</td>
                <td className="pl-1 text-right">{opt(f.per_hobbs, n => '$' + Math.round(n))}</td>
                <td className="pl-1 text-right">{opt(f.per_flight_hr, n => '$' + Math.round(n))}</td>
              </tr>
            ))}</tbody>
          </table>
          </div>
        </div>
      )}

      <div className="space-y-1.5">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Fuel stops</h2>
        {s.fills.length === 0 ? <p className="text-xs text-muted-foreground">No fuel added on flights in this period.</p> : (
          <ul className={cn('space-y-1', SCROLL)}>{s.fills.map(x => (
            <li key={x.id} className="flex items-center gap-2 rounded-md border bg-card px-2.5 py-1.5 text-xs">
              <Link to={`/flights/${x.id}/edit`} className="min-w-0 flex-1 truncate hover:underline">
                {fmtDay(x.flight_date)} · {x.route ?? '—'}
              </Link>
              <PilotTag name={x.pilot} color={colorOf(x.pilot_id)} small />
              <span className="tabular-nums text-muted-foreground">{x.gallons != null ? `${x.gallons} gal` : ''}</span>
              <span className={cn('w-24 text-right tabular-nums', x.cost == null && 'text-muted-foreground')}>
                {x.cost != null ? <>{money(x.cost)}{x.price != null && <span className="block text-[10px] text-muted-foreground">{money(x.price)}/gal</span>}</> : 'no cost'}
              </span>
              {x.receipt_id && (
                <a href={`/api/fuel/receipts/${x.receipt_id}/file`} target="_blank" rel="noreferrer" title="Receipt" className="text-muted-foreground hover:text-foreground">
                  <FileText className="h-3.5 w-3.5" />
                </a>
              )}
            </li>
          ))}</ul>
        )}
      </div>

      {receipts.length > 0 && (
        <div className="space-y-1.5">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Receipts{s.needs_attention > 0 && <span className="ml-1 normal-case text-amber-600 dark:text-amber-400">· {s.needs_attention} not matched</span>}
          </h2>
          <ul className={cn('space-y-1', SCROLL)}>{receipts.map(r => editId === r.id ? (
            <li key={r.id}><ReceiptEditor r={r} fills={s.fills} onDone={() => { setEditId(null); load() }} /></li>
          ) : (
            <li key={r.id} className={cn('flex items-center gap-2 rounded-md border bg-card px-2.5 py-1.5 text-xs', r.status !== 'matched' && 'border-amber-400/60')}>
              <span className="min-w-0 flex-1">
                <span className="block truncate">
                  {r.receipt_date ? fmtDay(r.receipt_date) : 'No date'} · {r.airport ?? '?'}{r.vendor && ` · ${r.vendor}`}
                </span>
                <span className="block truncate text-muted-foreground">
                  {r.status === 'matched' ? `Flight ${r.flight_date ? fmtDay(r.flight_date) : ''} · ${r.route ?? ''}`
                    : r.status === 'error' ? `Couldn’t read: ${r.detail ?? ''}` : 'Not matched to a flight'}
                  {r.source === 'email' && ' · emailed'}
                </span>
              </span>
              <PilotTag name={r.pilot} color={colorOf(r.pilot_id)} small />
              <span className="text-right tabular-nums">
                {r.total != null ? money(r.total) : '—'}
                {r.gallons != null && <span className="block text-[10px] text-muted-foreground">{r.gallons} gal</span>}
              </span>
              {r.has_file && (
                <a href={`/api/fuel/receipts/${r.id}/file`} target="_blank" rel="noreferrer" title="View receipt" className="text-muted-foreground hover:text-foreground">
                  <FileText className="h-3.5 w-3.5" />
                </a>
              )}
              <button type="button" title="Edit" className="text-muted-foreground hover:text-foreground" onClick={() => setEditId(r.id)}><Pencil className="h-3.5 w-3.5" /></button>
              <button type="button" title="Delete" className="text-muted-foreground hover:text-destructive" onClick={() => remove(r)}><Trash2 className="h-3.5 w-3.5" /></button>
            </li>
          ))}</ul>
        </div>
      )}
    </div>
  )
}
