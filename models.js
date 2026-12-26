// Downloads the speech models from Hugging Face. Each is pinned to one exact revision.

const WHISPER = {
  "config.json": 2e3,
  "generation_config.json": 4e3,
  "preprocessor_config.json": 1e3,
  "tokenizer.json": 2.48e6,
  "tokenizer_config.json": 2.8e5,
};
const MODELS = {
  vad: {
    from: "silero-vad/resolve/e71cae966052b992a7eca6b17738916ce0eca4ec",
    files: { "onnx/model.onnx": 2.2e6 }, // approximate bytes, for showing progress
  },
  tiny: {
    from: "whisper-tiny/resolve/ff4177021cc41f7db950912b73ea4fdf7d01d8e7",
    files: {
      ...WHISPER,
      "onnx/encoder_model_quantized.onnx": 10.1e6,
      "onnx/decoder_model_merged_quantized.onnx": 30.7e6,
    },
  },
  small: {
    from: "whisper-small_timestamped/resolve/65caa70f294b46e1c33ff820aae6b16d048ab818",
    files: {
      ...WHISPER,
      "onnx/encoder_model_quantized.onnx": 92.2e6,
      "onnx/decoder_model_merged_quantized.onnx": 156.8e6,
    },
  },
  turbo: {
    from: "whisper-large-v3-turbo_timestamped/resolve/b3f77bf9a8c4d5ea3415827033d1ffea7955fd9a",
    files: {
      ...WHISPER,
      "onnx/encoder_model_q4f16.onnx": 370e6,
      "onnx/decoder_model_merged_q4f16.onnx": 193.6e6,
    },
  },
};

/** The files of the named models, as {name: Blob}. Blobs are cheap to hand to several workers. */
export async function loadModels(names, onProgress, signal) {
  const wanted = names.flatMap((name) =>
    Object.entries(MODELS[name].files).map(([file, size]) => ({
      name: `${name}/${file}`,
      url: `https://huggingface.co/onnx-community/${MODELS[name].from}/${file}`,
      size,
    })),
  );
  const total = wanted.reduce((sum, file) => sum + file.size, 0);
  const cache = await globalThis.caches?.open("clipwise-models").catch(() => null);
  const files = {};
  let before = 0;
  for (const { name, url, size } of wanted) {
    const report = (bytes) => onProgress((before + Math.min(bytes, size)) / total);
    files[name] = await fetchFile(cache, url, report, signal);
    before += size;
  }
  return files;
}

/** Keeps each file in this browser when it allows that, so the next lecture starts sooner. */
async function fetchFile(cache, url, onBytes, signal) {
  const kept = await cache?.match(url).catch(() => null);
  if (kept) return kept.blob();
  const response = await fetch(url, { signal }).catch((error) => {
    signal.throwIfAborted();
    throw new Error("The speech model could not be downloaded. Check your connection.", { cause: error });
  });
  if (!response.ok) throw new Error(`The speech model could not be downloaded (${response.status}).`);
  const chunks = [];
  let bytes = 0;
  for (const reader = response.body.getReader(); ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    onBytes((bytes += value.length));
  }
  const blob = new Blob(chunks);
  await cache?.put(url, new Response(blob)).catch(() => {});
  return blob;
}
