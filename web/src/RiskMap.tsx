import { useEffect, useRef } from 'react'
import L from 'leaflet'
import type { MapPosition } from './citizen/LocationCard'
import type { Barrios, Level, Report, RiskResponse } from './api'
import { EVENT_PIN_URLS } from './eventIconPaths'
import { formatConfidence, LABEL_TEXT, RESULT_TEXT } from './labels'

const LEVEL_COLORS: Record<Level, string> = {
  bajo: '#2E7D4F',
  medio: '#F2C14E',
  alto: '#B3361F',
}

const PAMPLONA_CENTER: L.LatLngExpression = [7.3765, -72.6495]
const MAX_ZOOM = 19
// Esri has real imagery of Pamplona up to zoom 18; above that it returns placeholder tiles,
// so zoom-18 tiles are enlarged instead of requesting missing ones.
const SATELLITE_NATIVE_ZOOM = 18

export interface MapLayers {
  cells: boolean
  reports: boolean
  barrios: boolean
}

interface Props {
  barrios: Barrios | null
  risk: RiskResponse | null
  reports: Report[]
  newReportIds?: ReadonlySet<number>
  selectedCellId: string | null
  onSelectCell: (cellId: string) => void
  layers?: MapLayers
  position?: MapPosition | null
  locationFocus?: number
  /** Changing the nonce flies the map to the cell, even if it is the same cell again. */
  focus?: { cellId: string; nonce: number } | null
}

const NO_NEW_REPORTS: ReadonlySet<number> = new Set()
const ALL_LAYERS: MapLayers = { cells: true, reports: true, barrios: true }

