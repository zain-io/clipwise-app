// Turns a recording's sound into timed words, sharing the work between a few workers.
//
// Whisper hears one language per stretch. Left alone it writes an Arabic verse inside an English
// talk as English, which would leave nothing to check against the Quran. So the language of each
// stretch of speech is decided first, choosing only from the languages expected in the lecture.

import { loadModels } from "./models.js?v=777e93d37e";
import { RATE, findSpeech, joinRuns, settleLanguages } from "./speech.js?v=777e93d37e";

const MODELS = { fast: ["tiny", "vad", "small"], best: ["tiny", "vad", "turbo"] };

/** True when this browser can run the more accurate model on the computer's graphics chip. */
export async function canUseBest() {
  const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
  return Boolean(adapter?.features.has("shader-f16")) && !isPhone();
}

/**
 * Calls report({stage, share, words}) as it goes. `saved` holds what an earlier, interrupted try
 * finished, and `save` is called with the same kind of value whenever there is more to keep.
 */
export async function listen({ sound, languages, quality, saved, save, report, signal }) {
  const progress = (share) => report({ stage: "download", share });
  const files = await loadModels(MODELS[quality], progress, signal);
  const pool = makePool(quality === "best" || isPhone() ? 1 : workersForThisDevice(), files, signal);
  try {
    let runs = saved?.runs;
    if (!runs) {
      report({ stage: "speech", share: 0 });
      pool.onProgress = (share) => report({ stage: "speech", share });
      const chances = await pool.run("speech", { audio: sound });
      const pieces = findSpeech(chances, sound.length);
      if (!pieces.length) throw new Error("No speech was found, so no clips were suggested.");
      runs = joinRuns(await nameLanguages(pool, sound, pieces, languages, report));
    }

    const heard = saved?.heard ?? {};
    const seconds = (list) => list.reduce((sum, run) => sum + run.end - run.start, 0);
    const all = seconds(runs);
    const inOrder = () => runs.flatMap((_, i) => heard[i] ?? []);
    const showWords = () => {
      const share = seconds(runs.filter((_, i) => heard[i])) / all;
      report({ stage: "words", share, words: inOrder() });
    };
    showWords();
    await Promise.all(
      runs.map(async (run, i) => {
        if (heard[i]) return;
        heard[i] = await pool.run("words", { audio: slice(sound, run), run, quality });
        showWords();
        await save({ runs, heard });
      }),
    );
    return inOrder();
  } finally {
    pool.close();
  }
}

async function nameLanguages(pool, sound, pieces, languages, report) {
  if (languages.length === 1) return pieces.map((piece) => ({ ...piece, language: languages[0] }));
  let done = 0;
  const heard = await Promise.all(
    pieces.map(async (piece) => {
      const result = await pool.run("language", { audio: slice(sound, piece), languages });
      report({ stage: "languages", share: ++done / pieces.length });
      return result;
    }),
  );
  return settleLanguages(pieces, heard, languages[0]);
}

const slice = (sound, { start, end }) =>
  sound.slice(Math.floor(start * RATE), Math.ceil(end * RATE));

const isPhone = () => /Android|iPhone|iPad|Mobile/.test(navigator.userAgent) || isTouchMac();
const isTouchMac = () => /Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1;

function workersForThisDevice() {
  const cores = navigator.hardwareConcurrency || 2;
  const memory = navigator.deviceMemory || 4;
  return Math.max(1, Math.min(3, Math.floor(cores / 2), Math.floor(memory / 2)));
}

/** Workers that each take the next waiting job as soon as they are free. */
function makePool(count, files, signal) {
  const waiting = [];
  const pool = { run, close, onProgress: null };
  const free = [];
  const all = Array.from({ length: count }, start);
  let ended = null;

  function start() {
    const worker = new Worker(new URL("./worker.js?v=777e93d37e", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }) => {
      if (data.progress !== undefined) return pool.onProgress?.(data.progress);
      const { resolve, reject } = worker.task;
      worker.task = null;
      free.push(worker);
      if (data.error) reject(new Error(data.error));
      else resolve(data.result);
      next();
    };
    worker.onerror = (event) => {
      event.preventDefault();
      end(new Error(event.message || "The listening part of the page could not start."));
    };
    give(worker, { job: "files", input: { files }, resolve() {}, reject: end });
    return worker;
  }
  function give(worker, task) {
    worker.task = task;
    worker.postMessage({ job: task.job, input: task.input });
  }
  function run(job, input) {
    return new Promise((resolve, reject) => {
      if (ended) return reject(ended);
      waiting.push({ job, input, resolve, reject });
      next();
    });
  }
  function next() {
    while (free.length && waiting.length) give(free.shift(), waiting.shift());
  }
  function end(error) {
    if (ended) return;
    ended = error;
    for (const worker of all) {
      worker.terminate();
      worker.task?.reject(error);
    }
    for (const task of waiting) task.reject(error);
  }
  function close() {
    end(new DOMException("Stopped", "AbortError"));
  }
  signal?.addEventListener("abort", close);
  return pool;
}
