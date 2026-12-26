// The words shown on a clip: splitting speech into short captions, and drawing them on the picture.
// The preview and the saved file use the same drawing, so what is seen is what is posted.

import { arabicWords } from "./quran.js?v=777e93d37e";

const MAX_LETTERS = 36;
const MAX_WORDS = 7;
const PAUSE = 0.6; // seconds of silence that end a caption
const HOOK_SECONDS = 3.5;
const BREAK = /[.!?؟۔،,;:…]["'”’»)\]]*$/;
const ARABIC = /[\u0600-\u06ff]/;

/**
 * Captions for one clip: {start, end, text, show, verse, unsure}.
 *
 * A verified verse is written from the stored Quran text, never from what was heard. Arabic that
 * could be scripture but was not verified starts hidden, so a misheard verse is not posted by accident.
 */
export function makeCaptions(allWords, clip) {
  const words = allWords
    .filter((word) => word.start >= clip.start - 0.01 && word.end <= clip.end + 0.01)
    .map((word) => ({ ...word, arabic: ARABIC.test(word.text), verse: null, unsure: false }));
  const mostlyArabic = allWords.filter((word) => ARABIC.test(word.text)).length > allWords.length / 2;
  if (!mostlyArabic) for (const word of words) word.unsure = word.arabic;
  for (const reference of [...clip.references].sort((a, b) => a.verified - b.verified)) {
    mark(words, reference);
  }

  const captions = [];
  let group = [];
  const close = () => {
    if (!group.length) return;
    const { verse, unsure } = group[0];
    captions.push({
      start: group[0].start,
      end: group.at(-1).end,
      text: group.map((word) => word.text).join(" "),
      show: !unsure,
      verse,
      unsure,
    });
    group = [];
  };
  for (const word of words) {
    const last = group.at(-1);
    if (
      last &&
      (word.start - last.end >= PAUSE ||
        word.arabic !== last.arabic ||
        word.verse !== last.verse ||
        word.unsure !== last.unsure ||
        group.length >= MAX_WORDS ||
        letters(group) + letters([word]) > MAX_LETTERS)
    ) {
      close();
    }
    group.push(word);
    if (BREAK.test(word.text)) close();
  }
  close();
  captions.forEach((caption, i) => {
    const next = captions[i + 1]?.start ?? clip.end + PAUSE;
    if (next - caption.end < PAUSE) caption.end = next; // no flicker between captions
  });
  return captions;
}

const letters = (words) =>
  words.reduce((sum, word) => sum + word.text.replace(/\p{M}/gu, "").length + 1, 0);

/** Finds each place in the clip where a quote is spoken, and marks its words. */
function mark(words, { spoken, verified, verse, verseWords }) {
  const wanted = arabicWords(spoken);
  if (!wanted.length) return;
  const heard = words.flatMap((word) => arabicWords(word.text).map((text) => ({ text, word })));
  for (let i = 0; i + wanted.length <= heard.length; i++) {
    if (!wanted.every((text, k) => heard[i + k].text === text)) continue;
    const found = heard.slice(i, i + wanted.length).map((one) => one.word);
    const oneEach = new Set(found).size === found.length;
    found.forEach((word, k) => {
      word.unsure = !(verified && oneEach);
      if (word.unsure) return;
      word.text = verseWords[k];
      word.verse = verse;
    });
    i += wanted.length - 1;
  }
}

/** The size of the finished picture. */
export function frameSize(shape, width, height) {
  if (shape !== "original") return height >= 1080 ? { width: 1080, height: 1920 } : { width: 720, height: 1280 };
  const scale = Math.min(1, 1920 / Math.max(width, height));
  const even = (n) => Math.max(2, Math.round((n * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}

/** Loads the fonts for this clip's words, since a canvas does not wait for them. */
export async function loadFonts(clip) {
  const text = [clip.hook, ...clip.captions.map((caption) => caption.text)].join(" ");
  const fonts = [document.fonts.load('600 40px "Readex Pro"', text), document.fonts.load("40px Amiri", text)];
  await Promise.all(fonts).catch(() => {}); // the browser's own fonts still work
}

/**
 * Draws one finished picture. `source` is {width, height, paint}, or null before the video has loaded.
 * `paint(context, ...numbers)` copies part of the source, taking the same numbers as drawImage.
 * `time` is a time in the lecture.
 */
export function drawFrame(context, clip, source, time) {
  const { width, height } = context.canvas;
  context.fillStyle = "#0c1730";
  context.fillRect(0, 0, width, height);
  if (source) drawPicture(context, clip, source);
  const vertical = clip.shape !== "original";
  if (clip.hook && time < clip.start + HOOK_SECONDS) {
    drawText(context, clip.hook, { middle: height * (vertical ? 0.2 : 0.14), size: 0.066, box: true });
  }
  const at = time - (clip.shift ?? 0);
  const caption = clip.captions.find((one) => one.show && one.text.trim() && at >= one.start && at < one.end);
  if (caption) {
    // Above the buttons and text that apps draw over the bottom of a vertical video.
    drawText(context, caption.text, {
      middle: height * (vertical ? 0.72 : 0.84),
      size: caption.verse ? 0.082 : 0.062,
      font: caption.verse ? 'Amiri, "Traditional Arabic", serif' : undefined,
      below: caption.verse && `Quran ${caption.verse}`,
    });
  }
}

function drawPicture(context, { shape, slide }, { paint, width: w, height: h }) {
  const { width, height } = context.canvas;
  const cover = Math.max(width / w, height / h);
  const [cw, ch] = [width / cover, height / cover];
  const [left, top] = [(w - cw) * (shape === "crop" ? (slide ?? 0.5) : 0.5), (h - ch) / 2];
  if (shape !== "whole") return paint(context, left, top, cw, ch, 0, 0, width, height);
  // A tiny copy stretched to fill makes a soft background, in browsers without canvas filters too.
  const small = new OffscreenCanvas(18, 32);
  paint(small.getContext("2d"), left, top, cw, ch, 0, 0, 18, 32);
  context.imageSmoothingQuality = "high";
  context.drawImage(small, 0, 0, width, height);
  context.fillStyle = "rgb(12 23 48 / 0.45)";
  context.fillRect(0, 0, width, height);
  const fit = Math.min(width / w, height / h);
  paint(context, 0, 0, w, h, (width - w * fit) / 2, (height - h * fit) / 2, w * fit, h * fit);
}

function drawText(context, text, { middle, size, font = '"Readex Pro", system-ui, sans-serif', box, below }) {
  const { width, height } = context.canvas;
  let pixels = Math.min(width, height) * size;
  const set = () => (context.font = `600 ${pixels}px ${font}`);
  set();
  let lines = wrap(context, text, width * 0.84);
  while ((lines.length > 3 || lines.some((l) => context.measureText(l).width > width * 0.9)) && pixels > 12) {
    pixels *= 0.9;
    set();
    lines = wrap(context, text, width * 0.84);
  }
  const step = pixels * (font.startsWith("Amiri") ? 1.7 : 1.28);
  const top = middle - (step * (lines.length - 1)) / 2;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.direction = ARABIC.test(text) ? "rtl" : "ltr";
  if (box) {
    const wide = Math.max(...lines.map((line) => context.measureText(line).width)) + pixels * 1.1;
    context.fillStyle = "#ffffff";
    context.beginPath();
    context.roundRect((width - wide) / 2, top - step * 0.8, wide, step * (lines.length + 0.6), pixels * 0.35);
    context.fill();
    context.fillStyle = "#17408b";
    lines.forEach((line, i) => context.fillText(line, width / 2, top + i * step));
    return;
  }
  const write = (line, y) => {
    context.lineJoin = "round";
    context.lineWidth = pixels * 0.22;
    context.strokeStyle = "#0c1730";
    context.strokeText(line, width / 2, y);
    context.fillStyle = "#ffffff";
    context.fillText(line, width / 2, y);
  };
  lines.forEach((line, i) => write(line, top + i * step));
  if (below) {
    pixels = Math.min(width, height) * 0.04;
    context.font = `600 ${pixels}px "Readex Pro", system-ui, sans-serif`;
    context.direction = "ltr";
    write(below, top + lines.length * step);
  }
}

function wrap(context, text, limit) {
  const lines = [];
  for (const word of text.trim().split(/\s+/)) {
    const longer = lines.length ? `${lines.at(-1)} ${word}` : word;
    if (lines.length && context.measureText(longer).width <= limit) lines[lines.length - 1] = longer;
    else lines.push(word);
  }
  return lines;
}
