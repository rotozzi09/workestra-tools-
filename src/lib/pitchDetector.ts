/**
 * Workestra Vocal Pitch Detector & Key Detection Engine
 * High-performance Web Audio autocorrelation & YIN-based fundamental frequency estimator
 */

export interface PitchDetectionResult {
  frequency: number; // in Hz (e.g. 440.0)
  midi: number; // floating point MIDI number
  noteMidi: number; // rounded MIDI number
  noteName: string; // e.g. "A", "C#", "Eb"
  latinName: string; // e.g. "Lá", "Dó#", "Mib"
  octave: number; // e.g. 4
  cents: number; // -50 to +50 cents deviation
  clarity: number; // 0 to 1 confidence/periodicity
  volume: number; // 0 to 1 RMS level
}

export const NOTE_NAMES_EN = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;
export const NOTE_NAMES_EN_FLAT = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"] as const;
export const NOTE_NAMES_PT = ["Dó", "Dó#", "Ré", "Ré#", "Mi", "Fá", "Fá#", "Sol", "Sol#", "Lá", "Lá#", "Si"] as const;
export const NOTE_NAMES_PT_FLAT = ["Dó", "Réb", "Ré", "Mib", "Mi", "Fá", "Solb", "Sol", "Láb", "Lá", "Sib", "Si"] as const;

/**
 * Standard A4 reference frequency
 */
export const A4_FREQ = 440.0;

/**
 * Convert frequency in Hz to MIDI note number
 */
export function freqToMidi(freq: number, refA4 = A4_FREQ): number {
  return 69 + 12 * Math.log2(freq / refA4);
}

/**
 * Convert MIDI note number to frequency in Hz
 */
