// Runs the speech models away from the page, so the page stays responsive.

import {
  AutoModel,
  AutoProcessor,
  Tensor,
  WhisperForConditionalGeneration,
  env,
  pipeline,
} from "./vendor/transformers.js";
import { FRAME, RATE, isStuck, toWords } from "./speech.js?v=777e93d37e";

const CONTEXT = 64; // samples of the previous frame that the speech detector also needs
const MODELS = {
  fast: { name: "small", device: "wasm", dtype: "q8" },
  best: { name: "turbo", device: "webgpu", dtype: "q4f16" },
};

env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = "models/"; // files with this prefix come from the page, not the network
env.useBrowserCache = false;
env.fetch = async (url, options) => {
  if (!String(url).startsWith(env.localModelPath)) return fetch(url, options);
  const file = files[url.slice(env.localModelPath.length)];
  return file
    ? new Response(file, { headers: { "content-length": String(file.size) } })
    : new Response(null, { status: 404 });
};
env.backends.onnx.wasm.numThreads = 1;
env.backends.onnx.wasm.wasmPaths = {
  mjs: new URL("./vendor/ort.js", import.meta.url).href,
  wasm: new URL("./vendor/ort.wasm", import.meta.url).href,
};

let files = {}; // {name: Blob}, sent by the page before the first job
const loaded = {};
const once = (name, load) => (loaded[name] ??= load());

const jobs = {
  async files(input) {
    files = input.files;
  },

  /** The chance of speech in each frame of the audio. */
  async speech({ audio }) {
    const model = await once("vad", () =>
      AutoModel.from_pretrained("vad", { config: { model_type: "custom" }, dtype: "fp32" }),
    );
    const rate = new Tensor("int64", [BigInt(RATE)], []);
    let state = new Tensor("float32", new Float32Array(2 * 128), [2, 1, 128]);
    const input = new Float32Array(CONTEXT + FRAME);
    const chances = [];
    for (let at = 0; at < audio.length; at += FRAME) {
      input.copyWithin(0, FRAME);
      input.fill(0, CONTEXT);
      for (let i = 0; i < FRAME && at + i < audio.length; i++) input[CONTEXT + i] = audio[at + i] / 32768;
      const result = await model({
        input: new Tensor("float32", input.slice(), [1, input.length]),
        sr: rate,
        state,
      });
      state = result.stateN;
      chances.push(result.output.data[0]);
      if (chances.length % 2000 === 0) postMessage({ progress: at / audio.length });
    }
    return chances;
  },

  /** The likeliest of the given languages, and how sure the detector is of it. */
  async language({ audio, languages }) {
    const [model, processor] = await once("tiny", () =>
      Promise.all([
        WhisperForConditionalGeneration.from_pretrained("tiny", { device: "wasm", dtype: "q8" }),
        AutoProcessor.from_pretrained("tiny"),
      ]),
    );
    const { input_features } = await processor(toFloat(audio));
    const { decoder_start_token_id: start, lang_to_id: ids } = model.generation_config;
    const { logits } = await model({
      input_features,
      decoder_input_ids: new Tensor("int64", [BigInt(start)], [1, 1]),
    });
    const scores = logits.data;
    const all = Object.values(ids).map((id) => scores[id]);
    const top = Math.max(...all);
    const total = all.reduce((sum, score) => sum + Math.exp(score - top), 0);
    const chance = (language) => Math.exp(scores[ids[`<|${language}|>`]] - top) / total;
    const best = languages.reduce((a, b) => (chance(b) > chance(a) ? b : a));
    return { language: best, chance: chance(best) };
  },

  /** The timed words in one run of speech. */
  async words({ audio, run, quality }) {
    const listen = await listener(quality);
    const options = { language: run.language, task: "transcribe", return_timestamps: "word" };
    const samples = toFloat(audio);
    const words = toWords((await listen(samples, options)).chunks, run);
    if (!isStuck(words)) return words;
    const again = await listen(samples, { ...options, no_repeat_ngram_size: 6 });
    const retried = toWords(again.chunks, run);
    return isStuck(retried) ? [] : retried;
  },
};

function listener(quality) {
  const { name, device, dtype } = MODELS[quality];
  return once(name, () => pipeline("automatic-speech-recognition", name, { device, dtype }));
}

const toFloat = (audio) => Float32Array.from(audio, (sample) => sample / 32768);

onmessage = async ({ data: { job, input } }) => {
  try {
    postMessage({ result: await jobs[job](input) });
  } catch (error) {
    postMessage({ error: String(error?.message ?? error) });
  }
};
