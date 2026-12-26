// Reads the sound of a recording and cuts clips from it, using the browser's own codecs.

import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
  WavOutputFormat,
  WebMOutputFormat,
} from "./vendor/mediabunny.js";
import { RATE } from "./speech.js?v=777e93d37e";

const LEAD = 0.15; // seconds kept before the first word
const TAIL = 0.35; // seconds kept after the last word
const SMALL = 300e6; // bytes; larger files cannot be decoded in one go

/** The recording's sound as 16-bit samples, one channel, 16 kHz, and whether it has a picture. */
export async function readSound(file, onProgress) {
  const input = open(file);
  let track;
  let hasPicture = false;
  try {
    track = await input.getPrimaryAudioTrack();
    hasPicture = Boolean(await input.getPrimaryVideoTrack());
  } catch {
    throw new Error("This file could not be read. Try an MP4, MOV, WebM, MP3, M4A or WAV file.");
  }
  if (!track) throw new Error("This recording has no sound.");

  const output = new Output({ format: new WavOutputFormat(), target: new BufferTarget() });
  const conversion = await Conversion.init({
    input,
    output,
    trim: { start: 0 },
    video: { discard: true },
    audio: (one) =>
      one.id === track.id
        ? { codec: "pcm-s16", numberOfChannels: 1, sampleRate: RATE, forceTranscode: true }
        : { discard: true },
  });
  if (!conversion.isValid) return { sound: await decodeWhole(file), hasPicture };
  conversion.onProgress = onProgress;
  await conversion.execute();
  return { sound: samplesOf(output.target.buffer), hasPicture };
}

export async function lengthOf(file) {
  return open(file)
    .computeDuration()
    .catch(() => null);
}

/**
 * Cuts one clip into a file, as MP4 when this browser can write it and WebM otherwise.
 * `size(width, height)` gives the finished size, and `draw(context, source, time)` draws each picture.
 */
export async function cut(file, { start, end }, { size, draw }, onProgress) {
  const from = Math.max(0, start - LEAD);
  const picture = await open(file).getPrimaryVideoTrack();
  const frame = picture && size(picture.displayWidth, picture.displayHeight);
  const context = frame && new OffscreenCanvas(frame.width, frame.height).getContext("2d", { alpha: false });
  const process = (sample) => {
    const paint = (onto, ...numbers) => sample.draw(onto, ...numbers);
    draw(context, { paint, width: sample.displayWidth, height: sample.displayHeight }, from + sample.timestamp);
    return context.canvas;
  };
  const formats = [
    { extension: "mp4", format: new Mp4OutputFormat({ fastStart: "in-memory" }), video: "avc", audio: "aac" },
    { extension: "webm", format: new WebMOutputFormat(), video: "vp9", audio: "opus" },
    { extension: "webm", format: new WebMOutputFormat(), video: "vp8", audio: "opus" },
  ];
  for (const { extension, format, video, audio } of formats) {
    const output = new Output({ format, target: new BufferTarget() });
    const conversion = await Conversion.init({
      input: open(file),
      output,
      tracks: "primary",
      trim: { start: from, end: end + TAIL },
      video: frame && {
        codec: video,
        forceTranscode: true,
        allowTransformationMetadata: false, // turn phone videos upright before drawing on them
        process,
        processedWidth: frame.width,
        processedHeight: frame.height,
      },
      audio: { codec: audio, forceTranscode: true },
    });
    const lost = conversion.discardedTracks.some(({ track }) => track.isVideoTrack() || track.isAudioTrack());
    if (!conversion.isValid || lost) continue;
    conversion.onProgress = onProgress;
    await conversion.execute();
    return { extension, blob: new Blob([output.target.buffer], { type: `video/${extension}` }) };
  }
  throw new Error("This browser cannot cut this kind of file. Try Chrome or Edge on a computer.");
}

const open = (file) => new Input({ source: new BlobSource(file), formats: ALL_FORMATS });

function samplesOf(wav) {
  const view = new DataView(wav);
  let at = 12;
  while (view.getUint32(at) !== 0x64617461) at += 8 + view.getUint32(at + 4, true); // "data"
  return new Int16Array(wav.slice(at + 8, at + 8 + (view.getUint32(at + 4, true) & ~1)));
}

/** For browsers without a streaming audio decoder. */
async function decodeWhole(file) {
  const problem = "This browser cannot read the sound in this file. Try Chrome or Edge.";
  if (file.size > SMALL) throw new Error(problem);
  const context = new OfflineAudioContext(1, 1, RATE);
  const decoded = await context.decodeAudioData(await file.arrayBuffer()).catch(() => {
    throw new Error(problem);
  });
  const channels = Array.from({ length: decoded.numberOfChannels }, (_, i) => decoded.getChannelData(i));
  return Int16Array.from({ length: decoded.length }, (_, i) => {
    const mixed = channels.reduce((sum, channel) => sum + channel[i], 0) / channels.length;
    return Math.max(-1, Math.min(1, mixed)) * 32767;
  });
}
