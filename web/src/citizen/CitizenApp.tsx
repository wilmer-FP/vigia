import { GeoChat } from '../GeoChat'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  fetchBarrios,
  fetchConfig,
  fetchExplanation,
  fetchReports,
  fetchRisk,
  fetchScenario,
  type AppConfig,
  type Barrios,
  type EventLabel,
  type Explanation,
  type Report,
  type RiskResponse,
  type Scenario,
} from '../api'
import { BotPoster, LevelChip, RainGauge, ResultChip, SiteHeader } from '../components'
import { AlertsDrawer } from '../AlertsDrawer'
import { EventIcon } from '../icons'
import {
  EVENT_HINT,
  EVENT_LABELS,
  EVENT_PLURAL,
  LABEL_TEXT,
  timeAgo,
} from '../labels'
import { RiskMap, type MapLayers } from '../RiskMap'
import { LocationCard, type MapPosition } from './LocationCard'

const POLL_MS = 3000
const RESYNC_EVERY = 10
const WEATHER_REFRESH_MS = 60_000
const TOAST_MS = 7000
const REPORT_TTL_MS = 72 * 60 * 60 * 1000
const REAL_FORECAST: Scenario = { extraRainMm: 0, monthRainMm: null }

const LAYER_TEXT: Record<keyof MapLayers, string> = {
  reports: 'Reportes ciudadanos',
  cells: 'Riesgo de deslizamiento',
  barrios: 'Límites de los barrios',
}

/** `/mapa/?evento=incendio` opens the map showing only that kind of event. */
function initialEvents(): Set<EventLabel> {
  const requested = new URLSearchParams(window.location.search).get('evento')
  const match = EVENT_LABELS.find((label) => label === requested)
  return new Set(match ? [match] : EVENT_LABELS)
}

function sameScenario(a: Scenario, b: Scenario): boolean {
  return a.extraRainMm === b.extraRainMm && a.monthRainMm === b.monthRainMm
}

function playAlert(context: AudioContext) {
  const start = context.currentTime
  for (const [offset, frequency] of [[0, 660], [0.2, 880]]) {
    const tone = context.createOscillator()
    const volume = context.createGain()
    const time = start + offset
    tone.frequency.value = frequency
    volume.gain.setValueAtTime(0, time)
    volume.gain.linearRampToValueAtTime(0.16, time + 0.025)
    volume.gain.linearRampToValueAtTime(0, time + 0.16)
    tone.connect(volume).connect(context.destination)
    tone.start(time)
    tone.stop(time + 0.17)
    tone.onended = () => { tone.disconnect(); volume.disconnect() }
  }
}

