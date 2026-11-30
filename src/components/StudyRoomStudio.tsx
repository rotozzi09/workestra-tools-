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
  Plus,
} from "lucide-react";
import { useLanguage } from "../contexts/LanguageContext";
import {
  StemKey,
  StemCategory,
  SeparationProgress,
  detectWebGpuSupport,
  isModelCached,
  clearCachedModel,
  separateAudioFile,
  identifyStemFromFilename,
  extractCombinedPeaksFromBuffers,
  encodeWavFromAudioBuffer,
} from "../lib/stemSeparator";

interface StudyRoomStudioProps {
  expandTrigger?: number;
}

interface MixerTrack {
  id: string;
  label: string;
  category: StemCategory;
  volume: number; // 0 .. 1.25
  muted: boolean;
  solo: boolean;
}

const SPEED_OPTIONS = [0.75, 0.85, 1.0, 1.15];
const AUDIO_EXT_REGEX = /\.(mp3|wav|m4a|ogg|flac|aac|webm)$/i;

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
  const [importingStatus, setImportingStatus] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Loaded multitrack song state
  const [songTitle, setSongTitle] = useState<string>("");
  const [sourceLabel, setSourceLabel] = useState<string>("");
  const [duration, setDuration] = useState<number>(0);
  const [peaks, setPeaks] = useState<number[]>([]);
  const [tracks, setTracks] = useState<MixerTrack[]>([]);

  const [isDraggingAi, setIsDraggingAi] = useState(false);
  const [isDraggingManual, setIsDraggingManual] = useState(false);

  // Playback state
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [speed, setSpeed] = useState(1.0);
  const [loopA, setLoopA] = useState<number | null>(null);
  const [loopB, setLoopB] = useState<number | null>(null);
  const [loopEnabled, setLoopEnabled] = useState(false);

  // Web Audio refs (dynamic per track ID)
  const audioCtxRef = useRef<AudioContext | null>(null);
  const buffersRef = useRef<Map<string, AudioBuffer>>(new Map());
  const gainNodesRef = useRef<Map<string, GainNode>>(new Map());
  const sourceNodesRef = useRef<Map<string, AudioBufferSourceNode>>(new Map());

  // Clock refs for sample-accurate multitrack sync
  const tracksRef = useRef<MixerTrack[]>([]);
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
  const fileInputManualRef = useRef<HTMLInputElement | null>(null);
  const fileInputAddMoreRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    tracksRef.current = tracks;
  }, [tracks]);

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
    return audioCtxRef.current;
  }, []);

  const ensureGainNodes = useCallback(
    (trackList: MixerTrack[]) => {
      const ctx = ensureAudioContext();
      trackList.forEach((tr) => {
        if (!gainNodesRef.current.has(tr.id)) {
          const g = ctx.createGain();
          g.connect(ctx.destination);
          gainNodesRef.current.set(tr.id, g);
        }
      });
    },
    [ensureAudioContext]
  );

  const applyTrackGains = useCallback((trackList: MixerTrack[]) => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    const anySolo = trackList.some((tr) => tr.solo);
    trackList.forEach((tr) => {
      const gainNode = gainNodesRef.current.get(tr.id);
      if (!gainNode) return;
      const effective = tr.muted || (anySolo && !tr.solo) ? 0 : tr.volume;
      gainNode.gain.setTargetAtTime(effective, ctx.currentTime, 0.015);
    });
  }, []);

  useEffect(() => {
    if (tracks.length > 0) {
      ensureGainNodes(tracks);
      applyTrackGains(tracks);
    }
  }, [tracks, ensureGainNodes, applyTrackGains]);

  const stopSourcesOnly = useCallback(() => {
    sourceNodesRef.current.forEach((src) => {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        // Ignore already stopped
      }
    });
    sourceNodesRef.current.clear();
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

      if (
        canvas.width !== Math.floor(width * dpr) ||
        canvas.height !== Math.floor(height * dpr)
      ) {
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      const dur = durationRef.current || 1;
      const isDark = document.documentElement.classList.contains("dark");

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

      const barList =
        peaks.length > 0 ? peaks : Array.from({ length: 90 }, () => 0.25);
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
      ensureGainNodes(tracksRef.current);
      applyTrackGains(tracksRef.current);

      const safeOffset = Math.min(
        Math.max(0, fromOffset),
        Math.max(0, durationRef.current - 0.05)
      );
      const startTime = ctx.currentTime + 0.02;

      let startedAny = false;
      tracksRef.current.forEach((tr) => {
        const buffer = buffersRef.current.get(tr.id);
        const gainNode = gainNodesRef.current.get(tr.id);
        if (!buffer || !gainNode) return;
        if (safeOffset >= buffer.duration) return;

        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.playbackRate.value = speedRef.current;
        source.connect(gainNode);
        source.start(startTime, safeOffset);
        sourceNodesRef.current.set(tr.id, source);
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
      applyTrackGains,
      drawWaveform,
      ensureAudioContext,
      ensureGainNodes,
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
      gainNodesRef.current.forEach((g) => {
        try {
          g.disconnect();
        } catch {
          // ignore
        }
      });
      gainNodesRef.current.clear();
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
      sourceNodesRef.current.forEach((src) => {
        src.playbackRate.setValueAtTime(
          nextSpeed,
          audioCtxRef.current!.currentTime
        );
      });
    }
    speedRef.current = nextSpeed;
    setSpeed(nextSpeed);
  };

  const resetLoadedSong = () => {
    stopPlayback(true);
    buffersRef.current.clear();
    gainNodesRef.current.forEach((g) => {
      try {
        g.disconnect();
      } catch {
        // ignore
      }
    });
    gainNodesRef.current.clear();
    setTracks([]);
    setSongTitle("");
    setSourceLabel("");
    setDuration(0);
    setPeaks([]);
    setLoopA(null);
    setLoopB(null);
    setLoopEnabled(false);
    setErrorMsg(null);
    setImportingStatus(null);
  };

  const handleAiFileSelected = async (file: File) => {
    if (!file.type.startsWith("audio/") && !AUDIO_EXT_REGEX.test(file.name)) {
      setErrorMsg(
        "Formato inválido. Envie um arquivo MP3, WAV, M4A, OGG ou FLAC."
      );
      return;
    }
    if (file.size > 150 * 1024 * 1024) {
      setErrorMsg(
        "Arquivo muito grande (máximo 150 MB para processamento no navegador)."
      );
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

      const stemKeys: StemKey[] = ["vocals", "drums", "bass", "other"];
      const stemLabels: Record<StemKey, string> = {
        vocals: t("studyRoomStemVocals"),
        drums: t("studyRoomStemDrums"),
        bass: t("studyRoomStemBass"),
        other: t("studyRoomStemOther"),
      };

      const nextTracks: MixerTrack[] = stemKeys.map((k) => {
        const id = `ai-${k}-${Date.now()}`;
        buffersRef.current.set(id, result.buffers[k]);
        return {
          id,
          label: stemLabels[k],
          category: k,
          volume: 1,
          muted: false,
          solo: false,
        };
      });

      ensureGainNodes(nextTracks);
      setTracks(nextTracks);
      setSongTitle(file.name.replace(/\.[^/.]+$/, ""));
      setSourceLabel(
        result.backend === "webgpu" ? "Demucs WebGPU" : "Demucs WASM CPU"
      );
      setDuration(result.duration);
      setPeaks(result.peaks);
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

  const handleImportMultipleFiles = async (
    fileList: FileList | File[],
    appendMode = false
  ) => {
    const pickedFiles = Array.from(fileList).filter(
      (f) => f.type.startsWith("audio/") || AUDIO_EXT_REGEX.test(f.name)
    );

    if (pickedFiles.length === 0) {
      setErrorMsg(
        "Nenhum arquivo de áudio válido encontrado (use MP3, WAV, M4A, OGG ou FLAC)."
      );
      return;
    }

    if (!appendMode) {
      resetLoadedSong();
    } else {
      stopPlayback(false);
    }

    setIsProcessing(true);
    setErrorMsg(null);
    setProgress({ stage: "decoding", percent: 0 });

    try {
      const ctx = ensureAudioContext();
      const newTracks: MixerTrack[] = [];
      const allBuffers: AudioBuffer[] = appendMode
        ? Array.from(buffersRef.current.values())
        : [];
      let maxDuration = appendMode ? durationRef.current : 0;

      for (let i = 0; i < pickedFiles.length; i++) {
        const file = pickedFiles[i]!;
        setImportingStatus(
          `${i + 1} / ${pickedFiles.length} — ${file.name}`
        );
        setProgress({
          stage: "decoding",
          percent: Math.round(((i + 0.5) / pickedFiles.length) * 100),
        });

        const arr = await file.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arr);
        const { category, cleanName } = identifyStemFromFilename(file.name);
        const id = `stem-${Date.now()}-${i}-${Math.random()
          .toString(36)
          .slice(2, 6)}`;

        buffersRef.current.set(id, decoded);
        allBuffers.push(decoded);
        if (decoded.duration > maxDuration) maxDuration = decoded.duration;

        newTracks.push({
          id,
          label: cleanName,
          category,
          volume: 1,
          muted: false,
          solo: false,
        });
      }

      const finalTracks = appendMode
        ? [...tracksRef.current, ...newTracks]
        : newTracks;

      ensureGainNodes(finalTracks);
      setTracks(finalTracks);
      setDuration(maxDuration);
      setPeaks(extractCombinedPeaksFromBuffers(allBuffers, 120));

      if (!appendMode) {
        setSongTitle(
          pickedFiles.length === 1
            ? newTracks[0]!.label
            : `${pickedFiles.length} ${t("studyRoomTracksLoaded")}`
        );
        setSourceLabel("Stems Locais");
      } else {
        setSongTitle(
          `${finalTracks.length} ${t("studyRoomTracksLoaded")}`
        );
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : "Não foi possível decodificar um dos arquivos selecionados."
      );
    } finally {
      setIsProcessing(false);
      setImportingStatus(null);
      setProgress({ stage: "idle", percent: 0 });
    }
  };

  const handleRemoveTrack = (trackId: string) => {
    if (tracks.length <= 1) return;
    const wasPlaying = isPlayingRef.current;
    const pos = getCurrentTrackTime();
    if (wasPlaying) stopPlayback(false);

    const src = sourceNodesRef.current.get(trackId);
    if (src) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // ignore
      }
      sourceNodesRef.current.delete(trackId);
    }
    const g = gainNodesRef.current.get(trackId);
    if (g) {
      try {
        g.disconnect();
      } catch {
        // ignore
      }
      gainNodesRef.current.delete(trackId);
    }
    buffersRef.current.delete(trackId);

    const remaining = tracks.filter((tr) => tr.id !== trackId);
    const remainingBuffers: AudioBuffer[] = [];
    let maxDur = 0;
    remaining.forEach((tr) => {
      const buf = buffersRef.current.get(tr.id);
      if (buf) {
        remainingBuffers.push(buf);
        if (buf.duration > maxDur) maxDur = buf.duration;
      }
    });

    setTracks(remaining);
    setDuration(maxDur);
    setPeaks(extractCombinedPeaksFromBuffers(remainingBuffers, 120));
    if (sourceLabel === "Stems Locais") {
      setSongTitle(`${remaining.length} ${t("studyRoomTracksLoaded")}`);
    }
    if (wasPlaying) {
      void startPlayback(Math.min(pos, maxDur));
    }
  };

  const handleDownloadTrack = (track: MixerTrack) => {
    const buffer = buffersRef.current.get(track.id);
    if (!buffer) return;
    const blob = encodeWavFromAudioBuffer(buffer);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeName = track.label
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/gi, "-");
    a.href = url;
    a.download = `${safeName || track.category}.wav`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  };

  const applyPreset = (
    preset: "full" | "karaoke" | "vocals" | "no_drums" | "no_harmony"
  ) => {
    setTracks((prev) =>
      prev.map((tr) => {
        if (preset === "full") {
          return { ...tr, muted: false, solo: false };
        }
        if (preset === "karaoke") {
          return {
            ...tr,
            solo: false,
            muted: tr.category === "vocals",
          };
        }
        if (preset === "vocals") {
          return {
            ...tr,
            muted: false,
            solo: tr.category === "vocals",
          };
        }
        if (preset === "no_drums") {
          return {
            ...tr,
            solo: false,
            muted: tr.category === "drums",
          };
        }
        // no_harmony: muta harmonia/guitar/keys/other para tocar junto
        return {
          ...tr,
          solo: false,
          muted:
            tr.category === "guitar" ||
            tr.category === "keys" ||
            tr.category === "other",
        };
      })
    );
  };

  const getCategoryMeta = (cat: StemCategory) => {
    switch (cat) {
      case "vocals":
        return { label: t("studyRoomStemVocals"), Icon: Mic2 };
      case "drums":
        return { label: t("studyRoomStemDrums"), Icon: Drum };
      case "bass":
        return { label: t("studyRoomStemBass"), Icon: Guitar };
      case "guitar":
        return { label: t("studyRoomStemGuitar"), Icon: Guitar };
      case "keys":
        return { label: t("studyRoomStemKeys"), Icon: Music };
      case "other":
        return { label: t("studyRoomStemOther"), Icon: AudioLines };
    }
  };

  const getStageLabel = () => {
    if (importingStatus) {
      return `${t("studyRoomStageDecoding")} (${importingStatus})`;
    }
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

  const hasLoadedSong = duration > 0 && tracks.length > 0;
  const anySolo = tracks.some((tr) => tr.solo);
  const hasVocals = tracks.some((tr) => tr.category === "vocals");
  const hasDrums = tracks.some((tr) => tr.category === "drums");
  const hasHarmony = tracks.some(
    (tr) =>
      tr.category === "guitar" ||
      tr.category === "keys" ||
      tr.category === "other"
  );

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
          aria-label={
            isExpanded ? "Recolher Sala de Estudo" : "Expandir Sala de Estudo"
          }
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

          {/* Setup / Upload View */}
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

                {inputMode === "ai" && (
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
                )}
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
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDraggingManual(true);
                  }}
                  onDragLeave={() => setIsDraggingManual(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setIsDraggingManual(false);
                    if (e.dataTransfer.files?.length) {
                      void handleImportMultipleFiles(e.dataTransfer.files, false);
                    }
                  }}
                  className={`flex flex-col items-center justify-center text-center gap-3 rounded-xl border-2 border-dashed p-6 sm:p-8 transition-colors ${
                    isDraggingManual
                      ? "border-primary bg-primary/10"
                      : "border-border bg-muted/20 hover:border-primary/50"
                  }`}
                >
                  <div className="size-12 rounded-full bg-primary/10 text-primary flex items-center justify-center">
                    <Upload className="size-6" />
                  </div>
                  <div className="space-y-1 max-w-lg">
                    <p className="text-sm font-bold text-foreground">
                      {t("studyRoomImportDropTitle")}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t("studyRoomImportHint")}
                    </p>
                  </div>
                  <input
                    ref={fileInputManualRef}
                    type="file"
                    multiple
                    accept="audio/*,.mp3,.wav,.m4a,.ogg,.flac,.aac,.webm"
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files?.length) {
                        void handleImportMultipleFiles(e.target.files, false);
                      }
                      e.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputManualRef.current?.click()}
                    className="inline-flex items-center gap-2 rounded-lg bg-primary text-primary-foreground px-4 py-2.5 text-xs font-bold shadow-xs hover:bg-primary/90 transition-colors cursor-pointer whitespace-nowrap shrink-0 min-h-[40px]"
                  >
                    <Upload className="size-4" />
                    <span>{t("studyRoomSelectMultiple")}</span>
                  </button>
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
                  {abortControllerRef.current && (
                    <button
                      type="button"
                      onClick={() => abortControllerRef.current?.abort()}
                      className="px-3.5 py-2 rounded-lg border border-border bg-card text-xs font-semibold text-foreground hover:border-destructive/50 hover:text-destructive transition-colors cursor-pointer min-h-[36px]"
                    >
                      {t("studyRoomCancel")}
                    </button>
                  )}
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
              {/* Song info + Add More / Reset */}
              <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-border/60">
                <div className="flex flex-wrap items-baseline gap-2 min-w-0">
                  <h3 className="text-base font-bold text-foreground truncate">
                    {songTitle}
                  </h3>
                  <span className="text-xs font-mono text-muted-foreground tabular-nums">
                    · {formatTime(duration)} · {tracks.length}{" "}
                    {t("studyRoomTracksLoaded")} · {sourceLabel}
                  </span>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <input
                    ref={fileInputAddMoreRef}
                    type="file"
                    multiple
                    accept="audio/*,.mp3,.wav,.m4a,.ogg,.flac,.aac,.webm"
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files?.length) {
                        void handleImportMultipleFiles(e.target.files, true);
                      }
                      e.target.value = "";
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputAddMoreRef.current?.click()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border bg-card text-xs font-semibold text-foreground hover:border-primary/50 hover:text-primary transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <Plus className="size-3.5" />
                    <span>{t("studyRoomAddMoreStems")}</span>
                  </button>

                  <button
                    type="button"
                    onClick={resetLoadedSong}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border bg-card text-xs font-semibold text-muted-foreground hover:text-foreground hover:border-primary/50 transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <Upload className="size-3.5" />
                    <span>{t("studyRoomNewSong")}</span>
                  </button>
                </div>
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
                {hasVocals && (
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
                {hasDrums && (
                  <button
                    type="button"
                    onClick={() => applyPreset("no_drums")}
                    className="px-3 py-1.5 rounded-lg border border-border bg-muted/30 hover:border-primary/50 text-xs font-medium text-foreground transition-colors cursor-pointer whitespace-nowrap"
                  >
                    {t("studyRoomPresetNoDrums")}
                  </button>
                )}
                {hasHarmony && (
                  <button
                    type="button"
                    onClick={() => applyPreset("no_harmony")}
                    className="px-3 py-1.5 rounded-lg border border-border bg-muted/30 hover:border-primary/50 text-xs font-medium text-foreground transition-colors cursor-pointer whitespace-nowrap"
                  >
                    {t("studyRoomPresetNoHarmony")}
                  </button>
                )}
              </div>

              {/* Dynamic N-Channel Stem Mixer */}
              <div className="divide-y divide-border/60 rounded-xl border border-border/70 bg-muted/15">
                {tracks.map((tr) => {
                  const { Icon } = getCategoryMeta(tr.category);
                  const isSilenced = tr.muted || (anySolo && !tr.solo);

                  return (
                    <div
                      key={tr.id}
                      className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 transition-opacity ${
                        isSilenced ? "opacity-55" : "opacity-100"
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-[200px] max-w-full sm:max-w-[260px]">
                        <div className="size-9 rounded-lg bg-card border border-border/80 flex items-center justify-center text-primary shrink-0">
                          <Icon className="size-4" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <span
                            className="text-sm font-bold text-foreground block truncate"
                            title={tr.label}
                          >
                            {tr.label}
                          </span>
                          <div className="flex items-center gap-1.5 text-[11px] font-mono text-muted-foreground">
                            <select
                              value={tr.category}
                              onChange={(e) => {
                                const nextCat = e.target.value as StemCategory;
                                setTracks((prev) =>
                                  prev.map((item) =>
                                    item.id === tr.id
                                      ? { ...item, category: nextCat }
                                      : item
                                  )
                                );
                              }}
                              aria-label={`Instrumento de ${tr.label}`}
                              className="bg-transparent text-muted-foreground hover:text-foreground focus:outline-none cursor-pointer truncate"
                            >
                              <option value="vocals">{t("studyRoomStemVocals")}</option>
                              <option value="drums">{t("studyRoomStemDrums")}</option>
                              <option value="bass">{t("studyRoomStemBass")}</option>
                              <option value="guitar">{t("studyRoomStemGuitar")}</option>
                              <option value="keys">{t("studyRoomStemKeys")}</option>
                              <option value="other">{t("studyRoomStemOther")}</option>
                            </select>
                            <span aria-hidden="true">·</span>
                            <span className="tabular-nums shrink-0">
                              {tr.muted
                                ? "Mudo"
                                : tr.solo
                                ? "Solo"
                                : `${Math.round(tr.volume * 100)}%`}
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2.5 flex-1">
                        {/* Mute & Solo */}
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              setTracks((prev) =>
                                prev.map((item) =>
                                  item.id === tr.id
                                    ? { ...item, muted: !item.muted }
                                    : item
                                )
                              )
                            }
                            aria-pressed={tr.muted}
                            title={`Mute ${tr.label}`}
                            className={`size-9 rounded-lg border font-mono text-xs font-bold transition-colors cursor-pointer ${
                              tr.muted
                                ? "bg-destructive text-white border-destructive"
                                : "bg-card text-muted-foreground border-border hover:text-foreground"
                            }`}
                          >
                            M
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setTracks((prev) =>
                                prev.map((item) =>
                                  item.id === tr.id
                                    ? { ...item, solo: !item.solo }
                                    : item
                                )
                              )
                            }
                            aria-pressed={tr.solo}
                            title={`Solo ${tr.label}`}
                            className={`size-9 rounded-lg border font-mono text-xs font-bold transition-colors cursor-pointer ${
                              tr.solo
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
                              setTracks((prev) =>
                                prev.map((item) =>
                                  item.id === tr.id
                                    ? { ...item, muted: !item.muted }
                                    : item
                                )
                              )
                            }
                            aria-label={
                              tr.muted ? "Ativar faixa" : "Silenciar faixa"
                            }
                            className="p-1 text-muted-foreground hover:text-foreground cursor-pointer shrink-0"
                          >
                            {isSilenced || tr.volume === 0 ? (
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
                            value={tr.volume}
                            onChange={(e) => {
                              const vol = parseFloat(e.target.value);
                              setTracks((prev) =>
                                prev.map((item) =>
                                  item.id === tr.id
                                    ? {
                                        ...item,
                                        volume: vol,
                                        muted: vol === 0 ? true : false,
                                      }
                                    : item
                                )
                              );
                            }}
                            aria-label={`Volume ${tr.label}`}
                            className="w-full h-2 bg-muted rounded-lg appearance-none cursor-pointer accent-primary"
                          />
                        </div>

                        {/* Download WAV */}
                        <button
                          type="button"
                          onClick={() => handleDownloadTrack(tr)}
                          title={`${t("studyRoomDownloadWav")} (${tr.label})`}
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border bg-card text-xs font-semibold text-foreground hover:border-primary/50 hover:text-primary transition-colors cursor-pointer shrink-0 whitespace-nowrap"
                        >
                          <Download className="size-3.5" />
                          <span className="hidden md:inline">WAV</span>
                        </button>

                        {tracks.length > 1 && (
                          <button
                            type="button"
                            onClick={() => handleRemoveTrack(tr.id)}
                            title={`Remover ${tr.label}`}
                            aria-label={`Remover ${tr.label}`}
                            className="p-2 rounded-lg border border-border bg-card text-muted-foreground hover:text-destructive hover:border-destructive/40 transition-colors cursor-pointer shrink-0"
                          >
                            <Trash2 className="size-3.5" />
                          </button>
                        )}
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
