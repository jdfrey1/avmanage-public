import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Plane, ShieldAlert, ShieldCheck, ShieldX } from 'lucide-react'
import { api } from '@/lib/api'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'

// Dashboard → Airworthiness: is the aircraft legal and ready? One line per requirement, pulled
// from Tracking, squawks, ADs, Databases and the insurance date. Tap a line to go fix it.

type State = 'ok' | 'caution' | 'grounded'
interface Row { key: string; label: string; state: State; detail: string; link: string }
interface Airworthiness { overall: State; current_hours: number | null; rows: Row[] }

const ICON = {
  ok: <ShieldCheck className="h-4 w-4 text-emerald-500" />,
  caution: <ShieldAlert className="h-4 w-4 text-amber-500" />,
  grounded: <ShieldX className="h-4 w-4 text-destructive" />,
}
const TEXT = { ok: 'text-muted-foreground', caution: 'text-amber-600 dark:text-amber-400 font-medium', grounded: 'text-destructive font-medium' }
const OVERALL = {
  ok: { label: 'Airworthy', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400' },
  caution: { label: 'Check items', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-400' },
  grounded: { label: 'Not airworthy', cls: 'bg-destructive/15 text-destructive' },
}

export function AirworthinessCard() {
  const navigate = useNavigate()
  const [data, setData] = useState<Airworthiness | null>(null)
  useEffect(() => { api.get<Airworthiness>('/maintenance/airworthiness').then(setData).catch(() => {}) }, [])

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-2">
        <CardTitle className="flex items-center gap-1.5">
          <Plane className="h-3.5 w-3.5" /> Airworthiness
        </CardTitle>
        {data && (
          <span className={cn('rounded px-1.5 py-0.5 text-[11px] font-medium', OVERALL[data.overall].cls)}>
            {OVERALL[data.overall].label}
          </span>
        )}
      </CardHeader>
      <CardContent className="space-y-2">
        {!data ? <p className="text-sm text-muted-foreground">Loading…</p> : data.rows.map(r => (
          <button key={r.key} type="button" onClick={() => navigate(r.link)}
            className="-mx-1 flex w-[calc(100%+0.5rem)] items-center justify-between gap-3 rounded px-1 text-left hover:bg-accent/40">
            <span className="flex shrink-0 items-center gap-2">
              {ICON[r.state]}
              <span className="text-sm">{r.label}</span>
            </span>
            {/* Each " · " part stays on one line, so a long detail wraps between parts. */}
            <span className={cn('text-right text-xs', TEXT[r.state])}>
              {r.detail.split(' · ').map((part, i) => (
                <span key={i}>{i > 0 && ' · '}<span className="whitespace-nowrap">{part}</span></span>
              ))}
            </span>
          </button>
        ))}
      </CardContent>
    </Card>
  )
}
