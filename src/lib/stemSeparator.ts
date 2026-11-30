import type { DemucsSeparationResult, DemucsTrackAudio } from "demucs-web";

export type StemKey = "vocals" | "drums" | "bass" | "other";

export type SeparationStage =
  | "idle"
  | "decoding"
  | "downloading"
  | "initializing"
  | "separating"
  | "building"
  | "done"
  | "error";

export interface SeparationProgress {
  stage: SeparationStage;
  percent: number;
  loadedBytes?: number;
  totalBytes?: number;
  currentSegment?: number;
  totalSegments?: number;
  backend?: "webgpu" | "wasm";
  fromCache?: boolean;
}

export interface SeparatedStemsBundle {
  sampleRate: number;
  duration: number;
  backend: "webgpu" | "wasm";
  buffers: Record<StemKey, AudioBuffer>;
  peaks: number[];
}

const MODEL_CACHE_NAME = "workestra-demucs-model-v1";
const MODEL_URL =
  "https://huggingface.co/timcsy/demucs-web-onnx/resolve/main/htdemucs_embedded.onnx";
const ORT_WASM_CDN =
  "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/";
const TARGET_SAMPLE_RATE = 44100;

export async function detectWebGpuSupport(): Promise<boolean> {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & {
    gpu?: { requestAdapter?: () => Promise<unknown | null> };
  };
  if (!nav.gpu || typeof nav.gpu.requestAdapter !== "function") {
    return false;
  }
  try {
    const adapter = await nav.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

export async function isModelCached(): Promise<boolean> {
  if (typeof caches === "undefined") return false;
  try {
    const cache = await caches.open(MODEL_CACHE_NAME);
    const match = await cache.match(MODEL_URL);
    return Boolean(match);
  } catch {
    return false;
  }
}

export async function clearCachedModel(): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    await caches.delete(MODEL_CACHE_NAME);
  } catch {
    // Ignore cache cleanup errors
  }
}

