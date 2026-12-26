// Decides which stretches of a recording are speech, and which language each one is in.
// Times are in samples at 16 kHz unless a name says seconds.

export const RATE = 16000;
export const FRAME = 512;
const MAX_RUN = 28; // seconds; Whisper reads at most 30 at a time
const MAX_GAP = 2; // seconds
const CLEAR = 0.75; // how sure the detector must be of a language

const THRESHOLD = 0.5;
const PAD = 0.15 * RATE;
const MIN_SPEECH = 0.2 * RATE;
const MIN_SILENCE = 0.35 * RATE;
const MAX_SPEECH = MAX_RUN * RATE - FRAME - 2 * PAD;

/** Turns the chance of speech in each frame into stretches of speech, in seconds. */
export function findSpeech(chances, length) {
  const pieces = [];
  let start = null;
  let silence = null; // where the current pause began
  let pause = null; // the latest pause inside this stretch, the best place to split it
  const close = (end) => {
    if (end - start > MIN_SPEECH) pieces.push({ start, end });
    start = silence = pause = null;
  };
  chances.forEach((chance, i) => {
    const at = i * FRAME;
    if (start === null) {
      if (chance >= THRESHOLD) start = at;
      return;
    }
    if (chance >= THRESHOLD) {
      if (silence !== null && at - silence > 0.1 * RATE) pause = { from: silence, to: at };
      silence = null;
    } else if (silence === null && chance < THRESHOLD - 0.15) {
      silence = at;
    }
    if (silence !== null && at - silence >= MIN_SILENCE) {
      close(silence);
    } else if (at - start > MAX_SPEECH) {
      const split = pause ?? { from: at, to: at };
      close(split.from);
      start = split.to;
    }
  });
  if (start !== null) close(length);

  return pieces.map(({ start, end }, i) => {
    const before = i ? (start - pieces[i - 1].end) / 2 : start;
    const after = i < pieces.length - 1 ? (pieces[i + 1].start - end) / 2 : length - end;
    return {
      start: (start - Math.min(PAD, before)) / RATE,
      end: (end + Math.min(PAD, after)) / RATE,
    };
  });
}

/** Gives each unclear stretch the language of the clear one nearest to it in time. */
export function settleLanguages(pieces, heard, main) {
  const clear = pieces.map((piece, i) => ({ ...piece, ...heard[i] })).filter((p) => p.chance >= CLEAR);
  return pieces.map(({ start, end }, i) => {
    if (heard[i].chance >= CLEAR) return { start, end, language: heard[i].language };
    const distance = (other) => Math.max(other.start - end, start - other.end);
    const nearest = clear.reduce((a, b) => (a && distance(a) <= distance(b) ? a : b), null);
    return { start, end, language: nearest?.language ?? main };
  });
}

/** Joins neighbours in the same language, so Whisper has context and runs fewer times. */
export function joinRuns(spans) {
  const runs = [];
  for (const span of spans) {
    const last = runs.at(-1);
    if (
      last?.language === span.language &&
      span.start - last.end <= MAX_GAP &&
      span.end - last.start <= MAX_RUN
    ) {
      last.end = span.end;
    } else {
      runs.push({ ...span });
    }
  }
  return runs;
}

/** Joins word fragments and moves times from the run to the whole recording. */
export function toWords(chunks, run) {
  const words = [];
  for (const { text, timestamp } of chunks) {
    const trimmed = text.trim();
    if (!trimmed) continue;
    // Whisper often puts a made-up number, such as "2.", in front of a recited verse.
    if (!words.length && run.language === "ar" && /^\d+\.$/.test(trimmed)) continue;
    const start = run.start + (timestamp[0] ?? 0);
    const end = Math.min(run.start + (timestamp[1] ?? timestamp[0] ?? 0), run.end);
    if (words.length && !text.startsWith(" ")) {
      words.at(-1).text += trimmed;
      words.at(-1).end = Math.max(end, words.at(-1).end);
    } else {
      words.push({ text: trimmed, start: Math.min(start, end), end, language: run.language });
    }
  }
  return words;
}

/** Whisper sometimes gets stuck repeating a phrase. True when a run of words looks like that. */
export function isStuck(words) {
  if (words.length < 24) return false;
  const threes = words.slice(2).map((w, i) => `${words[i].text} ${words[i + 1].text} ${w.text}`);
  return new Set(threes).size < threes.length * 0.4;
}
