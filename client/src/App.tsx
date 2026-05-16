import { useCallback, useEffect, useMemo, useState } from 'react'
import { SceneBackground } from './components/SceneBackground'

const API_BASE = import.meta.env.VITE_API_BASE ?? ''

function looksLikeYouTubeUrl(s: string) {
  return /youtube\.com|youtu\.be/i.test(s)
}

function parseFilenameFromCD(cd: string | null): string | undefined {
  if (!cd) return undefined
  const star = cd.match(/filename\*=UTF-8''([^;]+)/i)
  if (star?.[1]) return decodeURIComponent(star[1].trim())
  const q = cd.match(/filename="([^"]+)"/i)
  if (q?.[1]) return q[1]
  const u = cd.match(/filename=([^;]+)/i)
  if (u?.[1]) return u[1].trim()
  return undefined
}

/** Respuesta POST /api/analyze */
interface AnalyzePayload {
  title: string
  duration: number
  thumbnail?: string | null
  video: Record<
    string,
    {
      height: number
      estimatedBytes: number | null
      formatIdVideo: string
      formatIdAudio: string
    } | null
  >
  audio: Record<string, { estimatedBytes: number | null } | null>
  bestaudioFormatId: string | null
}

interface AnalysisState {
  url: string
  data: AnalyzePayload
}

/** Muestra ≈ tamaño compacto */
function formatBytesApprox(n: number | null): string {
  if (n == null || Number.isNaN(n) || n <= 0) return '~ ?'
  const u = ['B', 'KB', 'MB', 'GB']
  let v = n
  let i = 0
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024
    i++
  }
  return `≈ ${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${u[i]}`
}

type ProgressPayload = {
  status: string
  percent: number
  phase: string
  error?: string | null
  etaSeconds?: number | null
  speedLabel?: string | null
}

function formatRemainSpanish(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  if (seconds < 90) return `~${Math.round(seconds)} s restantes`
  if (seconds < 7200) return `~${Math.max(1, Math.round(seconds / 60))} min restantes`
  return `~${(seconds / 3600).toFixed(1)} h`
}

const PHASE_LABELS: Record<string, string> = {
  starting: 'Iniciando…',
  downloading: 'Descargando…',
  merging: 'Fusionando audio/vídeo…',
  done: 'Listo',
}

