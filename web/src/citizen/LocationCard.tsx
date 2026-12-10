import { LocateFixed, LoaderCircle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Position } from 'geojson'
import type { Level, RiskResponse } from '../api'

const STORAGE_KEY = 'vigia.lastHighRiskLocation'
const SAVE_EVERY = 60_000
const EXPIRES_AFTER = 24 * 60 * 60_000
const DEMO_LEVELS: Level[] = ['bajo', 'medio', 'alto']

export interface MapPosition {
  lat: number
  lng: number
  accuracy: number
  timestamp: number
  simulated?: boolean
}

function insideRing({ lat, lng }: MapPosition, ring: Position[]): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [x, y] = ring[i]
    const [previousX, previousY] = ring[j]
    if ((y > lat) !== (previousY > lat) && lng < x + (previousX - x) * (lat - y) / (previousY - y)) {
      inside = !inside
    }
  }
  return inside
}

function loadLastPosition(): MapPosition | null {
  try {
    const point = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as MapPosition | null
    if (point && [point.lat, point.lng, point.accuracy, point.timestamp].every(Number.isFinite)
      && Date.now() - point.timestamp < EXPIRES_AFTER) return point
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Location remains usable when browser storage is unavailable.
  }
  return null
}

interface Props {
  risk: RiskResponse | null
  demonstrationRisk: RiskResponse | null
  mapControlHost: HTMLDivElement | null
  mapWarningHost: HTMLDivElement | null
  onDemonstrateRain: () => void
  onPosition: (position: MapPosition | null) => void
  onCenter: () => void
  onTracking: (tracking: boolean) => void
}

