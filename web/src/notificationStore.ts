import type { Report } from './api'

export const NOTIFICATION_KEY = 'geoalertabot-notifications-v1'
export const MAX_NOTIFICATIONS = 100
export const NOTIFICATION_TTL = 72 * 60 * 60 * 1000
export type Notice = { id: number; label: Report['label']; barrio: string; created_at: string; read: boolean }
export type NotificationState = { cursor: number | null; items: Notice[]; popups: boolean; sound: boolean }
export const emptyNotifications = (): NotificationState => ({ cursor: null, items: [], popups: true, sound: true })

export function parseNotifications(raw: string | null, now = Date.now()): NotificationState {
  try {
    const value = JSON.parse(raw ?? 'null')
    if (!value || !Array.isArray(value.items)) return emptyNotifications()
    const items = value.items.filter((item: Notice) => item && Number.isSafeInteger(item.id) && item.id > 0
      && ['derrumbe', 'inundacion', 'incendio'].includes(item.label) && typeof item.barrio === 'string'
      && item.barrio.length <= 150 && typeof item.created_at === 'string'
      && Date.parse(item.created_at) >= now - NOTIFICATION_TTL && Date.parse(item.created_at) <= now + 60000)
      .map((item: Notice) => ({ id: item.id, label: item.label, barrio: item.barrio, created_at: item.created_at, read: item.read === true }))
    return { cursor: Number.isSafeInteger(value.cursor) && value.cursor >= 0 ? value.cursor : null,
      items: [...new Map<number, Notice>(items.map((item: Notice) => [item.id, item])).values()]
        .sort((a, b) => b.id - a.id).slice(0, MAX_NOTIFICATIONS), popups: value.popups !== false, sound: value.sound !== false }
  } catch { return emptyNotifications() }
}

/** Initial visits establish a baseline; subsequent snapshots create notices only once. */
export function advanceNotifications(state: NotificationState, reports: Report[], now = Date.now()) {
  const fresh = reports.filter(report => report.label !== 'ninguno'
    && ['confirmado', 'no_prevista', 'reportado'].includes(report.result)
    && Date.parse(report.created_at) >= now - NOTIFICATION_TTL)
  const known = new Set(state.items.map(item => item.id))
  const arrivals = state.cursor === null ? [] : fresh.filter(report => report.id > state.cursor! && !known.has(report.id))
  const added = arrivals.map(report => ({ id: report.id, label: report.label, barrio: report.barrio,
    created_at: report.created_at, read: false }))
  return { arrivals, state: { ...state,
    cursor: Math.max(state.cursor ?? 0, ...reports.map(report => report.id)),
    items: [...added, ...state.items].filter(item => Date.parse(item.created_at) >= now - NOTIFICATION_TTL)
      .sort((a, b) => b.id - a.id).slice(0, MAX_NOTIFICATIONS) } }
}
