import { askClaude } from "./claude.js?v=777e93d37e";
import { drawFrame, frameSize, loadFonts, makeCaptions } from "./captions.js?v=777e93d37e";
import { checkAnswer, postText } from "./finder.js?v=777e93d37e";
import { canUseBest, listen } from "./listen.js?v=777e93d37e";
import { cut, lengthOf, readSound } from "./media.js?v=777e93d37e";
import { makeQuran } from "./quran.js?v=777e93d37e";
import { recall, remember } from "./store.js?v=777e93d37e";
import { clock, forPrompt, toSentences } from "./transcript.js?v=777e93d37e";
import { embedUrl, hearVideo, readPasted, videoId, videoLength } from "./youtube.js?v=777e93d37e";

const MIN_WORDS = 50;
const RESULT = 2; // goes up when results gain something that saved ones lack
const $ = (id) => document.getElementById(id);

let file = null;
let running = null; // the AbortController of the work under way
let lecture = null; // {video or file, name, sentences, words, result, warning} on screen
let fileUrl = null;

const quran = once(async () => {
  const read = async (name) => (await fetch(`data/${name}`)).text();
  return makeQuran(
    ...(await Promise.all(["quran-simple.txt", "quran-simple-clean.txt", "quran-data.xml"].map(read))),
  );
});

function once(make) {
  let made;
  return () => (made ??= make().catch((error) => ((made = null), Promise.reject(error))));
}

// Setting up

function choose(chosen) {
  if (!chosen || running) return;
  file = chosen;
  $("link").value = "";
  describeSource();
  $("file-name").textContent = file.name;
  $("file-note").textContent = `${(file.size / 1e6).toFixed(file.size < 1e7 ? 1 : 0)} MB. Choose again to change it.`;
}

$("link").addEventListener("input", () => {
  if ($("link").value.trim()) {
    file = null;
    $("file").value = "";
    $("file-name").textContent = "Choose a lecture";
    $("file-note").textContent = "Video or audio from this device. It is not uploaded anywhere.";
  }
  describeSource();
});
function describeSource() {
  const link = Boolean($("link").value.trim());
  $("link-row").hidden = !link;
  $("quality-label").hidden = $("quality-note").hidden = link;
}
describeSource();
addEventListener("pageshow", describeSource); // browsers can put back a link without an input event

$("file").addEventListener("change", (event) => choose(event.target.files[0]));
for (const type of ["dragover", "dragleave", "drop"]) {
  $("drop").addEventListener(type, (event) => {
    event.preventDefault();
    $("drop").classList.toggle("over", type === "dragover");
    if (type === "drop") choose(event.dataTransfer.files[0]);
  });
}

canUseBest().then((can) => {
  $("quality").options[1].disabled = !can;
  describeQuality();
});
$("quality").addEventListener("change", describeQuality);
function describeQuality() {
  const best = $("quality").value === "best";
  $("quality-note").textContent = best
    ? "Downloads about 610 MB the first time and uses this computer's graphics chip. It hears Arabic much better."
    : "Downloads about 300 MB the first time, so use Wi-Fi. Arabic is often misheard, so expect more quotes to need review.";
}

// Keys stay for this tab, or in this browser when the person asks for that.
const KEYS = { key: "clipwise-key", gemini: "clipwise-gemini-key" };
try {
  for (const [id, name] of Object.entries(KEYS)) {
    $(id).value = localStorage.getItem(name) ?? sessionStorage.getItem(name) ?? "";
    if (localStorage.getItem(name) !== null) $("remember").checked = true;
  }
} catch {}
$("remember").addEventListener("change", keepKeys);
function keepKeys() {
  try {
    for (const [id, name] of Object.entries(KEYS)) {
      localStorage.removeItem(name);
      sessionStorage.removeItem(name);
      const value = $(id).value.trim();
      if (value) ($("remember").checked ? localStorage : sessionStorage).setItem(name, value);
    }
  } catch {}
}

