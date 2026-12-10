import { test } from 'node:test'
import assert from 'node:assert/strict'
import { advanceNotifications, emptyNotifications, parseNotifications, NOTIFICATION_TTL, MAX_NOTIFICATIONS } from '../src/notificationStore.ts'
import type { Report } from '../src/api.ts'
const now = Date.parse('2026-12-10T20:00:00Z')
const report = (id: number, extra: Partial<Report> = {}): Report => ({ id, label: 'inundacion', barrio: 'Santa Cruz',
  barrio_id: 'santa-cruz', cell_id: 'c-1', created_at: new Date(now).toISOString(), result: 'no_prevista',
  source: 'web', photo_url: `/api/reports/${id}/photo`, confidence: 0.8, severity: null, predicted_level: 'bajo', ...extra })
test('first visit sets a baseline without announcing old reports', () => {
  const first = advanceNotifications(emptyNotifications(), [report(1), report(2)], now)
  assert.equal(first.state.cursor, 2); assert.equal(first.arrivals.length, 0); assert.deepEqual(first.state.items, [])
})
test('new arrivals are saved once and remain unread after popup dismissal or reload', () => {
  const first = advanceNotifications(emptyNotifications(), [report(1)], now).state
  const next = advanceNotifications(first, [report(1), report(2)], now)
  assert.equal(next.arrivals.length, 1); assert.equal(next.state.items[0].read, false)
  const restored = parseNotifications(JSON.stringify(next.state), now)
  assert.equal(advanceNotifications(restored, [report(1), report(2)], now).arrivals.length, 0)
  assert.equal(restored.items.length, 1)
})
test('missed reports are recovered after reopening without resurrecting read notices', () => {
  const state = advanceNotifications({ cursor: 1, items: [], popups: false }, [report(2)], now).state
  state.items[0].read = true
  const restored = parseNotifications(JSON.stringify(state), now)
  const next = advanceNotifications(restored, [report(2), report(3)], now)
  assert.equal(next.state.items.find(item => item.id === 2)?.read, true)
  assert.equal(next.state.popups, false); assert.equal(next.arrivals[0].id, 3)
})
test('expired and doubtful reports are not announced and saved history is bounded', () => {
  const list = [report(2, { created_at: new Date(now - NOTIFICATION_TTL - 1).toISOString() }),
    report(3, { result: 'dudosa' }), report(4, { label: 'ninguno', result: 'sin_evento' })]
  assert.equal(advanceNotifications({ cursor: 1, items: [], popups: true }, list, now).arrivals.length, 0)
  const next = advanceNotifications({ cursor: 0, items: [], popups: true }, Array.from({length: 150}, (_, i) => report(i + 1)), now)
  assert.equal(next.state.items.length, MAX_NOTIFICATIONS)
})
test('malformed local storage is ignored and duplicates are removed', () => {
  assert.deepEqual(parseNotifications('{broken', now), emptyNotifications())
  const item = { id: 1, label: 'incendio', barrio: 'Brighton', created_at: new Date(now).toISOString(), read: false }
  const state = parseNotifications(JSON.stringify({ cursor: 1, items: [null, item, item, {...item, id: -1}] }), now)
  assert.equal(state.items.length, 1)
})
