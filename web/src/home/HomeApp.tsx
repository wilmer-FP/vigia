import { useReportNotifications } from '../useReportNotifications'
import { NotificationPopup } from '../NotificationPopup'
import { AlertsDrawer } from '../AlertsDrawer'
import { GeoChat } from '../GeoChat'
import { useEffect, useMemo, useState } from 'react'
import {
  fetchBarrios,
  fetchConfig,
  fetchReports,
  fetchRisk,
  fetchScenario,
  type AppConfig,
  type Barrios,
  type EventLabel,
  type Level,
  type Report,
  type RiskResponse,
  type Scenario,
} from '../api'
import { LevelChip, RainGauge, SiteHeader } from '../components'
import { EventIcon, UiIcon } from '../icons'
import { EVENT_HINT, EVENT_LABELS, EVENT_PLURAL, LEVEL_TEXT } from '../labels'
import { RiskMap } from '../RiskMap'
import { AlertFeed } from '../AlertFeed'
import { Reveal } from '../Reveal'

const POLL_MS = 10000
const RECENT_ALERTS = 5
const LEVELS: Level[] = ['alto', 'medio', 'bajo']

const TRIGGER_TEXT: Record<Level, string> = {
  bajo: 'La lluvia prevista casi no aumenta el riesgo de deslizamiento.',
  medio: 'La lluvia prevista aumenta el riesgo en las laderas susceptibles.',
  alto: 'La lluvia prevista aumenta mucho el riesgo: evita taludes y quebradas.',
}

function noop() {}

/** Public data shared by the sections of the home page, refreshed every few seconds. */
function usePublicData(onReports: (reports: Report[]) => void) {
  const [config, setConfig] = useState<AppConfig | null>(null)
  const [barrios, setBarrios] = useState<Barrios | null>(null)
  const [scenario, setScenario] = useState<Scenario | null>(null)
  const [risk, setRisk] = useState<RiskResponse | null>(null)
  const [reports, setReports] = useState<Report[]>([])
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    Promise.all([fetchConfig(controller.signal), fetchBarrios(controller.signal)])
      .then(([cfg, b]) => {
        setConfig(cfg)
        setBarrios(b)
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(String(e))
      })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    let stopped = false
    async function poll() {
      try {
        const [list, shared] = await Promise.all([fetchReports(0), fetchScenario()])
        if (stopped) return
        onReports(list.reports)
        setReports(list.reports)
        setScenario((current) =>
          current?.extraRainMm === shared.extraRainMm && current.monthRainMm === shared.monthRainMm
            ? current
            : shared,
        )
      } catch {
        // the next poll retries
      }
    }
    poll()
    const timer = setInterval(poll, POLL_MS)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [onReports])

  const reportCount = reports.length
  useEffect(() => {
    if (!scenario) return
    const controller = new AbortController()
    fetchRisk(scenario, controller.signal)
      .then((data) => {
        setRisk(data)
        setError(null)
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(String(e))
      })
    return () => controller.abort()
  }, [scenario, reportCount])

  return { config, barrios, scenario, risk, reports, error }
}

function Hero({
  config,
  risk,
  reportCount,
}: {
  config: AppConfig | null
  risk: RiskResponse | null
  reportCount: number
}) {
  const reportHref = config?.bot_url ?? '#reportar'
  return (
    <section className="hero" aria-labelledby="hero-title">
      <div className="hero-text">
        <span className="place-chip">
          <UiIcon name="pin" size={16} />
          Pamplona, Norte de Santander
        </span>
        <h1 id="hero-title">Reporta y consulta riesgos ambientales</h1>
        <p className="hero-events">Derrumbes · Inundaciones · Incendios</p>
        <div className="hero-actions">
          <a
            className="button primary"
            href={reportHref}
            {...(config?.bot_url ? { target: '_blank', rel: 'noreferrer' } : {})}
          >
            <UiIcon name="send" size={18} />
            Reportar ahora
          </a>
          <a className="button ghost" href="/mapa/">
            <UiIcon name="map" size={18} />
            Ver mapa
          </a>
        </div>
      </div>
      <aside className="hero-status card" aria-label="Situación actual">
        <img
          className="hero-brand"
          src="/brand/geoalertabot-logo.png"
          alt="GeoAlertaBot: montañas y alerta de ubicación"
          width={210}
          height={140}
        />
        <h2>Situación ahora</h2>
        {risk ? (
          <>
            <div className="status-level">
              <RainGauge level={risk.trigger.level} />
              <div>
                <span className="muted small">Lluvia como detonante</span>
                <LevelChip level={risk.trigger.level} />
              </div>
            </div>
            <dl className="status-facts">
              <div>
                <dt>Lluvia en 3 días</dt>
                <dd>{Math.round(risk.rain.rain_window_mm)} mm</dd>
              </div>
              <div>
                <dt>Reportes en 72 h</dt>
                <dd>{reportCount}</dd>
              </div>
            </dl>
          </>
        ) : (
          <p className="muted">Cargando el pronóstico...</p>
        )}
      </aside>
    </section>
  )
}