$("setup").addEventListener("submit", (event) => {
  event.preventDefault();
  work();
});
$("retry").addEventListener("click", () => work());
$("again").addEventListener("click", () => work({ chooseAgain: true }));
$("stop").addEventListener("click", () => running?.abort());

// Working

async function work({ chooseAgain = false } = {}) {
  if (running) return;
  const link = $("link").value.trim();
  const video = link ? videoId(link) : null;
  if (link && !video) return fail("That does not look like a link to one YouTube video. Check it and try again.");
  if (!video && !file) return fail("Choose a lecture file or paste a YouTube link first.");
  const pasted = video ? $("pasted").value.trim() : "";
  if (video && !pasted && !$("gemini").value.trim()) {
    $("pasted").focus();
    return fail("Paste the transcript from YouTube first, or add a Gemini key.");
  }
  if (!$("key").value.trim()) {
    $("key").focus();
    return fail("Add your Claude API key first. Claude uses it to choose the clips.");
  }
  keepKeys();
  running = new AbortController();
  const { signal } = running;
  const source = video ? { video, name: `YouTube ${video}` } : { file, name: file.name };
  const languages = $("languages").value.split(",");
  const quality = $("quality").value;
  const key = (video ? ["youtube", video, languages, pasted] : [file.name, file.size, file.lastModified, languages, quality]).join("|");
  show("working");
  lock(true);
  const awake = await navigator.wakeLock?.request("screen").catch(() => null);
  try {
    const saved = (await recall(key)) ?? {};
    let { words, warning = null, result } = saved;
    if (!words) {
      if (pasted) words = await readTranscript(video, pasted, languages);
      else if (video) ({ words, warning } = await hearLink(video, languages, signal));
      else words = await hearFile(file, { key, languages, quality, saved, signal });
      signal.throwIfAborted();
      if (words.length >= MIN_WORDS) await remember(key, { words, warning });
    }
    if (words.length < MIN_WORDS) {
      throw new Error(
        `Only ${words.length} spoken words were found, which is too few to clip. No clips were suggested.`,
      );
    }
    // YouTube's own transcripts often have no punctuation, so give Claude more places to cut.
    const sentences = toSentences(words, pasted && isUnpunctuated(words) ? 15 : undefined);
    if (result?.version !== RESULT || chooseAgain) {
      stage("Claude is choosing clips", null, "This usually takes a minute or two.");
      const answer = await askClaude(sentences, $("key").value.trim(), signal);
      result = { version: RESULT, ...checkAnswer(sentences, answer, await quran()) };
      for (const clip of result.clips) {
        Object.assign(clip, { captions: makeCaptions(words, clip), shape: "crop", slide: 0.5, shift: 0 });
      }
      await remember(key, { words, warning, result });
    }
    lecture = { ...source, key, words, sentences, result, warning };
    showResults();
  } catch (error) {
    if (signal.aborted) {
      show(lecture ? "results" : null);
    } else {
      console.error(error);
      fail(error?.message || "Something went wrong.");
    }
  } finally {
    running = null;
    lock(false);
    awake?.release().catch(() => {});
  }
}

async function hearFile(chosen, { key, languages, quality, saved, signal }) {
  stage("Reading the recording", 0);
  const { sound } = await readSound(chosen, (share) => stage("Reading the recording", share));
  signal.throwIfAborted();
  return listen({
    sound,
    languages,
    quality,
    saved: saved.partial,
    save: (partial) => remember(key, { partial }),
    report: reportListening(),
    signal,
  });
}

async function readTranscript(id, pasted, languages) {
  stage("Reading the transcript", null);
  const words = readPasted(pasted, languages);
  if (!words.length) {
    throw new Error("No times were found in the transcript. Copy the lines with their times, such as 0:05.");
  }
  const duration = await videoLength(id);
  if (duration && words.at(-1).start > duration + 5) {
    throw new Error("This transcript is longer than the video. Check that both are from the same video.");
  }
  return words;
}

