import React, { useState, useEffect, useRef, useCallback } from "react";
import {
  Headphones,
  ChevronDown,
  ChevronUp,
  Upload,
  Play,
  Pause,
  RotateCcw,
  Volume2,
  VolumeX,
  Download,
  Repeat,
  Mic2,
  Drum,
  Guitar,
  Music,
  Trash2,
  X,
  AlertCircle,
  Cpu,
  AudioLines,
} from "lucide-react";
import { useLanguage } from "../contexts/LanguageContext";
import {
  StemKey,
  SeparationProgress,
  detectWebGpuSupport,
  isModelCached,
  clearCachedModel,
  separateAudioFile,
  extractPeaksFromAudioBuffer,
  encodeWavFromAudioBuffer,
} from "../lib/stemSeparator";

interface StudyRoomStudioProps {
  expandTrigger?: number;
}

interface StemChannelState {
  volume: number; // 0 .. 1.25
  muted: boolean;
  solo: boolean;
}

type StemMap<T> = Record<StemKey, T>;

const STEM_ORDER: StemKey[] = ["vocals", "drums", "bass", "other"];

const DEFAULT_CHANNEL_STATES: StemMap<StemChannelState> = {
  vocals: { volume: 1, muted: false, solo: false },
  drums: { volume: 1, muted: false, solo: false },
  bass: { volume: 1, muted: false, solo: false },
  other: { volume: 1, muted: false, solo: false },
};