async function fetchModelWithCache(
  signal: AbortSignal | undefined,
  onProgress: (loaded: number, total: number, fromCache: boolean) => void
): Promise<{ buffer: ArrayBuffer; fromCache: boolean }> {
  if (typeof caches !== "undefined") {
    try {
      const cache = await caches.open(MODEL_CACHE_NAME);
      const cachedResponse = await cache.match(MODEL_URL);
      if (cachedResponse) {
        const buf = await cachedResponse.arrayBuffer();
        if (buf.byteLength > 10_000_000) {
          onProgress(buf.byteLength, buf.byteLength, true);
          return { buffer: buf, fromCache: true };
        }
      }
    } catch {
      // Cache unavailable, fall back to network fetch
    }
  }

  const response = await fetch(MODEL_URL, { signal });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ao baixar modelo de IA`);
  }

  const contentLength = Number(response.headers.get("Content-Length") || 0);
  const totalBytes = contentLength > 0 ? contentLength : 180_534_758;

  if (!response.body) {
    const buffer = await response.arrayBuffer();
    onProgress(buffer.byteLength, buffer.byteLength, false);
    return { buffer, fromCache: false };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  while (true) {
    if (signal?.aborted) {
      await reader.cancel();
      throw new DOMException("Aborted", "AbortError");
    }
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(loaded, totalBytes, false);
    }
  }

  const combined = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  if (typeof caches !== "undefined") {
    try {
      const cache = await caches.open(MODEL_CACHE_NAME);
      const cacheResponse = new Response(combined.buffer, {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(combined.byteLength),
        },
      });
      await cache.put(MODEL_URL, cacheResponse);
    } catch {
      // Quota exceeded or private mode — continue without saving cache
    }
  }

  return { buffer: combined.buffer, fromCache: false };
}

export async function decodeAudioFileToStereo44k(
  file: File,
  audioCtx: AudioContext
): Promise<{ left: Float32Array; right: Float32Array; duration: number }> {
  const arrayBuffer = await file.arrayBuffer();
  const decoded = await audioCtx.decodeAudioData(arrayBuffer);

  if (
    decoded.sampleRate === TARGET_SAMPLE_RATE &&
    decoded.numberOfChannels >= 2
  ) {
    return {
      left: new Float32Array(decoded.getChannelData(0)),
      right: new Float32Array(decoded.getChannelData(1)),
      duration: decoded.duration,
    };
  }

  const targetLength = Math.max(
    1,
    Math.ceil(decoded.duration * TARGET_SAMPLE_RATE)
  );
  const offline = new OfflineAudioContext(2, targetLength, TARGET_SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start(0);
  const rendered = await offline.startRendering();

  return {
    left: new Float32Array(rendered.getChannelData(0)),
    right: new Float32Array(rendered.getChannelData(1)),
    duration: rendered.duration,
  };
}

export function extractWaveformPeaks(
  left: Float32Array,
  right: Float32Array,
  bars = 120
): number[] {
  const len = Math.min(left.length, right.length);
  if (len === 0) return Array.from({ length: bars }, () => 0.1);
  const blockSize = Math.max(1, Math.floor(len / bars));
  const peaks: number[] = [];
  let maxPeak = 0.001;

  for (let i = 0; i < bars; i++) {
    const start = i * blockSize;
    const end = Math.min(len, start + blockSize);
    let peak = 0;
    const step = Math.max(1, Math.floor((end - start) / 64));
    for (let j = start; j < end; j += step) {
      const val = (Math.abs(left[j]!) + Math.abs(right[j]!)) * 0.5;
      if (val > peak) peak = val;
    }
    peaks.push(peak);
    if (peak > maxPeak) maxPeak = peak;
  }

  return peaks.map((p) => Math.max(0.06, Math.min(1, p / maxPeak)));
}

export type StemCategory =
  | "vocals"
  | "drums"
  | "bass"
  | "guitar"
  | "keys"
  | "other";

export function identifyStemFromFilename(filename: string): {
  category: StemCategory;
  cleanName: string;
} {
  const baseName = filename.replace(/\.[^/.]+$/, "");
  const cleanName = baseName.replace(/[_]+/g, " ").replace(/\s+/g, " ").trim() || filename;
  const normalized = cleanName
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  const hasKeyword = (keywords: string[]) =>
    keywords.some((kw) => {
      const pattern = new RegExp(`(?:^|[^a-z0-9])${kw}(?:$|[^a-z0-9])`, "i");
      return pattern.test(normalized) || normalized.includes(kw);
    });

  if (
    hasKeyword([
      "vocals",
      "vocal",
      "vozes",
      "voz",
      "lead",
      "backing",
      "bgv",
      "choir",
      "coro",
      "vox",
      "cantor",
      "singer",
    ])
  ) {
    return { category: "vocals", cleanName };
  }

  if (
    hasKeyword([
      "drums",
      "drum",
      "bateria",
      "batera",
      "kick",
      "bumbo",
      "snare",
      "caixa",
      "hihat",
      "cymbal",
      "prato",
      "percussion",
      "percussao",
      "perc",
      "toms",
    ])
  ) {
    return { category: "drums", cleanName };
  }

  if (hasKeyword(["contrabaixo", "bass", "baixo", "808", "sub"])) {
    return { category: "bass", cleanName };
  }

  if (
    hasKeyword([
      "violao",
      "guitarra",
      "guitar",
      "acoustic",
      "electric",
      "gtr",
      "cavaquinho",
      "ukulele",
    ])
  ) {
    return { category: "guitar", cleanName };
  }

  if (
    hasKeyword([
      "piano",
      "teclado",
      "keyboard",
      "keys",
      "synth",
      "pad",
      "organ",
      "orgao",
      "rhodes",
      "strings",
      "cordas",
      "metais",
      "brass",
    ])
  ) {
    return { category: "keys", cleanName };
  }

  return { category: "other", cleanName };
}

export function extractPeaksFromAudioBuffer(
  buffer: AudioBuffer,
  bars = 120
): number[] {
  const left = buffer.getChannelData(0);
  const right =
    buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
  return extractWaveformPeaks(left, right, bars);
}

export function extractCombinedPeaksFromBuffers(
  buffers: AudioBuffer[],
  bars = 120
): number[] {
  if (buffers.length === 0) return Array.from({ length: bars }, () => 0.15);
  if (buffers.length === 1) return extractPeaksFromAudioBuffer(buffers[0]!, bars);

  const perTrack = buffers.map((b) => extractPeaksFromAudioBuffer(b, bars));
  const combined: number[] = [];
  for (let i = 0; i < bars; i++) {
    let maxVal = 0.06;
    for (let t = 0; t < perTrack.length; t++) {
      const v = perTrack[t]![i] ?? 0;
      if (v > maxVal) maxVal = v;
    }
    combined.push(maxVal);
  }
  return combined;
}

function trackToAudioBuffer(
  audioCtx: AudioContext,
  track: DemucsTrackAudio,
  sampleRate = TARGET_SAMPLE_RATE
): AudioBuffer {
  const length = Math.min(track.left.length, track.right.length);
  const buffer = audioCtx.createBuffer(2, length, sampleRate);
  buffer.copyToChannel(new Float32Array(track.left.subarray(0, length)), 0);
  buffer.copyToChannel(new Float32Array(track.right.subarray(0, length)), 1);
  return buffer;
}

export async function separateAudioFile(
  file: File,
  audioCtx: AudioContext,
  options: {
    signal?: AbortSignal;
    onProgress?: (progress: SeparationProgress) => void;
  }
): Promise<SeparatedStemsBundle> {
  const { signal, onProgress } = options;

  const checkAbort = () => {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
  };

  onProgress?.({ stage: "decoding", percent: 5 });
  const { left, right, duration } = await decodeAudioFileToStereo44k(
    file,
    audioCtx
  );
  checkAbort();

  const hasWebGpu = await detectWebGpuSupport();
  const preferredBackend: "webgpu" | "wasm" = hasWebGpu ? "webgpu" : "wasm";

  const [ortModule, { DemucsProcessor }] = await Promise.all([
    import("onnxruntime-web"),
    import("demucs-web"),
  ]);
  const ort =
    (ortModule as unknown as { default?: typeof ortModule }).default ??
    ortModule;

  if (ort?.env?.wasm) {
    ort.env.wasm.wasmPaths = ORT_WASM_CDN;
    ort.env.wasm.proxy = false;
    ort.env.wasm.numThreads =
      typeof window !== "undefined" && window.crossOriginIsolated
        ? Math.min(navigator.hardwareConcurrency || 4, 4)
        : 1;
  }

  checkAbort();

  const { buffer: modelBuffer, fromCache } = await fetchModelWithCache(
    signal,
    (loaded, total, cached) => {
      const pct = total > 0 ? Math.min(100, (loaded / total) * 100) : 0;
      onProgress?.({
        stage: "downloading",
        percent: pct,
        loadedBytes: loaded,
        totalBytes: total,
        backend: preferredBackend,
        fromCache: cached,
      });
    }
  );
  checkAbort();

  onProgress?.({
    stage: "initializing",
    percent: 15,
    backend: preferredBackend,
    fromCache,
  });

  let activeBackend: "webgpu" | "wasm" = preferredBackend;

  const createProcessor = (providers: string[]) =>
    new DemucsProcessor({
      ort,
      sessionOptions: {
        executionProviders: providers,
        graphOptimizationLevel: "basic",
      },
      onProgress: (info) => {
        checkAbort();
        const pct = Math.min(100, Math.max(0, info.progress * 100));
        onProgress?.({
          stage: "separating",
          percent: pct,
          currentSegment: info.currentSegment,
          totalSegments: info.totalSegments,
          backend: activeBackend,
          fromCache,
        });
      },
    });

  let processor = createProcessor(
    hasWebGpu ? ["webgpu", "wasm"] : ["wasm"]
  );

  try {
    await processor.loadModel(modelBuffer);
  } catch (err) {
    if (hasWebGpu) {
      activeBackend = "wasm";
      processor = createProcessor(["wasm"]);
      await processor.loadModel(modelBuffer);
    } else {
      throw err;
    }
  }

  checkAbort();

  onProgress?.({
    stage: "separating",
    percent: 1,
    currentSegment: 0,
    totalSegments: 0,
    backend: activeBackend,
    fromCache,
  });

  const result: DemucsSeparationResult = await processor.separate(left, right);
  checkAbort();

  onProgress?.({
    stage: "building",
    percent: 98,
    backend: activeBackend,
    fromCache,
  });

  const buffers: Record<StemKey, AudioBuffer> = {
    vocals: trackToAudioBuffer(audioCtx, result.vocals),
    drums: trackToAudioBuffer(audioCtx, result.drums),
    bass: trackToAudioBuffer(audioCtx, result.bass),
    other: trackToAudioBuffer(audioCtx, result.other),
  };

  const peaks = extractWaveformPeaks(left, right, 120);

  onProgress?.({
    stage: "done",
    percent: 100,
    backend: activeBackend,
    fromCache,
  });

  return {
    sampleRate: TARGET_SAMPLE_RATE,
    duration,
    backend: activeBackend,
    buffers,
    peaks,
  };
}

export function encodeWavFromAudioBuffer(buffer: AudioBuffer): Blob {
  const numChannels = Math.min(2, buffer.numberOfChannels);
  const sampleRate = buffer.sampleRate;
  const numFrames = buffer.length;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = numFrames * blockAlign;

  const arrayBuffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(arrayBuffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, dataSize, true);

  const left = buffer.getChannelData(0);
  const right = numChannels > 1 ? buffer.getChannelData(1) : left;

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    const lSample = Math.max(-1, Math.min(1, left[i] ?? 0));
    view.setInt16(
      offset,
      lSample < 0 ? lSample * 0x8000 : lSample * 0x7fff,
      true
    );
    offset += 2;
    if (numChannels > 1) {
      const rSample = Math.max(-1, Math.min(1, right[i] ?? 0));
      view.setInt16(
        offset,
        rSample < 0 ? rSample * 0x8000 : rSample * 0x7fff,
        true
      );
      offset += 2;
    }
  }

  return new Blob([arrayBuffer], { type: "audio/wav" });
}