const isUnpunctuated = (words) =>
  words.filter((word) => /[.!?؟]$/.test(word.text)).length < words.length / 40;

async function hearLink(id, languages, signal) {
  const title = "Gemini is listening to the video";
  const note = "This can take several minutes for a long lecture. Keep this page open.";
  stage(title, null, note);
  const duration = await videoLength(id);
  signal.throwIfAborted();
  return hearVideo({
    id,
    languages,
    apiKey: $("gemini").value.trim(),
    duration,
    signal,
    report: ({ share, words }) => {
      stage(title, share, note);
      $("heard").textContent = lastWords(words);
    },
  });
}

const lastWords = (words) => words.slice(-24).map((word) => word.text).join(" ");

function fail(message) {
  $("problem-text").textContent = message;
  show("problem");
}

function reportListening() {
  const names = {
    download: "Getting the speech model",
    speech: "Finding the speech",
    languages: "Working out the languages",
    words: "Listening to the lecture",
  };
  let began = null;
  return ({ stage: name, share, words }) => {
    let note = "Keep this page open and in front. If it stops, choose the same file to carry on.";
    if (name === "words") {
      began ??= { at: Date.now(), share };
      const done = share - began.share;
      if (done > 0.02) {
        const minutes = Math.ceil(((Date.now() - began.at) * (1 - share)) / done / 60000);
        note = `About ${minutes} ${minutes === 1 ? "minute" : "minutes"} left. ${note}`;
      }
      $("heard").textContent = lastWords(words);
    }
    stage(names[name], share, note);
  };
}

function stage(title, share, note = "") {
  $("stage").textContent = share === null ? title : `${title}, ${Math.floor(share * 100)}%`;
  $("stage-note").textContent = note;
  $("bar").classList.toggle("waiting", share === null);
  $("bar").firstElementChild.style.width = share === null ? "" : `${share * 100}%`;
  if (share === null) $("bar").removeAttribute("aria-valuenow");
  else $("bar").setAttribute("aria-valuenow", Math.floor(share * 100));
}

function show(section) {
  for (const id of ["working", "problem", "results"]) $(id).hidden = id !== section;
  if (section === "working") $("heard").textContent = "";
}

function lock(on) {
  for (const id of ["file", "link", "languages", "quality", "key", "gemini", "pasted"]) $(id).disabled = on;
  $("start").disabled = on;
}

// Results

function showResults() {
  const { result } = lecture;
  URL.revokeObjectURL(fileUrl);
  fileUrl = lecture.file ? URL.createObjectURL(lecture.file) : null;
  $("warning").hidden = !lecture.warning;
  $("warning").textContent = lecture.warning ?? "";
  $("need-file").hidden = Boolean(lecture.file) || !result.clips.length;
  const count = result.clips.length;
  $("results-title").textContent =
    count === 0 ? "No clips stood up to checking" : count === 1 ? "1 clip" : `${count} clips`;
  $("clips").replaceChildren(...result.clips.map(card));
  $("rejected").hidden = !result.rejected.length;
  $("rejected").querySelector("summary").textContent =
    `${result.rejected.length} ${result.rejected.length === 1 ? "suggestion" : "suggestions"} left out`;
  $("rejected")
    .querySelector("ul")
    .replaceChildren(...result.rejected.map((r) => element("li", `${r.title}: ${r.problem}`)));
  show("results");
}

/** Keeps corrections to captions and framing for the next visit. */
function keepEdits() {
  const { key, words, warning, result } = lecture;
  clearTimeout(keepEdits.timer);
  keepEdits.timer = setTimeout(() => remember(key, { words, warning, result }), 500);
}

