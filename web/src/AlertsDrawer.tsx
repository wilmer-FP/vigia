import { useEffect, useRef, useState } from 'react'
import { Bell, Volume2, X, MessageSquare } from 'lucide-react'
import type { Report } from './api'
import { AlertFeed } from './AlertFeed'
import { EventIcon } from './icons'
import { LABEL_TEXT, timeAgo } from './labels'
import type { ReportNotifications } from './useReportNotifications'

export function AlertsDrawer({ open, onClose, reports, onShowMap, notifications }: {
  open: boolean; onClose: () => void; reports: Report[]; onShowMap: (report: Report) => void; notifications: ReportNotifications
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [tab, setTab] = useState<'notifications' | 'reports'>('notifications')
  useEffect(() => {
    const element = dialog.current
    if (!element) return
    if (!open) { if (element.open) element.close(); return }
    const previous = document.activeElement as HTMLElement | null
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    element.showModal()
    return () => { element.close(); document.body.style.overflow = overflow; previous?.focus() }
  }, [open])
  const recent = reports.filter(r => r.label !== 'ninguno')
    .toSorted((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
  return (
    <dialog ref={dialog} id="map-alerts" className="alerts-drawer" aria-labelledby="drawer-alerts-title"
      onCancel={event => { event.preventDefault(); onClose() }}
      onClick={event => { if (event.target === event.currentTarget) onClose() }}>
      <div className="alerts-drawer-content">
        <header className="alerts-drawer-header">
          <div><span className="alerts-eyebrow"><Bell size={15} aria-hidden="true" /> EN TU COMUNIDAD</span>
            <h2 id="drawer-alerts-title">Alertas</h2><p className="muted">Avisos y reportes de tu comunidad</p></div>
          <button type="button" autoFocus aria-label="Cerrar alertas" onClick={onClose}><X size={22} /></button>
        </header>
        <section className="notification-settings" aria-label="Preferencias de alertas">
          <h3>Cómo quieres recibir los avisos</h3>
          <div className="notification-setting"><span><Volume2 size={18} aria-hidden="true" />Sonido de alertas</span>
            <button className="notification-toggle" type="button" role="switch" aria-label="Sonido de alertas" aria-checked={notifications.soundEnabled} onClick={() => void notifications.toggleSound()}><span /></button></div>
          <div className="notification-setting"><span><MessageSquare size={18} aria-hidden="true" />Avisos emergentes</span>
            <button className="notification-toggle" type="button" role="switch" aria-label="Avisos emergentes" aria-checked={notifications.state.popups} onClick={notifications.togglePopups}><span /></button></div>
          <p>Tu preferencia queda guardada al recargar. Los avisos llegan mientras la página está abierta.</p>
          {notifications.soundEnabled && !notifications.soundReady && <p role="status">Sonido activado. Si el navegador lo pausa, se habilitará al tocar la página.</p>}
          {notifications.soundError && <p role="status">{notifications.soundError}</p>}
          {notifications.storageError && <p role="status">{notifications.storageError}</p>}
        </section>
        <div className="notification-tabs" role="group" aria-label="Contenido de alertas">
          <button type="button" aria-pressed={tab === 'notifications'} onClick={() => setTab('notifications')}>Notificaciones{notifications.unread > 0 ? ` (${notifications.unread})` : ''}</button>
          <button type="button" aria-pressed={tab === 'reports'} onClick={() => setTab('reports')}>Reportes ({recent.length})</button>
        </div>
        {tab === 'reports' ? <AlertFeed reports={recent} onShowMap={onShowMap} /> : <section aria-label="Historial de notificaciones">
          <div className="notification-history-head"><h3>Tu historial</h3>
            {notifications.unread > 0 && <button type="button" onClick={notifications.markRead}>Marcar como leídas</button>}</div>
          {notifications.state.items.length ? <ul className="notification-history">
            {notifications.state.items.map(item => {
              const report = reports.find(report => report.id === item.id)
              return <li key={item.id} className={`notification-entry${item.read ? '' : ' unread'}`}>
                {item.label !== 'ninguno' && <EventIcon label={item.label} size={30} />}
                <div><b>{LABEL_TEXT[item.label]}</b><p>{item.barrio} · {timeAgo(item.created_at)}</p>
                  {report ? <button type="button" onClick={() => { notifications.markRead(); onShowMap(report) }}>Ver en el mapa</button>
                    : <p>El reporte ya no está disponible en el mapa.</p>}</div>
                {!item.read && <span className="notification-unread-dot" aria-label="Sin leer" />}
              </li>
            })}
          </ul> : <div className="alerts-empty"><Bell size={28} aria-hidden="true" /><b>Aún no tienes notificaciones</b><p className="muted">Los nuevos reportes aparecerán aquí. Puedes consultar los existentes en Reportes.</p></div>}
          <p className="notification-history-note">Se guardan hasta 100 avisos durante 72 horas en este navegador, incluso si cierras la ventana emergente.</p>
        </section>}
      </div>
    </dialog>
  )
}
