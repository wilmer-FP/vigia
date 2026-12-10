import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Bot, Camera, CheckCheck, ChevronRight, LoaderCircle, MapPin, MessageCircle, RotateCcw, Send, X } from 'lucide-react'
import { fetchBarrios, fetchConfig, postReport, type AppConfig, type Barrios } from './api'
import './chat.css'

type Message = { id: number; who: 'bot' | 'user'; text: string; photo?: string; mapHref?: string }
const WELCOME = 'Hola, soy GeoAlertaBot, el canal de reportes de Vigía. Ayúdanos a vigilar las laderas de Pamplona.\n\n1. Envíame una foto de un derrumbe, inundación o incendio.\n2. Dime en qué barrio está, con los botones o compartiendo tu ubicación.\n\nSolo guardamos la foto, el lugar y la hora; no guardamos quién la envía.'
const ASK_LOCATION = '¿En qué barrio está? Elige uno o comparte tu ubicación para marcar la cuadra exacta.'
const TTL = 15 * 60 * 1000

export function GeoChat({ config, barrios }: { config: AppConfig | null; barrios: Barrios | null }) {
  const [open, setOpen] = useState(false)
  const [messages, setMessages] = useState<Message[]>([{ id: 0, who: 'bot', text: WELCOME }])
  const [draft, setDraft] = useState('')
  const [photo, setPhoto] = useState<{ file: File; received: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [locationBusy, setLocationBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [readyConfig, setReadyConfig] = useState(config)
  const [readyBarrios, setReadyBarrios] = useState(barrios)
  const [loadError, setLoadError] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const history = useRef<HTMLDivElement>(null)
  const urls = useRef<string[]>([])
  const serial = useRef(1)
  const inFlight = useRef(false)
  const pendingPhoto = useRef(photo)
  const locked = busy || locationBusy
  const cfg = readyConfig ?? config
  const areas = readyBarrios ?? barrios

  function add(who: Message['who'], text: string, extra: Partial<Message> = {}) {
    setMessages(current => [...current, { id: serial.current++, who, text, ...extra }])
  }

  useEffect(() => { pendingPhoto.current = photo }, [photo])
  useEffect(() => () => { urls.current.forEach(url => URL.revokeObjectURL(url)) }, [])
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    Promise.all([fetchConfig(controller.signal), fetchBarrios(controller.signal)])
      .then(([nextConfig, nextBarrios]) => { setReadyConfig(nextConfig); setReadyBarrios(nextBarrios) })
      .catch(() => { if (!controller.signal.aborted) setLoadError(true) })
    return () => controller.abort()
  }, [open])

  useEffect(() => {
    if (!open) return
    const element = dialog.current!
    const previous = document.activeElement as HTMLElement | null
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    element.showModal()
    return () => { element.close(); document.body.style.overflow = overflow; previous?.focus() }
  }, [open])

  useEffect(() => {
    if (!open) return
    const viewport = window.visualViewport
    const element = dialog.current!
    const syncSize = () => {
      element.style.setProperty('--chat-viewport-height', `${viewport?.height ?? window.innerHeight}px`)
      element.style.setProperty('--chat-viewport-top', `${viewport?.offsetTop ?? 0}px`)
    }
    syncSize()
    viewport?.addEventListener('resize', syncSize)
    viewport?.addEventListener('scroll', syncSize)
    window.addEventListener('resize', syncSize)
    return () => {
      viewport?.removeEventListener('resize', syncSize)
      viewport?.removeEventListener('scroll', syncSize)
      window.removeEventListener('resize', syncSize)
      element.style.removeProperty('--chat-viewport-height')
      element.style.removeProperty('--chat-viewport-top')
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    history.current?.scrollTo({ top: history.current.scrollHeight, behavior: reduced ? 'instant' : 'smooth' })
  }, [messages, busy, open])

  function selectPhoto(file?: File) {
    if (!file || locked) return
    setNotice('')
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      setNotice('Formato no admitido; usa JPG, PNG o WEBP.'); return
    }
    if (!file.size || file.size > 8 * 1024 * 1024) {
      setNotice(file.size ? 'La foto supera 8 MB. Envía una más liviana.' : 'La imagen está vacía.'); return
    }
    const preview = URL.createObjectURL(file)
    urls.current.push(preview)
    setPhoto({ file, received: Date.now() })
    add('user', 'Foto del lugar', { photo: preview })
    add('bot', ASK_LOCATION)
  }

  async function submit(barrioId: string, label: string, location?: { lat: number; lon: number }) {
    if (inFlight.current) return
    const pending = pendingPhoto.current
    if (!pending || Date.now() - pending.received > TTL) {
      setPhoto(null); add('bot', 'Primero envíame una foto del lugar.'); return
    }
    inFlight.current = true
    setBusy(true); setNotice('')
    add('user', label)
    try {
      const result = await postReport(pending.file, barrioId, location)
      const visible = ['confirmado', 'no_prevista', 'reportado'].includes(result.report.result)
      add('bot', result.message, visible ? { mapHref: `/mapa/?reporte=${result.report.id}` } : {})
      setPhoto(null)
    } catch (error) {
      const message = error instanceof Error && error.name !== 'AbortError' && error.name !== 'TypeError'
        ? error.message : 'El servicio no está disponible en este momento. Intenta de nuevo en un rato.'
      add('bot', message + '\nPuedes volver a elegir el barrio para intentarlo de nuevo.')
    } finally { inFlight.current = false; setBusy(false) }
  }

  function shareLocation() {
    if (!navigator.geolocation) { setNotice('Tu navegador no permite compartir ubicación. Elige el barrio.'); return }
    setLocationBusy(true); setNotice('')
    navigator.geolocation.getCurrentPosition(position => {
      setLocationBusy(false)
      void submit('', 'Ubicación compartida', { lat: position.coords.latitude, lon: position.coords.longitude })
    }, () => {
      setLocationBusy(false); setNotice('No pudimos obtener tu ubicación. Puedes elegir el barrio con los botones.')
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 })
  }

  function textMessage(event: FormEvent) {
    event.preventDefault()
    if (!draft.trim() || locked) return
    const text = draft.trim(); setDraft(''); add('user', text)
    if (['/start', '/ayuda', 'ayuda'].includes(text.toLowerCase())) add('bot', WELCOME)
    else add('bot', photo ? ASK_LOCATION : 'Primero envíame una foto del lugar.')
  }

  function restart() {
    urls.current.forEach(url => URL.revokeObjectURL(url)); urls.current = []
    setPhoto(null); setNotice(''); setDraft('')
    setMessages([{ id: serial.current++, who: 'bot', text: WELCOME }])
  }

  return <>
    <button className="chat-launcher" type="button" aria-label="Hablar con GeoAlertaBot" aria-haspopup="dialog"
      aria-expanded={open} aria-controls="geo-chat" onClick={() => { setLoadError(false); setOpen(true) }}>
      <MessageCircle size={23} aria-hidden="true" /><span>Hablar con GeoAlertaBot</span><span className="chat-launcher-dot" />
    </button>
    <dialog ref={dialog} id="geo-chat" className="geo-chat" aria-labelledby="geo-chat-title"
      onCancel={event => { event.preventDefault(); setOpen(false) }}
      onClick={event => { if (event.target === event.currentTarget) setOpen(false) }}>
      <div className="chat-panel">
        <header className="chat-header">
          <span className="chat-avatar"><Bot size={26} aria-hidden="true" /></span>
          <div><h2 id="geo-chat-title">GeoAlertaBot</h2><p>Reportes ambientales · Pamplona</p></div>
          <button type="button" disabled={locked} onClick={restart} aria-label="Nueva conversación" title="Nueva conversación"><RotateCcw size={18} /></button>
          <button type="button" autoFocus onClick={() => setOpen(false)} aria-label="Cerrar chat"><X size={22} /></button>
        </header>
        <div ref={history} className="chat-history" role="log" aria-live="polite" aria-relevant="additions" aria-label="Conversación con GeoAlertaBot">
          <div className="chat-date">FOTOS QUE AYUDAN A CUIDAR TU BARRIO</div>
          {messages.map(message => <div key={message.id} className={`chat-message chat-${message.who}`}>
            {message.who === 'bot' && <span className="chat-mini-avatar"><Bot size={15} aria-hidden="true" /></span>}
            <div className="chat-bubble">
              {message.photo && <img className="chat-photo" src={message.photo} alt="Vista previa de tu foto del lugar" />}
              <p>{message.text}</p>
              {message.mapHref && <a className="chat-map-link" href={message.mapHref}><MapPin size={16} aria-hidden="true" />Ver en el mapa<ChevronRight size={15} /></a>}
              {message.who === 'user' && <CheckCheck className="chat-check" size={14} aria-label="Recibido en el chat" />}
            </div>
          </div>)}
          {busy && <div className="chat-message chat-bot"><span className="chat-mini-avatar"><Bot size={15} /></span><div className="chat-bubble chat-analyzing" role="status"><LoaderCircle size={17} className="chat-spin" />Analizando la foto…</div></div>}
        </div>
        <div className="chat-bottom">
          {loadError && <p className="chat-notice" role="status">No pudimos conectar con el servicio. Cierra y vuelve a abrir el chat para reintentar.</p>}
          {!cfg && !loadError && <p className="chat-notice" role="status">Conectando con el servicio…</p>}
          {cfg && !cfg.web_reports_enabled && <p className="chat-notice" role="status">Los reportes web están desactivados.{cfg.bot_url && <> Puedes <a href={cfg.bot_url} target="_blank" rel="noreferrer">reportar por Telegram</a>.</>}</p>}
          {photo && cfg?.web_reports_enabled && <div className="chat-location-step">
            <span>ELIGE EL BARRIO DE LA FOTO</span>
            <div className="chat-neighborhoods">{areas?.features.map(area => <button type="button" key={area.properties.barrio_id} disabled={locked}
              onClick={() => void submit(area.properties.barrio_id, area.properties.name)}><MapPin size={14} />{area.properties.name}</button>)}</div>
            <button className="chat-location" type="button" disabled={locked} onClick={shareLocation}><MapPin size={15} />{locationBusy ? 'Buscando ubicación…' : 'Compartir mi ubicación'}</button>
          </div>}
          {notice && <p className="chat-notice" role="status">{notice}</p>}
          {!photo && cfg?.web_reports_enabled && <button className="chat-start" type="button" disabled={locked || !areas} onClick={() => fileInput.current?.click()}><Camera size={18} />Enviar una foto para reportar<ChevronRight size={16} /></button>}
          <form className="chat-composer" onSubmit={textMessage}>
            <input ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp" aria-label="Adjuntar foto del lugar" hidden
              onChange={event => { selectPhoto(event.target.files?.[0]); event.target.value = '' }} />
            <button type="button" className="chat-attach" aria-label="Adjuntar foto" disabled={locked || !cfg?.web_reports_enabled || !areas} onClick={() => fileInput.current?.click()}><Camera size={20} /></button>
            <input aria-label="Mensaje para GeoAlertaBot" placeholder="Escribe un mensaje…" value={draft} maxLength={500} disabled={locked} onChange={event => setDraft(event.target.value)} />
            <button type="submit" className="chat-send" aria-label="Enviar mensaje" disabled={locked || !draft.trim()}><Send size={18} /></button>
          </form>
          <p className="chat-footnote">Foto → barrio → resultado del modelo. En una emergencia, llama al <b>123</b>.</p>
        </div>
      </div>
    </dialog>
  </>
}