$("late-file").addEventListener("change", async (event) => {
  const [chosen] = event.target.files;
  event.target.value = "";
  if (!chosen || !lecture) return;
  const length = await lengthOf(chosen);
  const needed = Math.max(...lecture.result.clips.map((clip) => clip.end));
  if (length === null || length < needed - 2) {
    $("late-note").textContent =
      length === null ? "This file could not be read." : "This file is shorter than the YouTube video. Choose the same one.";
    return;
  }
  $("late-note").textContent = "";
  lecture.file = chosen;
  showResults();
});

function card(clip) {
  const article = element("article");
  const body = element("div");
  body.append(
    element("span", clip.theme, "theme"),
    element("h3", clip.title),
    element("span", `${clock(clip.start)} to ${clock(clip.end)}`, "quiet"),
    element("p", clip.description),
    postBox(clip),
    captionEditor(clip),
    ...clip.references.map(reference),
    more("Why this clip", clip.reason),
    more("Transcript", clip.transcript),
    ...(lecture.file ? [saveButton(clip)] : []),
  );
  const preview = lecture.file ? player(clip) : linkPlayer(clip);
  article.append(preview, body);
  body.addEventListener("redraw", () => preview.dispatchEvent(new Event("redraw")));
  return article;
}

function postBox(clip) {
  const box = element("div", "", "post");
  const text = postText(clip);
  const button = element("button", "Copy post text", "plain");
  button.type = "button";
  button.addEventListener("click", async () => {
    const copied = await navigator.clipboard.writeText(text).then(() => true, () => false);
    button.textContent = copied ? "Copied" : "Select the text to copy it";
    setTimeout(() => (button.textContent = "Copy post text"), 2500);
  });
  box.append(element("p", text), button);
  return box;
}

function linkPlayer({ start, end, title }) {
  const box = element("div", "", "player");
  const frame = element("iframe");
  Object.assign(frame, { src: embedUrl(lecture.video, start, end), title, loading: "lazy", allowFullscreen: true });
  frame.referrerPolicy = "strict-origin-when-cross-origin";
  const link = element("a", "Open this moment on YouTube");
  Object.assign(link, { href: `https://youtu.be/${lecture.video}?t=${Math.floor(start)}`, target: "_blank", rel: "noopener" });
  const line = element("p", "", "quiet");
  line.append(link);
  box.append(frame, line);
  return box;
}

/** The published English meaning, shown by Quran.com's own embed so that no copy is kept here. */
function meaning(verse) {
  const dark = getComputedStyle(document.body).backgroundColor !== "rgb(255, 255, 255)";
  const options = {
    verses: verse,
    translations: 131, // The Clear Quran, Dr. Mustafa Khattab
    showTranslationName: true,
    showArabic: false,
    audio: false,
    tafsir: false,
    lessons: false,
    reflections: false,
    answers: false,
    theme: dark ? "dark" : "light",
  };
  const frame = element("iframe", "", "meaning");
  frame.src = `https://quran.com/embed/v1?${new URLSearchParams(options)}`;
  frame.title = `The Clear Quran translation of ${verse}`;
  frame.loading = "lazy";
  return frame;
}
addEventListener("message", ({ origin, source, data }) => {
  if (origin !== "https://quran.com" || data?.type !== "quran-embed:resize") return;
  const frame = [...document.querySelectorAll(".meaning")].find((one) => one.contentWindow === source);
  if (frame && data.height > 0) frame.style.height = `${Math.min(Math.ceil(data.height), 900)}px`;
});

function reference({ kind, spoken, stated, verified, note, verse: numbers, place, verseText }) {
  const box = element("div", "", verified ? "ref ok" : "ref");
  const label = { quran: "Quran", hadith: "Hadith", dua: "Dua" }[kind];
  const head = element("div");
  head.append(element("b", verified ? "Verified" : "Needs review"), ` ${label}${place ? `, ${place}` : ""}`);
  box.append(head, element("p", note));
  if (!verified) box.append(element("p", `Heard: ${spoken}${stated ? ` (${stated})` : ""}`));
  if (verseText) {
    const verse = element("p", verseText, "verse");
    verse.lang = "ar";
    box.append(verse, meaning(numbers));
  }
  return box;
}

