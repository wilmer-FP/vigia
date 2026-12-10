import { useCallback, useEffect, useRef, useState } from 'react'
import type { Report } from './api'
import { advanceNotifications, NOTIFICATION_KEY, parseNotifications, type NotificationState } from './notificationStore'

function load() {
  try { return parseNotifications(localStorage.getItem(NOTIFICATION_KEY)) } catch { return parseNotifications(null) }
}
function playAlert(context: AudioContext) {
  const start = context.currentTime
  for (const [offset, frequency] of [[0, 660], [0.2, 880]]) {
    const tone = context.createOscillator(), volume = context.createGain(), time = start + offset
    tone.frequency.value = frequency
    volume.gain.setValueAtTime(0, time)
    volume.gain.linearRampToValueAtTime(0.16, time + 0.025)
    volume.gain.linearRampToValueAtTime(0, time + 0.16)
    tone.connect(volume).connect(context.destination)
    tone.start(time); tone.stop(time + 0.17)
    tone.onended = () => { tone.disconnect(); volume.disconnect() }
  }
}

export function useReportNotifications() {
  const [state, setState] = useState(load)
  const current = useRef(state)
  const [popup, setPopup] = useState<{ report: Report; count: number } | null>(null)
  const [soundReady, setSoundReady] = useState(false)
  const [soundError, setSoundError] = useState('')
  const [storageError, setStorageError] = useState('')
  const audio = useRef<AudioContext | null>(null)

  const save = useCallback((next: NotificationState) => {
    current.current = next; setState(next)
    try { localStorage.setItem(NOTIFICATION_KEY, JSON.stringify(next)); setStorageError('') }
    catch { setStorageError('El navegador no permite guardar el historial. Se conservará solo durante esta visita.') }
  }, [])

  const receive = useCallback((reports: Report[]) => {
    const next = advanceNotifications(current.current, reports)
    save(next.state)
    if (!next.arrivals.length) return
    const latest = next.arrivals.reduce((a, b) => a.id > b.id ? a : b)
    if (next.state.popups) setPopup({ report: latest, count: next.arrivals.length })
    if (next.state.sound && audio.current?.state === 'running') playAlert(audio.current)
  }, [save])

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === NOTIFICATION_KEY) {
        const next = parseNotifications(event.newValue)
        current.current = next; setState(next)
      }
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  useEffect(() => {
    if (!popup) return
    const timer = setTimeout(() => setPopup(null), 9000)
    return () => clearTimeout(timer)
  }, [popup])
  useEffect(() => () => { void audio.current?.close(); audio.current = null }, [])

  const prepareSound = useCallback((preview = false) => {
    if (!current.current.sound) return
    try {
      if (!audio.current) {
        const created = new AudioContext()
        created.addEventListener('statechange', () => {
          if (audio.current !== created) return
          if (!current.current.sound && created.state === 'running') void created.suspend().catch(() => {})
          setSoundReady(current.current.sound && created.state === 'running')
        })
        audio.current = created
      }
      const context = audio.current
      void context.resume().then(() => {
        if (audio.current !== context) return
        if (!current.current.sound) { void context.suspend().catch(() => {}); return }
        setSoundReady(context.state === 'running')
        setSoundError('')
        if (preview && context.state === 'running') playAlert(context)
      }).catch(() => {
        if (audio.current !== context) return
        setSoundReady(false)
        if (preview) setSoundError('El navegador bloqueó el sonido. Toca la página para habilitarlo.')
      })
    } catch {
      if (preview) setSoundError('El navegador no pudo habilitar el sonido.')
    }
  }, [])

  useEffect(() => {
    if (!state.sound) { void audio.current?.suspend().catch(() => {}); return }
    // Resume immediately when allowed, or during the next real user gesture.
    // Browser suspension never changes the saved preference.
    const unlock = () => prepareSound()
    const frame = requestAnimationFrame(unlock)
    document.addEventListener('pointerdown', unlock, true)
    document.addEventListener('keydown', unlock, true)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('pointerdown', unlock, true)
      document.removeEventListener('keydown', unlock, true)
    }
  }, [state.sound, prepareSound])

  function toggleSound() {
    const next = !current.current.sound
    save({ ...current.current, sound: next })
    setSoundError('')
    if (next) prepareSound(true)
    else {
      setSoundReady(false)
      void audio.current?.suspend().catch(() => {})
    }
  }
  return { state, popup, soundEnabled: state.sound, soundReady, soundError, storageError, receive, toggleSound,
    unread: state.items.filter(item => !item.read).length,
    dismissPopup: () => setPopup(null),
    markRead: () => save({ ...current.current, items: current.current.items.map(item => ({ ...item, read: true })) }),
    togglePopups: () => { const next = !current.current.popups; save({ ...current.current, popups: next }); if (!next) setPopup(null) },
  }
}
export type ReportNotifications = ReturnType<typeof useReportNotifications>