export function midiToFreq(midi: number, refA4 = A4_FREQ): number {
  return refA4 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Get note details from MIDI number
 */
export function getNoteDetails(midi: number, useFlats = false) {
  const roundMidi = Math.round(midi);
  const pitchClass = ((roundMidi % 12) + 12) % 12;
  const octave = Math.floor(roundMidi / 12) - 1;
  const cents = Math.round((midi - roundMidi) * 100);

  const noteName = useFlats ? NOTE_NAMES_EN_FLAT[pitchClass] : NOTE_NAMES_EN[pitchClass];
  const latinName = useFlats ? NOTE_NAMES_PT_FLAT[pitchClass] : NOTE_NAMES_PT[pitchClass];

  return {
    roundMidi,
    pitchClass,
    octave,
    cents,
    noteName,
    latinName,
    fullNotationEn: `${noteName}${octave}`,
    fullNotationPt: `${latinName}${octave}`,
  };
}

/**
 * Autocorrelation with Normalized Difference & Parabolic Interpolation
 * Specially tuned for human singing voice (55 Hz to 1400 Hz)
 */
export function detectPitchYIN(
  buffer: ArrayLike<number>,
  sampleRate: number,
  threshold = 0.15,
  minFreq = 60, // B1
  maxFreq = 1300 // E6
): PitchDetectionResult | null {
  const bufferSize = buffer.length;

  // 1. Calculate RMS energy to filter out ambient noise
  let sumSquares = 0;
  for (let i = 0; i < bufferSize; i++) {
    const val = buffer[i];
    sumSquares += val * val;
  }
  const rms = Math.sqrt(sumSquares / bufferSize);

  // If signal is too quiet, no confident pitch can be extracted
  if (rms < 0.008) {
    return null;
  }

  const minPeriod = Math.floor(sampleRate / maxFreq);
  const maxPeriod = Math.ceil(sampleRate / minFreq);
  const halfBufferSize = Math.floor(bufferSize / 2);
  const searchLimit = Math.min(maxPeriod, halfBufferSize);

  // 2. Difference function d(tau)
  const d = new Float32Array(searchLimit + 1);
  d[0] = 0;

  for (let tau = 1; tau <= searchLimit; tau++) {
    let diffSum = 0;
    for (let j = 0; j < halfBufferSize; j++) {
      const diff = buffer[j] - buffer[j + tau];
      diffSum += diff * diff;
    }
    d[tau] = diffSum;
  }

  // 3. Cumulative mean normalized difference d'(tau)
  const dPrime = new Float32Array(searchLimit + 1);
  dPrime[0] = 1;
  let runningSum = 0;

  for (let tau = 1; tau <= searchLimit; tau++) {
    runningSum += d[tau];
    if (runningSum === 0) {
      dPrime[tau] = 1;
    } else {
      dPrime[tau] = (d[tau] * tau) / runningSum;
    }
  }

  // 4. Absolute threshold search
  let tauCandidate = -1;
  for (let tau = minPeriod; tau <= searchLimit; tau++) {
    if (dPrime[tau] < threshold) {
      // Find the local minimum below threshold
      while (tau + 1 <= searchLimit && dPrime[tau + 1] < dPrime[tau]) {
        tau++;
      }
      tauCandidate = tau;
      break;
    }
  }

  // Fallback: Global minimum if no point fell below threshold but clarity is decent
  if (tauCandidate === -1) {
    let minVal = 1.0;
    let bestTau = -1;
    for (let tau = minPeriod; tau <= searchLimit; tau++) {
      if (dPrime[tau] < minVal) {
        minVal = dPrime[tau];
        bestTau = tau;
      }
    }
    if (minVal < 0.35 && bestTau !== -1) {
      tauCandidate = bestTau;
    } else {
      return null;
    }
  }

  // 5. Parabolic interpolation for sub-sample precision
  let betterTau = tauCandidate;
  if (tauCandidate > 1 && tauCandidate < searchLimit) {
    const s0 = dPrime[tauCandidate - 1];
    const s1 = dPrime[tauCandidate];
    const s2 = dPrime[tauCandidate + 1];
    const denom = 2 * (2 * s1 - s0 - s2);
    if (denom !== 0) {
      const delta = (s2 - s0) / denom;
      betterTau = tauCandidate + delta;
    }
  }

  const frequency = sampleRate / betterTau;
  if (frequency < minFreq || frequency > maxFreq || !Number.isFinite(frequency)) {
    return null;
  }

  const clarity = Math.max(0, Math.min(1, 1 - dPrime[tauCandidate]));
  const midi = freqToMidi(frequency);
  const { roundMidi, octave, cents, noteName, latinName } = getNoteDetails(midi);

  return {
    frequency,
    midi,
    noteMidi: roundMidi,
    noteName,
    latinName,
    octave,
    cents,
    clarity,
    volume: Math.min(1, rms * 5),
  };
}

/**
 * Key estimation engine based on Krumhansl-Schmuckler cognitive key-finding algorithm
 */
export interface KeyMatchSuggestion {
  keyIndex: number; // 0 to 11 in Circle of Fifths FIELDS
  keyName: string; // e.g. "Sol Maior (G)"
  rootNamePt: string;
  rootNameEn: string;
  relativeName: string; // e.g. "Relativo: Mi menor (Em)"
  mode: "major" | "minor";
  score: number; // 0 to 100 percentage match
  matchingNotes: string[];
  totalSungNotes: number;
  diatonicChordsPt: string[];
  diatonicChordsEn: string[];
  scaleDegreeNotes: string[];
}

export interface MelodyNote {
  id: string;
  midiNote: number;
  pitchClass: number; // 0-11
  noteNamePt: string;
  noteNameEn: string;
  fullNotationPt: string;
  fullNotationEn: string;
  frequency: number;
  durationMs: number;
  timestamp: number;
}

// Circle of Fifths tonic pitch classes (0=C, 1=G, 2=D, 3=A, 4=E, 5=B, 6=F#, 7=Db, 8=Ab, 9=Eb, 10=Bb, 11=F)
const CIRCLE_OF_FIFTHS_PITCHES = [0, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10, 5];

// Krumhansl-Kessler cognitive key profiles for Major and Minor
const KK_MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KK_MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const MAJOR_SCALE_INTERVALS = [0, 2, 4, 5, 7, 9, 11];
const MINOR_SCALE_INTERVALS = [0, 2, 3, 5, 7, 8, 10];

/**
 * Calculates Pearson correlation coefficient between two 12-element vectors
 */
function pearsonCorrelation(x: number[], y: number[]): number {
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < 12; i++) {
    sumX += x[i];
    sumY += y[i];
  }
  const meanX = sumX / 12;
  const meanY = sumY / 12;

  let numerator = 0;
  let denomX = 0;
  let denomY = 0;

  for (let i = 0; i < 12; i++) {
    const diffX = x[i] - meanX;
    const diffY = y[i] - meanY;
    numerator += diffX * diffY;
    denomX += diffX * diffX;
    denomY += diffY * diffY;
  }

  const denominator = Math.sqrt(denomX * denomY);
  if (denominator === 0) return 0;
  return numerator / denominator;
}

