import { useEffect, useState } from 'react'
import { type Level, type Report } from './api'
import { BrandMark, UiIcon, type UiIconName } from './icons'
import { LEVEL_TEXT, RESULT_TEXT } from './labels'
import { ThemeToggle } from './ThemeToggle'

type SitePage = 'inicio' | 'mapa'

const SITE_LINKS: { page: SitePage | null; href: string; text: string; icon: UiIconName }[] = [
  { page: 'inicio', href: '/', text: 'Inicio', icon: 'home' },
  { page: 'mapa', href: '/mapa/', text: 'Mapa', icon: 'map' },
  { page: null, href: '/#alertas', text: 'Alertas', icon: 'bell' },
]

/** Top bar of the public pages: the home page and the full map. */
export function SiteHeader({ current, onAlerts, alertsOpen = false, unread = 0 }: { current: SitePage; onAlerts?: () => void; alertsOpen?: boolean; unread?: number }) {
  return (
    <header className="topbar">
      <a className="brand" href="/">
        <BrandMark />
        <span>
          <b>GeoAlertaBot</b>
          <small>Vigía · riesgos ambientales en Pamplona</small>
        </span>
      </a>
      <nav aria-label="Secciones">
        <ThemeToggle />
        {SITE_LINKS.map((link) => link.icon === 'bell' && onAlerts ? (
          <button key={link.href} type="button" className="nav-alerts" onClick={onAlerts}
            aria-label="Alertas" aria-haspopup="dialog" aria-expanded={alertsOpen} aria-controls="map-alerts" aria-describedby={unread ? 'alerts-unread-count' : undefined}>
            <UiIcon name="bell" size={18} /><span className="nav-text">Alertas</span>
            {unread > 0 && <><span className="notification-badge" aria-hidden="true">{unread > 99 ? '99+' : unread}</span><span className="notification-sr" id="alerts-unread-count">{unread} notificaciones sin leer</span></>}
          </button>
        ) : (
          <a
            key={link.href}
            href={link.href}
            className={link.page === current ? 'nav-active' : undefined}
            aria-current={link.page === current ? 'page' : undefined}
            aria-label={link.text}
          >
            <UiIcon name={link.icon} size={18} />
            <span className="nav-text">{link.text}</span>
          </a>
        ))}
        <a href={current === 'mapa' ? '#reportar' : '/#reportar'} className="nav-cta" aria-label="Reportar">
          <UiIcon name="send" size={18} />
          <span className="cta-text">Reportar</span>
        </a>
      </nav>
    </header>
  )
}

export function LevelChip({ level }: { level: Level }) {
  return <span className={`chip chip-${level}`}>{LEVEL_TEXT[level]}</span>
}

export function ResultChip({ result }: { result: Report['result'] }) {
  return <span className={`chip result-${result}`}>{RESULT_TEXT[result]}</span>
}

export function BotPoster({ botUrl }: { botUrl: string }) {
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    if (!expanded) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [expanded])

  return (
    <>
      <button
        type="button"
        className="bot-card"
        onClick={() => setExpanded(true)}
        aria-label="Ampliar el código QR de GeoAlertaBot"
      >
        <img src="/geoalertabot-poster.webp" alt="" />
        <span>Toca para ampliar</span>
      </button>
      {expanded && (
        <div
          className="poster-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Código QR de GeoAlertaBot"
          onClick={() => setExpanded(false)}
        >
          <img
            src="/geoalertabot-poster.webp"
            alt="Escanéame para usar GeoAlertaBot: reporta derrumbes, inundaciones e incendios en t.me/Ge0Alertabot"
          />
          <a href={botUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
            Abrir en Telegram
          </a>
        </div>
      )}
    </>
  )
}

export function RainGauge({ level }: { level: Level }) {
  const levels: Level[] = ['bajo', 'medio', 'alto']
  const active = levels.indexOf(level)
  // Three arcs of a half circle, the active one in full colour.
  const arcs = [
    'M 10 60 A 50 50 0 0 1 35 16.7',
    'M 39 14.3 A 50 50 0 0 1 81 14.3',
    'M 85 16.7 A 50 50 0 0 1 110 60',
  ]
  return (
    <svg className="gauge" viewBox="0 0 120 66" role="img" aria-label={`Nivel ${LEVEL_TEXT[level]}`}>
      {arcs.map((d, i) => (
        <path key={d} d={d} className={`gauge-${levels[i]}${i === active ? ' active' : ''}`} />
      ))}
    </svg>
  )
}