export default function App() {
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [busyMeta, setBusyMeta] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [analysis, setAnalysis] = useState<AnalysisState | null>(null)
  const [analyzing, setAnalyzing] = useState(false)
  const [ytOk, setYtOk] = useState<boolean | null>(null)
  const [ffmpegOk, setFfmpegOk] = useState<boolean | null>(null)
  const [downloadPct, setDownloadPct] = useState<number | null>(null)

  useEffect(() => {
    fetch(`${API_BASE}/api/health`)
      .then((r) => r.json())
      .then((d: { ok?: boolean; ffmpeg?: { ok?: boolean } }) => {
        setYtOk(!!d.ok)
        setFfmpegOk(typeof d.ffmpeg?.ok === 'boolean' ? d.ffmpeg.ok : null)
      })
      .catch(() => {
        setYtOk(false)
        setFfmpegOk(false)
      })
  }, [])

  useEffect(() => {
    const t = url.trim()
    setAnalysis((a) => (a && a.url !== t ? null : a))
  }, [url])

  const analyzedForCurrentUrl = useMemo(
    () => !!(analysis?.url?.trim() && analysis.url.trim() === url.trim()),
    [analysis, url],
  )

  const pasteClipboard = useCallback(async () => {
    setError(null)
    try {
      const t = await navigator.clipboard.readText()
      if (t && looksLikeYouTubeUrl(t)) setUrl(t.trim())
      else setError('El portapapeles no contiene un enlace reconocible de YouTube.')
    } catch {
      setError('No se pudo leer el portapapeles (permiso denegado).')
    }
  }, [])

  useEffect(() => {
    const onFocus = () => {
      void (async () => {
        try {
          const t = await navigator.clipboard.readText()
          if (t && looksLikeYouTubeUrl(t) && t.trim() !== url.trim()) {
            setUrl(t.trim())
          }
        } catch {
          /* ignorar */
        }
      })()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [url])

  const analyze = async () => {
    setError(null)
    if (!url.trim()) {
      setError('Pega o escribe la URL del video.')
      return
    }
    if (!looksLikeYouTubeUrl(url)) {
      setError('La URL no parece ser de YouTube.')
      return
    }
    setAnalyzing(true)
    setAnalysis(null)
    try {
      const res = await fetch(`${API_BASE}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url.trim() }),
      })
      const j = (await res.json()) as { error?: string } & AnalyzePayload
      if (!res.ok) throw new Error(j.error || `Error ${res.status}`)
      setAnalysis({ url: url.trim(), data: j })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo analizar.')
    } finally {
      setAnalyzing(false)
    }
  }

  const pollProgress = async (jobId: string): Promise<void> => {
    const deadline = Date.now() + 3_600_000
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 220))
      const res = await fetch(`${API_BASE}/api/download/progress/${jobId}`)
      if (!res.ok) throw new Error('No se leyó el progreso de la descarga')
      const p = (await res.json()) as ProgressPayload & { error?: string }
      setDownloadPct(Math.round(Number(p.percent) || 0))
      let line = PHASE_LABELS[p.phase] ?? p.phase
      if (p.phase === 'downloading') {
        const eta = formatRemainSpanish(Number(p.etaSeconds))
        if (eta) line = `${line} ${eta}`
        if (p.speedLabel) line = `${line} · ${p.speedLabel}`
      }
      setBusyMeta(line)
      if (p.status === 'error') throw new Error((p.error ?? undefined) || 'Fallo la descarga')
      if (p.status === 'done') return
    }
    throw new Error('Tiempo de espera agotado durante la descarga')
  }

  const downloadViaJob = async (body: Record<string, unknown>) => {
    setError(null)
    setDownloadPct(0)
    setBusy(true)

    try {
      const start = await fetch(`${API_BASE}/api/download/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const st = (await start.json()) as { jobId?: string; error?: string }
      if (!start.ok || !st.jobId) throw new Error(st.error || `No se inició (${start.status})`)

      await pollProgress(st.jobId)

      const fileRes = await fetch(`${API_BASE}/api/download/file/${st.jobId}`)
      if (!fileRes.ok) {
        const j = await fileRes.json().catch(() => ({}))
        throw new Error((j as { error?: string }).error || 'No se obtuvo el archivo')
      }
      const filename =
        parseFilenameFromCD(fileRes.headers.get('Content-Disposition')) ?? 'descarga'
      setBusyMeta('Guardando en disco…')
      const blob = await fileRes.blob()
      const a = document.createElement('a')
      const href = URL.createObjectURL(blob)
      a.href = href
      a.download = filename
      a.rel = 'noopener'
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(href)
      setBusyMeta(null)
      setDownloadPct(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Fallo la descarga')
      setBusyMeta(null)
      setDownloadPct(null)
    } finally {
      setBusy(false)
    }
  }

  const canPickQuality =
    ytOk !== false && ffmpegOk !== false && analyzedForCurrentUrl && !analyzing && !busy && analysis != null

  const btnClass =
    'rounded-xl border border-slate-700/80 bg-slate-800/60 px-4 py-3 text-left text-sm font-medium text-slate-100 shadow-inner shadow-black/20 transition hover:border-indigo-500/50 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-35'

  return (
    <div className="relative min-h-svh overflow-x-hidden bg-slate-950 text-slate-100">
      <SceneBackground />
      <div className="relative z-10 mx-auto flex min-h-svh max-w-3xl flex-col gap-8 px-4 py-10">
        <header className="space-y-2 text-center sm:text-left">
          <p className="text-xs tracking-[0.2em] text-indigo-300/90 uppercase">Local · YouTube</p>
          <h1 className="text-3xl font-semibold tracking-tight text-white sm:text-4xl">Descargas MP4 y MP3</h1>
          <p className="text-sm text-slate-400">
            Primero <span className="text-indigo-200">analiza el enlace</span> para conocer tamaños aproximados; luego elige formato. Necesitas{' '}
            <span className="text-slate-300">yt-dlp</span> y <span className="text-slate-300">FFmpeg</span> para fusión MP4 y MP3.
          </p>
          {ytOk === false && (
            <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
              La comprobación ocurre en el <span className="text-slate-200">servidor Express</span> (puerto 8787 que usa el proxy), no dentro de esta
              carpeta del proyecto. Si en tu PowerShell <code className="rounded bg-slate-900 px-1">py -m yt_dlp --version</code> muestra una versión,
              cierra Cursor, ábrelo de nuevo y ejecuta <code className="rounded bg-slate-900 px-1">npm run dev</code> desde su terminal; o define{' '}
              <code className="rounded bg-slate-900 px-1">YT_DLP_PATH</code> con la ruta a{' '}
              <code className="rounded bg-slate-900 px-1">yt-dlp.exe</code>.
            </p>
          )}
          {ffmpegOk === false && ytOk !== false && (
            <p className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
              FFmpeg o ffprobe no son visibles para el servidor (misma causa que con yt-dlp: PATH distinto en Cursor). Para MP4 y MP3 necesitas ambos
              en una carpeta accesible: <code className="rounded bg-slate-950 px-1">winget install FFmpeg</code>, o define{' '}
              <code className="rounded bg-slate-950 px-1">FFMPEG_PATH</code> con la ruta a{' '}
              <code className="rounded bg-slate-950 px-1">ffmpeg.exe</code> (idealmente junto a{' '}
              <code className="rounded bg-slate-950 px-1">ffprobe.exe</code>
              ), cierra el editor y reinicia <code className="rounded bg-slate-950 px-1">npm run dev</code>.
            </p>
          )}
        </header>

        <section className="rounded-2xl border border-slate-800 bg-slate-900/55 p-5 shadow-2xl shadow-black/50 backdrop-blur-md">
          <label className="block text-xs font-medium tracking-wider text-slate-400 uppercase">URL del video</label>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row">
            <input
              className="w-full flex-1 rounded-xl border border-slate-700 bg-slate-950/80 px-4 py-3 text-sm text-slate-100 outline-none transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/30 focus:outline-none"
              placeholder="https://www.youtube.com/watch?v=…"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              spellCheck={false}
            />
            <button type="button" className={`${btnClass} shrink-0 px-5 text-center`} onClick={pasteClipboard} disabled={busy}>
              Pegar URL
            </button>
          </div>

          <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center">
            <button
              type="button"
              disabled={busy || analyzing || ytOk === false || ffmpegOk === false || !looksLikeYouTubeUrl(url)}
              className={`${btnClass} flex-1 text-center`}
              onClick={() => void analyze()}
            >
              {analyzing ? 'Analizando tamaños…' : 'Analizar video'}
            </button>
            {analysis?.data.thumbnail ? (
              <img
                src={analysis.data.thumbnail}
                alt=""
                width={144}
                height={81}
                className="mx-auto shrink-0 rounded-lg border border-slate-700 object-cover sm:mx-0"
              />
            ) : null}
          </div>

          {analysis && analyzedForCurrentUrl && (
            <p className="mt-4 text-xs text-slate-400">
              <span className="text-slate-200">{analysis.data.title}</span>{' '}
              {analysis.data.duration > 0 && (
                <span className="text-slate-500">
                  {' '}
                  · duración del vídeo ~{Math.ceil(analysis.data.duration / 60)} min (no es el tiempo de descarga)
                </span>
              )}
            </p>
          )}

          {busy ? (
            <div className="mt-4 rounded-xl border border-slate-700/80 bg-slate-950/60 p-3">
              <div className="mb-1 flex justify-between text-xs text-slate-400">
                <span>{busyMeta ?? 'Procesando…'}</span>
                {downloadPct != null ? <span>{downloadPct}%</span> : null}
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-slate-800">
                <div
                  className="h-full rounded-full bg-indigo-500 transition-[width] duration-200 ease-out"
                  style={{ width: `${Math.min(100, downloadPct ?? 0)}%` }}
                />
              </div>
            </div>
          ) : null}

          {(error ?? null) !== null ? (
            <div className="mt-3 text-sm">
              <p className="text-rose-300">{error}</p>
            </div>
          ) : null}
        </section>

        <section className="grid gap-6 lg:grid-cols-2">
          <div className={`rounded-2xl border bg-slate-900/35 p-5 backdrop-blur-md ${!canPickQuality ? 'border-slate-800/70 opacity-60' : 'border-slate-800'}`}>
            <h2 className="text-lg font-semibold text-white">Video con audio</h2>
            <p className="mt-1 text-xs text-slate-500">
              MP4 fijando pista vídeo+pista audio concretas (corrige archivo solo-audio antes). Tamaños aproximados tras analizar.
            </p>
            <div className="mt-4 grid grid-cols-2 gap-2">
              {([1080, 720, 480, 360] as const).map((h) => {
                const meta = analysis?.data.video[String(h)] ?? null
                const ok = !!(meta?.formatIdVideo && meta?.formatIdAudio)
                return (
                  <button
                    key={h}
                    type="button"
                    disabled={!canPickQuality || !ok}
                    title={ok ? `${formatBytesApprox(meta?.estimatedBytes ?? null)} tras fusionar` : 'Sin este modo en esta URL'}
                    className={btnClass}
                    onClick={() =>
                      void downloadViaJob({
                        url: url.trim(),
                        kind: 'video',
                        height: h,
                        formatIdVideo: meta?.formatIdVideo,
                        formatIdAudio: meta?.formatIdAudio,
                      })
                    }
                  >
                    <span className="block text-lg font-semibold text-white">{h}p</span>
                    <span className="text-[11px] leading-tight text-slate-400">
                      vid {meta?.height ?? '—'}px ·{' '}
                      <span className="text-emerald-500/95">{canPickQuality ? formatBytesApprox(meta?.estimatedBytes ?? null) : '―'}</span>
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          <div className={`rounded-2xl border bg-slate-900/35 p-5 backdrop-blur-md ${!canPickQuality ? 'border-slate-800/70 opacity-60' : 'border-slate-800'}`}>
            <h2 className="text-lg font-semibold text-white">Solo audio</h2>
            <p className="mt-1 text-xs text-slate-500">
              MP3 reencodificado. Tamaño ≈ duración × bitrate (tras analizar usa la mejor pista de audio de YouTube).
            </p>
            <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-3">
              {([320, 160, 128] as const).map((k) => {
                const meta = analysis?.data.audio[String(k)] ?? null
                const hasAudio = !!(analysis?.data.bestaudioFormatId && meta)
                return (
                  <button
                    key={k}
                    type="button"
                    disabled={!canPickQuality || !hasAudio}
                    className={btnClass}
                    onClick={() =>
                      void downloadViaJob({
                        url: url.trim(),
                        kind: 'audio',
                        kbps: k,
                        bestaudioFormatId: analysis?.data.bestaudioFormatId ?? '',
                      })
                    }
                  >
                    <span className="block text-lg font-semibold text-white">{k} kb/s</span>
                    <span className="text-[11px] text-slate-400">
                      {canPickQuality && meta?.estimatedBytes != null ? formatBytesApprox(meta.estimatedBytes) : '―'}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        </section>

        <footer className="mt-auto pb-8 text-center text-[11px] text-slate-600">
          Uso personal y responsable. Durante la descarga, ETA y velocidad salen del propio yt-dlp y cambian según tu conexión; el tamaño antes de empezar
          es sólo orientativo (no tiempo).
        </footer>
      </div>
    </div>
  )
}