/**
 * Builds diatonic triad chord names for a given key
 */
function getDiatonicChords(rootPitch: number, mode: "major" | "minor"): { pt: string[]; en: string[] } {
  if (mode === "major") {
    // I, ii, iii, IV, V, vi, vii°
    const intervals = [0, 2, 4, 5, 7, 9, 11];
    const suffixes = ["", "m", "m", "", "", "m", "°"];
    const pt = intervals.map((int, i) => `${NOTE_NAMES_PT[(rootPitch + int) % 12]}${suffixes[i]}`);
    const en = intervals.map((int, i) => `${NOTE_NAMES_EN[(rootPitch + int) % 12]}${suffixes[i] === "°" ? "dim" : suffixes[i]}`);
    return { pt, en };
  } else {
    // i, ii°, III, iv, v, VI, VII
    const intervals = [0, 2, 3, 5, 7, 8, 10];
    const suffixes = ["m", "°", "", "m", "m", "", ""];
    const pt = intervals.map((int, i) => `${NOTE_NAMES_PT[(rootPitch + int) % 12]}${suffixes[i]}`);
    const en = intervals.map((int, i) => `${NOTE_NAMES_EN[(rootPitch + int) % 12]}${suffixes[i] === "°" ? "dim" : suffixes[i]}`);
    return { pt, en };
  }
}

/**
 * Estimate musical key using Krumhansl-Schmuckler algorithm on pitch distribution
 */
