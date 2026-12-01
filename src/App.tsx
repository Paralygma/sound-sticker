import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AUDIO_MAX_BYTES,
  MAX_SECONDS,
  STICKER_MAX_BYTES,
  audioCandidates,
  buildSticker,
  canEncodeOpus,
  exportAudio,
  recordClip,
} from "./lib/export";
import { composeFrame, STICKER_SIZE, type StickerStyle, type TextPosition } from "./lib/render";

type SourceFile = { file: File; url: string; name: string };

type ResultFile = {
  key: string;
  name: string;
  blob: Blob;
  size: number;
  limit?: number;
  note?: string;
  failed?: boolean;
};

type Busy = { label: string; progress: number };

const POSITIONS: { value: TextPosition; label: string }[] = [
  { value: "top", label: "Üst" },
  { value: "middle", label: "Orta" },
  { value: "bottom", label: "Alt" },
];

const COLORS = ["#ffffff", "#c9f24d", "#ff4d6d", "#ffd84d", "#0b0c0e"];

const fmtSize = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(2)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;

export default function App() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [source, setSource] = useState<SourceFile | null>(null);
  const [duration, setDuration] = useState(0);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [dragging, setDragging] = useState(false);

  const [text, setText] = useState("");
  const [position, setPosition] = useState<TextPosition>("bottom");
  const [fontSize, setFontSize] = useState(44);
  const [color, setColor] = useState("#ffffff");
  const [plate, setPlate] = useState(true);

  const [sound, setSound] = useState(true);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [results, setResults] = useState<ResultFile[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const styleRef = useRef<StickerStyle>({ text, position, fontSize, color, plate });
  styleRef.current = { text, position, fontSize, color, plate };

  const audioLabel = useMemo(() => {
    if (canEncodeOpus()) {
      return "OGG · Opus";
    }
    const first = audioCandidates()[0];
    return first ? first.ext.toUpperCase() : "səs";
  }, []);
  const clipLength = Math.max(0, end - start);
  const ready = Boolean(source) && duration > 0 && clipLength > 0.2 && !busy;

  const loadFile = useCallback((file: File) => {
    if (!file.type.startsWith("video/")) {
      setError("Yalnız video fayllar qəbul olunur (MP4, MOV, WebM).");
      return;
    }
    setError(null);
    setNotice(null);
    setResults([]);
    setPlaying(false);
    setDuration(0);
    setStart(0);
    setEnd(0);
    setText("");
    setSource((prev) => {
      if (prev) {
        URL.revokeObjectURL(prev.url);
      }
      return { file, url: URL.createObjectURL(file), name: file.name };
    });
  }, []);

  const handleMetadata = () => {
    const video = videoRef.current;
    if (!video) {
      return;
    }
    const total = Number.isFinite(video.duration) ? video.duration : 0;
    setDuration(total);
    setStart(0);
    setEnd(Math.min(3, total));
  };

  const reset = () => {
    const video = videoRef.current;
    if (video) {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    setSource((prev) => {
      if (prev) {
        URL.revokeObjectURL(prev.url);
      }
      return null;
    });
    setPlaying(false);
    setResults([]);
    setError(null);
    setNotice(null);
    setDuration(0);
  };

  /* Live preview: draw the composed sticker frame on every animation tick. */
  useEffect(() => {
    if (!source) {
      return;
    }
    let raf = 0;
    const loop = () => {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (video && canvas) {
        const ctx = canvas.getContext("2d");
        if (ctx) {
          composeFrame(ctx, video, styleRef.current);
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [source]);

  /* Keep playback inside the trimmed range. */
  useEffect(() => {
    if (!playing) {
      return;
    }
    let raf = 0;
    const tick = () => {
      const video = videoRef.current;
      if (video && video.currentTime >= end) {
        video.currentTime = start;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, start, end]);

  useEffect(() => {
    const video = videoRef.current;
    if (video) {
      video.muted = !sound;
    }
  }, [sound, source]);

  useEffect(() => {
    if (!duration) {
      return;
    }
    if (end > duration) {
      setEnd(duration);
    }
    if (end - start > MAX_SECONDS) {
      setEnd(Math.min(duration, start + MAX_SECONDS));
    }
    if (start > end - 0.4) {
      setStart(Math.max(0, end - 0.4));
    }
  }, [duration, start, end]);

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) {
      return;
    }
    if (playing) {
      video.pause();
      setPlaying(false);
      return;
    }
    if (video.currentTime < start || video.currentTime >= end) {
      video.currentTime = start;
    }
    video.muted = !sound;
    video
      .play()
      .then(() => setPlaying(true))
      .catch(() => setError("Videonu oxutmaq alınmadı."));
  };

  const download = (result: ResultFile) => {
    const url = URL.createObjectURL(result.blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = result.name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const downloadAll = () => {
    results
      .filter((result) => !result.failed)
      .forEach((result, index) => {
        window.setTimeout(() => download(result), index * 450);
      });
  };

  const handleExport = async () => {
    const video = videoRef.current;
    if (!video || busy || !source) {
      return;
    }
    video.pause();
    setPlaying(false);
    setBusy({ label: "hazırlanır", progress: 0 });
    setError(null);
    setNotice(null);
    setResults([]);
    const collected: ResultFile[] = [];

    try {
      const sticker = await buildSticker(video, start, end, styleRef.current, (label, ratio) =>
        setBusy({ label, progress: ratio * 0.6 }),
      );
      collected.push({
        key: "sticker",
        name: "sticker.webp",
        blob: sticker.blob,
        size: sticker.blob.size,
        limit: STICKER_MAX_BYTES,
        note: `${sticker.frameCount} kadr · ${sticker.fps.toFixed(1)} fps · keyfiyyət ${Math.round(
          sticker.quality * 100,
        )}%`,
      });

      if (sound) {
        try {
          const audio = await exportAudio(
            source.file,
            video,
            start,
            end,
            (label, ratio) => setBusy({ label, progress: 0.6 + ratio * 0.24 }),
          );
          collected.push({
            key: "audio",
            name: `sound.${audio.ext}`,
            blob: audio.blob,
            size: audio.blob.size,
            limit: AUDIO_MAX_BYTES,
            note: audio.mime.split(";")[0],
          });
        } catch (err) {
          collected.push({
            key: "audio",
            name: "sound",
            blob: new Blob(),
            size: 0,
            failed: true,
            note: err instanceof Error ? err.message : "səs yazılmadı",
          });
        }
      }
      setResults([...collected]);

      setBusy({ label: "klip yazılır", progress: 0.86 });
      try {
        const clip = await recordClip(
          video,
          start,
          end,
          styleRef.current,
          sound,
          (label, ratio) => setBusy({ label, progress: 0.86 + ratio * 0.14 }),
        );
        collected.push({
          key: "clip",
          name: `sound-sticker.${clip.ext}`,
          blob: clip.blob,
          size: clip.blob.size,
          note: "birbaşa paylaşmaq üçün",
        });
      } catch (err) {
        collected.push({
          key: "clip",
          name: "klip",
          blob: new Blob(),
          size: 0,
          failed: true,
          note: err instanceof Error ? err.message : "klip yazılmadı",
        });
      }
      setResults([...collected]);
      setNotice("Hazırdır — faylları endir və WhatsApp-da istifadə et.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Nəsə səhv getdi, yenidən cəhd et.");
    } finally {
      setBusy(null);
      const current = videoRef.current;
      if (current) {
        current.pause();
        current.currentTime = start;
      }
    }
  };

  const timelineStyles =
    duration > 0
      ? {
          left: `${(Math.min(start, duration) / duration) * 100}%`,
          width: `${(Math.max(0, Math.min(clipLength, duration - start)) / duration) * 100}%`,
        }
      : { left: "0%", width: "0%" };

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
            <i />
          </span>
          <div className="brand-text">
            <strong>Sound Sticker</strong>
            <span>WhatsApp üçün səsli stiker studiyası</span>
          </div>
        </div>
        <div className="topbar-meta">
          <span className="pill">512 × 512</span>
          <span className="pill">≤ 500 KB</span>
          <span className="pill pill-accent">səs dəstəyi</span>
        </div>
      </header>

      {!source ? (
        <main className="hero">
          <div className="hero-copy">
            <p className="eyebrow">video → səsli stiker</p>
            <h1>
              Videonu kəs,
              <br />
              mətn yaz,
              <br />
              <em>səsini saxla.</em>
            </h1>
            <p className="lede">
              Videonun bir neçə saniyəsini seç, üzərinə mətn əlavə et və səsini saxla.
              Nəticə WhatsApp-ın gözlədiyi formatda olur: 512×512 WebP stiker və ayrıca səs
              faylı — hazır stiker + səs cütü.
            </p>
            <div className="hero-steps">
              <div>
                <span>01</span>
                <p>Videonu seç</p>
              </div>
              <div>
                <span>02</span>
                <p>Kəs, mətn yaz</p>
              </div>
              <div>
                <span>03</span>
                <p>Stikeri yüklə</p>
              </div>
            </div>
          </div>

          <label
            className={`dropzone${dragging ? " is-drag" : ""}`}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              const file = event.dataTransfer.files?.[0];
              if (file) {
                loadFile(file);
              }
            }}
          >
            <input
              type="file"
              accept="video/*"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) {
                  loadFile(file);
                }
              }}
            />
            <span className="drop-icon" aria-hidden="true">
              ↑
            </span>
            <strong>Videonu buraya at</strong>
            <span className="drop-sub">və ya klikləyib fayl seç</span>
            <small>MP4 · MOV · WebM — video heç bir serverə yüklənmir</small>
            {error && <span className="error">{error}</span>}
          </label>
        </main>
      ) : (
        <main className="editor">
          <section className="stage">
            <div className="stage-head">
              <span className="chip" title={source.name}>
                {source.name}
              </span>
              <button type="button" className="ghost" onClick={reset}>
                Dəyiş
              </button>
            </div>

            <div className="preview">
              <canvas
                ref={canvasRef}
                width={STICKER_SIZE}
                height={STICKER_SIZE}
                aria-label="Stiker önizləməsi"
              />
              <span className="preview-badge">
                {clipLength.toFixed(1)} san · 512×512
              </span>
            </div>

            <div className="transport">
              <button
                type="button"
                className="play"
                onClick={togglePlay}
                aria-label={playing ? "Dayandır" : "Oxut"}
              >
                {playing ? "❚❚" : "▶"}
              </button>
              <div className="transport-info">
                <span className="mono">
                  {start.toFixed(1)}s → {end.toFixed(1)}s
                </span>
                <span className="muted">
                  {sound ? "səs açıqdır — eşitmək üçün oxut" : "səssiz önizləmə"}
                </span>
              </div>
            </div>
          </section>

          <aside className="panel">
            <div className="card">
              <div className="card-head">
                <span className="step">01</span>
                <h2>Kəsmə</h2>
                <span className="card-value">{clipLength.toFixed(1)} san</span>
              </div>

              <div className="timeline">
                <div className="timeline-sel" style={timelineStyles} />
              </div>

              <label className="field">
                <span>
                  Başlanğıc <b>{start.toFixed(1)}s</b>
                </span>
                <input
                  type="range"
                  min={0}
                  max={Math.max(0, (duration || 0.4) - 0.4)}
                  step="any"
                  value={start}
                  onChange={(event) =>
                    setStart(Math.min(Number(event.target.value), Math.max(0, end - 0.4)))
                  }
                />
              </label>

              <label className="field">
                <span>
                  Son <b>{end.toFixed(1)}s</b>
                </span>
                <input
                  type="range"
                  min={0}
                  max={Math.max(0.5, Math.min(duration || 0.5, start + MAX_SECONDS))}
                  step="any"
                  value={end}
                  onChange={(event) =>
                    setEnd(
                      Math.min(
                        Math.max(Number(event.target.value), Math.min(duration, start + 0.4)),
                        duration,
                        start + MAX_SECONDS,
                      ),
                    )
                  }
                />
              </label>

              <p className="hint">
                WhatsApp stikeri maksimum {MAX_SECONDS} saniyədir. Qısa kəsim daha yüngül və daha
                keyfiyyətli fayl verir.
              </p>
            </div>

            <div className="card">
              <div className="card-head">
                <span className="step">02</span>
                <h2>Mətn</h2>
                <span className="card-value">{text.trim() ? `${text.trim().length} simvol` : "yoxdur"}</span>
              </div>

              <input
                className="input"
                value={text}
                maxLength={70}
                placeholder="Məsələn: bu nə idi?! 😂"
                onChange={(event) => setText(event.target.value)}
                aria-label="Stiker mətni"
              />

              <div className="segmented" role="group" aria-label="Mətnin yeri">
                {POSITIONS.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={position === item.value}
                    onClick={() => setPosition(item.value)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <label className="field">
                <span>
                  Ölçü <b>{fontSize}px</b>
                </span>
                <input
                  type="range"
                  min={24}
                  max={76}
                  step={1}
                  value={fontSize}
                  onChange={(event) => setFontSize(Number(event.target.value))}
                />
              </label>

              <div className="swatches">
                {COLORS.map((swatch) => (
                  <button
                    key={swatch}
                    type="button"
                    className="swatch"
                    style={{ background: swatch }}
                    aria-pressed={color === swatch}
                    aria-label={`Rəng ${swatch}`}
                    onClick={() => setColor(swatch)}
                  />
                ))}
                <input
                  type="color"
                  value={color}
                  aria-label="Fərdi rəng"
                  onChange={(event) => setColor(event.target.value)}
                />
              </div>

              <button
                type="button"
                className="switch"
                aria-pressed={plate}
                onClick={() => setPlate(!plate)}
              >
                <span>Fon lövhəsi</span>
                <i />
              </button>
            </div>

            <div className="card">
              <div className="card-head">
                <span className="step">03</span>
                <h2>Səs</h2>
                <span className="card-value">{sound ? "açıq" : "səssiz"}</span>
              </div>

              <button
                type="button"
                className="switch"
                aria-pressed={sound}
                onClick={() => setSound(!sound)}
              >
                <span>Videonun səsini saxla</span>
                <i />
              </button>

              <p className="hint">
                Səs ayrıca fayl kimi yazılır: <b>{audioLabel}</b> · limit 1 MB.
                WhatsApp səsli stikeri iki hissədən göndərir — WebP stiker + səs.
              </p>
            </div>

            <div className="card card-export">
              <div className="card-head">
                <span className="step">04</span>
                <h2>Hazırla</h2>
              </div>

              <button
                type="button"
                className="primary"
                onClick={handleExport}
                disabled={!ready}
              >
                {busy
                  ? `${busy.label} · ${Math.round(busy.progress * 100)}%`
                  : "Stikeri hazırla"}
              </button>

              {busy && (
                <div className="bar">
                  <i style={{ width: `${Math.max(3, busy.progress * 100)}%` }} />
                </div>
              )}

              {error && <p className="error">{error}</p>}
              {notice && <p className="notice">{notice}</p>}

              {results.length > 0 && (
                <>
                  <ul className="results">
                    {results.map((result) => {
                      const over = result.limit ? result.size > result.limit : false;
                      return (
                        <li key={result.key}>
                          <div className="result-info">
                            <strong>{result.name}</strong>
                            {result.failed ? (
                              <span className="warn">alınmadı</span>
                            ) : (
                              <span className={over ? "warn" : "ok"}>
                                {fmtSize(result.size)}
                                {result.limit ? ` / ${fmtSize(result.limit)}` : ""}
                                {result.limit ? (over ? " · limit aşılır" : " · uyğun") : ""}
                              </span>
                            )}
                            {result.note && <span className="muted">{result.note}</span>}
                          </div>
                          {!result.failed && (
                            <button
                              type="button"
                              className="ghost"
                              onClick={() => download(result)}
                            >
                              endir
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                  {results.filter((result) => !result.failed).length > 1 && (
                    <button type="button" className="ghost wide" onClick={downloadAll}>
                      Hamısını endir
                    </button>
                  )}
                </>
              )}

              <p className="hint">
                Brauzer WhatsApp-a birbaşa səsli stiker göndərə bilmir. <b>sound-sticker.mp4</b>
                faylını <code>bot/</code> qovluğundakı köməkçiyə göndər — o, faylı əsl səsli stikerə
                çevirib çata qaytarır (quraşdırma: <code>bot/README.md</code>).
              </p>
            </div>
          </aside>
        </main>
      )}

      <video
        ref={videoRef}
        className="video-src"
        src={source?.url}
        playsInline
        preload="auto"
        onLoadedMetadata={handleMetadata}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={() =>
          setError("Bu video brauzerdə açılmadı. MP4 (H.264) və ya WebM formatında yoxla.")
        }
      />

      <footer>
        <span>Bütün emal brauzerdə aparılır · heç nə yüklənmir</span>
        <span className="mono">webp 512×512 · audio ≤1 MB · ≤10 san</span>
      </footer>
    </div>
  );
}