export default function CitizenApp() {
  const [alertsOpen, setAlertsOpen] = useState(() => ['#alertas', '#reportes'].includes(window.location.hash))
  const focusedRequested = useRef(false)
  const [config, setConfig] = useState<AppConfig | null>(null)
  const [barrios, setBarrios] = useState<Barrios | null>(null)
  const [scenario, setScenario] = useState<Scenario>(REAL_FORECAST)
  const [simulatedNowMm, setSimulatedNowMm] = useState<number | null>(null)
  const [useSharedScenario, setUseSharedScenario] = useState(false)
  const [rainInput, setRainInput] = useState('60')
  const mapScenario = useMemo(
    () => {
      if (simulatedNowMm !== null) return { ...REAL_FORECAST, simulatedNowMm }
      return useSharedScenario ? scenario : REAL_FORECAST
    },
    [scenario, simulatedNowMm, useSharedScenario],
  )
  const [weatherVersion, setWeatherVersion] = useState(0)
  const [risk, setRisk] = useState<RiskResponse | null>(null)
  const [reports, setReports] = useState<Report[]>([])
  const [reportsVersion, setReportsVersion] = useState(0)
  const [newReportIds, setNewReportIds] = useState<ReadonlySet<number>>(() => new Set())
  const [soundEnabled, setSoundEnabled] = useState(false)
  const [soundError, setSoundError] = useState('')
  const audio = useRef<AudioContext | null>(null)
  const [toast, setToast] = useState<Report | null>(null)
  const [selectedCellId, setSelectedCellId] = useState<string | null>(null)
  const [focus, setFocus] = useState<{ cellId: string; nonce: number } | null>(null)
  const [explanation, setExplanation] = useState<Explanation | null>(null)
  const [visibleEvents, setVisibleEvents] = useState<Set<EventLabel>>(initialEvents)
  const [layers, setLayers] = useState<MapLayers>({ cells: true, reports: true, barrios: true })
  const [position, setPosition] = useState<MapPosition | null>(null)
  const [locationFocus, setLocationFocus] = useState(0)
  const [mapWarningHost, setMapWarningHost] = useState<HTMLDivElement | null>(null)
  const [tracking, setTracking] = useState(false)
  const [realRisk, setRealRisk] = useState<RiskResponse | null>(null)
  const centerLocation = useCallback(() => setLocationFocus((value) => value + 1), [])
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

  // New reliable reports and the shared rain scenario (set by the administrator). Every few
  // polls the whole list is fetched again, so reports the administrator deleted disappear.
  useEffect(() => {
    let list: Report[] = []
    let latestId = 0
    let polls = 0
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      const first = polls === 0
      const resync = !first && polls % RESYNC_EVERY === 0
      try {
        const [data, shared] = await Promise.all([fetchReports(resync ? 0 : latestId), fetchScenario()])
        if (stopped) return
        polls += 1
        setScenario((current) => (sameScenario(current, shared) ? current : shared))
        const cutoff = Date.now() - REPORT_TTL_MS
        const fresh = (r: Report) => new Date(r.created_at).getTime() >= cutoff
        const next = resync ? data.reports.filter(fresh) : [...list, ...data.reports].filter(fresh)
        const arrivals = first ? [] : data.reports.filter((report) => report.id > latestId && fresh(report))
        latestId = Math.max(latestId, data.latest_id)
        if (next.map((r) => r.id).join() === list.map((r) => r.id).join()) return
        list = next
        setReports(next)
        const requestedId = Number(new URLSearchParams(window.location.search).get('reporte'))
        const requested = next.find(r => r.id === requestedId)
        if (requested && !focusedRequested.current) {
          focusedRequested.current = true
          setSelectedCellId(requested.cell_id)
          setFocus({ cellId: requested.cell_id, nonce: Date.now() })
          setVisibleEvents(new Set(EVENT_LABELS))
        }
        setReportsVersion((v) => v + 1)
        setNewReportIds((previous) => {
          const active = new Set(next.map((report) => report.id))
          return new Set([...previous, ...arrivals.map((report) => report.id)].filter((id) => active.has(id)))
        })
        if (arrivals.length) {
          setToast(arrivals.reduce((latest, report) => report.id > latest.id ? report : latest))
          if (audio.current?.state === 'running') playAlert(audio.current)
        }
      } catch {
        // the next poll retries
      } finally {
        if (!stopped) timer = setTimeout(poll, POLL_MS)
      }
    }
    void poll()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(null), TOAST_MS)
    return () => clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    const timer = setInterval(() => setWeatherVersion((version) => version + 1), WEATHER_REFRESH_MS)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    fetchRisk(mapScenario, controller.signal)
      .then((data) => {
        setRisk(data)
        setError(null)
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(String(e))
      })
    return () => controller.abort()
  }, [mapScenario, reportsVersion, weatherVersion])

  useEffect(() => {
    if (!selectedCellId) return
    const controller = new AbortController()
    fetchExplanation(selectedCellId, mapScenario, controller.signal)
      .then(setExplanation)
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(String(e))
      })
    return () => controller.abort()
  }, [selectedCellId, mapScenario, reportsVersion, weatherVersion])

  const shownReports = useMemo(
    () => reports.filter((r) => r.label !== 'ninguno' && visibleEvents.has(r.label)),
    [reports, visibleEvents],
  )
  const counts = useMemo(() => {
    const result: Record<EventLabel, number> = { derrumbe: 0, inundacion: 0, incendio: 0 }
    for (const r of reports) if (r.label !== 'ninguno') result[r.label] += 1
    return result
  }, [reports])
  const recent = [...shownReports].reverse().slice(0, 6)
  const barrioNames = Object.fromEntries(
    (barrios?.features ?? []).map((f) => [f.properties.barrio_id, f.properties.name]),
  )
  const simulated = Boolean(risk?.simulated_now_mm || risk?.extra_rain_mm || risk?.month_rain_mm != null)
  const weather = risk?.weather_24h

  useEffect(() => {
    if (!tracking || !simulated) return
    const controller = new AbortController()
    fetchRisk(REAL_FORECAST, controller.signal)
      .then((data) => { if (!controller.signal.aborted) setRealRisk(data) })
      .catch(() => { if (!controller.signal.aborted) setRealRisk(null) })
    return () => controller.abort()
  }, [tracking, simulated, weatherVersion, reportsVersion])

  useEffect(() => () => {
    if (audio.current) void audio.current.close()
    audio.current = null
  }, [])

  async function toggleSound() {
    if (soundEnabled && audio.current) {
      await audio.current.suspend()
      setSoundEnabled(false)
      return
    }
    try {
      const context = audio.current ?? new AudioContext()
      audio.current = context
      await context.resume()
      playAlert(context)
      setSoundEnabled(true)
      setSoundError('')
    } catch {
      setSoundError('El navegador no pudo activar el sonido.')
    }
  }

  function toggleEvent(label: EventLabel) {
    setVisibleEvents((current) => {
      const next = new Set(current)
      if (next.has(label)) next.delete(label)
      else next.add(label)
      return next
    })
  }

  useEffect(() => {
    const onHash = () => {
      if (['#alertas', '#reportes'].includes(window.location.hash)) setAlertsOpen(true)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  function closeAlerts() {
    setAlertsOpen(false)
    if (['#alertas', '#reportes'].includes(window.location.hash)) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
    }
  }

  function showOnMap(report: Report) {
    closeAlerts()
    setSelectedCellId(report.cell_id)
    setFocus({ cellId: report.cell_id, nonce: Date.now() })
    document.getElementById('mapa')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }

  return (
    <div className="citizen">
      <SiteHeader current="mapa" onAlerts={() => setAlertsOpen(true)} alertsOpen={alertsOpen} />
      <GeoChat config={config} barrios={barrios} />
      <AlertsDrawer open={alertsOpen} onClose={closeAlerts} reports={reports} onShowMap={showOnMap} />

      <aside className="side side-left" aria-label="Filtros del mapa">
        <section className="intro">
          <h1>Mapa de riesgos</h1>
          <p className="muted">
            Riesgo de deslizamiento por cuadras y reportes ciudadanos de las últimas 72 horas.
          </p>
        </section>

        <section className="card">
          <h2>Filtrar por evento</h2>
          <div className="event-filters">
            {EVENT_LABELS.map((label) => (
              <button
                key={label}
                type="button"
                className={`event-filter filter-${label}`}
                aria-pressed={visibleEvents.has(label)}
                onClick={() => toggleEvent(label)}
              >
                <EventIcon label={label} size={26} />
                <span>{EVENT_PLURAL[label]}</span>
                <small>{counts[label]}</small>
              </button>
            ))}
          </div>
        </section>

        <section className="card">
          <h2>Capas del mapa</h2>
          <ul className="toggles">
            {(Object.keys(LAYER_TEXT) as (keyof MapLayers)[]).map((key) => (
              <li key={key}>
                <label className="switch">
                  <span>{LAYER_TEXT[key]}</span>
                  <input
                    type="checkbox"
                    role="switch"
                    checked={layers[key]}
                    onChange={(e) => setLayers((l) => ({ ...l, [key]: e.target.checked }))}
                  />
                </label>
              </li>
            ))}
          </ul>
        </section>

        <section className="card">
          <h2>Leyenda</h2>
          <ul className="legend">
            <li>
              <i className="swatch swatch-alto" /> <b>Riesgo alto</b>
            </li>
            <li>
              <i className="swatch swatch-medio" /> <b>Riesgo medio</b>
            </li>
            <li>
              <i className="swatch swatch-bajo" /> <b>Riesgo bajo</b>
            </li>
            <li>
              <i className="swatch swatch-event" /> Cuadra con un derrumbe o inundación reportado
            </li>
            <li>
              <i className="swatch swatch-raised" /> Subió un nivel por un reporte a menos de 200 m
            </li>
            <li>
              <i className="swatch swatch-barrio" /> Límite aproximado del barrio
            </li>
            <li><i className="new-alert-legend" /> Alerta nueva durante esta visita</li>
          </ul>
          <p className="muted small">
            Los incendios aparecen como reportes, pero no cambian el riesgo de deslizamiento.
          </p>
        </section>
      </aside>

      <main className="map-wrap" id="mapa">
        <RiskMap
          barrios={barrios}
          risk={risk}
          reports={shownReports}
          newReportIds={newReportIds}
          selectedCellId={selectedCellId}
          onSelectCell={setSelectedCellId}
          layers={layers}
          focus={focus}
          position={position}
          locationFocus={locationFocus}
        />
        {simulated && (
          <div className="scenario-banner" role="status">
            {risk?.simulated_now_mm
              ? `Simulación personal · ${risk.simulated_now_mm} mm de lluvia hipotética ahora`
              : `Escenario compartido · ${risk?.extra_rain_mm ?? 0} mm extra en 3 días`}
            {risk?.month_rain_mm != null && ` · ${risk.month_rain_mm} mm el último mes`}
          </div>
        )}
        <div className="map-location-warning" ref={setMapWarningHost} />
        {config?.bot_url && <BotPoster botUrl={config.bot_url} />}
        {toast && toast.label !== 'ninguno' && (
          <div className="toast" role="status">
            <EventIcon label={toast.label} />
            <b>Nuevo reporte en {toast.barrio}:</b> {LABEL_TEXT[toast.label]}
          </div>
        )}
      </main>

      <aside className="side side-right" aria-label="Información">
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        <LocationCard
          risk={simulated ? realRisk : risk}
          demonstrationRisk={risk}
          mapWarningHost={mapWarningHost}
          onDemonstrateRain={() => {
            setRainInput('80')
            setSimulatedNowMm(80)
          }}
          onPosition={setPosition}
          onCenter={centerLocation}
          onTracking={setTracking}
        />

        {risk && (
          <section className="card weather">
            <h2>Pamplona, Norte de Santander</h2>
            <div className="weather-row">
              <div>
                <b>{Math.round(risk.rain.rain_window_mm)} mm</b>
                <span className="muted small">lluvia en 3 días</span>
              </div>
              <div>
                <b>{Math.round(risk.rain.rain_prev_30d_mm)} mm</b>
                <span className="muted small">el último mes</span>
              </div>
            </div>
            {weather && (
              <dl className="weather-details">
                <div><dt>Lluvia actual{weather.current_interval_minutes ? ` (últimos ${weather.current_interval_minutes} min)` : ''}</dt><dd>{weather.current_mm === null ? '—' : `${weather.current_mm} mm`}</dd></div>
                <div><dt>Lluvia prevista en 24 h</dt><dd>{weather.next_24h_mm === null ? '—' : `${weather.next_24h_mm} mm`}</dd></div>
                <div><dt>Hora de mayor intensidad</dt><dd>{weather.peak_hour_mm === null ? '—' : `${weather.peak_hour_mm} mm/h`}</dd></div>
                <div><dt>Probabilidad horaria máxima</dt><dd>{weather.max_hour_probability === null ? '—' : `${weather.max_hour_probability} %`}</dd></div>
              </dl>
            )}
            <p className="muted small">
              {risk.rain_source === 'open-meteo' ? 'Pronóstico de Open-Meteo' : 'Datos guardados'} ·{' '}
              {risk.today}
              {simulated && ' · el acumulado de 3 días incluye la simulación'}
            </p>
          </section>
        )}

        <section className="card">
          <h2>Simular lluvia</h2>
          <p className="muted small">Prueba cómo cambiaría el riesgo si cayera un aguacero ahora. El pronóstico real sigue visible.</p>
          <form className="rain-simulator" onSubmit={(event) => {
            event.preventDefault()
            const amount = Number(rainInput)
            if (Number.isFinite(amount) && amount >= 1 && amount <= 300) setSimulatedNowMm(amount)
          }}>
            <label htmlFor="rain-extra">Lluvia simulada ahora (mm)</label>
            <input id="rain-extra" type="number" min="1" max="300" step="1" required value={rainInput} onChange={(event) => setRainInput(event.target.value)} />
            <button type="submit" className="button primary">Simular</button>
            {simulatedNowMm !== null && <button type="button" className="button" onClick={() => setSimulatedNowMm(null)}>Quitar simulación</button>}
          </form>
          {!sameScenario(scenario, REAL_FORECAST) && (
            <label className="location-consent">
              <input type="checkbox" checked={useSharedScenario && simulatedNowMm === null} onChange={(event) => {
                setSimulatedNowMm(null)
                setUseSharedScenario(event.target.checked)
              }} />
              Ver el escenario de administración
            </label>
          )}
        </section>

        {risk && (
          <section className="card level">
            <h2>Nivel de lluvia (detonante)</h2>
            <div className="level-row">
              <RainGauge level={risk.trigger.level} />
              <div>
                <LevelChip level={risk.trigger.level} />
                <p className="muted small">
                  {risk.trigger.rainfall_drives_level
                    ? 'La lluvia elevó el nivel según los umbrales de acumulación de referencia.'
                    : 'Cuánto aumenta la lluvia el riesgo de deslizamiento hoy.'}
                </p>
              </div>
            </div>
            <ul className="barrio-list">
              {Object.entries(risk.summary).map(([barrioId, c]) => (
                <li key={barrioId}>
                  <b>{barrioNames[barrioId] ?? barrioId}</b>
                  <span>
                    {c.alto} alto · {c.medio} medio · {c.bajo} bajo
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="card" id="reportes">
          <h2>Reportes recientes</h2>
          <button type="button" className="button" aria-pressed={soundEnabled} onClick={() => void toggleSound()}>
            {soundEnabled ? 'Silenciar alertas' : 'Activar sonido de alertas'}
          </button>
          {soundError && <p className="muted small" role="status">{soundError}</p>}
          <button type="button" className="open-alert-feed" onClick={() => setAlertsOpen(true)}>Ver alertas en tarjetas ↕</button>
          {recent.length > 0 ? (
            <ul className="report-list">
              {recent.map((r) => (
                <li key={r.id}>
                  <button type="button" className="report-item" onClick={() => showOnMap(r)}>
                    <img src={r.photo_url} alt={`Foto del reporte ${r.id} en ${r.barrio}`} />
                    <span>
                      <span className="report-title">
                        {r.label !== 'ninguno' && <EventIcon label={r.label} size={18} />}
                        <b>{LABEL_TEXT[r.label]}</b>
                      </span>
                      <span className="muted small">
                        {r.barrio} · {timeAgo(r.created_at)}
                      </span>
                      <ResultChip result={r.result} />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">No hay reportes confiables en las últimas 72 horas.</p>
          )}
        </section>

        <section className="card">
          <h2>¿Por qué este nivel?</h2>
          {explanation ? (
            <div className="explanation">
              <p>
                <b>{explanation.barrio}</b> <LevelChip level={explanation.risk_level} />
              </p>
              <p>{explanation.explanation}</p>
              <p className="muted small">
                Pendiente {explanation.slope_deg}° · altitud {explanation.elevation_m} m
              </p>
            </div>
          ) : (
            <p className="muted">Toca una cuadra del mapa para ver la explicación.</p>
          )}
        </section>

        <section className="card" id="reportar">
          <h2>Reportar un evento</h2>
          <ul className="event-help">
            {EVENT_LABELS.map((label) => (
              <li key={label}>
                <EventIcon label={label} />
                <span>
                  <b>{EVENT_PLURAL[label]}</b>
                  <span className="muted small">{EVENT_HINT[label]}</span>
                </span>
              </li>
            ))}
          </ul>
          {config?.bot_url && (
            <a className="button primary" href={config.bot_url} target="_blank" rel="noreferrer">
              Reportar por Telegram (@{config.bot_username})
            </a>
          )}
          <p className="muted small">
            Una inteligencia artificial revisa cada foto; solo los reportes confiables aparecen en el
            mapa. En una emergencia llama al 123.
          </p>
        </section>

        <footer className="muted small">
          Nivel de riesgo relativo, no un pronóstico de un evento concreto. Cuadrícula de 100 m; los
          límites de los barrios son aproximados.
        </footer>
      </aside>
    </div>
  )
}
