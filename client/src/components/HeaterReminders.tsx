import { useEffect, useState } from 'react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { currentSubscription, disablePush, enablePush, isHomeScreenApp, isIOS, pushSupported } from '@/lib/push'

// Settings → heater reminders: push notifications for this device, and the rules for the
// night-before "heat the engine?" question (owner/admin can change them).

export interface HeaterSettings { enabled: boolean; ask_time: string; lead_hours: number; below_temp: number | null; shutoff_hours: number; manual_shutoff: boolean; max_on_hours: number }

function ThisDevice() {
  const [on, setOn] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  useEffect(() => { currentSubscription().then(s => setOn(!!s && Notification.permission === 'granted')).catch(() => setOn(false)) }, [])

  async function run(fn: () => Promise<unknown>, ok: string) {
    setBusy(true); setMsg('')
    try { await fn(); setMsg(ok) } catch (err) { setMsg(err instanceof Error ? err.message : 'Something went wrong') }
    finally { setBusy(false) }
  }

  if (!pushSupported() || (isIOS() && !isHomeScreenApp())) {
    return (
      <p className="text-xs text-muted-foreground">
        {isIOS()
          ? 'To get notifications on this iPhone, open avManage from its Home Screen icon (Share → Add to Home Screen in Safari), then come back here.'
          : 'This browser can’t receive notifications.'}
      </p>
    )
  }
  return (
    <div className="space-y-2">
      <p className="text-xs">
        Notifications on this device: <span className="font-medium">{on == null ? '…' : on ? 'on' : 'off'}</span>
      </p>
      <div className="flex flex-wrap gap-2">
        {!on ? (
          <Button size="sm" variant="outline" disabled={busy}
            onClick={() => run(async () => { await enablePush(); setOn(true) }, 'Notifications are on for this device')}>
            Enable notifications
          </Button>
        ) : (
          <>
            <Button size="sm" variant="outline" disabled={busy}
              onClick={() => run(async () => {
                const r = await api.post<{ sent: number }>('/heater/push/test', {})
                if (!r.sent) throw new Error('No device received it — try turning notifications off and on again')
              }, 'Test sent — it should appear in a few seconds')}>
              Send a test
            </Button>
            <Button size="sm" variant="ghost" disabled={busy}
              onClick={() => run(async () => { await disablePush(); setOn(false) }, 'Notifications are off for this device')}>
              Turn off
            </Button>
          </>
        )}
      </div>
      {msg && <p className="text-xs text-muted-foreground">{msg}</p>}
    </div>
  )
}

function Rules({ canEdit }: { canEdit: boolean }) {
  const [s, setS] = useState<HeaterSettings | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  useEffect(() => { api.get<HeaterSettings>('/heater/settings').then(setS).catch(() => {}) }, [])
  if (!s) return null
  const set = (k: keyof HeaterSettings, v: unknown) => setS({ ...s, [k]: v })

  async function save() {
    setBusy(true); setMsg('')
    try { setS(await api.patch<HeaterSettings>('/heater/settings', s)); setMsg('Saved') }
    catch (err) { setMsg(err instanceof Error ? err.message : 'Failed to save') }
    finally { setBusy(false) }
  }

  return (
    <div className="space-y-3">
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={s.enabled} disabled={!canEdit} onChange={e => set('enabled', e.target.checked)} />
        Ask about heating the engine before each reservation
      </label>
      {/* One setting per row: label left, a compact value + unit right (no wrapping on phones). */}
      <div className="divide-y rounded-lg border">
        <Row label="Ask night before at">
          <Input type="time" value={s.ask_time} disabled={!canEdit} onChange={e => set('ask_time', e.target.value)} className="w-32 text-right" />
        </Row>
        <Row label="Heat on before flight" unit="hours">
          <Input type="number" inputMode="decimal" min={0.5} max={12} step={0.5} value={s.lead_hours} disabled={!canEdit}
            onChange={e => set('lead_hours', e.target.value)} className="w-20 text-right" />
        </Row>
        <Row label="Shut off after flight time" unit="hours">
          <Input type="number" inputMode="decimal" min={0} max={12} step={0.5} value={s.shutoff_hours} disabled={!canEdit}
            onChange={e => set('shutoff_hours', e.target.value)} className="w-20 text-right" />
        </Row>
        <Row label="Only if hangar below" unit="°F">
          <Input type="number" inputMode="numeric" value={s.below_temp ?? ''} placeholder="any" disabled={!canEdit}
            onChange={e => set('below_temp', e.target.value === '' ? null : e.target.value)} className="w-20 text-right" />
        </Row>
      </div>
      <label className="flex items-center gap-2 pt-1 text-sm">
        <input type="checkbox" checked={s.manual_shutoff} disabled={!canEdit} onChange={e => set('manual_shutoff', e.target.checked)} />
        Safety shutoff for heat turned on by hand
      </label>
      {s.manual_shutoff && (
        <div className="divide-y rounded-lg border">
          <Row label="No reservation: off after" unit="hours">
            <Input type="number" inputMode="decimal" min={1} max={48} step={0.5} value={s.max_on_hours} disabled={!canEdit}
              onChange={e => set('max_on_hours', e.target.value)} className="w-20 text-right" />
          </Row>
        </div>
      )}
      <p className="text-[11px] text-muted-foreground">
        A heater turned on from the SwitcheOn app, Home Assistant or the Dashboard turns off the same number of hours after that day’s
        reservation, or after the time above if there isn’t one. Members get a notification when it’s turned on and 30 minutes before it
        goes off, and can keep it on.
      </p>
      <p className="text-[11px] text-muted-foreground">
        Whoever has the reservation is asked (if they’ve turned notifications on). Nothing turns on unless they say yes for that flight.
        The suggested time can be changed for each flight. The heater turns off by itself the set number of hours after the flight’s start time, in case it’s still on. If the reservation is moved or removed, the plan is cancelled. Questions aren’t sent between 10 PM and 7 AM.
      </p>
      {canEdit && <Button size="sm" variant="outline" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</Button>}
      {msg && <p className="text-xs text-muted-foreground">{msg}</p>}
    </div>
  )
}

function Row({ label, unit, children }: { label: string; unit?: string; children: React.ReactNode }) {
  return (
    <label className="flex items-center justify-between gap-3 px-3 py-2">
      <span className="text-sm">{label}</span>
      <span className="flex shrink-0 items-center gap-2">
        {children}
        {unit != null && <span className="w-9 text-xs text-muted-foreground">{unit}</span>}
      </span>
    </label>
  )
}

export function HeaterReminders({ canEdit }: { canEdit: boolean }) {
  return (
    <div className="space-y-4">
      <ThisDevice />
      <div className="border-t pt-3"><Rules canEdit={canEdit} /></div>
    </div>
  )
}