function toggle(map: L.Map, layer: L.Layer | null, visible: boolean) {
  if (!layer) return
  if (visible && !map.hasLayer(layer)) layer.addTo(map)
  if (!visible && map.hasLayer(layer)) layer.remove()
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

function reportPopup(report: Report, isNew: boolean): string {
  const when = new Date(report.created_at).toLocaleString('es-CO', { timeZone: 'America/Bogota' })
  const severity = report.severity === 'grave' ? 'Grave' : report.severity === 'leve' ? 'Leve' : 'Sin estimación'
  return `
    <div class="report-popup map-report-preview">
      <img src="${escapeHtml(report.photo_url)}" alt="Foto del reporte en ${escapeHtml(report.barrio)}" />
      <div class="map-report-preview-body">
        ${isNew ? '<span class="map-report-new">Nueva alerta</span>' : ''}
        <strong>${LABEL_TEXT[report.label]}</strong>
        <span>${escapeHtml(report.barrio)} · ${escapeHtml(when)}</span>
        <span class="chip result-${report.result}">${RESULT_TEXT[report.result]}</span>
        <dl>
          <dt>Confianza de la IA</dt><dd>${formatConfidence(report.confidence)}</dd>
          <dt>Gravedad estimada</dt><dd>${severity}</dd>
          <dt>Riesgo al reportar</dt><dd>${report.predicted_level}</dd>
        </dl>
      </div>
    </div>`
}

export function RiskMap({
  barrios,
  risk,
  reports,
  newReportIds = NO_NEW_REPORTS,
  selectedCellId,
  onSelectCell,
  layers = ALL_LAYERS,
  focus = null,
  position = null,
  locationFocus = 0,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<L.Map | null>(null)
  const lastLocationFocus = useRef(0)
  const barrioLayerRef = useRef<L.GeoJSON | null>(null)
  const cellLayerRef = useRef<L.GeoJSON | null>(null)
  const reportLayerRef = useRef<L.LayerGroup | null>(null)
  const onSelectRef = useRef(onSelectCell)
  const layersRef = useRef(layers)
  const cellCentersRef = useRef(new Map<string, L.LatLngBounds>())

  useEffect(() => {
    onSelectRef.current = onSelectCell
  }, [onSelectCell])

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return
    const map = L.map(containerRef.current, { zoomControl: true, maxZoom: MAX_ZOOM }).setView(
      PAMPLONA_CENTER,
      15,
    )
    const streets = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: MAX_ZOOM,
      attribution: '&copy; colaboradores de OpenStreetMap',
    })
    const satellite = L.layerGroup([
      L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        {
          maxZoom: MAX_ZOOM,
          maxNativeZoom: SATELLITE_NATIVE_ZOOM,
          attribution: 'Imágenes &copy; Esri, Maxar, Earthstar Geographics',
        },
      ),
      L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
        { maxZoom: MAX_ZOOM, maxNativeZoom: SATELLITE_NATIVE_ZOOM },
      ),
    ])
    satellite.addTo(map)
    L.control.layers({ Satélite: satellite, Calles: streets }, {}, { position: 'topright' }).addTo(map)
    reportLayerRef.current = L.layerGroup().addTo(map)
    mapRef.current = map
    const observer = new ResizeObserver(() => map.invalidateSize({ pan: false }))
    observer.observe(containerRef.current!)
    return () => {
      observer.disconnect()
      map.remove()
      mapRef.current = null
    }
  }, [])

  useEffect(() => {
    const map = mapRef.current
    if (!map || !barrios) return
    barrioLayerRef.current?.remove()
    const layer = L.geoJSON(barrios, {
      style: { color: '#FBFAF6', weight: 2, fill: false, dashArray: '6 4' },
      onEachFeature: (feature, featureLayer) => {
        featureLayer.bindTooltip(feature.properties.name, {
          permanent: true,
          direction: 'center',
          className: 'barrio-label',
        })
      },
    })
    barrioLayerRef.current = layer
    toggle(map, layer, layersRef.current.barrios)
    map.fitBounds(layer.getBounds(), { padding: [40, 40] })
  }, [barrios])

  useEffect(() => {
    const map = mapRef.current
    if (!map || !risk) return
    cellLayerRef.current?.remove()
    const bounds = new Map<string, L.LatLngBounds>()
    const layer = L.geoJSON(risk.cells, {
      style: (feature) => {
        const props = feature?.properties
        const level = props?.risk_level as Level
        const selected = props?.cell_id === selectedCellId
        return {
          color: selected || props?.reported_event ? '#13211C' : LEVEL_COLORS[level],
          weight: selected || props?.reported_event ? 3 : props?.raised_by_report ? 2 : 0.5,
          dashArray: props?.raised_by_report ? '4 3' : undefined,
          fillColor: LEVEL_COLORS[level],
          fillOpacity: props?.reported_event ? 0.8 : level === 'bajo' ? 0.25 : 0.55,
        }
      },
      onEachFeature: (feature, featureLayer) => {
        const props = feature.properties
        const note = props.reported_event
          ? ' · evento reportado'
          : props.raised_by_report
            ? ' · subió por un reporte cercano'
            : ''
        bounds.set(props.cell_id, (featureLayer as L.Polygon).getBounds())
        featureLayer.on('click', () => onSelectRef.current(props.cell_id))
        featureLayer.bindTooltip(`Riesgo de deslizamiento ${props.risk_level}${note}`, {
          sticky: true,
        })
      },
    })
    cellLayerRef.current = layer
    toggle(map, layer, layersRef.current.cells)
    cellCentersRef.current = bounds
    barrioLayerRef.current?.bringToFront()
  }, [risk, selectedCellId])

  useEffect(() => {
    const group = reportLayerRef.current
    if (!group || !risk) return
    group.clearLayers()
    const centers = new Map<string, L.LatLng>()
    for (const feature of risk.cells.features) {
      centers.set(feature.properties.cell_id, L.geoJSON(feature).getBounds().getCenter())
    }
    for (const report of reports) {
      const center = centers.get(report.cell_id)
      if (!center || report.label === 'ninguno') continue
      const icon = L.icon({
        className: `report-pin pin-${report.label}`,
        iconUrl: EVENT_PIN_URLS[report.label],
        iconSize: [44, 48],
        iconAnchor: [22, 45],
        popupAnchor: [0, -42],
        tooltipAnchor: [0, -38],
      })
      const isNew = newReportIds.has(report.id)
      const details = reportPopup(report, isNew)
      const marker = L.marker(center, { icon, alt: `${LABEL_TEXT[report.label]} en ${report.barrio}` })
        .bindTooltip(details, { className: 'map-report-tooltip', direction: 'top', opacity: 1 })
        .bindPopup(details, { maxWidth: 280 })
        .addTo(group)
      marker.on('popupopen', () => marker.closeTooltip())
      if (isNew) {
        L.marker(center, {
          icon: L.divIcon({ className: 'map-report-alert-dot', iconSize: [13, 13], iconAnchor: [-11, 44] }),
          interactive: false,
          keyboard: false,
          zIndexOffset: 1000,
        }).addTo(group)
      }
    }
  }, [reports, risk, newReportIds])

  useEffect(() => {
    layersRef.current = layers
    const map = mapRef.current
    if (!map) return
    toggle(map, cellLayerRef.current, layers.cells)
    toggle(map, reportLayerRef.current, layers.reports)
    toggle(map, barrioLayerRef.current, layers.barrios)
    barrioLayerRef.current?.bringToFront()
  }, [layers])

  useEffect(() => {
    const map = mapRef.current
    if (!map || !focus) return
    const bounds = cellCentersRef.current.get(focus.cellId)
    if (bounds) map.flyToBounds(bounds, { maxZoom: 18, duration: 0.8 })
  }, [focus])

  useEffect(() => {
    const map = mapRef.current
    if (!map || !position) return
    const point: L.LatLngTuple = [position.lat, position.lng]
    const locationColor = position.simulated ? '#7c3aed' : '#2563eb'
    const location = L.layerGroup([
      L.circle(point, { radius: position.accuracy, color: locationColor, weight: 1, fillOpacity: 0.13, interactive: false }),
      L.circleMarker(point, { radius: 8, color: '#fff', weight: 3, fillColor: locationColor, fillOpacity: 1 })
        .bindTooltip(position.simulated ? 'Ubicación simulada' : 'Tu ubicación estimada', { permanent: position.simulated }),
    ]).addTo(map)
    if (lastLocationFocus.current !== locationFocus) {
      lastLocationFocus.current = locationFocus
      map.flyTo(point, Math.max(17, map.getZoom()), { duration: 0.8 })
    }
    return () => { location.remove() }
  }, [position, locationFocus])

  return <div ref={containerRef} className="map" role="region" aria-label="Mapa de riesgo" />
}