export function estimateTonalitiesFromWeights(
  pitchWeights: number[],
  sungNotesList: string[] = []
): KeyMatchSuggestion[] {
  const totalWeight = pitchWeights.reduce((a, b) => a + b, 0);
  if (totalWeight <= 0) return [];

  // Count distinct pitch classes sung with meaningful presence
  const activePitchClasses = pitchWeights.filter((w) => w > totalWeight * 0.03).length;
  if (activePitchClasses < 2) return [];

  const results: KeyMatchSuggestion[] = [];

  for (let circleIdx = 0; circleIdx < 12; circleIdx++) {
    const rootPitch = CIRCLE_OF_FIFTHS_PITCHES[circleIdx];

    // Build shifted K-K profiles for this root
    const rotatedMajorProfile: number[] = new Array(12);
    const rotatedMinorProfile: number[] = new Array(12);
    for (let p = 0; p < 12; p++) {
      const relIdx = (p - rootPitch + 12) % 12;
      rotatedMajorProfile[p] = KK_MAJOR_PROFILE[relIdx];
      rotatedMinorProfile[p] = KK_MINOR_PROFILE[relIdx];
    }

    const corrMajor = pearsonCorrelation(pitchWeights, rotatedMajorProfile);
    const corrMinor = pearsonCorrelation(pitchWeights, rotatedMinorProfile);

    const rootNamePt = NOTE_NAMES_PT[rootPitch];
    const rootNameEn = NOTE_NAMES_EN[rootPitch];

    // Major evaluation
    if (corrMajor > 0.15) {
      const score = Math.min(99, Math.max(15, Math.round(Math.pow(Math.max(0, corrMajor), 1.15) * 100)));
      const relMinorPitch = (rootPitch + 9) % 12;
      const chords = getDiatonicChords(rootPitch, "major");
      const scaleNotes = MAJOR_SCALE_INTERVALS.map((int) => NOTE_NAMES_PT[(rootPitch + int) % 12]);
      const matching = sungNotesList.filter((n) => scaleNotes.some((sn) => n.startsWith(sn)));

      results.push({
        keyIndex: circleIdx,
        keyName: `${rootNamePt} Maior (${rootNameEn})`,
        rootNamePt,
        rootNameEn,
        relativeName: `Relativo: ${NOTE_NAMES_PT[relMinorPitch]}m (${NOTE_NAMES_EN[relMinorPitch]}m)`,
        mode: "major",
        score,
        matchingNotes: matching.length > 0 ? matching : scaleNotes.slice(0, 5),
        totalSungNotes: sungNotesList.length || Math.round(totalWeight),
        diatonicChordsPt: chords.pt,
        diatonicChordsEn: chords.en,
        scaleDegreeNotes: scaleNotes,
      });
    }

    // Minor evaluation
    if (corrMinor > 0.15) {
      const score = Math.min(99, Math.max(15, Math.round(Math.pow(Math.max(0, corrMinor), 1.15) * 100)));
      const relMajorPitch = (rootPitch + 3) % 12;
      const chords = getDiatonicChords(rootPitch, "minor");
      const scaleNotes = MINOR_SCALE_INTERVALS.map((int) => NOTE_NAMES_PT[(rootPitch + int) % 12]);
      const matching = sungNotesList.filter((n) => scaleNotes.some((sn) => n.startsWith(sn)));

      results.push({
        keyIndex: circleIdx,
        keyName: `${rootNamePt} Menor (${rootNameEn}m)`,
        rootNamePt,
        rootNameEn,
        relativeName: `Relativo: ${NOTE_NAMES_PT[relMajorPitch]} Maior (${NOTE_NAMES_EN[relMajorPitch]})`,
        mode: "minor",
        score,
        matchingNotes: matching.length > 0 ? matching : scaleNotes.slice(0, 5),
        totalSungNotes: sungNotesList.length || Math.round(totalWeight),
        diatonicChordsPt: chords.pt,
        diatonicChordsEn: chords.en,
        scaleDegreeNotes: scaleNotes,
      });
    }
  }

  return results.sort((a, b) => b.score - a.score).slice(0, 5);
}

/**
 * Backward compatibility wrapper for note histogram
 */
export function estimateTonalitiesFromNotes(
  noteHistogram: Record<number, number>
): KeyMatchSuggestion[] {
  const weights: number[] = new Array(12).fill(0);
  const sungNotes: string[] = [];

  for (let p = 0; p < 12; p++) {
    weights[p] = noteHistogram[p] || 0;
    if (weights[p] > 0) {
      sungNotes.push(NOTE_NAMES_PT[p]);
    }
  }

  return estimateTonalitiesFromWeights(weights, sungNotes);
}

/**
 * PitchSmoother: Eliminates needle flutter, microphone glitch spikes, and flickering note badges.
 * Uses a rolling median filter on frequency, exponential cents damping with deadband, and note hysteresis.
 */
export class PitchSmoother {
  private freqHistory: number[] = [];
  private readonly windowSize: number = 5;
  private smoothedCents: number = 0;
  private currentMidi: number | null = null;
  private candidateMidi: number | null = null;
  private candidateCount: number = 0;
  private readonly hysteresisThreshold: number = 2; // frames needed to change note display
  private lastActiveTimestamp: number = 0;