function more(title, text) {
  const details = element("details");
  details.append(element("summary", title), element("p", text));
  return details;
}

function captionEditor(clip) {
  const details = element("details", "", "captions");
  const unsure = clip.captions.filter((caption) => caption.unsure && !caption.show).length;
  details.open = unsure > 0;
  details.append(element("summary", "Words on screen"));
  const changed = () => {
    keepEdits();
    details.dispatchEvent(new Event("redraw", { bubbles: true }));
  };
  const hook = textField(clip.hook, "Opening line, shown for the first few seconds", (text) => {
    clip.hook = text;
    changed();
  });
  const label = element("label", "Opening line, shown for the first few seconds");
  label.append(hook);
  details.append(label);
  if (unsure) {
    details.append(
      element("p", "Arabic that could not be verified is hidden. Check it, correct it, then tick it to show it.", "alert"),
    );
  }
  const list = element("ul");
  for (const caption of clip.captions) {
    const row = element("li");
    const tick = element("input");
    Object.assign(tick, { type: "checkbox", checked: caption.show });
    tick.setAttribute("aria-label", `Show: ${caption.text}`);
    tick.addEventListener("change", () => {
      caption.show = tick.checked;
      changed();
    });
    const field = textField(caption.text, `Caption at ${clock(caption.start)}`, (text) => {
      caption.text = text;
      changed();
    });
    if (caption.verse) {
      field.readOnly = true; // written from the stored Quran text
      field.title = `Quran ${caption.verse}, from the stored text`;
    }
    row.append(tick, element("span", clock(caption.start - clip.start).slice(3), "quiet"), field);
    list.append(row);
  }
  details.append(list);
  return details;
}

function textField(value, name, onInput) {
  const field = element("input");
  Object.assign(field, { type: "text", value, dir: "auto" });
  field.setAttribute("aria-label", name);
  field.addEventListener("input", () => onInput(field.value));
  return field;
}

const SHAPES = {
  crop: "Vertical, filled",
  whole: "Vertical, whole picture",
  original: "Original shape",
};

function player(clip) {
  const { start, end, title } = clip;
  const box = element("div", "", "player");
  const video = element("video");
  const canvas = element("canvas");
  const context = canvas.getContext("2d");
  const controls = element("div", "", "controls");
  const button = element("button", "Play");
  const slider = element("input");
  const time = element("span", clock(end - start).slice(2));
  Object.assign(video, { src: `${fileUrl}#t=${start}`, preload: "auto", playsInline: true });
  Object.assign(slider, { type: "range", min: 0, max: end - start, step: 0.1, value: 0 });
  slider.setAttribute("aria-label", `Position in ${title}`);
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", `Preview of ${title}`);
  button.type = "button";

  const draw = () => {
    const { videoWidth: width, videoHeight: height } = video;
    if (!width) return;
    const size = frameSize(clip.shape, width, height);
    if (canvas.width !== size.width || canvas.height !== size.height) Object.assign(canvas, size);
    const paint = (onto, ...numbers) => onto.drawImage(video, ...numbers);
    const loaded = video.readyState >= 2;
    drawFrame(context, clip, loaded ? { paint, width, height } : null, Math.max(video.currentTime, start));
  };
  const animate = () => {
    draw();
    if (!video.paused) requestAnimationFrame(animate);
  };
  const toggle = () => {
    if (!video.paused) return video.pause();
    for (const other of document.querySelectorAll("video")) if (other !== video) other.pause();
    if (video.currentTime < start - 0.3 || video.currentTime >= end) video.currentTime = start;
    video.play().catch(() => (time.textContent = "Cannot play here"));
  };
  button.addEventListener("click", toggle);
  canvas.addEventListener("click", toggle);
  video.addEventListener("loadedmetadata", () => {
    box.classList.toggle("sound", !video.videoWidth);
    draw();
    loadFonts(clip).then(draw);
  });
  for (const event of ["loadeddata", "seeked", "pause"]) video.addEventListener(event, draw);
  video.addEventListener("play", () => {
    button.textContent = "Pause";
    animate();
  });
  video.addEventListener("pause", () => (button.textContent = "Play"));
  video.addEventListener("timeupdate", () => {
    slider.value = video.currentTime - start;
    if (video.currentTime >= end) video.pause();
  });
  slider.addEventListener("input", () => (video.currentTime = start + Number(slider.value)));
  controls.append(button, slider, time);
  box.append(video, canvas, controls, framing(clip, draw));
  box.addEventListener("redraw", () => loadFonts(clip).then(draw));
  return box;
}

