import { api } from '@/lib/api'

// Web push on this device. On an iPhone it only works in the app opened from the Home Screen
// (iOS 16.4+), and permission has to be asked from a tap.

export const pushSupported = () =>
  'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

export const isHomeScreenApp = () =>
  window.matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true

export const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

export function registerServiceWorker() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {})
}

function keyBytes(b64: string) {
  const s = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(s, c => c.charCodeAt(0))
}

function deviceName() {
  const ua = navigator.userAgent
  return /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || isIOS() ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Browser'
}

export async function currentSubscription() {
  if (!pushSupported()) return null
  const reg = await navigator.serviceWorker.getRegistration()
  return (await reg?.pushManager.getSubscription()) ?? null
}

export async function enablePush() {
  const perm = await Notification.requestPermission()
  if (perm !== 'granted') throw new Error(perm === 'denied'
    ? 'Notifications are blocked for avManage. Turn them on in the iPhone Settings → Notifications → avManage.'
    : 'Notifications were not allowed.')
  registerServiceWorker()
  const reg = await navigator.serviceWorker.ready
  const { publicKey } = await api.get<{ publicKey: string }>('/heater/push/key')
  const sub = (await reg.pushManager.getSubscription())
    ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) })
  await api.post('/heater/push/subscribe', { subscription: sub.toJSON(), device: deviceName() })
  return sub
}

export async function disablePush() {
  const sub = await currentSubscription()
  if (!sub) return
  await api.post('/heater/push/unsubscribe', { endpoint: sub.endpoint })
  await sub.unsubscribe()
}

// Home-screen apps on iOS are usually resumed from memory rather than reloaded, so a new
// version wouldn't show until the app is swiped closed. When the app comes back to the front,
// compare the live page's main script with the one running and reload if it changed.
export function reloadOnNewVersion() {
  const current = () => document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.getAttribute('src')
  let checking = false
  const check = async () => {
    if (document.visibilityState !== 'visible' || checking) return
    const mine = current()
    if (!mine) return
    checking = true
    try {
      const html = await (await fetch('/', { cache: 'no-store' })).text()
      const live = html.match(/<script[^>]+type="module"[^>]+src="([^"]*\/assets\/[^"]+)"/)?.[1]
      if (live && live !== mine) window.location.reload()
    } catch { /* offline */ } finally { checking = false }
  }
  document.addEventListener('visibilitychange', check)
  window.addEventListener('focus', check)
}