  public process(raw: PitchDetectionResult | null, nowMs: number = performance.now()): PitchDetectionResult | null {
    if (!raw || raw.clarity < 0.7 || raw.frequency < 50 || raw.frequency > 1500) {
      // If silent for > 220ms, gently reset the buffer
      if (this.lastActiveTimestamp > 0 && nowMs - this.lastActiveTimestamp > 220) {
        this.freqHistory = [];
        this.currentMidi = null;
        this.candidateMidi = null;
        this.candidateCount = 0;
      }
      return null;
    }

    this.lastActiveTimestamp = nowMs;

    // 1. Median frequency filtering to reject octave jumps and consonant bursts
    this.freqHistory.push(raw.frequency);
    if (this.freqHistory.length > this.windowSize) {
      this.freqHistory.shift();
    }
    const sorted = [...this.freqHistory].sort((a, b) => a - b);
    const medianFreq = sorted[Math.floor(sorted.length / 2)];

    // 2. Note identification from median frequency
    const rawMidi = Math.round(12 * (Math.log(medianFreq / 440) / Math.log(2)) + 69);
    
    // Note name hysteresis (prevents jittering between adjacent semitones)
    if (this.currentMidi === null) {
      this.currentMidi = rawMidi;
      this.candidateMidi = null;
      this.candidateCount = 0;
    } else if (rawMidi !== this.currentMidi) {
      if (rawMidi === this.candidateMidi) {
        this.candidateCount++;
        if (this.candidateCount >= this.hysteresisThreshold) {
          this.currentMidi = rawMidi;
          this.candidateMidi = null;
          this.candidateCount = 0;
        }
      } else {
        this.candidateMidi = rawMidi;
        this.candidateCount = 1;
      }
    } else {
      this.candidateCount = 0;
      this.candidateMidi = null;
    }

    const effectiveMidi = this.currentMidi;
    const standardFreq = 440 * Math.pow(2, (effectiveMidi - 69) / 12);
    const rawCents = Math.round(1200 * (Math.log(medianFreq / standardFreq) / Math.log(2)));

    // 3. Cents exponential smoothing with deadband for analog studio feel
    const delta = rawCents - this.smoothedCents;
    if (Math.abs(delta) > 1.2) {
      // 0.28 smoothing factor offers crisp responsiveness without micro-tremor
      this.smoothedCents += delta * 0.28;
    }

    const pitchClass = ((effectiveMidi % 12) + 12) % 12;
    const octave = Math.floor(effectiveMidi / 12) - 1;
    const noteName = NOTE_NAMES_EN[pitchClass];
    const latinName = NOTE_NAMES_PT[pitchClass];

    return {
      frequency: medianFreq,
      midi: effectiveMidi + this.smoothedCents / 100,
      noteMidi: effectiveMidi,
      noteName,
      latinName,
      octave,
      cents: Math.round(this.smoothedCents),
      clarity: raw.clarity,
      volume: raw.volume,
    };
  }

  public reset(): void {
    this.freqHistory = [];
    this.smoothedCents = 0;
    this.currentMidi = null;
    this.candidateMidi = null;
    this.candidateCount = 0;
    this.lastActiveTimestamp = 0;
  }
}

/**
 * MelodyCollector: Collects debounced musical note events and duration-weighted pitch profiles.
 * Eliminates frame-rate bias and generates a clean melody tape.
 */
export class MelodyCollector {
  private activeNoteMidi: number | null = null;
  private activeNoteStartMs: number = 0;
  private activeNoteFreqSum: number = 0;
  private activeNoteFrames: number = 0;
  private durationWeights: number[] = new Array(12).fill(0);
  private tape: MelodyNote[] = [];
  private readonly maxTapeLength: number = 20;
  private readonly minStableDurationMs: number = 80; // Must sustain 80ms to count as a note
  private lastSampleTime: number = 0;