function framing(clip, draw) {
  const box = element("div", "", "framing");
  const changed = () => {
    draw();
    keepEdits();
  };
  const select = element("select");
  for (const [value, name] of Object.entries(SHAPES)) select.append(new Option(name, value));
  select.value = clip.shape;
  const shape = element("label", "Shape");
  shape.append(select);
  const slide = range("Move the picture sideways", { min: 0, max: 1, step: 0.01, value: clip.slide }, (value) => {
    clip.slide = value;
    changed();
  });
  slide.hidden = clip.shape !== "crop";
  select.addEventListener("change", () => {
    clip.shape = select.value;
    slide.hidden = clip.shape !== "crop";
    changed();
  });
  box.append(shape, slide);
  if (lecture.video) {
    // Times from a link are only accurate to about a second.
    const timing = { min: -2, max: 2, step: 0.1, value: clip.shift };
    box.append(
      range("Captions earlier or later", timing, (value) => {
        clip.shift = value;
        changed();
      }),
    );
  }
  return box;
}

function range(name, settings, onInput) {
  const label = element("label", name);
  const slider = element("input");
  Object.assign(slider, { type: "range" }, settings);
  slider.addEventListener("input", () => onInput(Number(slider.value)));
  label.append(slider);
  return label;
}

function saveButton(clip) {
  const box = element("div", "", "row");
  const button = element("button", "Save clip");
  const note = element("span", "", "quiet");
  const from = lecture.file;
  button.type = "button";
  button.addEventListener("click", async () => {
    button.disabled = true;
    note.textContent = "";
    try {
      const cutting = (share) => (button.textContent = `Cutting, ${Math.floor(share * 100)}%`);
      await loadFonts(clip);
      const picture = {
        size: (width, height) => frameSize(clip.shape, width, height),
        draw: (context, source, time) => drawFrame(context, clip, source, time),
      };
      const { extension, blob } = await cut(from, clip, picture, cutting);
      save(`${fileName(clip.title)}.${extension}`, blob);
      note.textContent = `${(blob.size / 1e6).toFixed(1)} MB, ${extension.toUpperCase()}`;
    } catch (error) {
      console.error(error);
      note.textContent = error?.message || "This clip could not be cut.";
    }
    button.textContent = "Save clip";
    button.disabled = false;
  });
  box.append(button, note);
  return box;
}

$("transcript").addEventListener("click", () => {
  const name = fileName(lecture.name.replace(/\.[^.]+$/, ""));
  save(`${name} transcript.txt`, new Blob([forPrompt(lecture.sentences)], { type: "text/plain" }));
});

function save(filename, blob) {
  const link = element("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

const fileName = (title) => title.replace(/[^\p{L}\p{M}\p{N} _-]/gu, "").trim().slice(0, 80) || "clip";

function element(tag, text = "", className = "") {
  const made = document.createElement(tag);
  if (text) {
    made.textContent = text;
    made.dir = "auto";
  }
  if (className) made.className = className;
  return made;
}
