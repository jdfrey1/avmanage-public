import { useEffect, useState } from 'react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { SwitcheOnStatus } from '@/components/HangarHeater'

// Settings → Integrations → SwitcheOn: the sign-in for the hangar's SwitcheOn switch (engine and
// cabin heaters). Checked against SwitcheOn before it's saved; the password is stored encrypted on
// the server and never shown again.
export function SwitcheOnSettings() {
  const [status, setStatus] = useState<SwitcheOnStatus | null>(null)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')

  const load = () => api.get<SwitcheOnStatus>('/switcheon/status').then(setStatus).catch(() => {})
  useEffect(() => { load() }, [])

  async function save(remove = false) {
    setBusy(true); setMsg('')
    try {
      await api.post('/switcheon/credentials', remove ? { email: '' } : { email: email.trim(), password })
      setPassword(''); setEmail('')
      setMsg(remove ? 'Removed' : 'Signed in — the hangar heaters now show on the Dashboard')
      await load()
    } catch (err) { setMsg(err instanceof Error ? err.message : 'Failed to save') }
    finally { setBusy(false) }
  }

  const box = status?.boxes[0]
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        Sign in with the SwitcheOn account that has the hangar box, to switch the heaters from the Dashboard and see the hangar
        temperature. The password is stored encrypted on the server and isn't shown again.
      </p>
      {status?.configured && (
        <p className="text-xs">
          Signed in as <span className="font-medium">{status.email}</span>
          {' · '}{status.live === 'connected' ? <span className="text-emerald-600 dark:text-emerald-400">live</span> : status.live}
          {box && <> · {box.location ?? 'box'} {box.online ? 'online' : <span className="text-destructive">offline</span>}
            {' · '}outputs: {box.channels.map(c => `${c.channel} ${c.name ?? '(unnamed)'}`).join(', ')}</>}
          {status.error && <span className="block text-destructive">{status.error}</span>}
        </p>
      )}
      <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <div className="space-y-1.5">
          <Label>SwitcheOn email</Label>
          <Input type="email" autoComplete="off" value={email} onChange={e => setEmail(e.target.value)} placeholder={status?.email ?? 'you@example.com'} />
        </div>
        <div className="space-y-1.5">
          <Label>Password</Label>
          <Input type="password" autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)} />
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" disabled={busy || !email.trim() || !password} onClick={() => save()}>
            {busy ? 'Checking…' : status?.configured ? 'Update' : 'Sign in'}
          </Button>
          {status?.configured && <Button size="sm" variant="ghost" disabled={busy} onClick={() => save(true)}>Remove</Button>}
        </div>
      </div>
      {msg && <p className="text-xs text-muted-foreground">{msg}</p>}
    </div>
  )
}