const SPEED_OPTIONS = [0.75, 0.85, 1.0, 1.15];

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatBytesMb(bytes?: number): string {
  if (!bytes || bytes <= 0) return "0 MB";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function StudyRoomStudio({ expandTrigger }: StudyRoomStudioProps) {
  const { t } = useLanguage();

  const [isExpanded, setIsExpanded] = useState(false);
  const [inputMode, setInputMode] = useState<"ai" | "manual">("ai");

  // Environment / Model Cache status
  const [hasWebGpu, setHasWebGpu] = useState<boolean | null>(null);
  const [modelCached, setModelCached] = useState<boolean>(false);

  // Processing state
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState<SeparationProgress>({
    stage: "idle",
    percent: 0,
  });
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Loaded stems state
  const [songTitle, setSongTitle] = useState<string>("");
  const [sourceLabel, setSourceLabel] = useState<string>("");
  const [duration, setDuration] = useState<number>(0);
  const [peaks, setPeaks] = useState<number[]>([]);
  const [availableStems, setAvailableStems] = useState<StemMap<boolean>>({
    vocals: false,
    drums: false,
    bass: false,
    other: false,
  });

  // Manual import file slots
  const [manualFiles, setManualFiles] = useState<Partial<StemMap<File>>>({});
  const [isDraggingAi, setIsDraggingAi] = useState(false);

  // Playback & Mixer state
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [speed, setSpeed] = useState(1.0);
  const [loopA, setLoopA] = useState<number | null>(null);
  const [loopB, setLoopB] = useState<number | null>(null);
  const [loopEnabled, setLoopEnabled] = useState(false);
  const [channels, setChannels] = useState<StemMap<StemChannelState>>(
    DEFAULT_CHANNEL_STATES
  );

  // Web Audio refs
  const audioCtxRef = useRef<AudioContext | null>(null);
  const buffersRef = useRef<Partial<StemMap<AudioBuffer>>>({});
  const gainNodesRef = useRef<Partial<StemMap<GainNode>>>({});
  const sourceNodesRef = useRef<Partial<StemMap<AudioBufferSourceNode>>>({});

  // Clock refs for sample-accurate multitrack sync
  const isPlayingRef = useRef(false);
  const playStartCtxTimeRef = useRef(0);
  const playStartOffsetRef = useRef(0);
  const pausedAtRef = useRef(0);
  const speedRef = useRef(1.0);
  const durationRef = useRef(0);
  const loopARef = useRef<number | null>(null);
  const loopBRef = useRef<number | null>(null);
  const loopEnabledRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputAiRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    speedRef.current = speed;
  }, [speed]);

  useEffect(() => {
    durationRef.current = duration;
  }, [duration]);

  useEffect(() => {
    loopARef.current = loopA;
    loopBRef.current = loopB;
    loopEnabledRef.current = loopEnabled;
  }, [loopA, loopB, loopEnabled]);

  useEffect(() => {
    if (expandTrigger !== undefined && expandTrigger > 0) {
      setIsExpanded(true);
      setTimeout(() => {
        const el = document.getElementById("study-room-section");
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }, 60);
    }
  }, [expandTrigger]);

  useEffect(() => {
    if (!isExpanded) return;
    let active = true;
    detectWebGpuSupport().then((ok) => {
      if (active) setHasWebGpu(ok);
    });
    isModelCached().then((cached) => {
      if (active) setModelCached(cached);
    });
    return () => {
      active = false;
    };
  }, [isExpanded]);

  const ensureAudioContext = useCallback((): AudioContext => {
    if (!audioCtxRef.current) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      audioCtxRef.current = new AudioCtx();
    }
    const ctx = audioCtxRef.current;
    STEM_ORDER.forEach((stem) => {
      if (!gainNodesRef.current[stem]) {
        const g = ctx.createGain();
        g.connect(ctx.destination);
        gainNodesRef.current[stem] = g;
      }
    });
    return ctx;
  }, []);

  const applyChannelGains = useCallback(
    (nextChannels: StemMap<StemChannelState>) => {
      const ctx = audioCtxRef.current;
      if (!ctx) return;
      const anySolo = STEM_ORDER.some((k) => nextChannels[k].solo);
      STEM_ORDER.forEach((k) => {
        const gainNode = gainNodesRef.current[k];
        if (!gainNode) return;
        const ch = nextChannels[k];
        const effective =
          ch.muted || (anySolo && !ch.solo) ? 0 : ch.volume;
        gainNode.gain.setTargetAtTime(effective, ctx.currentTime, 0.015);
      });
    },
    []
  );

  useEffect(() => {
    applyChannelGains(channels);
  }, [channels, applyChannelGains]);

  const stopSourcesOnly = useCallback(() => {
    STEM_ORDER.forEach((stem) => {
      const src = sourceNodesRef.current[stem];
      if (src) {
        try {
          src.onended = null;
          src.stop();
          src.disconnect();
        } catch {
          // Ignore already stopped
        }
        delete sourceNodesRef.current[stem];
      }
    });
  }, []);

  const getCurrentTrackTime = useCallback((): number => {
    if (!isPlayingRef.current || !audioCtxRef.current) {
      return pausedAtRef.current;
    }
    const elapsed =
      (audioCtxRef.current.currentTime - playStartCtxTimeRef.current) *
      speedRef.current;
    return Math.min(
      durationRef.current,
      Math.max(0, playStartOffsetRef.current + elapsed)
    );
  }, []);

  const drawWaveform = useCallback(
    (posSeconds: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = window.devicePixelRatio || 1;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (width === 0 || height === 0) return;

      if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      const dur = durationRef.current || 1;
      const isDark = document.documentElement.classList.contains("dark");

      // Draw A-B loop region highlight
      if (loopARef.current !== null && loopBRef.current !== null) {
        const startRatio = Math.min(loopARef.current, loopBRef.current) / dur;
        const endRatio = Math.max(loopARef.current, loopBRef.current) / dur;
        const x1 = startRatio * width;
        const x2 = endRatio * width;
        ctx.fillStyle = loopEnabledRef.current
          ? "rgba(245, 158, 11, 0.18)"
          : "rgba(148, 163, 184, 0.14)";
        ctx.fillRect(x1, 0, Math.max(2, x2 - x1), height);
      }

      const barList = peaks.length > 0 ? peaks : Array.from({ length: 90 }, () => 0.25);
      const barCount = barList.length;
      const gap = 2;
      const barWidth = Math.max(1.5, (width - gap * (barCount - 1)) / barCount);
      const progressRatio = Math.min(1, Math.max(0, posSeconds / dur));

      for (let i = 0; i < barCount; i++) {
        const amp = barList[i] ?? 0.2;
        const barH = Math.max(4, amp * (height - 14));
        const x = i * (barWidth + gap);
        const y = (height - barH) / 2;
        const barRatio = i / barCount;

        if (barRatio <= progressRatio) {
          ctx.fillStyle = "#f59e0b";
        } else {
          ctx.fillStyle = isDark
            ? "rgba(148, 163, 184, 0.35)"
            : "rgba(100, 116, 139, 0.32)";
        }
        ctx.beginPath();
        ctx.roundRect(x, y, barWidth, barH, 1.5);
        ctx.fill();
      }

      // Draw A and B markers
      const drawMarker = (sec: number | null, label: string, color: string) => {
        if (sec === null) return;
        const x = Math.min(width - 12, Math.max(0, (sec / dur) * width));
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();

        ctx.fillStyle = color;
        ctx.fillRect(x, 2, 14, 13);
        ctx.fillStyle = "#090d16";
        ctx.font = "bold 9px ui-monospace, monospace";
        ctx.fillText(label, x + 3.5, 12);
      };

      drawMarker(loopARef.current, "A", "#f59e0b");
      drawMarker(loopBRef.current, "B", "#fbbf24");

      // Draw playhead
      const headX = Math.min(width - 1, Math.max(1, progressRatio * width));
      ctx.strokeStyle = isDark ? "#ffffff" : "#0f172a";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(headX, 0);
      ctx.lineTo(headX, height);
      ctx.stroke();

      ctx.restore();
    },
    [peaks]
  );

  useEffect(() => {
    drawWaveform(currentTime);
  }, [drawWaveform, currentTime, loopA, loopB, loopEnabled, peaks]);

  const stopPlayback = useCallback(
    (resetToZero = false) => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (!resetToZero && isPlayingRef.current) {
        pausedAtRef.current = getCurrentTrackTime();
      }
      if (resetToZero) {
        pausedAtRef.current = 0;
        setCurrentTime(0);
      }
      isPlayingRef.current = false;
      setIsPlaying(false);
      stopSourcesOnly();
    },
    [getCurrentTrackTime, stopSourcesOnly]
  );

  const startPlayback = useCallback(
    async (fromOffset: number) => {
      const ctx = ensureAudioContext();
      if (ctx.state === "suspended") {
        await ctx.resume();
      }

      stopSourcesOnly();
      applyChannelGains(channels);

      const safeOffset = Math.min(
        Math.max(0, fromOffset),
        Math.max(0, durationRef.current - 0.05)
      );
      const startTime = ctx.currentTime + 0.02;

      let startedAny = false;
      STEM_ORDER.forEach((stem) => {
        const buffer = buffersRef.current[stem];
        const gainNode = gainNodesRef.current[stem];
        if (!buffer || !gainNode) return;
        if (safeOffset >= buffer.duration) return;

        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.playbackRate.value = speedRef.current;
        source.connect(gainNode);
        source.start(startTime, safeOffset);
        sourceNodesRef.current[stem] = source;
        startedAny = true;
      });

      if (!startedAny) return;

      playStartCtxTimeRef.current = startTime;
      playStartOffsetRef.current = safeOffset;
      pausedAtRef.current = safeOffset;
      isPlayingRef.current = true;
      setIsPlaying(true);

      const tick = () => {
        if (!isPlayingRef.current) return;
        const nowPos = getCurrentTrackTime();

        if (
          loopEnabledRef.current &&
          loopARef.current !== null &&
          loopBRef.current !== null
        ) {
          const minLoop = Math.min(loopARef.current, loopBRef.current);
          const maxLoop = Math.max(loopARef.current, loopBRef.current);
          if (maxLoop - minLoop > 0.25 && nowPos >= maxLoop) {
            void startPlayback(minLoop);
            return;
          }
        }

        if (nowPos >= durationRef.current - 0.03) {
          stopPlayback(true);
          return;
        }

        setCurrentTime(nowPos);
        drawWaveform(nowPos);
        rafRef.current = requestAnimationFrame(tick);
      };

      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(tick);
    },
    [
      applyChannelGains,
      channels,
      drawWaveform,
      ensureAudioContext,
      getCurrentTrackTime,
      stopPlayback,
      stopSourcesOnly,
    ]
  );

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      stopSourcesOnly();
      if (audioCtxRef.current) {
        void audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
    };
  }, [stopSourcesOnly]);

  const handleTogglePlay = () => {
    if (isPlayingRef.current) {
      stopPlayback(false);
    } else {
      void startPlayback(pausedAtRef.current);
    }
  };

  const handleSeek = (targetSeconds: number) => {
    const clamped = Math.min(duration, Math.max(0, targetSeconds));
    pausedAtRef.current = clamped;
    setCurrentTime(clamped);
    drawWaveform(clamped);
    if (isPlayingRef.current) {
      void startPlayback(clamped);
    }
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.min(
      1,
      Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width))
    );
    handleSeek(ratio * duration);
  };

  const handleSpeedChange = (nextSpeed: number) => {
    if (isPlayingRef.current && audioCtxRef.current) {
      const currentPos = getCurrentTrackTime();
      playStartCtxTimeRef.current = audioCtxRef.current.currentTime;
      playStartOffsetRef.current = currentPos;
      STEM_ORDER.forEach((stem) => {
        const src = sourceNodesRef.current[stem];
        if (src) {
          src.playbackRate.setValueAtTime(
            nextSpeed,
            audioCtxRef.current!.currentTime
          );
        }
      });
    }
    speedRef.current = nextSpeed;
    setSpeed(nextSpeed);
  };

  const resetLoadedSong = () => {
    stopPlayback(true);
    buffersRef.current = {};
    setSongTitle("");
    setSourceLabel("");
    setDuration(0);
    setPeaks([]);
    setAvailableStems({
      vocals: false,
      drums: false,
      bass: false,
      other: false,
    });
    setLoopA(null);
    setLoopB(null);
    setLoopEnabled(false);
    setChannels(DEFAULT_CHANNEL_STATES);
    setErrorMsg(null);
  };

  const handleAiFileSelected = async (file: File) => {
    const validExtensions = /\.(mp3|wav|m4a|ogg|flac|aac|webm)$/i;
    if (!file.type.startsWith("audio/") && !validExtensions.test(file.name)) {
      setErrorMsg("Formato inválido. Envie um arquivo MP3, WAV, M4A, OGG ou FLAC.");
      return;
    }
    if (file.size > 150 * 1024 * 1024) {
      setErrorMsg("Arquivo muito grande (máximo 150 MB para processamento no navegador).");
      return;
    }

    resetLoadedSong();
    setIsProcessing(true);
    setErrorMsg(null);
    setProgress({ stage: "decoding", percent: 5 });

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const ctx = ensureAudioContext();
      const result = await separateAudioFile(file, ctx, {
        signal: controller.signal,
        onProgress: (p) => setProgress(p),
      });

      buffersRef.current = {
        vocals: result.buffers.vocals,
        drums: result.buffers.drums,
        bass: result.buffers.bass,
        other: result.buffers.other,
      };

      setSongTitle(file.name.replace(/\.[^/.]+$/, ""));
      setSourceLabel(
        result.backend === "webgpu" ? "Demucs WebGPU" : "Demucs WASM CPU"
      );
      setDuration(result.duration);
      setPeaks(result.peaks);
      setAvailableStems({
        vocals: true,
        drums: true,
        bass: true,
        other: true,
      });
      setModelCached(true);
    } catch (err) {
      if ((err as Error)?.name === "AbortError") {
        setProgress({ stage: "idle", percent: 0 });
      } else {
        const message =
          err instanceof Error
            ? err.message
            : "Erro ao separar áudio no navegador.";
        setErrorMsg(message);
        setProgress({ stage: "error", percent: 0 });
      }
    } finally {
      setIsProcessing(false);
      abortControllerRef.current = null;
    }
  };

  const handleImportManualStems = async () => {
    const entries = STEM_ORDER.filter((k) => Boolean(manualFiles[k]));
    if (entries.length === 0) return;

    resetLoadedSong();
    setIsProcessing(true);
    setProgress({ stage: "decoding", percent: 25 });
    setErrorMsg(null);

    try {
      const ctx = ensureAudioContext();
      const loadedBuffers: Partial<StemMap<AudioBuffer>> = {};
      const nextAvailable: StemMap<boolean> = {
        vocals: false,
        drums: false,
        bass: false,
        other: false,
      };
      let maxDuration = 0;
      let firstBuffer: AudioBuffer | null = null;

      for (const stem of entries) {
        const f = manualFiles[stem];
        if (!f) continue;
        const arr = await f.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arr);
        loadedBuffers[stem] = decoded;
        nextAvailable[stem] = true;
        if (decoded.duration > maxDuration) maxDuration = decoded.duration;
        if (!firstBuffer) firstBuffer = decoded;
      }

      buffersRef.current = loadedBuffers;
      setAvailableStems(nextAvailable);
      setDuration(maxDuration);
      setPeaks(firstBuffer ? extractPeaksFromAudioBuffer(firstBuffer, 120) : []);
      setSongTitle(
        manualFiles[entries[0]!]?.name.replace(/\.[^/.]+$/, "") ||
          "Faixas Importadas"
      );
      setSourceLabel("Stems Locais");
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : "Não foi possível decodificar uma das faixas."
      );
    } finally {
      setIsProcessing(false);
      setProgress({ stage: "idle", percent: 0 });
    }
  };

  const handleDownloadStem = (stem: StemKey) => {
    const buffer = buffersRef.current[stem];
    if (!buffer) return;
    const blob = encodeWavFromAudioBuffer(buffer);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeTitle = (songTitle || "workestra-track")
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/gi, "-");
    a.href = url;
    a.download = `${safeTitle}-${stem}.wav`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  };

  const applyPreset = (
    preset: "full" | "karaoke" | "vocals" | "no_drums" | "no_harmony"
  ) => {
    setChannels((prev) => {
      const resetAll: StemMap<StemChannelState> = {
        vocals: { volume: prev.vocals.volume || 1, muted: false, solo: false },
        drums: { volume: prev.drums.volume || 1, muted: false, solo: false },
        bass: { volume: prev.bass.volume || 1, muted: false, solo: false },
        other: { volume: prev.other.volume || 1, muted: false, solo: false },
      };
      if (preset === "karaoke") {
        resetAll.vocals.muted = true;
      } else if (preset === "vocals") {
        resetAll.vocals.solo = true;
      } else if (preset === "no_drums") {
        resetAll.drums.muted = true;
      } else if (preset === "no_harmony") {
        resetAll.other.muted = true;
      }
      return resetAll;
    });
  };

  const getStemMeta = (stem: StemKey) => {
    switch (stem) {
      case "vocals":
        return { label: t("studyRoomStemVocals"), Icon: Mic2 };
      case "drums":
        return { label: t("studyRoomStemDrums"), Icon: Drum };
      case "bass":
        return { label: t("studyRoomStemBass"), Icon: Guitar };
      case "other":
        return { label: t("studyRoomStemOther"), Icon: Music };
    }
  };

  const getStageLabel = () => {
    switch (progress.stage) {
      case "decoding":
        return t("studyRoomStageDecoding");
      case "downloading":
        return `${t("studyRoomStageDownloading")} (${formatBytesMb(progress.loadedBytes)} / ${formatBytesMb(progress.totalBytes)})`;
      case "initializing":
        return t("studyRoomStageInitializing");
      case "separating":
        return progress.totalSegments
          ? `${t("studyRoomStageSeparating")} (${progress.currentSegment ?? 0}/${progress.totalSegments})`
          : t("studyRoomStageSeparating");
      case "building":
        return t("studyRoomStageBuilding");
      default:
        return "";
    }
  };

  const hasLoadedSong = duration > 0 && STEM_ORDER.some((s) => availableStems[s]);
  const anySolo = STEM_ORDER.some((s) => channels[s].solo);

  return (
    <article className="w-full rounded-2xl bg-card border border-border shadow-xs overflow-hidden transition-all duration-300">
      {/* Header */}
      <div
        className="w-full p-3.5 sm:p-4 bg-muted/20 border-b border-border/60 flex items-start justify-between gap-3 cursor-pointer select-none hover:bg-muted/40 transition-colors"
        onClick={() => setIsExpanded((prev) => !prev)}
      >
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <div className="size-9 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 flex items-center justify-center shrink-0 mt-0.5">
            <Headphones className="size-5" />
          </div>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <h2 className="font-display text-base sm:text-lg font-bold text-foreground leading-snug">
                {t("studyRoomTitle")}
              </h2>
              {hasLoadedSong && (
                <span className="text-xs font-mono text-primary font-semibold truncate">
                  {songTitle}
                </span>
              )}
            </div>
            <p className="text-[11px] sm:text-xs text-muted-foreground leading-snug">
              {t("studyRoomSubtitle")}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setIsExpanded((prev) => !prev);
          }}
          aria-label={isExpanded ? "Recolher Sala de Estudo" : "Expandir Sala de Estudo"}
          className="size-8 flex items-center justify-center rounded-lg border border-border bg-card text-muted-foreground hover:text-foreground hover:border-primary/50 transition-colors shrink-0 cursor-pointer mt-0.5"
        >
          {isExpanded ? (
            <ChevronUp className="size-4" />
          ) : (
            <ChevronDown className="size-4" />
          )}
        </button>
      </div>

      {isExpanded && (
        <div className="p-4 sm:p-6 space-y-5">
          {errorMsg && (
            <div
              role="alert"
              className="flex items-start justify-between gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
            >
              <div className="flex items-start gap-2">
                <AlertCircle className="size-4 shrink-0 mt-0.5" />
                <span>{errorMsg}</span>
              </div>
              <button
                type="button"
                onClick={() => setErrorMsg(null)}
                aria-label={t("close")}
                className="p-1 hover:opacity-75 cursor-pointer shrink-0"
              >
                <X className="size-3.5" />
              </button>
            </div>
          )}

          {/* Setup / Upload View when no song loaded yet */}
          {!hasLoadedSong && !isProcessing && (
            <div className="space-y-4">
              {/* Segmented mode switcher */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-muted/50 border border-border/70">
                  <button
                    type="button"
                    onClick={() => setInputMode("ai")}
                    className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      inputMode === "ai"
                        ? "bg-card text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {t("studyRoomTabAi")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setInputMode("manual")}
                    className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      inputMode === "manual"
                        ? "bg-card text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {t("studyRoomTabStems")}
                  </button>
                </div>

                {/* Unboxed quiet technical metadata */}
                <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <Cpu className="size-3.5 text-primary" />
                    {hasWebGpu
                      ? t("studyRoomWebGpuReady")
                      : t("studyRoomWasmFallback")}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {modelCached
                      ? t("studyRoomModelCached")
                      : t("studyRoomModelFirstUse")}
                  </span>
                  {modelCached && (
                    <>
                      <span aria-hidden="true">·</span>
                      <button
                        type="button"
                        onClick={() => {
                          void clearCachedModel().then(() =>
                            setModelCached(false)
                          );
                        }}
                        className="inline-flex items-center gap-1 text-muted-foreground hover:text-destructive underline cursor-pointer"
                      >
                        <Trash2 className="size-3" />
                        {t("studyRoomClearCache")}
                      </button>
                    </>
                  )}
                </div>
              </div>

              {inputMode === "ai" ? (
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDraggingAi(true);
                  }}
                  onDragLeave={() => setIsDraggingAi(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setIsDraggingAi(false);
                    const file = e.dataTransfer.files?.[0];
                    if (file) void handleAiFileSelected(file);
                  }}
                  className={`flex flex-col items-center justify-center text-center gap-3 rounded-xl border-2 border-dashed p-6 sm:p-8 transition-colors ${
                    isDraggingAi
                      ? "border-primary bg-primary/10"
                      : "border-border bg-muted/20 hover:border-primary/50"
                  }`}
                >
                  <div className="size-12 rounded-full bg-primary/10 text-primary flex items-center justify-center">
                    <AudioLines className="size-6" />
                  </div>
                  <div className="space-y-1 max-w-md">
                    <p className="text-sm font-bold text-foreground">
                      {t("studyRoomUploadTitle")}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t("studyRoomUploadHint")}
                    </p>
                  </div>
                  <input
                    ref={fileInputAiRef}
                    type="file"
                    accept="audio/*,.mp3,.wav,.m4a,.ogg,.flac,.aac,.webm"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) void handleAiFileSelected(file);
                      e.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputAiRef.current?.click()}
                    className="inline-flex items-center gap-2 rounded-lg bg-primary text-primary-foreground px-4 py-2.5 text-xs font-bold shadow-xs hover:bg-primary/90 transition-colors cursor-pointer whitespace-nowrap shrink-0 min-h-[40px]"
                  >
                    <Upload className="size-4" />
                    <span>{t("studyRoomSelectFile")}</span>
                  </button>
                </div>
              ) : (
                <div className="space-y-4">
                  <p className="text-xs text-muted-foreground">
                    {t("studyRoomImportHint")}
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    {STEM_ORDER.map((stem) => {
                      const { label, Icon } = getStemMeta(stem);
                      const file = manualFiles[stem];
                      return (
                        <label
                          key={stem}
                          className={`flex flex-col justify-between gap-2 rounded-xl border p-3.5 cursor-pointer transition-colors ${
                            file
                              ? "border-primary bg-primary/5"
                              : "border-border bg-muted/20 hover:border-primary/40"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-2 text-xs font-bold text-foreground">
                              <Icon className="size-4 text-primary" />
                              {label}
                            </span>
                            {file && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.preventDefault();
                                  setManualFiles((prev) => {
                                    const copy = { ...prev };
                                    delete copy[stem];
                                    return copy;
                                  });
                                }}
                                aria-label="Remover faixa"
                                className="p-1 text-muted-foreground hover:text-destructive cursor-pointer"
                              >
                                <X className="size-3.5" />
                              </button>
                            )}
                          </div>
                          <span className="text-[11px] font-mono text-muted-foreground truncate">
                            {file ? file.name : t("studyRoomChooseStem")}
                          </span>
                          <input
                            type="file"
                            accept="audio/*,.mp3,.wav,.m4a,.ogg,.flac"
                            className="hidden"
                            onChange={(e) => {
                              const picked = e.target.files?.[0];
                              if (picked) {
                                setManualFiles((prev) => ({
                                  ...prev,
                                  [stem]: picked,
                                }));
                              }
                            }}
                          />
                        </label>
                      );
                    })}
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={
                        !STEM_ORDER.some((k) => Boolean(manualFiles[k]))
                      }
                      onClick={() => void handleImportManualStems()}
                      className="inline-flex items-center gap-2 rounded-lg bg-primary text-primary-foreground px-4 py-2.5 text-xs font-bold shadow-xs hover:bg-primary/90 disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer min-h-[40px]"
                    >
                      <Play className="size-4" />
                      <span>{t("studyRoomOpenMixer")}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Processing Progress View */}
          {isProcessing && (
            <div className="rounded-xl border border-border bg-muted/20 p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1">
                  <p className="text-sm font-bold text-foreground">
                    {getStageLabel()}
                  </p>
                  {progress.backend && (
                    <p className="text-xs font-mono text-muted-foreground">
                      {progress.backend === "webgpu"
                        ? t("studyRoomWebGpuReady")
                        : t("studyRoomWasmFallback")}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-3">
                  <span className="font-mono text-base font-bold tabular-nums text-primary">
                    {Math.round(progress.percent)}%
                  </span>
                  <button
                    type="button"
                    onClick={() => abortControllerRef.current?.abort()}
                    className="px-3.5 py-2 rounded-lg border border-border bg-card text-xs font-semibold text-foreground hover:border-destructive/50 hover:text-destructive transition-colors cursor-pointer min-h-[36px]"
                  >
                    {t("studyRoomCancel")}
                  </button>
                </div>
              </div>

              <div className="w-full h-2.5 rounded-full bg-muted overflow-hidden">
                <div
                  className="h-full bg-primary transition-all duration-200"
                  style={{
                    width: `${Math.min(100, Math.max(4, progress.percent))}%`,
                  }}
                />
              </div>
            </div>
          )}

          {/* Multitrack Player & Mixer */}
          {hasLoadedSong && !isProcessing && (
            <div className="space-y-5">
              {/* Song info + quick presets */}
              <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-border/60">
                <div className="flex flex-wrap items-baseline gap-2 min-w-0">
                  <h3 className="text-base font-bold text-foreground truncate">
                    {songTitle}
                  </h3>
                  <span className="text-xs font-mono text-muted-foreground tabular-nums">
                    · {formatTime(duration)} · {sourceLabel}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={resetLoadedSong}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border bg-card text-xs font-semibold text-muted-foreground hover:text-foreground hover:border-primary/50 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Upload className="size-3.5" />
                  <span>{t("studyRoomNewSong")}</span>
                </button>
              </div>

              {/* Waveform Canvas */}
              <div className="space-y-2">
                <div className="rounded-xl border border-border/70 bg-muted/25 p-2.5">
                  <canvas
                    ref={canvasRef}
                    onClick={handleCanvasClick}
                    className="w-full h-20 cursor-pointer block"
                    title="Clique para navegar na música"
                  />
                </div>

                {/* Transport & Loop A-B Controls */}
                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleTogglePlay}
                      className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary text-primary-foreground px-4 py-2 text-xs font-bold shadow-xs hover:bg-primary/90 transition-colors cursor-pointer min-h-[42px] whitespace-nowrap shrink-0"
                    >
                      {isPlaying ? (
                        <>
                          <Pause className="size-4 fill-current" />
                          <span>{t("studyRoomPause")}</span>
                        </>
                      ) : (
                        <>
                          <Play className="size-4 fill-current" />
                          <span>{t("studyRoomPlay")}</span>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleSeek(0)}
                      title={t("studyRoomRestart")}
                      aria-label={t("studyRoomRestart")}
                      className="inline-flex items-center justify-center rounded-lg border border-border bg-card text-foreground hover:border-primary/50 size-[42px] transition-colors cursor-pointer shrink-0"
                    >
                      <RotateCcw className="size-4" />
                    </button>

                    <span className="font-mono text-xs sm:text-sm font-semibold tabular-nums text-foreground pl-1">
                      {formatTime(currentTime)}{" "}
                      <span className="text-muted-foreground">
                        / {formatTime(duration)}
                      </span>
                    </span>
                  </div>

                  {/* Speed + Loop A-B */}
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-muted/40 border border-border/70">
                      <span className="px-2 text-[11px] font-mono text-muted-foreground hidden sm:inline">
                        {t("studyRoomSpeed")}
                      </span>
                      {SPEED_OPTIONS.map((sp) => (
                        <button
                          key={sp}
                          type="button"
                          onClick={() => handleSpeedChange(sp)}
                          className={`px-2 py-1 rounded text-[11px] font-mono font-bold tabular-nums transition-colors cursor-pointer ${
                            speed === sp
                              ? "bg-primary text-primary-foreground"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {sp.toFixed(2).replace(/\.00$/, "")}x
                        </button>
                      ))}
                    </div>

                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          const pos = getCurrentTrackTime();
                          setLoopA(pos);
                          if (loopB !== null && pos < loopB) {
                            setLoopEnabled(true);
                          }
                        }}
                        className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-mono font-bold tabular-nums transition-colors cursor-pointer min-h-[36px] whitespace-nowrap ${
                          loopA !== null
                            ? "border-primary/60 bg-primary/10 text-primary"
                            : "border-border bg-card text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {loopA !== null
                          ? `A ${formatTime(loopA)}`
                          : t("studyRoomMarkA")}
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          const pos = getCurrentTrackTime();
                          setLoopB(pos);
                          if (loopA !== null && pos > loopA) {
                            setLoopEnabled(true);
                          }
                        }}
                        className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-mono font-bold tabular-nums transition-colors cursor-pointer min-h-[36px] whitespace-nowrap ${
                          loopB !== null
                            ? "border-primary/60 bg-primary/10 text-primary"
                            : "border-border bg-card text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {loopB !== null
                          ? `B ${formatTime(loopB)}`
                          : t("studyRoomMarkB")}
                      </button>

                      {loopA !== null && loopB !== null && (
                        <>
                          <button
                            type="button"
                            onClick={() => setLoopEnabled((v) => !v)}
                            aria-pressed={loopEnabled}
                            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-[11px] font-mono font-bold transition-colors cursor-pointer min-h-[36px] whitespace-nowrap ${
                              loopEnabled
                                ? "bg-primary text-primary-foreground border-primary"
                                : "bg-card text-muted-foreground border-border hover:text-foreground"
                            }`}
                          >
                            <Repeat className="size-3.5" />
                            <span>{t("studyRoomLoopAB")}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setLoopA(null);
                              setLoopB(null);
                              setLoopEnabled(false);
                            }}
                            title={t("studyRoomClearLoop")}
                            aria-label={t("studyRoomClearLoop")}
                            className="p-2 rounded-lg border border-border bg-card text-muted-foreground hover:text-destructive cursor-pointer min-h-[36px]"
                          >
                            <X className="size-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Study Presets */}
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => applyPreset("full")}
                  className="px-3 py-1.5 rounded-lg border border-border bg-muted/30 hover:border-primary/50 text-xs font-medium text-foreground transition-colors cursor-pointer whitespace-nowrap"
                >
                  {t("studyRoomPresetFull")}
                </button>
                {availableStems.vocals && (
                  <>
                    <button
                      type="button"
                      onClick={() => applyPreset("karaoke")}
                      className="px-3 py-1.5 rounded-lg border border-border bg-muted/30 hover:border-primary/50 text-xs font-medium text-foreground transition-colors cursor-pointer whitespace-nowrap"
                    >
                      {t("studyRoomPresetKaraoke")}
                    </button>
                    <button
                      type="button"
                      onClick={() => applyPreset("vocals")}
                      className="px-3 py-1.5 rounded-lg border border-border bg-muted/30 hover:border-primary/50 text-xs font-medium text-foreground transition-colors cursor-pointer whitespace-nowrap"
                    >
                      {t("studyRoomPresetVocalsOnly")}
                    </button>
                  </>
                )}
                {availableStems.drums && (
                  <button
                    type="button"
                    onClick={() => applyPreset("no_drums")}
                    className="px-3 py-1.5 rounded-lg border border-border bg-muted/30 hover:border-primary/50 text-xs font-medium text-foreground transition-colors cursor-pointer whitespace-nowrap"
                  >
                    {t("studyRoomPresetNoDrums")}
                  </button>
                )}
                {availableStems.other && (
                  <button
                    type="button"
                    onClick={() => applyPreset("no_harmony")}
                    className="px-3 py-1.5 rounded-lg border border-border bg-muted/30 hover:border-primary/50 text-xs font-medium text-foreground transition-colors cursor-pointer whitespace-nowrap"
                  >
                    {t("studyRoomPresetNoHarmony")}
                  </button>
                )}
              </div>

              {/* 4-Channel Stem Mixer */}
              <div className="divide-y divide-border/60 rounded-xl border border-border/70 bg-muted/15">
                {STEM_ORDER.filter((s) => availableStems[s]).map((stem) => {
                  const { label, Icon } = getStemMeta(stem);
                  const ch = channels[stem];
                  const isSilenced = ch.muted || (anySolo && !ch.solo);

                  return (
                    <div
                      key={stem}
                      className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 transition-opacity ${
                        isSilenced ? "opacity-55" : "opacity-100"
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-[170px]">
                        <div className="size-9 rounded-lg bg-card border border-border/80 flex items-center justify-center text-primary shrink-0">
                          <Icon className="size-4" />
                        </div>
                        <div className="min-w-0">
                          <span className="text-sm font-bold text-foreground block truncate">
                            {label}
                          </span>
                          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                            {ch.muted
                              ? "Mudo"
                              : ch.solo
                              ? "Solo"
                              : `${Math.round(ch.volume * 100)}%`}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-2.5 flex-1">
                        {/* Mute & Solo */}
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              setChannels((prev) => ({
                                ...prev,
                                [stem]: {
                                  ...prev[stem],
                                  muted: !prev[stem].muted,
                                },
                              }))
                            }
                            aria-pressed={ch.muted}
                            title={`Mute ${label}`}
                            className={`size-9 rounded-lg border font-mono text-xs font-bold transition-colors cursor-pointer ${
                              ch.muted
                                ? "bg-destructive text-white border-destructive"
                                : "bg-card text-muted-foreground border-border hover:text-foreground"
                            }`}
                          >
                            M
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setChannels((prev) => ({
                                ...prev,
                                [stem]: {
                                  ...prev[stem],
                                  solo: !prev[stem].solo,
                                },
                              }))
                            }
                            aria-pressed={ch.solo}
                            title={`Solo ${label}`}
                            className={`size-9 rounded-lg border font-mono text-xs font-bold transition-colors cursor-pointer ${
                              ch.solo
                                ? "bg-primary text-primary-foreground border-primary"
                                : "bg-card text-muted-foreground border-border hover:text-foreground"
                            }`}
                          >
                            S
                          </button>
                        </div>

                        {/* Volume Slider */}
                        <div className="flex items-center gap-2 flex-1 min-w-[120px]">
                          <button
                            type="button"
                            onClick={() =>
                              setChannels((prev) => ({
                                ...prev,
                                [stem]: {
                                  ...prev[stem],
                                  muted: !prev[stem].muted,
                                },
                              }))
                            }
                            aria-label={ch.muted ? "Ativar faixa" : "Silenciar faixa"}
                            className="p-1 text-muted-foreground hover:text-foreground cursor-pointer shrink-0"
                          >
                            {isSilenced || ch.volume === 0 ? (
                              <VolumeX className="size-4 text-destructive" />
                            ) : (
                              <Volume2 className="size-4" />
                            )}
                          </button>
                          <input
                            type="range"
                            min={0}
                            max={1.25}
                            step={0.01}
                            value={ch.volume}
                            onChange={(e) => {
                              const vol = parseFloat(e.target.value);
                              setChannels((prev) => ({
                                ...prev,
                                [stem]: {
                                  ...prev[stem],
                                  volume: vol,
                                  muted: vol === 0 ? true : false,
                                },
                              }));
                            }}
                            aria-label={`Volume ${label}`}
                            className="w-full h-2 bg-muted rounded-lg appearance-none cursor-pointer accent-primary"
                          />
                        </div>

                        {/* Download WAV */}
                        <button
                          type="button"
                          onClick={() => handleDownloadStem(stem)}
                          title={`${t("studyRoomDownloadWav")} (${label})`}
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border bg-card text-xs font-semibold text-foreground hover:border-primary/50 hover:text-primary transition-colors cursor-pointer shrink-0 whitespace-nowrap"
                        >
                          <Download className="size-3.5" />
                          <span className="hidden md:inline">WAV</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </article>
  );
}
