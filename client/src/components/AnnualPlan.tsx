import { useEffect, useState } from 'react'
import { Check, ClipboardCopy, Plus, Trash2 } from 'lucide-react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

// Maintenance → Annual: plan the annual inspection. The plan starts with everything worth doing
// at the annual (open squawks, To-Do items, tracked items and ADs due by then, hour items projected
// to come due), each with an estimate at the shop's rate. Copy the list for the shop, then link the
// final invoice(s) to compare estimate with actual.

type SourceType = 'inspection' | 'squawk' | 'todo' | 'tracking' | 'hours' | 'ad' | 'custom'
type Outcome = 'pending' | 'done' | 'deferred'
type Status = 'planning' | 'at_shop' | 'done'
interface PlanItem {
  id: string; source_type: SourceType; source_id: string | null; title: string; detail: string | null
  included: boolean; est_hours: number | null; est_parts: number | null; outcome: Outcome; notes: string | null
}
interface Candidate { source_type: SourceType; source_id: string | null; title: string; detail: string | null; est_hours: number | null; est_parts: number | null }
interface Invoice { id: string; vendor: string; invoice_number: string; invoice_date: string | null; total: number; labor?: number | null; parts?: number | null; shipping?: number | null; tax?: number | null }
interface Plan {
  id: string; annual_due_date: string | null; shop_name: string | null; shop_rate: number; status: Status
  invoice_ids: string[]; notes: string | null; items: PlanItem[]; invoices: Invoice[]
}
interface AnnualResponse {
  plan: Plan | null; plans: { id: string; status: Status; annual_due_date: string | null }[]
  annual_due_date: string | null; default_shop: string | null
  projected_hours: number | null; current_hours: number | null; hours_per_month: number
  candidates: Candidate[]; invoices: Invoice[]
}

const SOURCE_LABEL: Record<SourceType, string> = {
  inspection: 'Inspection', squawk: 'Squawks', todo: 'To-Do', tracking: 'Tracked items due',
  hours: 'Hour items due', ad: 'ADs due', custom: 'Added',
}
const SOURCE_ORDER: SourceType[] = ['inspection', 'squawk', 'tracking', 'hours', 'ad', 'todo', 'custom']
const STATUS_LABEL: Record<Status, string> = { planning: 'Planning', at_shop: 'At shop', done: 'Done' }

