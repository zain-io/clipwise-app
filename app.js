import { askClaude } from "./claude.js";
import { checkAnswer } from "./finder.js";
import { canUseBest, listen } from "./listen.js";
import { cut, readSound } from "./media.js";
import { makeQuran } from "./quran.js";
import { recall, remember } from "./store.js";
import { clock, forPrompt, toSentences } from "./transcript.js";

const MIN_WORDS = 50;
const $ = (id) => document.getElementById(id);

let file = null;
let running = null; // the AbortController of the work under way
let lecture = null; // {key, file, sentences, result} on screen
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
  $("file-name").textContent = file.name;
  $("file-note").textContent = `${(file.size / 1e6).toFixed(file.size < 1e7 ? 1 : 0)} MB. Choose again to change it.`;
  $("start").disabled = false;
}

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

// The key stays for this tab, or in this browser when the person asks for that.
try {
  $("key").value = localStorage.getItem("clipwise-key") ?? sessionStorage.getItem("clipwise-key") ?? "";
  $("remember").checked = localStorage.getItem("clipwise-key") !== null;
} catch {}
$("remember").addEventListener("change", keepKey);
function keepKey() {
  try {
    localStorage.removeItem("clipwise-key");
    sessionStorage.removeItem("clipwise-key");
    const place = $("remember").checked ? localStorage : sessionStorage;
    if ($("key").value.trim()) place.setItem("clipwise-key", $("key").value.trim());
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
  if (!file || running) return;
  if (!$("key").value.trim()) {
    $("key").focus();
    return fail("Add your Claude API key first. Claude uses it to choose the clips.");
  }
  keepKey();
  running = new AbortController();
  const { signal } = running;
  const chosen = file;
  const languages = $("languages").value.split(",");
  const quality = $("quality").value;
  const key = [chosen.name, chosen.size, chosen.lastModified, languages, quality].join("|");
  show("working");
  lock(true);
  const awake = await navigator.wakeLock?.request("screen").catch(() => null);
  try {
    const saved = (await recall(key)) ?? {};
    let { words, result } = saved;
    if (!words) {
      stage("Reading the recording", 0);
      const { sound } = await readSound(chosen, (share) => stage("Reading the recording", share));
      signal.throwIfAborted();
      words = await listen({
        sound,
        languages,
        quality,
        saved: saved.partial,
        save: (partial) => remember(key, { partial }),
        report: reportListening(),
        signal,
      });
      signal.throwIfAborted();
      await remember(key, { words });
    }
    if (words.length < MIN_WORDS) {
      throw new Error(
        `Only ${words.length} spoken words were found, which is too few to clip. No clips were suggested.`,
      );
    }
    const sentences = toSentences(words);
    if (!result || chooseAgain) {
      stage("Claude is choosing clips", null, "This usually takes a minute or two.");
      const answer = await askClaude(sentences, $("key").value.trim(), signal);
      result = checkAnswer(sentences, answer, await quran());
      await remember(key, { words, result });
    }
    lecture = { file: chosen, sentences, result };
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
      $("heard").textContent = words.slice(-24).map((word) => word.text).join(" ");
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
  for (const id of ["file", "languages", "quality", "key"]) $(id).disabled = on;
  $("start").disabled = on || !file;
}

// Results

function showResults() {
  const { result } = lecture;
  URL.revokeObjectURL(fileUrl);
  fileUrl = URL.createObjectURL(lecture.file);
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

function card(clip) {
  const article = element("article");
  const body = element("div");
  body.append(
    element("h3", clip.title),
    element("span", `${clock(clip.start)} to ${clock(clip.end)}`, "quiet"),
    element("p", clip.description),
    ...clip.references.map(reference),
    more("Why this clip", clip.reason),
    more("Transcript", clip.transcript),
    saveButton(clip),
  );
  article.append(player(clip), body);
  return article;
}

function reference({ kind, spoken, stated, verified, note, place, verseText }) {
  const box = element("div", "", verified ? "ref ok" : "ref");
  const label = { quran: "Quran", hadith: "Hadith", dua: "Dua" }[kind];
  const head = element("div");
  head.append(element("b", verified ? "Verified" : "Needs review"), ` ${label}${place ? `, ${place}` : ""}`);
  box.append(head, element("p", note));
  if (!verified) box.append(element("p", `Heard: ${spoken}${stated ? ` (${stated})` : ""}`));
  if (verseText) {
    const verse = element("p", verseText, "verse");
    verse.lang = "ar";
    box.append(verse);
  }
  return box;
}

function more(title, text) {
  const details = element("details");
  details.append(element("summary", title), element("p", text));
  return details;
}

function player({ start, end, title }) {
  const box = element("div", "", "player");
  const video = element("video");
  const controls = element("div", "", "controls");
  const button = element("button", "Play");
  const slider = element("input");
  const time = element("span", clock(end - start).slice(2));
  Object.assign(video, { src: `${fileUrl}#t=${start}`, preload: "metadata", playsInline: true });
  Object.assign(slider, { type: "range", min: 0, max: end - start, step: 0.1, value: 0 });
  slider.setAttribute("aria-label", `Position in ${title}`);
  button.type = "button";
  const toggle = () => {
    if (!video.paused) return video.pause();
    for (const other of document.querySelectorAll("video")) if (other !== video) other.pause();
    if (video.currentTime < start - 0.3 || video.currentTime >= end) video.currentTime = start;
    video.play().catch(() => (time.textContent = "Cannot play here"));
  };
  button.addEventListener("click", toggle);
  video.addEventListener("click", toggle);
  video.addEventListener("loadedmetadata", () => box.classList.toggle("sound", !video.videoWidth));
  video.addEventListener("play", () => (button.textContent = "Pause"));
  video.addEventListener("pause", () => (button.textContent = "Play"));
  video.addEventListener("timeupdate", () => {
    slider.value = video.currentTime - start;
    if (video.currentTime >= end) video.pause();
  });
  slider.addEventListener("input", () => (video.currentTime = start + Number(slider.value)));
  controls.append(button, slider, time);
  box.append(video, controls);
  return box;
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
      const { extension, blob } = await cut(from, clip, cutting);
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
  const name = fileName(lecture.file.name.replace(/\.[^.]+$/, ""));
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