function EventCards({ counts }: { counts: Record<EventLabel, number> }) {
  return (
    <section className="event-cards" aria-label="Tipos de evento">
      {EVENT_LABELS.map((label) => (
        <a key={label} className={`card event-card event-card-${label}`} href={`/mapa/?evento=${label}`}>
          <span className="event-card-icon">
            <EventIcon label={label} size={72} />
          </span>
          <span className="event-card-body">
            <b>{EVENT_PLURAL[label]}</b>
            <span className="muted small">{EVENT_HINT[label]}</span>
            <span className="event-card-count">
              {counts[label] === 1 ? '1 reporte' : `${counts[label]} reportes`} en 72 h
              <UiIcon name="arrow" size={16} />
            </span>
          </span>
        </a>
      ))}
    </section>
  )
}

function RecentAlerts({ reports }: { reports: Report[] }) {
  const recent = [...reports]
    .filter((r) => r.label !== 'ninguno')
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .slice(0, RECENT_ALERTS)
  return (
    <article className="card alerts" id="alertas" aria-labelledby="alerts-title">
      <header className="card-head">
        <h2 id="alerts-title">
          <UiIcon name="bell" size={18} />
          Alertas recientes
        </h2>
        <a href="/mapa/#reportes" className="see-all">
          Ver todas
        </a>
      </header>
      <AlertFeed reports={recent} />
    </article>
  )
}

function InfoCards({ config, risk, barrioNames }: {
  config: AppConfig | null
  risk: RiskResponse | null
  barrioNames: Record<string, string>
}) {
  const simulated = risk !== null && (risk.extra_rain_mm > 0 || risk.month_rain_mm !== null)
  return (
    <Reveal className="info-cards" aria-label="Información ambiental y canales de reporte">
      <article className="card info-card telegram-info">
        <div className="info-heading">
          <span className="info-icon"><UiIcon name="send" /></span>
          <h2>Chat con GeoAlertaBot</h2>
        </div>
        <p className="muted">Envía la foto y el barrio desde Telegram; el bot te responde con el resultado.</p>
        <img className="chat-illustration" src="/brand/report-photo.png" width={1312} height={1312}
          alt="" aria-hidden="true" loading="lazy" />
        <a className="button primary chat-cta" href={config?.bot_url ?? '#reportar'}
          {...(config?.bot_url ? { target: '_blank', rel: 'noreferrer' } : {})}>
          <UiIcon name="send" size={17} />
          {config?.bot_url ? `Abrir @${config.bot_username}` : 'Reportar desde la web'}
          <UiIcon name="external" size={15} />
        </a>
      </article>

      <article className="card info-card">
        <div className="info-heading">
          <span className="info-icon"><UiIcon name="grid" /></span>
          <h2>Situación por barrio</h2>
        </div>
        {risk ? (
          <ul className="barrio-levels">
            {Object.entries(risk.summary).map(([barrioId, counts]) => (
              <li key={barrioId}>
                <span>{barrioNames[barrioId] ?? barrioId}</span>
                <span className="level-dots">
                  {LEVELS.map((level) => (
                    <span key={level} className={`dot dot-${level}`}
                      title={`${counts[level]} cuadras con riesgo ${LEVEL_TEXT[level]}`}>
                      {counts[level]}
                    </span>
                  ))}
                </span>
              </li>
            ))}
          </ul>
        ) : <p className="muted">Cargando la situación de los barrios...</p>}
        <div className="risk-key" aria-label="Leyenda de niveles">
          {LEVELS.map(level => <span key={level}><i className={`key-${level}`} />{LEVEL_TEXT[level]}</span>)}
        </div>
        <p className="muted small">Cuadras de 100 m por nivel de riesgo.</p>
      </article>

      <article className="card info-card weather-info">
        <div className="info-heading">
          <span className="info-icon"><UiIcon name="rain" /></span>
          <h2>Lluvia y pronóstico</h2>
        </div>
        <UiIcon name="rain" size={72} />
        {risk ? <>
          <div className="rain-figures">
            <div><UiIcon name="droplets" size={25} /><b>{Math.round(risk.rain.rain_window_mm)} mm</b><span className="muted small">próximos 3 días</span></div>
            <div><UiIcon name="rain" size={25} /><b>{Math.round(risk.rain.rain_prev_30d_mm)} mm</b><span className="muted small">último mes</span></div>
          </div>
          <p className="muted small weather-note">
            <UiIcon name="info" size={17} />
            <span>{TRIGGER_TEXT[risk.trigger.level]}{' '}
              {risk.rain_source === 'open-meteo' ? 'Pronóstico de Open-Meteo' : 'Último pronóstico guardado'}
              {simulated && ' · escenario simulado'}.
            </span>
          </p>
        </> : <p className="muted">Cargando el pronóstico...</p>}
      </article>
    </Reveal>
  )
}