const money = (n: number) => '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 })
const fmtDate = (d: string) => new Date(d + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
const numOrNull = (v: string) => v.trim() === '' ? null : Number(v)

function NumberCell({ value, onSave, prefix, suffix, step = '0.1' }: {
  value: number | null; onSave: (v: number | null) => void; prefix?: string; suffix?: string; step?: string
}) {
  const [v, setV] = useState(value == null ? '' : String(value))
  useEffect(() => { setV(value == null ? '' : String(value)) }, [value])
  return (
    <label className="flex items-center gap-1 text-xs text-muted-foreground">
      {prefix}
      <Input type="number" step={step} min="0" value={v} onChange={e => setV(e.target.value)}
        onBlur={() => { const n = numOrNull(v); if (n !== value) onSave(n) }}
        className="h-7 w-20 px-1.5 text-xs" />
      {suffix}
    </label>
  )
}

export function AnnualPlan() {
  const [data, setData] = useState<AnnualResponse | null>(null)
  const [planId, setPlanId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [rate, setRate] = useState('130')
  const [newItem, setNewItem] = useState('')
  const [copied, setCopied] = useState(false)
  const [showInvoices, setShowInvoices] = useState(false)

  async function load(id = planId) {
    try { setData(await api.get<AnnualResponse>(`/annual${id ? `?plan_id=${id}` : ''}`)); setError('') }
    catch { setError('Failed to load the annual plan') }
  }
  useEffect(() => { load() }, [])

  const plan = data?.plan ?? null

  async function run(fn: () => Promise<unknown>) {
    setBusy(true); setError('')
    try { await fn(); await load() }
    catch (err) { setError(err instanceof Error ? err.message : 'Failed to save') }
    finally { setBusy(false) }
  }
  const patchPlan = (body: Record<string, unknown>) => run(() => api.patch(`/annual/${plan!.id}`, body))
  const patchItem = (id: string, body: Record<string, unknown>) => run(() => api.patch(`/annual/items/${id}`, body))

  if (!data) return <div className="p-4 text-sm text-muted-foreground">{error || 'Loading…'}</div>

  const projection = data.projected_hours != null && data.current_hours != null
    ? `${data.current_hours} hrs now · about ${data.projected_hours} hrs by the annual at ${data.hours_per_month} hrs/month` : null

  if (!plan) {
    return (
      <div className="space-y-3 p-4">
        <div className="rounded-lg border bg-muted/20 p-3 space-y-2">
          <p className="text-sm font-medium">Next annual{data.annual_due_date ? ` due ${fmtDate(data.annual_due_date)}` : ''}</p>
          {projection && <p className="text-xs text-muted-foreground">{projection}</p>}
          <p className="text-xs text-muted-foreground">
            Start a plan to gather what the shop should look at: {data.candidates.length} item{data.candidates.length === 1 ? '' : 's'} so far
            (open squawks, To-Do items, and anything due by then). You can add, drop and estimate each one.
          </p>
          <div className="flex items-end gap-2">
            <label className="space-y-1 text-xs text-muted-foreground">
              Shop rate ($/hr)
              <Input type="number" min="0" value={rate} onChange={e => setRate(e.target.value)} className="h-8 w-24" />
            </label>
            <Button size="sm" disabled={busy} onClick={() => run(() => api.post('/annual', { shop_rate: Number(rate) || 130 }))}>
              <Plus className="h-4 w-4" /> Start annual plan
            </Button>
          </div>
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
        {data.plans.length > 0 && <PastPlans plans={data.plans} onOpen={id => { setPlanId(id); load(id) }} />}
      </div>
    )
  }

  const included = plan.items.filter(i => i.included)
  const laborHrs = included.reduce((s, i) => s + (i.est_hours ?? 0), 0)
  const parts = included.reduce((s, i) => s + (i.est_parts ?? 0), 0)
  const estimate = laborHrs * plan.shop_rate + parts
  const unestimated = included.filter(i => i.est_hours == null && i.est_parts == null).length
  const actual = plan.invoices.reduce((a, i) => ({
    labor: a.labor + (i.labor ?? 0), parts: a.parts + (i.parts ?? 0) + (i.shipping ?? 0) + (i.tax ?? 0), total: a.total + i.total,
  }), { labor: 0, parts: 0, total: 0 })
  const groups = SOURCE_ORDER.map(t => ({ t, items: plan.items.filter(i => i.source_type === t) })).filter(g => g.items.length)
  const readOnly = plan.status === 'done'

  function copyList() {
    const lines = [`Annual inspection work list${plan!.annual_due_date ? ` — due ${fmtDate(plan!.annual_due_date)}` : ''}`, '']
    for (const g of groups) {
      const inc = g.items.filter(i => i.included)
      if (!inc.length) continue
      lines.push(SOURCE_LABEL[g.t] + ':')
      for (const i of inc) lines.push(`- ${i.title}${i.notes ? ` (${i.notes})` : ''}`)
      lines.push('')
    }
    navigator.clipboard.writeText(lines.join('\n').trim()).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000) })
  }

  return (
    <div className="space-y-3 p-4">
      {/* Plan header */}
      <div className="rounded-lg border bg-muted/20 p-3 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-medium">Annual{plan.annual_due_date ? ` due ${fmtDate(plan.annual_due_date)}` : ''}</p>
          <div className="flex rounded-md border text-xs">
            {(Object.keys(STATUS_LABEL) as Status[]).map(s => (
              <button key={s} type="button" disabled={busy} onClick={() => s !== plan.status && patchPlan({ status: s })}
                className={cn('px-2 py-1', s === plan.status ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground')}>
                {STATUS_LABEL[s]}
              </button>
            ))}
          </div>
        </div>
        {projection && <p className="text-xs text-muted-foreground">{projection}</p>}
        <div className="flex flex-wrap items-end gap-3">
          <label className="space-y-1 text-xs text-muted-foreground">
            Shop
            <Input defaultValue={plan.shop_name ?? ''} onBlur={e => e.target.value !== (plan.shop_name ?? '') && patchPlan({ shop_name: e.target.value })}
              className="h-7 w-48 text-xs" placeholder="Shop name" />
          </label>
          <NumberCell value={plan.shop_rate} step="1" prefix="Rate $" suffix="/hr" onSave={v => patchPlan({ shop_rate: v ?? 0 })} />
        </div>
        <div className="grid grid-cols-3 gap-2 pt-1 text-center">
          <div className="rounded-md border bg-background p-2">
            <p className="text-[11px] text-muted-foreground">Labor</p>
            <p className="text-sm font-semibold tabular-nums">{laborHrs.toFixed(1)} hrs</p>
            <p className="text-[11px] text-muted-foreground tabular-nums">{money(laborHrs * plan.shop_rate)}</p>
          </div>
          <div className="rounded-md border bg-background p-2">
            <p className="text-[11px] text-muted-foreground">Parts</p>
            <p className="text-sm font-semibold tabular-nums">{money(parts)}</p>
          </div>
          <div className="rounded-md border bg-background p-2">
            <p className="text-[11px] text-muted-foreground">Estimate</p>
            <p className="text-sm font-semibold tabular-nums">{money(estimate)}</p>
            {unestimated > 0 && <p className="text-[11px] text-amber-600 dark:text-amber-400">{unestimated} not estimated</p>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2 pt-1">
          <Button size="sm" variant="outline" className="h-7 gap-1 text-xs" onClick={copyList}>
            {copied ? <Check className="h-3.5 w-3.5" /> : <ClipboardCopy className="h-3.5 w-3.5" />} {copied ? 'Copied' : 'Copy list for the shop'}
          </Button>
          <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setShowInvoices(v => !v)}>
            Invoices{plan.invoices.length ? ` (${plan.invoices.length})` : ''}
          </Button>
          {readOnly && (
            <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => { setPlanId(null); load(null) }}>
              Next annual
            </Button>
          )}
          {!readOnly && (
            <Button size="sm" variant="ghost" className="h-7 text-xs text-destructive"
              onClick={() => confirm('Delete this annual plan?') && run(() => api.delete(`/annual/${plan.id}`))}>
              Delete plan
            </Button>
          )}
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}
      </div>

      {/* Estimate vs invoice */}
      {(showInvoices || plan.invoices.length > 0) && (
        <div className="rounded-lg border bg-muted/20 p-3 space-y-2">
          <p className="text-sm font-medium text-muted-foreground">Estimate vs. invoice</p>
          {plan.invoices.length > 0 ? (
            <table className="w-full text-xs tabular-nums">
              <thead><tr className="text-muted-foreground"><th className="text-left font-normal"></th><th className="text-right font-normal">Estimate</th><th className="text-right font-normal">Invoiced</th><th className="text-right font-normal">Difference</th></tr></thead>
              <tbody>
                {[
                  ['Labor', laborHrs * plan.shop_rate, actual.labor],
                  ['Parts, shipping & tax', parts, actual.parts],
                  ['Total', estimate, actual.total],
                ].map(([label, est, act]) => (
                  <tr key={label as string} className={label === 'Total' ? 'font-semibold' : ''}>
                    <td className="py-0.5">{label}</td>
                    <td className="text-right">{money(est as number)}</td>
                    <td className="text-right">{money(act as number)}</td>
                    <td className={cn('text-right', (act as number) > (est as number) ? 'text-destructive' : 'text-emerald-600')}>
                      {(act as number) >= (est as number) ? '+' : '–'}{money(Math.abs((act as number) - (est as number)))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <p className="text-xs text-muted-foreground">Link the annual's invoice(s) to compare.</p>}
          {showInvoices && (
            <ul className="max-h-48 space-y-1 overflow-y-auto">
              {data.invoices.map(inv => {
                const on = plan.invoice_ids.includes(inv.id)
                return (
                  <li key={inv.id}>
                    <label className="flex cursor-pointer items-center gap-2 text-xs">
                      <input type="checkbox" className="h-3.5 w-3.5" checked={on} disabled={busy}
                        onChange={() => patchPlan({ invoice_ids: on ? plan.invoice_ids.filter(x => x !== inv.id) : [...plan.invoice_ids, inv.id] })} />
                      <span className="flex-1 truncate">{inv.vendor} · {inv.invoice_number}{inv.invoice_date ? ` · ${fmtDate(inv.invoice_date)}` : ''}</span>
                      <span className="tabular-nums text-muted-foreground">{money(inv.total)}</span>
                    </label>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}

      {/* Work list */}
      {groups.map(g => (
        <div key={g.t} className="space-y-1.5">
          <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{SOURCE_LABEL[g.t]}</p>
          {g.items.map(i => (
            <div key={i.id} className={cn('rounded-md border bg-background p-2.5 space-y-1.5', !i.included && 'opacity-50')}>
              <div className="flex items-start gap-2">
                <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0" checked={i.included} disabled={busy || readOnly}
                  title="Include in the plan" onChange={() => patchItem(i.id, { included: !i.included })} />
                <div className="min-w-0 flex-1">
                  <p className="text-sm">{i.title}</p>
                  {i.detail && <p className="text-[11px] text-muted-foreground">{i.detail}</p>}
                </div>
                {!readOnly && (
                  <button type="button" className="shrink-0 rounded p-1 text-muted-foreground hover:text-destructive" title="Remove"
                    onClick={() => run(() => api.delete(`/annual/items/${i.id}`))}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              {i.included && (
                <div className="flex flex-wrap items-center gap-3 pl-6">
                  <NumberCell value={i.est_hours} suffix="hrs" onSave={v => patchItem(i.id, { est_hours: v })} />
                  <NumberCell value={i.est_parts} step="1" prefix="Parts $" onSave={v => patchItem(i.id, { est_parts: v })} />
                  {plan.status !== 'planning' && (
                    <div className="flex rounded-md border text-[11px]">
                      {(['pending', 'done', 'deferred'] as Outcome[]).map(o => (
                        <button key={o} type="button" disabled={busy} onClick={() => o !== i.outcome && patchItem(i.id, { outcome: o })}
                          className={cn('px-1.5 py-0.5 capitalize', o === i.outcome ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground')}>
                          {o}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      ))}

      {!readOnly && (
        <form className="flex gap-2" onSubmit={e => {
          e.preventDefault()
          if (newItem.trim()) run(() => api.post(`/annual/${plan.id}/items`, { title: newItem.trim() })).then(() => setNewItem(''))
        }}>
          <Input value={newItem} onChange={e => setNewItem(e.target.value)} placeholder="Add an item for the shop" className="h-8 text-sm" />
          <Button size="sm" variant="outline" disabled={busy || !newItem.trim()}><Plus className="h-4 w-4" /> Add</Button>
        </form>
      )}

      {!readOnly && data.candidates.length > 0 && (
        <div className="rounded-lg border border-dashed p-3 space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">Not on the plan yet</p>
          {data.candidates.map(c => (
            <div key={`${c.source_type}:${c.source_id}`} className="flex items-center gap-2 text-xs">
              <span className="min-w-0 flex-1"><span className="text-muted-foreground">{SOURCE_LABEL[c.source_type]} · </span>{c.title}</span>
              <button type="button" disabled={busy} className="shrink-0 rounded p-1 text-primary hover:bg-accent" title="Add to plan"
                onClick={() => run(() => api.post(`/annual/${plan.id}/items`, c))}>
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      {data.plans.length > 1 && <PastPlans plans={data.plans.filter(p => p.id !== plan.id)} onOpen={id => { setPlanId(id); load(id) }} />}
    </div>
  )
}

function PastPlans({ plans, onOpen }: { plans: AnnualResponse['plans']; onOpen: (id: string) => void }) {
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium text-muted-foreground">Other plans</p>
      {plans.map(p => (
        <button key={p.id} type="button" onClick={() => onOpen(p.id)} className="block text-xs text-primary hover:underline">
          Annual{p.annual_due_date ? ` due ${fmtDate(p.annual_due_date)}` : ''} · {STATUS_LABEL[p.status]}
        </button>
      ))}
    </div>
  )
}
