import { Bell, X } from 'lucide-react'
import { EventIcon } from './icons'
import { LABEL_TEXT } from './labels'
import type { ReportNotifications } from './useReportNotifications'

export function NotificationPopup({ notifications, onOpen }: { notifications: ReportNotifications; onOpen: () => void }) {
  const popup = notifications.popup
  if (!popup) return null
  return <aside className="notification-popup" role="status" aria-live="polite" aria-label="Nueva notificación">
    <span className="notification-popup-icon"><Bell size={23} aria-hidden="true" /></span>
    <div><b>{popup.count > 1 ? `${popup.count} nuevas alertas` : 'Llegó una nueva alerta'}</b>
      <p>{popup.report.label !== 'ninguno' && <EventIcon label={popup.report.label} size={18} />}{LABEL_TEXT[popup.report.label]} · {popup.report.barrio}</p>
      <button type="button" onClick={() => { notifications.dismissPopup(); onOpen() }}>Ver en Alertas →</button>
    </div>
    <button className="notification-popup-close" type="button" aria-label="Cerrar notificación" onClick={notifications.dismissPopup}><X size={18} /></button>
  </aside>
}