const REPORT_STEPS = [
  { title: 'Toma una foto', text: 'Del derrumbe, la inundación o el incendio, sin ponerte en riesgo.',
    image: '/brand/report-photo.png' },
  { title: 'Indica el barrio', text: 'Elige el barrio o comparte tu ubicación desde Telegram.',
    image: '/brand/report-location.png' },
  { title: 'La IA revisa la foto', text: 'Analiza el contenido. Los reportes confiables aparecen en el mapa.',
    image: '/brand/report-analysis.png' },
]

function ReportSection({ config }: { config: AppConfig | null }) {
  return (
    <Reveal className="card report-section" id="reportar" aria-labelledby="report-title">
      <header className="report-heading">
        <span className="info-icon"><UiIcon name="camera" size={25} /></span>
        <div><h2 id="report-title">Reportar un evento</h2>
          <p className="muted">Contribuye a la vigilancia de riesgos en tu barrio.</p></div>
      </header>
      <div className={`report-layout${config?.bot_url ? ' with-poster' : ''}`}>
        <div className="report-steps">
          <ol className="steps">
            {REPORT_STEPS.map(step => (
              <li key={step.title}>
                <b>{step.title}</b>
                <span className="muted small">{step.text}</span>
                <img src={step.image} width={320} height={220} loading="lazy" alt="" aria-hidden="true" />
              </li>
            ))}
          </ol>
          <p className="report-context muted small">Ilustraciones del proceso. Un derrumbe o una inundación confiable modifica el riesgo cercano durante 72 horas.</p>
          <div className="report-actions">
            {config?.bot_url && (
              <a className="button primary" href={config.bot_url} target="_blank" rel="noreferrer">
                <UiIcon name="send" size={18} />Reportar por Telegram
              </a>
            )}
          </div>
        </div>
        {config?.bot_url && (
          <a className="report-poster" href={config.bot_url} target="_blank" rel="noreferrer">
            <img src="/geoalertabot-poster.webp" loading="lazy" alt="Escanea para abrir GeoAlertaBot en Telegram" />
            <span>También puedes escanear</span>
          </a>
        )}
      </div>
      <p className="emergency"><UiIcon name="alert" size={21} />
        <span>En una emergencia llama al <b>123</b>.</span>
      </p>
    </Reveal>
  )
}


export default function HomeApp() {
  const notifications = useReportNotifications()
  const [alertsOpen, setAlertsOpen] = useState(false)
  const { config, barrios, risk, reports, error } = usePublicData(notifications.receive)
  function openAlerts() { notifications.markRead(); setAlertsOpen(true) }

  const counts = useMemo(() => {
    const result: Record<EventLabel, number> = { derrumbe: 0, inundacion: 0, incendio: 0 }
    for (const r of reports) if (r.label !== 'ninguno') result[r.label] += 1
    return result
  }, [reports])
  const barrioNames = useMemo(
    () =>
      Object.fromEntries((barrios?.features ?? []).map((f) => [f.properties.barrio_id, f.properties.name])),
    [barrios],
  )
  const eventReports = useMemo(() => reports.filter((r) => r.label !== 'ninguno'), [reports])

  return (
    <div className="home">
      <SiteHeader current="inicio" onAlerts={openAlerts} alertsOpen={alertsOpen} unread={notifications.unread} />
      <NotificationPopup notifications={notifications} onOpen={openAlerts} />
      <AlertsDrawer notifications={notifications} open={alertsOpen} onClose={() => setAlertsOpen(false)} reports={reports}
        onShowMap={report => { window.location.href = `/mapa/?reporte=${report.id}` }} />
      <GeoChat config={config} barrios={barrios} />
      <main className="home-main">
        <Hero
          config={config}
          risk={risk}
          reportCount={eventReports.length}
        />

        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        <EventCards counts={counts} />

        <div className="home-grid">
          <article className="card home-map" aria-labelledby="map-title">
            <header className="card-head">
              <h2 id="map-title">
                <span className="live-dot" aria-hidden="true" />
                Mapa de riesgos en tiempo real
              </h2>
              {risk && <LevelChip level={risk.trigger.level} />}
            </header>
            <div className="home-map-frame">
              <RiskMap
                barrios={barrios}
                risk={risk}
                reports={eventReports}
                selectedCellId={null}
                onSelectCell={noop}
              />
              <a className="button map-open" href="/mapa/">
                Abrir mapa completo
                <UiIcon name="arrow" size={16} />
              </a>
            </div>
          </article>
          <RecentAlerts reports={reports} />
        </div>

        <InfoCards config={config} risk={risk} barrioNames={barrioNames} />

        <ReportSection config={config} />
      </main>
      <footer className="home-footer muted small">
        Nivel de riesgo relativo, no un pronóstico de un evento concreto. Cuadrícula de 100 m; los
        límites de los barrios son aproximados. Datos: Open-Meteo, Servicio Geológico Colombiano,
        DesInventar y OpenStreetMap.
      </footer>
    </div>
  )
}