export function LocationCard({
  risk, demonstrationRisk, mapControlHost, mapWarningHost, onDemonstrateRain, onPosition, onCenter, onTracking,
}: Props) {
  const [enabled, setEnabled] = useState(false)
  const [remember, setRemember] = useState(false)
  const [position, setPosition] = useState<MapPosition | null>(null)
  const [last, setLast] = useState(loadLastPosition)
  const [demoLast, setDemoLast] = useState<MapPosition | null>(null)
  const [rememberDemo, setRememberDemo] = useState(true)
  const [error, setError] = useState('')
  const [shareError, setShareError] = useState('')
  const centerNext = useRef(false)
  const demo = position?.simulated === true
  const evaluatedRisk = demo ? demonstrationRisk : risk
  const cell = position && evaluatedRisk?.cells.features.find((feature) => {
    const [boundary, ...holes] = feature.geometry.coordinates
    return insideRing(position, boundary) && !holes.some((ring) => insideRing(position, ring))
  })
  const level = cell?.properties.risk_level
  const checkpoint = demo ? demoLast : last
  const locationReady = Boolean(position && !error && (enabled || demo))
  const warningLevel = locationReady && position && position.accuracy <= 100
    && (level === 'alto' || level === 'medio') ? level : null
  const warningTitle = warningLevel ? `Advertencia: riesgo ${warningLevel} de deslizamiento` : ''
  const warningContext = demo ? 'Ubicación simulada · aviso de prueba' : 'En tu ubicación estimada'
  const warning = warningLevel && (
    <>
      <span className="location-warning-icon" aria-hidden="true">!</span>
      <div>
        <strong>{warningTitle}</strong>
        <span>{warningContext}</span>
        {!demo && warningLevel === 'alto' && <span>Si hay una emergencia, llama al 123.</span>}
      </div>
    </>
  )
  const demoCells = DEMO_LEVELS.map((riskLevel) =>
    demonstrationRisk?.cells.features.find((feature) => feature.properties.risk_level === riskLevel),
  )

  useEffect(() => {
    if (!demo) return
    const timer = setInterval(() => {
      setPosition((point) => point?.simulated ? { ...point, timestamp: Date.now() } : point)
    }, SAVE_EVERY)
    return () => clearInterval(timer)
  }, [demo])

  useEffect(() => {
    if (!enabled) return
    if (!navigator.geolocation) return
    let active = true
    const update: PositionCallback = ({ coords, timestamp }) => {
      if (!active) return
      const point = { lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy, timestamp }
      setPosition(point)
      onPosition(point)
      setError('')
      if (centerNext.current) {
        onCenter()
        centerNext.current = false
      }
    }
    const fail: PositionErrorCallback = (failure) => {
      if (!active) return
      if (failure.code === 1) {
        setEnabled(false)
        onTracking(false)
        setPosition(null)
        onPosition(null)
      }
      setError(failure.code === 1 ? 'Permite el acceso a tu ubicación en el navegador.' : 'No se pudo obtener una ubicación reciente.')
    }
    const options = { enableHighAccuracy: true, maximumAge: 0, timeout: 15_000 }
    const watch = navigator.geolocation.watchPosition(update, fail, options)
    const timer = setInterval(() => navigator.geolocation.getCurrentPosition(update, fail, options), SAVE_EVERY)
    return () => {
      active = false
      clearInterval(timer)
      navigator.geolocation.clearWatch(watch)
    }
  }, [enabled, onPosition, onCenter, onTracking])

  useEffect(() => {
    if (!last) return
    const timer = setTimeout(() => {
      setLast(loadLastPosition())
    }, Math.max(0, last.timestamp + EXPIRES_AFTER - Date.now()))
    return () => clearTimeout(timer)
  }, [last])

  useEffect(() => {
    if (!warningLevel || !position || !(demo ? rememberDemo : remember)) return
    if (Date.now() - position.timestamp >= SAVE_EVERY || (checkpoint && position.timestamp - checkpoint.timestamp < SAVE_EVERY)) return
    if (demo) {
      setDemoLast(position)
      return
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(position))
      setLast(position)
    } catch {
      setRemember(false)
      setShareError('El navegador bloqueó el almacenamiento de la ubicación.')
    }
  }, [demo, remember, rememberDemo, warningLevel, position, checkpoint])

  function simulate(feature: RiskResponse['cells']['features'][number]) {
    const ring = feature.geometry.coordinates[0].slice(0, -1)
    const [lng, lat] = ring.reduce(([x, y], [longitude, latitude]) =>
      [x + longitude / ring.length, y + latitude / ring.length], [0, 0])
    const point = { lat, lng, accuracy: 5, timestamp: Date.now(), simulated: true }
    stop()
    setDemoLast(null)
    setRememberDemo(true)
    setPosition(point)
    onPosition(point)
    onCenter()
  }

  function locate() {
    if (demo) stop()
    if (!navigator.geolocation) {
      setError('La ubicación requiere un navegador compatible y una conexión HTTPS o localhost.')
      return
    }
    if (!demo && position && !error) {
      onCenter()
      return
    }
    centerNext.current = true
    setEnabled(true)
    onTracking(true)
  }

  function stop() {
    setEnabled(false)
    setRemember(false)
    setDemoLast(null)
    onTracking(false)
    setPosition(null)
    onPosition(null)
    setError('')
  }

  function clearLast() {
    setRemember(false)
    try {
      localStorage.removeItem(STORAGE_KEY)
      setLast(null)
      setShareError('')
    } catch {
      setShareError('No se pudo borrar la ubicación guardada.')
    }
  }

  async function share() {
    if (!last) return
    const text = `Última ubicación guardada en VIGIA: ${last.lat.toFixed(6)}, ${last.lng.toFixed(6)} (precisión ±${Math.round(last.accuracy)} m), ${new Date(last.timestamp).toLocaleString('es-CO')}.`
    try {
      if (navigator.share) await navigator.share({ text })
      else if (navigator.clipboard) {
        await navigator.clipboard.writeText(text)
        setShareError('Ubicación copiada.')
      } else setShareError(text)
    } catch (failure) {
      if (!(failure instanceof DOMException && failure.name === 'AbortError')) setShareError(text)
    }
  }

  return (
    <section className="card location-card">
      {mapControlHost && createPortal(
        <div className="map-locate-widget" onPointerDown={event => event.stopPropagation()}
          onDoubleClick={event => event.stopPropagation()} onWheel={event => event.stopPropagation()}>
          <button type="button" className={`map-locate-button${enabled && position && !demo && !error ? ' is-located' : ''}`}
            aria-label={enabled && position && !demo && !error ? 'Centrar en mi ubicación' : 'Mostrar mi ubicación'}
            title={enabled && !position && !error ? 'Buscando tu ubicación…' : 'Centrar el mapa en mi ubicación'}
            aria-busy={enabled && !position && !error} disabled={enabled && !position && !error}
            aria-describedby={error ? 'map-location-error' : undefined}
            onClick={event => { event.stopPropagation(); locate() }}>
            {enabled && !position && !error ? <LoaderCircle className="map-location-spinner" size={23} aria-hidden="true" /> : <LocateFixed size={23} aria-hidden="true" />}
          </button>
          {enabled && !position && !error && <span className="map-location-caption" role="status">Buscando ubicación…</span>}
          {error && <span className="map-location-caption map-location-error" id="map-location-error" role="status">{error}</span>}
        </div>, mapControlHost,
      )}
      <h2>Mi ubicación</h2>
      <p className="muted small">Usa el botón de ubicación sobre el mapa para centrarte.</p>
      {enabled && <div className="location-actions"><button className="button" type="button" onClick={stop}>Detener ubicación</button></div>}
      <details className="location-demo">
        <summary>Simular ubicación</summary>
        <p className="muted small">Prueba el aviso y el checkpoint con una cuadra del mapa. El punto es ficticio y el checkpoint de prueba se guarda solo en esta pestaña.</p>
        <div className="location-actions">
          {DEMO_LEVELS.map((riskLevel, index) => {
            const target = demoCells[index]
            return <button className="button" key={riskLevel} type="button" disabled={!target} onClick={() => target && simulate(target)}>Probar riesgo {riskLevel}</button>
          })}
          {demo && <button className="button" type="button" onClick={stop}>Salir de la prueba</button>}
        </div>
        {demonstrationRisk && !demoCells[2] && (
          <button className="button" type="button" onClick={onDemonstrateRain}>Simular lluvia para habilitar riesgo alto</button>
        )}
      </details>
      {enabled && !position && !error && <p className="small" role="status">Buscando tu ubicación…</p>}
      {error && <p className="small" role="status">{error}</p>}
      {warningLevel && (
        <div className={`location-warning warning-${warningLevel}`} role={warningLevel === 'alto' ? 'alert' : 'status'}>
          {warning}
        </div>
      )}
      {warningLevel && mapWarningHost && createPortal(
        <div className={`location-warning warning-${warningLevel}`} aria-hidden="true">{warning}</div>,
        mapWarningHost,
      )}
      {locationReady && position && !warningLevel && (
        <p className={`location-status location-${level ?? 'unknown'}`} role="status">
          {demo && <strong>Ubicación simulada · </strong>}
          {!evaluatedRisk ? 'Evaluando el riesgo…'
            : position.accuracy > 100 ? 'La ubicación tiene poca precisión para evaluar tu cuadra.'
            : level === 'bajo' ? 'Riesgo bajo de deslizamiento en tu ubicación estimada.'
            : 'Tu ubicación estimada está fuera de las celdas evaluadas.'}
        </p>
      )}
      {enabled && (
        <label className="location-consent">
          <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
          Guardar mi última ubicación en riesgo medio o alto
        </label>
      )}
      {demo && (
        <label className="location-consent">
          <input type="checkbox" checked={rememberDemo} onChange={(event) => setRememberDemo(event.target.checked)} />
          Guardar checkpoint de prueba en riesgo medio o alto
        </label>
      )}
      {checkpoint && (
        <p className="small" role="status">
          <strong>{demo ? 'Checkpoint de prueba guardado' : 'Última ubicación guardada'}</strong>
          {' · '}{new Date(checkpoint.timestamp).toLocaleTimeString('es-CO')}
          {demo && <><br />{checkpoint.lat.toFixed(5)}, {checkpoint.lng.toFixed(5)}</>}
        </p>
      )}
      {!demo && (enabled || last) && <p className="muted small">Se actualiza como máximo una vez por minuto con el mapa abierto. Se guarda durante 24 horas en este navegador. Tú decides si la compartes.</p>}
      {last && !demo && (
        <div className="location-actions">
          <button className="button" type="button" onClick={() => void share()}>Compartir ubicación guardada</button>
          <button className="button" type="button" onClick={clearLast}>Borrar</button>
        </div>
      )}
      {shareError && !demo && <p className="small" role="status">{shareError}</p>}
    </section>
  )
}