  public process(pitch: PitchDetectionResult | null, nowMs: number = performance.now()): MelodyNote | null {
    let finalizedNote: MelodyNote | null = null;

    if (pitch && pitch.clarity >= 0.72) {
      const midi = pitch.noteMidi;
      const dt = this.lastSampleTime > 0 ? Math.min(50, nowMs - this.lastSampleTime) : 16;
      this.lastSampleTime = nowMs;

      if (this.activeNoteMidi === midi) {
        // Sustaining current note
        this.activeNoteFreqSum += pitch.frequency;
        this.activeNoteFrames++;
      } else {
        // New note started - finalize old note if it was sustained long enough
        if (this.activeNoteMidi !== null) {
          const duration = nowMs - this.activeNoteStartMs;
          if (duration >= this.minStableDurationMs) {
            finalizedNote = this.commitNote(this.activeNoteMidi, duration, this.activeNoteFreqSum / Math.max(1, this.activeNoteFrames), nowMs);
          }
        }
        // Start tracking new note
        this.activeNoteMidi = midi;
        this.activeNoteStartMs = nowMs;
        this.activeNoteFreqSum = pitch.frequency;
        this.activeNoteFrames = 1;
      }
    } else {
      // Silence / unvoiced sound
      if (this.activeNoteMidi !== null) {
        const duration = nowMs - this.activeNoteStartMs;
        if (duration >= this.minStableDurationMs) {
          finalizedNote = this.commitNote(this.activeNoteMidi, duration, this.activeNoteFreqSum / Math.max(1, this.activeNoteFrames), nowMs);
        }
        this.activeNoteMidi = null;
        this.activeNoteStartMs = 0;
        this.activeNoteFreqSum = 0;
        this.activeNoteFrames = 0;
      }
      this.lastSampleTime = nowMs;
    }

    return finalizedNote;
  }

  private commitNote(midi: number, durationMs: number, avgFreq: number, timestamp: number): MelodyNote {
    const pitchClass = ((midi % 12) + 12) % 12;
    const octave = Math.floor(midi / 12) - 1;
    const noteNamePt = NOTE_NAMES_PT[pitchClass];
    const noteNameEn = NOTE_NAMES_EN[pitchClass];

    // Duration-weighted addition (capped at 4s per note to avoid disproportionate bias)
    const effectiveWeight = Math.min(4000, durationMs);
    this.durationWeights[pitchClass] += effectiveWeight;

    const melodyNote: MelodyNote = {
      id: `${midi}-${timestamp}-${Math.random().toString(36).slice(2, 6)}`,
      midiNote: midi,
      pitchClass,
      noteNamePt,
      noteNameEn,
      fullNotationPt: `${noteNamePt}${octave}`,
      fullNotationEn: `${noteNameEn}${octave}`,
      frequency: Math.round(avgFreq),
      durationMs: Math.round(durationMs),
      timestamp,
    };

    this.tape.push(melodyNote);
    if (this.tape.length > this.maxTapeLength) {
      this.tape.shift();
    }

    return melodyNote;
  }

  public getTape(): MelodyNote[] {
    return [...this.tape];
  }

  public getWeights(): number[] {
    return [...this.durationWeights];
  }

  public getEstimatedKeys(): KeyMatchSuggestion[] {
    const sungNotesList = this.tape.map((n) => n.fullNotationPt);
    return estimateTonalitiesFromWeights(this.durationWeights, sungNotesList);
  }

  public clear(): void {
    this.activeNoteMidi = null;
    this.activeNoteStartMs = 0;
    this.activeNoteFreqSum = 0;
    this.activeNoteFrames = 0;
    this.durationWeights.fill(0);
    this.tape = [];
    this.lastSampleTime = 0;
  }
}

/**
 * Vocal Classification (Tessitura Vocal)
 */
export interface VocalClassification {
  type: string;
  category: string;
  description: string;
  typicalRange: string;
  matchScore: number;
}

