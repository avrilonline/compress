import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  Upload, Play, Pause, Download, X, Film, Sun, Moon,
  Zap, Settings, Check, AlertCircle, FileVideo, Gauge,
  RotateCcw, ArrowRight, Loader2
} from 'lucide-react';

// ─── UTILITIES ─────────────────────────────────────────────────────────────

const formatBytes = (bytes) => {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(2)} ${units[i]}`;
};

const formatDuration = (s) => {
  if (!s || !isFinite(s)) return '0:00';
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60).toString().padStart(2, '0');
  return `${m}:${sec}`;
};

const getBestMimeType = () => {
  const types = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm'
  ];
  for (const t of types) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t)) return t;
  }
  return 'video/webm';
};

// Resolution presets (target height in px)
const RESOLUTIONS = [
  { id: 'original', label: 'Original', desc: 'Keep source size' },
  { id: 1080, label: '1080p', desc: '1920 × 1080' },
  { id: 720, label: '720p', desc: '1280 × 720' },
  { id: 480, label: '480p', desc: '854 × 480' },
  { id: 360, label: '360p', desc: '640 × 360' },
];

// Quality presets → videoBitsPerSecond
const QUALITIES = [
  { id: 'high', label: 'High', bitrate: 8_000_000, desc: '8 Mbps' },
  { id: 'medium', label: 'Medium', bitrate: 3_000_000, desc: '3 Mbps' },
  { id: 'low', label: 'Low', bitrate: 1_000_000, desc: '1 Mbps' },
  { id: 'minimal', label: 'Minimal', bitrate: 500_000, desc: '500 Kbps' },
];

// ─── COMPRESSION ENGINE ────────────────────────────────────────────────────

async function compressVideo(file, { resolutionId, bitrate }, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.muted = true; // must be muted to autoplay; audio still captured from stream
    video.playsInline = true;
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';
    const objectUrl = URL.createObjectURL(file);
    video.src = objectUrl;

    let cleanup = () => {};
    if (signal) {
      signal.addEventListener('abort', () => {
        cleanup();
        reject(new DOMException('Aborted', 'AbortError'));
      });
    }

    video.onloadedmetadata = () => {
      const srcW = video.videoWidth;
      const srcH = video.videoHeight;
      if (!srcW || !srcH) return reject(new Error('Could not read video dimensions'));

      // Target dimensions
      let scale = 1;
      if (resolutionId !== 'original' && srcH > resolutionId) {
        scale = resolutionId / srcH;
      }
      const width = Math.max(2, Math.floor((srcW * scale) / 2) * 2);
      const height = Math.max(2, Math.floor((srcH * scale) / 2) * 2);

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { alpha: false });

      // Capture audio from video element, video from canvas
      let combinedStream;
      try {
        const canvasStream = canvas.captureStream(30);
        const srcStream = video.captureStream ? video.captureStream() : video.mozCaptureStream?.();
        if (srcStream) {
          srcStream.getAudioTracks().forEach(track => canvasStream.addTrack(track));
        }
        combinedStream = canvasStream;
      } catch (e) {
        return reject(new Error('Your browser does not support the required stream capture APIs.'));
      }

      const mimeType = getBestMimeType();
      let recorder;
      try {
        recorder = new MediaRecorder(combinedStream, {
          mimeType,
          videoBitsPerSecond: bitrate,
        });
      } catch (e) {
        return reject(new Error('MediaRecorder failed: ' + e.message));
      }

      const chunks = [];
      recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
      recorder.onerror = (e) => reject(new Error('Recording error: ' + (e.error?.message || 'unknown')));

      let rafId = null;
      cleanup = () => {
        if (rafId) cancelAnimationFrame(rafId);
        try { recorder.state !== 'inactive' && recorder.stop(); } catch {}
        try { video.pause(); } catch {}
        URL.revokeObjectURL(objectUrl);
      };

      recorder.onstop = () => {
        const blob = new Blob(chunks, { type: 'video/webm' });
        URL.revokeObjectURL(objectUrl);
        resolve({ blob, width, height, mimeType });
      };

      const renderFrame = () => {
        if (video.paused || video.ended) return;
        try {
          ctx.drawImage(video, 0, 0, width, height);
        } catch {}
        if (video.duration) onProgress(Math.min(1, video.currentTime / video.duration));
        rafId = requestAnimationFrame(renderFrame);
      };

      video.onplay = () => {
        recorder.start(1000);
        renderFrame();
      };

      video.onended = () => {
        onProgress(1);
        // small delay to let MediaRecorder flush the final frame
        setTimeout(() => { try { recorder.stop(); } catch {} }, 150);
      };

      // Unmute audio track routing by playing through — the audio track on the stream
      // is captured regardless of element mute state on most engines.
      video.currentTime = 0;
      video.play().catch(err => reject(new Error('Playback failed: ' + err.message)));
    };

    video.onerror = () => reject(new Error('Could not load the video file.'));
  });
}

// ─── COMPONENT ─────────────────────────────────────────────────────────────

export default function VideoCompressor() {
  const [theme, setTheme] = useState('dark');
  const [file, setFile] = useState(null);
  const [meta, setMeta] = useState(null);
  const [isDragging, setIsDragging] = useState(false);
  const [resolutionId, setResolutionId] = useState(720);
  const [qualityId, setQualityId] = useState('medium');
  const [status, setStatus] = useState('idle'); // idle | ready | processing | done | error
  const [progress, setProgress] = useState(0);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [previewUrl, setPreviewUrl] = useState(null);

  const abortRef = useRef(null);
  const dropRef = useRef(null);

  const isDark = theme === 'dark';

  // Theme-aware color tokens
  const C = isDark ? {
    bg: '#0A0A0B',
    surface: '#111113',
    surfaceRaised: '#17171A',
    border: '#1F1F23',
    borderStrong: '#2A2A2F',
    text: '#EFEFEF',
    textMuted: '#8A8A91',
    textSubtle: '#5A5A61',
    accent: '#D6FF3D',
    accentInk: '#0A0A0B',
    danger: '#FF5E5E',
  } : {
    bg: '#F5F3EE',
    surface: '#FFFFFF',
    surfaceRaised: '#FAF8F3',
    border: '#E5E2DA',
    borderStrong: '#D0CCC0',
    text: '#0A0A0B',
    textMuted: '#6A6A6E',
    textSubtle: '#9A9A9E',
    accent: '#4F5D00',
    accentInk: '#F5F3EE',
    danger: '#C13030',
  };

  // ── Inject fonts + global styles ────────────────────────────────────────
  useEffect(() => {
    const id = 'vc-fonts';
    if (document.getElementById(id)) return;
    const link = document.createElement('link');
    link.id = id;
    link.rel = 'stylesheet';
    link.href = 'https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=DM+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap';
    document.head.appendChild(link);
  }, []);

  // ── Load metadata when file changes ─────────────────────────────────────
  useEffect(() => {
    if (!file) { setMeta(null); setPreviewUrl(null); return; }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.src = url;
    v.onloadedmetadata = () => {
      setMeta({
        width: v.videoWidth,
        height: v.videoHeight,
        duration: v.duration,
        size: file.size,
        name: file.name,
        type: file.type || 'video',
      });
      setStatus('ready');
    };
    v.onerror = () => {
      setError('Could not read this file. Is it a valid video?');
      setStatus('error');
    };
    return () => URL.revokeObjectURL(url);
  }, [file]);

  // ── Drag / drop ─────────────────────────────────────────────────────────
  const handleFile = (f) => {
    if (!f) return;
    if (!f.type.startsWith('video/')) {
      setError('Please select a video file.');
      setStatus('error');
      return;
    }
    setError(null);
    setResult(null);
    setProgress(0);
    setFile(f);
  };

  const onDragEnter = (e) => { e.preventDefault(); setIsDragging(true); };
  const onDragOver  = (e) => { e.preventDefault(); setIsDragging(true); };
  const onDragLeave = (e) => {
    e.preventDefault();
    if (e.currentTarget === dropRef.current && !dropRef.current.contains(e.relatedTarget)) {
      setIsDragging(false);
    }
  };
  const onDrop = (e) => {
    e.preventDefault();
    setIsDragging(false);
    handleFile(e.dataTransfer.files?.[0]);
  };

  // ── Compress action ─────────────────────────────────────────────────────
  const runCompression = async () => {
    if (!file) return;
    setStatus('processing');
    setProgress(0);
    setError(null);
    const quality = QUALITIES.find(q => q.id === qualityId);
    abortRef.current = new AbortController();

    try {
      const { blob, width, height, mimeType } = await compressVideo(
        file,
        { resolutionId, bitrate: quality.bitrate },
        (p) => setProgress(p),
        abortRef.current.signal
      );
      const url = URL.createObjectURL(blob);
      setResult({
        blob, url, width, height, mimeType,
        size: blob.size,
        ratio: blob.size / file.size,
        savings: 1 - (blob.size / file.size),
      });
      setStatus('done');
    } catch (e) {
      if (e.name === 'AbortError') {
        setStatus('ready');
      } else {
        setError(e.message || 'Compression failed.');
        setStatus('error');
      }
    }
  };

  const cancel = () => abortRef.current?.abort();

  const reset = () => {
    if (result?.url) URL.revokeObjectURL(result.url);
    setFile(null); setMeta(null); setResult(null);
    setProgress(0); setStatus('idle'); setError(null);
  };

  const downloadResult = () => {
    if (!result) return;
    const a = document.createElement('a');
    a.href = result.url;
    const base = file.name.replace(/\.[^.]+$/, '');
    a.download = `${base}-compressed.webm`;
    document.body.appendChild(a); a.click(); a.remove();
  };

  // ── Styles (inline, theme-reactive) ─────────────────────────────────────
  const fontDisplay  = '"Instrument Serif", ui-serif, Georgia, serif';
  const fontBody     = '"DM Sans", -apple-system, system-ui, sans-serif';
  const fontMono     = '"JetBrains Mono", ui-monospace, Menlo, monospace';

  return (
    <div
      style={{
        minHeight: '100dvh',
        background: C.bg,
        color: C.text,
        fontFamily: fontBody,
        fontFeatureSettings: '"ss01", "cv11"',
        transition: 'background 400ms cubic-bezier(0.16, 1, 0.3, 1), color 400ms cubic-bezier(0.16, 1, 0.3, 1)',
      }}
    >
      {/* Grain overlay */}
      <div style={{
        position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 1,
        opacity: isDark ? 0.035 : 0.06, mixBlendMode: isDark ? 'screen' : 'multiply',
        backgroundImage: `url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='200' height='200'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2' stitchTiles='stitch'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>")`,
      }} />

      {/* ── FLOATING NAV ────────────────────────────────────────────── */}
      <nav style={{
        position: 'fixed', top: 16, left: 16, right: 16, zIndex: 50,
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: '10px 14px 10px 18px',
        background: isDark ? 'rgba(17,17,19,0.72)' : 'rgba(255,255,255,0.72)',
        backdropFilter: 'blur(20px) saturate(1.4)',
        WebkitBackdropFilter: 'blur(20px) saturate(1.4)',
        border: `1px solid ${C.border}`,
        borderRadius: 999,
        fontFamily: fontMono, fontSize: 12, letterSpacing: '0.02em',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{
            width: 26, height: 26, borderRadius: 999, background: C.accent,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            color: C.accentInk, fontWeight: 700, fontSize: 11, letterSpacing: 0,
          }}>
            <Zap size={14} strokeWidth={2.5} fill={C.accentInk} />
          </div>
          <span style={{ fontWeight: 600, textTransform: 'uppercase' }}>Crush</span>
          <span style={{ color: C.textSubtle, display: 'none' }} className="vc-tagline">
            — in-browser video compression
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{
            color: C.textMuted, textTransform: 'uppercase', fontSize: 10,
            display: status === 'idle' ? 'none' : 'inline',
          }}>
            {status === 'ready' && 'READY'}
            {status === 'processing' && `COMPRESSING ${Math.round(progress * 100)}%`}
            {status === 'done' && 'DONE'}
            {status === 'error' && 'ERROR'}
          </span>
          <button
            onClick={() => setTheme(isDark ? 'light' : 'dark')}
            aria-label="Toggle theme"
            style={{
              width: 32, height: 32, borderRadius: 999, border: `1px solid ${C.border}`,
              background: 'transparent', color: C.text, cursor: 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              transition: 'all 200ms cubic-bezier(0.16, 1, 0.3, 1)',
            }}
            onMouseEnter={e => { e.currentTarget.style.background = C.surfaceRaised; e.currentTarget.style.borderColor = C.borderStrong; }}
            onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.borderColor = C.border; }}
          >
            {isDark ? <Sun size={14} /> : <Moon size={14} />}
          </button>
        </div>
      </nav>

      {/* ── HERO ────────────────────────────────────────────────────── */}
      <header style={{
        position: 'relative', zIndex: 2,
        padding: 'clamp(90px, 14vw, 140px) clamp(20px, 5vw, 64px) clamp(40px, 7vw, 80px)',
        borderBottom: `1px solid ${C.border}`,
      }}>
        <div style={{
          display: 'grid', gap: 24,
          gridTemplateColumns: 'minmax(0, 1fr)',
          maxWidth: 1400, margin: '0 auto',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, color: C.textMuted, fontFamily: fontMono, fontSize: 11, letterSpacing: '0.12em', textTransform: 'uppercase' }}>
            <span style={{ width: 28, height: 1, background: C.textMuted }} />
            <span>v1.0 · Runs entirely on your device</span>
          </div>

          <h1 style={{
            fontFamily: fontDisplay,
            fontWeight: 400,
            lineHeight: 0.92,
            letterSpacing: '-0.02em',
            fontSize: 'clamp(3.5rem, 13vw, 11rem)',
            margin: 0,
            textWrap: 'balance',
          }}>
            Make videos{' '}
            <em style={{ fontStyle: 'italic', color: C.accent, fontWeight: 400 }}>
              smaller.
            </em>
          </h1>

          <p style={{
            fontSize: 'clamp(15px, 1.5vw, 18px)',
            color: C.textMuted,
            maxWidth: 520,
            lineHeight: 1.5,
            margin: 0,
          }}>
            Drop a file. Pick a resolution and bitrate. Watch it shrink — with real Canvas + MediaRecorder re-encoding, no upload, no server, no watermark.
          </p>
        </div>
      </header>

      {/* ── MAIN WORKSPACE ──────────────────────────────────────────── */}
      <main style={{
        position: 'relative', zIndex: 2,
        padding: 'clamp(32px, 5vw, 56px) clamp(16px, 5vw, 64px) 120px',
        maxWidth: 1400, margin: '0 auto',
      }}>
        {/* IDLE → DROP ZONE */}
        {!file && (
          <div
            ref={dropRef}
            onDragEnter={onDragEnter}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
            style={{
              position: 'relative',
              border: `1.5px dashed ${isDragging ? C.accent : C.borderStrong}`,
              borderRadius: 6,
              padding: 'clamp(48px, 10vw, 120px) clamp(20px, 5vw, 48px)',
              background: isDragging ? (isDark ? 'rgba(214,255,61,0.04)' : 'rgba(79,93,0,0.04)') : C.surface,
              transition: 'all 300ms cubic-bezier(0.16, 1, 0.3, 1)',
              textAlign: 'center',
              minHeight: 320,
              display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 24,
            }}
          >
            <div style={{
              width: 72, height: 72, borderRadius: 999,
              background: isDragging ? C.accent : 'transparent',
              border: `1.5px solid ${isDragging ? C.accent : C.borderStrong}`,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              color: isDragging ? C.accentInk : C.text,
              transition: 'all 300ms cubic-bezier(0.16, 1, 0.3, 1)',
              transform: isDragging ? 'scale(1.08)' : 'scale(1)',
            }}>
              <Upload size={26} strokeWidth={1.8} />
            </div>

            <div>
              <h2 style={{
                fontFamily: fontDisplay, fontWeight: 400,
                fontSize: 'clamp(2rem, 5vw, 3.5rem)', lineHeight: 1,
                margin: 0, letterSpacing: '-0.01em',
              }}>
                Drop a <em style={{ fontStyle: 'italic' }}>video</em> here
              </h2>
              <p style={{ color: C.textMuted, margin: '12px 0 0', fontSize: 14 }}>
                MP4, MOV, WebM — or any format your browser can play
              </p>
            </div>

            <label style={{
              display: 'inline-flex', alignItems: 'center', gap: 8,
              padding: '12px 20px', borderRadius: 999,
              background: C.text, color: C.bg, fontWeight: 600, fontSize: 13,
              cursor: 'pointer', fontFamily: fontMono, letterSpacing: '0.03em',
              transition: 'transform 200ms cubic-bezier(0.16, 1, 0.3, 1)',
            }}
              onMouseEnter={e => e.currentTarget.style.transform = 'translateY(-1px)'}
              onMouseLeave={e => e.currentTarget.style.transform = 'translateY(0)'}
            >
              <FileVideo size={15} />
              CHOOSE FILE
              <input
                type="file"
                accept="video/*"
                onChange={(e) => handleFile(e.target.files?.[0])}
                style={{ position: 'absolute', opacity: 0, width: 0, height: 0 }}
              />
            </label>

            <div style={{
              display: 'flex', gap: 24, flexWrap: 'wrap', justifyContent: 'center',
              color: C.textSubtle, fontFamily: fontMono, fontSize: 11,
              textTransform: 'uppercase', letterSpacing: '0.1em', marginTop: 8,
            }}>
              <span>✓ Private · On-device</span>
              <span>✓ No upload</span>
              <span>✓ WebM output</span>
            </div>
          </div>
        )}

        {/* FILE LOADED → WORKSPACE */}
        {file && meta && status !== 'done' && (
          <div style={{
            display: 'grid', gap: 24,
            gridTemplateColumns: 'repeat(12, 1fr)',
          }}>
            {/* Preview panel */}
            <section style={{
              gridColumn: '1 / -1',
              background: C.surface, border: `1px solid ${C.border}`,
              borderRadius: 6, overflow: 'hidden',
            }}
              className="vc-preview-span"
            >
              <div style={{
                padding: '12px 16px', borderBottom: `1px solid ${C.border}`,
                display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                fontFamily: fontMono, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.08em',
                color: C.textMuted,
              }}>
                <span>SOURCE / {meta.name.length > 28 ? meta.name.slice(0, 25) + '...' : meta.name}</span>
                <button
                  onClick={reset}
                  disabled={status === 'processing'}
                  style={{
                    background: 'transparent', border: 'none', color: C.textMuted,
                    cursor: status === 'processing' ? 'not-allowed' : 'pointer',
                    opacity: status === 'processing' ? 0.3 : 1,
                    display: 'flex', alignItems: 'center', gap: 4, fontSize: 11,
                    fontFamily: 'inherit', letterSpacing: 'inherit', textTransform: 'inherit',
                  }}
                >
                  <X size={13} /> REMOVE
                </button>
              </div>
              <video
                src={previewUrl}
                controls
                style={{ width: '100%', display: 'block', background: '#000', maxHeight: '55vh' }}
              />
              {/* Metadata strip */}
              <div style={{
                display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
                borderTop: `1px solid ${C.border}`,
              }}>
                {[
                  { label: 'RESOLUTION', value: `${meta.width} × ${meta.height}` },
                  { label: 'DURATION', value: formatDuration(meta.duration) },
                  { label: 'SIZE', value: formatBytes(meta.size) },
                  { label: 'FORMAT', value: meta.type.split('/')[1]?.toUpperCase() || 'VIDEO' },
                ].map((m, i) => (
                  <div key={m.label} style={{
                    padding: '14px 16px',
                    borderLeft: i > 0 ? `1px solid ${C.border}` : 'none',
                    fontFamily: fontMono,
                  }}>
                    <div style={{ fontSize: 10, color: C.textSubtle, letterSpacing: '0.12em' }}>{m.label}</div>
                    <div style={{ fontSize: 15, marginTop: 2, fontWeight: 500 }}>{m.value}</div>
                  </div>
                ))}
              </div>
            </section>

            {/* Settings panel */}
            <section
              className="vc-controls-span"
              style={{
                gridColumn: '1 / -1',
                background: C.surface, border: `1px solid ${C.border}`,
                borderRadius: 6, padding: 'clamp(20px, 3vw, 32px)',
              }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, marginBottom: 24 }}>
                <span style={{ fontFamily: fontMono, fontSize: 11, color: C.textMuted, letterSpacing: '0.12em' }}>02 /</span>
                <h3 style={{
                  fontFamily: fontDisplay, fontWeight: 400, fontSize: 'clamp(1.75rem, 3vw, 2.5rem)',
                  margin: 0, letterSpacing: '-0.01em',
                }}>
                  Choose your <em style={{ fontStyle: 'italic' }}>output</em>
                </h3>
              </div>

              {/* Resolution */}
              <div style={{ marginBottom: 28 }}>
                <label style={{
                  display: 'block', fontFamily: fontMono, fontSize: 11,
                  textTransform: 'uppercase', letterSpacing: '0.12em',
                  color: C.textMuted, marginBottom: 10,
                }}>
                  Resolution
                </label>
                <div style={{
                  display: 'grid', gap: 8,
                  gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
                }}>
                  {RESOLUTIONS.map(r => {
                    const active = resolutionId === r.id;
                    const disabled = r.id !== 'original' && r.id > meta.height;
                    return (
                      <button
                        key={r.id}
                        onClick={() => !disabled && setResolutionId(r.id)}
                        disabled={disabled || status === 'processing'}
                        style={{
                          padding: '14px 14px',
                          borderRadius: 4,
                          border: `1px solid ${active ? C.accent : C.border}`,
                          background: active ? C.accent : 'transparent',
                          color: active ? C.accentInk : (disabled ? C.textSubtle : C.text),
                          textAlign: 'left',
                          cursor: disabled ? 'not-allowed' : 'pointer',
                          opacity: disabled ? 0.4 : 1,
                          transition: 'all 200ms cubic-bezier(0.16, 1, 0.3, 1)',
                          fontFamily: fontBody,
                        }}
                      >
                        <div style={{ fontWeight: 600, fontSize: 14 }}>{r.label}</div>
                        <div style={{ fontFamily: fontMono, fontSize: 10, marginTop: 2, opacity: 0.7 }}>
                          {r.desc}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Quality */}
              <div style={{ marginBottom: 32 }}>
                <label style={{
                  display: 'block', fontFamily: fontMono, fontSize: 11,
                  textTransform: 'uppercase', letterSpacing: '0.12em',
                  color: C.textMuted, marginBottom: 10,
                }}>
                  Bitrate
                </label>
                <div style={{
                  display: 'grid', gap: 8,
                  gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
                }}>
                  {QUALITIES.map(q => {
                    const active = qualityId === q.id;
                    return (
                      <button
                        key={q.id}
                        onClick={() => setQualityId(q.id)}
                        disabled={status === 'processing'}
                        style={{
                          padding: '14px 14px',
                          borderRadius: 4,
                          border: `1px solid ${active ? C.accent : C.border}`,
                          background: active ? C.accent : 'transparent',
                          color: active ? C.accentInk : C.text,
                          textAlign: 'left',
                          cursor: 'pointer',
                          transition: 'all 200ms cubic-bezier(0.16, 1, 0.3, 1)',
                          fontFamily: fontBody,
                        }}
                      >
                        <div style={{ fontWeight: 600, fontSize: 14 }}>{q.label}</div>
                        <div style={{ fontFamily: fontMono, fontSize: 10, marginTop: 2, opacity: 0.7 }}>
                          {q.desc}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Action */}
              {status !== 'processing' && (
                <button
                  onClick={runCompression}
                  style={{
                    width: '100%',
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    padding: '18px 24px', borderRadius: 999,
                    border: 'none', background: C.accent, color: C.accentInk,
                    fontFamily: fontMono, fontWeight: 600, fontSize: 13,
                    textTransform: 'uppercase', letterSpacing: '0.1em',
                    cursor: 'pointer',
                    transition: 'transform 250ms cubic-bezier(0.16, 1, 0.3, 1)',
                  }}
                  onMouseEnter={e => e.currentTarget.style.transform = 'translateY(-2px)'}
                  onMouseLeave={e => e.currentTarget.style.transform = 'translateY(0)'}
                >
                  <span>Compress now</span>
                  <ArrowRight size={16} />
                </button>
              )}

              {/* Processing state */}
              {status === 'processing' && (
                <div>
                  <div style={{
                    display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
                    fontFamily: fontMono, fontSize: 11, color: C.textMuted,
                    letterSpacing: '0.12em', textTransform: 'uppercase', marginBottom: 10,
                  }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      <Loader2 size={13} className="vc-spin" />
                      ENCODING
                    </span>
                    <span style={{ color: C.text, fontSize: 14, fontWeight: 500 }}>
                      {Math.round(progress * 100)}%
                    </span>
                  </div>
                  <div style={{
                    position: 'relative', height: 4, background: C.border, borderRadius: 2,
                    overflow: 'hidden',
                  }}>
                    <div style={{
                      position: 'absolute', top: 0, left: 0, bottom: 0,
                      width: `${progress * 100}%`, background: C.accent,
                      transition: 'width 200ms linear',
                    }} />
                  </div>
                  <button
                    onClick={cancel}
                    style={{
                      marginTop: 20, padding: '10px 18px', borderRadius: 999,
                      border: `1px solid ${C.border}`, background: 'transparent',
                      color: C.text, cursor: 'pointer',
                      fontFamily: fontMono, fontSize: 11, letterSpacing: '0.08em',
                      textTransform: 'uppercase',
                    }}
                  >
                    Cancel
                  </button>
                  <p style={{ marginTop: 16, color: C.textSubtle, fontSize: 12 }}>
                    Compression happens in real time — it takes roughly as long as the video is long.
                  </p>
                </div>
              )}

              {error && (
                <div style={{
                  marginTop: 16, padding: 14,
                  background: isDark ? 'rgba(255,94,94,0.08)' : 'rgba(193,48,48,0.06)',
                  border: `1px solid ${C.danger}`,
                  borderRadius: 4, color: C.danger, fontSize: 13,
                  display: 'flex', gap: 10, alignItems: 'flex-start',
                }}>
                  <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{error}</span>
                </div>
              )}
            </section>
          </div>
        )}

        {/* DONE → RESULT */}
        {status === 'done' && result && meta && (
          <div style={{
            display: 'grid', gap: 24,
            gridTemplateColumns: 'repeat(12, 1fr)',
          }}>
            {/* Result banner */}
            <section style={{
              gridColumn: '1 / -1',
              padding: 'clamp(28px, 4vw, 48px)',
              background: C.accent, color: C.accentInk, borderRadius: 6,
              display: 'grid', gap: 24,
              gridTemplateColumns: 'minmax(0, 1fr) auto',
              alignItems: 'end',
            }}
              className="vc-result-banner"
            >
              <div>
                <div style={{
                  fontFamily: fontMono, fontSize: 11, letterSpacing: '0.14em',
                  textTransform: 'uppercase', opacity: 0.7, marginBottom: 16,
                }}>
                  ✓ Done — you saved
                </div>
                <div style={{
                  fontFamily: fontDisplay, fontWeight: 400, fontSize: 'clamp(4rem, 14vw, 10rem)',
                  lineHeight: 0.88, letterSpacing: '-0.03em',
                }}>
                  {Math.round(result.savings * 100)}<span style={{ fontStyle: 'italic' }}>%</span>
                </div>
              </div>
              <button
                onClick={downloadResult}
                className="vc-download-btn"
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 10,
                  padding: '16px 24px', borderRadius: 999,
                  background: C.accentInk, color: C.accent, border: 'none',
                  fontFamily: fontMono, fontWeight: 600, fontSize: 13,
                  textTransform: 'uppercase', letterSpacing: '0.1em', cursor: 'pointer',
                  transition: 'transform 200ms cubic-bezier(0.16, 1, 0.3, 1)',
                  whiteSpace: 'nowrap',
                }}
                onMouseEnter={e => e.currentTarget.style.transform = 'translateY(-2px)'}
                onMouseLeave={e => e.currentTarget.style.transform = 'translateY(0)'}
              >
                <Download size={15} />
                Download WebM
              </button>
            </section>

            {/* Comparison */}
            <section style={{
              gridColumn: '1 / -1',
              display: 'grid', gap: 16,
              gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
            }}>
              {/* Before */}
              <div style={{
                background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6,
                overflow: 'hidden',
              }}>
                <div style={{
                  padding: '12px 16px', borderBottom: `1px solid ${C.border}`,
                  fontFamily: fontMono, fontSize: 11, letterSpacing: '0.1em',
                  textTransform: 'uppercase', color: C.textMuted,
                  display: 'flex', justifyContent: 'space-between',
                }}>
                  <span>BEFORE</span>
                  <span style={{ color: C.text }}>{formatBytes(meta.size)}</span>
                </div>
                <video src={previewUrl} controls style={{ width: '100%', display: 'block', background: '#000', aspectRatio: `${meta.width}/${meta.height}` }} />
                <div style={{ padding: 14, fontFamily: fontMono, fontSize: 12, color: C.textMuted }}>
                  {meta.width} × {meta.height} · {formatDuration(meta.duration)}
                </div>
              </div>
              {/* After */}
              <div style={{
                background: C.surface, border: `1px solid ${C.accent}`, borderRadius: 6,
                overflow: 'hidden',
              }}>
                <div style={{
                  padding: '12px 16px', borderBottom: `1px solid ${C.border}`,
                  fontFamily: fontMono, fontSize: 11, letterSpacing: '0.1em',
                  textTransform: 'uppercase',
                  display: 'flex', justifyContent: 'space-between',
                  color: C.accent,
                }}>
                  <span>AFTER</span>
                  <span>{formatBytes(result.size)}</span>
                </div>
                <video src={result.url} controls style={{ width: '100%', display: 'block', background: '#000', aspectRatio: `${result.width}/${result.height}` }} />
                <div style={{ padding: 14, fontFamily: fontMono, fontSize: 12, color: C.textMuted }}>
                  {result.width} × {result.height} · WebM
                </div>
              </div>
            </section>

            {/* Stats row */}
            <section style={{
              gridColumn: '1 / -1',
              display: 'grid', gap: 0,
              gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
              border: `1px solid ${C.border}`, borderRadius: 6, overflow: 'hidden',
              background: C.surface,
            }}>
              {[
                { label: 'SOURCE', value: formatBytes(meta.size) },
                { label: 'COMPRESSED', value: formatBytes(result.size) },
                { label: 'SAVED', value: formatBytes(meta.size - result.size), accent: true },
                { label: 'RATIO', value: `${(result.ratio * 100).toFixed(1)}%` },
              ].map((s, i) => (
                <div key={s.label} style={{
                  padding: 18,
                  borderLeft: i > 0 ? `1px solid ${C.border}` : 'none',
                  fontFamily: fontMono,
                }}>
                  <div style={{ fontSize: 10, color: C.textSubtle, letterSpacing: '0.12em' }}>{s.label}</div>
                  <div style={{
                    fontSize: 20, marginTop: 6, fontWeight: 500,
                    color: s.accent ? C.accent : C.text,
                  }}>{s.value}</div>
                </div>
              ))}
            </section>

            {/* Actions */}
            <section style={{
              gridColumn: '1 / -1',
              display: 'flex', gap: 12, flexWrap: 'wrap',
            }}>
              <button
                onClick={reset}
                style={{
                  padding: '14px 22px', borderRadius: 999,
                  border: `1px solid ${C.border}`, background: 'transparent', color: C.text,
                  fontFamily: fontMono, fontSize: 12, letterSpacing: '0.08em',
                  textTransform: 'uppercase', cursor: 'pointer', fontWeight: 500,
                  display: 'inline-flex', alignItems: 'center', gap: 8,
                  transition: 'all 200ms cubic-bezier(0.16, 1, 0.3, 1)',
                }}
                onMouseEnter={e => { e.currentTarget.style.background = C.surfaceRaised; e.currentTarget.style.borderColor = C.borderStrong; }}
                onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.borderColor = C.border; }}
              >
                <RotateCcw size={13} /> Compress another
              </button>
              <button
                onClick={() => {
                  setResult(null); setStatus('ready'); setProgress(0);
                }}
                style={{
                  padding: '14px 22px', borderRadius: 999,
                  border: `1px solid ${C.border}`, background: 'transparent', color: C.text,
                  fontFamily: fontMono, fontSize: 12, letterSpacing: '0.08em',
                  textTransform: 'uppercase', cursor: 'pointer', fontWeight: 500,
                  transition: 'all 200ms cubic-bezier(0.16, 1, 0.3, 1)',
                }}
                onMouseEnter={e => { e.currentTarget.style.background = C.surfaceRaised; e.currentTarget.style.borderColor = C.borderStrong; }}
                onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.borderColor = C.border; }}
              >
                Try different settings
              </button>
            </section>
          </div>
        )}
      </main>

      {/* ── FOOTER ──────────────────────────────────────────────────── */}
      <footer style={{
        position: 'relative', zIndex: 2,
        padding: '32px clamp(20px, 5vw, 64px) 40px',
        borderTop: `1px solid ${C.border}`,
        fontFamily: fontMono, fontSize: 11, color: C.textSubtle,
        letterSpacing: '0.08em', textTransform: 'uppercase',
        display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 16,
      }}>
        <span>Crush / VideoCompressor</span>
        <span>Canvas 2D · MediaRecorder · WebM/VP9</span>
      </footer>

      {/* Scoped animations + responsive rules */}
      <style>{`
        @keyframes vc-spin { from { transform: rotate(0); } to { transform: rotate(360deg); } }
        .vc-spin { animation: vc-spin 1s linear infinite; }

        @media (min-width: 640px) {
          .vc-tagline { display: inline !important; }
        }

        @media (min-width: 960px) {
          .vc-preview-span { grid-column: 1 / span 7 !important; }
          .vc-controls-span { grid-column: 8 / -1 !important; }
        }

        @media (prefers-reduced-motion: reduce) {
          *, *::before, *::after {
            animation-duration: 0.01ms !important;
            transition-duration: 0.01ms !important;
          }
        }

        *:focus-visible {
          outline: 2px solid ${C.accent};
          outline-offset: 2px;
        }
      `}</style>
    </div>
  );
}
