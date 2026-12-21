// ClawBox push notifications (TASK-3704) — a worker for web push and nothing else.
//
// Registered only by the "Notifications on this phone" switch in Settings →
// Remote Control, under its own narrow scope (/push-sw/), so it controls no
// page of the app: no fetch handler, no caches. public/sw.js stays the kill
// switch for the old caching worker.
//
// A push carries {title, kind, id} and nothing more (src/lib/web-push.ts). A
// tap opens that decision-inbox entry, run or team in the Coding Agent app.

const ROUTES = {
  decision: { shape: /^dec-[a-z0-9]{8}$/, url: (id) => `/app/coding?decision=${id}` },
  run: { shape: /^run-[a-z0-9]{8}$/, url: (id) => `/app/coding?run=${id}` },
  team: { shape: /^team-[a-z0-9]{8}$/, url: (id) => `/app/coding?team=${id}` },
}

/** Where a push's tap goes: its entry, run or team when it names one by its shape; the app otherwise. */
function target(data) {
  const route = data && typeof data.kind === 'string' && Object.prototype.hasOwnProperty.call(ROUTES, data.kind) ? ROUTES[data.kind] : null
  if (!route || typeof data.id !== 'string' || !route.shape.test(data.id)) return { tag: 'clawbox', url: '/app/coding' }
  return { tag: `${data.kind}:${data.id}`, url: route.url(data.id) }
}

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('push', (event) => {
  let data = null
  try {
    data = event.data ? event.data.json() : null
  } catch {
    data = null
  }
  const to = target(data)
  const title = data && typeof data.title === 'string' && data.title.length <= 120 ? data.title : 'ClawBox'
  event.waitUntil(
    self.registration.showNotification(title, { tag: to.tag, icon: '/icon-192.png', data: { url: to.url } })
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = event.notification.data && event.notification.data.url
  const path = typeof url === 'string' && url.startsWith('/app/coding') ? url : '/app/coding'
  const href = new URL(path, self.location.origin).href
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const open = windows.find((w) => w.url === href)
      if (open) return open.focus()
      return self.clients.openWindow(href)
    })()
  )
})