export function classifyVocalRange(minMidi: number, maxMidi: number, lang: "pt" | "en" | "es" = "pt"): VocalClassification {
  const noteDetailsMin = getNoteDetails(minMidi);
  const noteDetailsMax = getNoteDetails(maxMidi);
  const minNote = lang === "pt" ? noteDetailsMin.fullNotationPt : noteDetailsMin.fullNotationEn;
  const maxNote = lang === "pt" ? noteDetailsMax.fullNotationPt : noteDetailsMax.fullNotationEn;

  const midMidi = (minMidi + maxMidi) / 2;

  if (midMidi <= 48) {
    return {
      type: lang === "en" ? "Bass" : lang === "es" ? "Bajo" : "Baixo",
      category: lang === "en" ? "Male" : lang === "es" ? "Masculina" : "Masculina",
      description: lang === "en" ? "Very deep, resonant, and full male voice." : lang === "es" ? "Voz masculina muy grave, resonante y con cuerpo." : "Voz masculina muito grave, ressonante e encorpada.",
      typicalRange: lang === "en" ? `Your current range: ${minNote} to ${maxNote}` : lang === "es" ? `Tu rango actual: ${minNote} hasta ${maxNote}` : `Sua faixa atual: ${minNote} até ${maxNote}`,
      matchScore: 92,
    };
  } else if (midMidi <= 55) {
    return {
      type: lang === "en" ? "Baritone" : lang === "es" ? "Barítono" : "Barítono",
      category: lang === "en" ? "Male" : lang === "es" ? "Masculina" : "Masculina",
      description: lang === "en" ? "The most common male voice, balanced between warm mid-range and lows." : lang === "es" ? "La voz masculina más común, equilibrada entre medios y graves terciopelo." : "A voz masculina mais comum, equilibrada entre médios e graves aveludados.",
      typicalRange: lang === "en" ? `Your current range: ${minNote} to ${maxNote}` : lang === "es" ? `Tu rango actual: ${minNote} hasta ${maxNote}` : `Sua faixa atual: ${minNote} até ${maxNote}`,
      matchScore: 95,
    };
  } else if (midMidi <= 63) {
    return {
      type: "Tenor",
      category: lang === "en" ? "Male" : lang === "es" ? "Masculina" : "Masculina",
      description: lang === "en" ? "Bright and powerful male voice in the upper-mid range." : lang === "es" ? "Voz masculina brillante y potente en la región media-aguda." : "Voz masculina brilhante e potente na região média-aguda.",
      typicalRange: lang === "en" ? `Your current range: ${minNote} to ${maxNote}` : lang === "es" ? `Tu rango actual: ${minNote} hasta ${maxNote}` : `Sua faixa atual: ${minNote} até ${maxNote}`,
      matchScore: 94,
    };
  } else if (midMidi <= 69) {
    return {
      type: lang === "en" ? "Alto / Contralto" : "Contralto",
      category: lang === "en" ? "Female / High" : lang === "es" ? "Femenina / Aguda" : "Feminina / Aguda",
      description: lang === "en" ? "The lowest female voice, rich, deep, and velvety." : lang === "es" ? "La voz femenina más grave, con cuerpo, rica y terciopelo." : "A voz feminina mais grave, encorpada, rica e aveludada.",
      typicalRange: lang === "en" ? `Your current range: ${minNote} to ${maxNote}` : lang === "es" ? `Tu rango actual: ${minNote} hasta ${maxNote}` : `Sua faixa atual: ${minNote} até ${maxNote}`,
      matchScore: 93,
    };
  } else if (midMidi <= 76) {
    return {
      type: "Mezzo-Soprano",
      category: lang === "en" ? "Female / High" : lang === "es" ? "Femenina / Aguda" : "Feminina / Aguda",
      description: lang === "en" ? "Medium female voice with agility and warm lyrical timbre." : lang === "es" ? "Voz femenina media con agilidad y timbre lírico cálido." : "Voz feminina média com agilidade e timbre lírico quente.",
      typicalRange: lang === "en" ? `Your current range: ${minNote} to ${maxNote}` : lang === "es" ? `Tu rango actual: ${minNote} hasta ${maxNote}` : `Sua faixa atual: ${minNote} até ${maxNote}`,
      matchScore: 95,
    };
  } else {
    return {
      type: "Soprano",
      category: lang === "en" ? "Female / High" : lang === "es" ? "Femenina / Aguda" : "Feminina / Aguda",
      description: lang === "en" ? "The highest female voice, clear, bright, and penetrating." : lang === "es" ? "La voz femenina más aguda, límpida, brillante y penetrante." : "A voz feminina mais aguda, límpida, brilhante e penetrante.",
      typicalRange: lang === "en" ? `Your current range: ${minNote} to ${maxNote}` : lang === "es" ? `Tu rango actual: ${minNote} hasta ${maxNote}` : `Sua faixa atual: ${minNote} até ${maxNote}`,
      matchScore: 96,
    };
  }
}
