// Hears a public YouTube video through Google's Gemini API, which accepts YouTube links itself.
// Nothing is downloaded: the browser sends the link and the person's own key, and gets text back.

import { clock } from "./transcript.js?v=777e93d37e";

const URL_BASE = "https://generativelanguage.googleapis.com/v1beta/interactions";
const MODEL = "gemini-3.8-flash";
const MAX_REQUESTS = 12; // a long video takes several, each carrying on where the last one stopped
const LINE = /^\s*\[?((?:\d+:)?\d+:\d\d(?:\.\d+)?)\]?\s*\|\s*\[?((?:\d+:)?\d+:\d\d(?:\.\d+)?)\]?\s*\|\s*([a-z]{2})\s*\|\s*(.+?)\s*$/;

export function videoId(link) {
  let url;
  try {
    url = new URL(/^https?:/i.test(link.trim()) ? link.trim() : `https://${link.trim()}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  const [first, second] = url.pathname.split("/").filter(Boolean);
  let id = null;
  if (host === "youtu.be") id = first;
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    id = ["shorts", "live", "embed"].includes(first) ? second : url.searchParams.get("v");
  }
  return /^[\w-]{11}$/.test(id ?? "") ? id : null;
}

const prompt = (languages, from) => `\
Transcribe all the speech in this video${from ? `, starting at ${clock(from)} and` : ""} to the very end.

Write one line for each sentence, in this form and nothing else:
START | END | LANGUAGE | WORDS
For example: 12:05 | 12:11 | en | Patience is half of faith.

- START and END are times in the video, as MM:SS, or H:MM:SS after the first hour.
- LANGUAGE is one of: ${languages.join(", ")}. Start a new line whenever the language changes.
- Keep a line under 15 seconds.
- Write exactly what is said, in the language and script it is said in. Never translate.
- Arabic recitation: write only the words you hear, even when the speaker misses or changes a word. \
Do not complete or correct a verse from memory.
- Leave out music, noise and on-screen text. Do not summarise or skip any speech.
- When the video has finished, write END on its own line.`;

/** Timed words from the whole video. `report` gets {share, words}, share being null if unknown. */
export async function hearVideo({ id, languages, apiKey, duration, report, signal }) {
  const lines = [];
  let ended = false;
  for (let i = 0; i < MAX_REQUESTS && !ended; i++) {
    const from = lines.at(-1)?.end ?? 0;
    const text = await ask(id, prompt(languages, from), apiKey, signal);
    const more = readLines(text, languages, from);
    ended = /^\s*END\s*$/m.test(text);
    if (!more.length) break;
    lines.push(...more);
    const reached = lines.at(-1).end;
    report({ share: duration ? Math.min(1, reached / duration) : null, words: toTimedWords(lines) });
    if (duration && reached >= duration - 5) break;
  }
  if (duration && lines.some((line) => line.start > duration + 5)) {
    throw new Error("The times Gemini gave do not fit this video. Try again, or use the video file.");
  }
  const reached = lines.at(-1)?.end ?? 0;
  const missing = duration ? reached < duration * 0.85 : !ended;
  const total = duration ? ` of ${clock(duration)}` : "";
  return {
    words: toTimedWords(lines),
    warning: missing && lines.length
      ? `The transcript stops at ${clock(reached)}${total}, so later moments may be missing.`
      : null,
  };
}

export function readLines(text, languages, from = 0) {
  const lines = [];
  let last = from;
  for (const row of text.split("\n")) {
    const match = row.match(LINE);
    if (!match) continue;
    const [start, end] = [seconds(match[1]), seconds(match[2])];
    if (start < last - 1 || end < start) continue; // repeated, or out of order
    const language = languages.includes(match[3]) ? match[3] : guess(match[4], languages);
    const line = { start: Math.max(start, last), language, text: match[4] };
    line.end = Math.max(end, line.start + 0.5);
    lines.push(line);
    last = line.end;
  }
  return lines;
}

const seconds = (time) => time.split(":").reduce((total, part) => total * 60 + Number(part), 0);
const guess = (text, languages) =>
  /[\u0600-\u06ff]/.test(text) && languages.includes("ar") ? "ar" : languages[0];

/**
 * Timed words from the text copied out of YouTube's "Show transcript" panel: a time, then the words
 * said from that time, on the same line or the next.
 */
export function readPasted(text, languages) {
  const lines = [];
  for (const row of text.split("\n")) {
    const [, time, after] = row.trim().match(/^((?:\d+:)?\d{1,2}:\d\d)(.*)$/) ?? [];
    if (time) lines.push({ start: seconds(time), text: "" });
    const line = lines.at(-1);
    if (!line) continue; // headings above the first time
    line.text += ` ${withoutSpokenTime(time ? after.trim() : row.trim(), line.start)}`;
  }
  const spoken = [];
  for (const { start, text } of lines) {
    const words = text.replace(/\[[^\]]*\]|>>/g, " ").trim(); // [Music] and speaker marks
    if (words && start >= (spoken.at(-1)?.start ?? 0)) spoken.push({ start, text: words });
  }
  return toTimedWords(
    spoken.map(({ start, text }, i) => {
      const longest = start + Math.max(2, text.split(/\s+/).length * 0.8);
      const next = spoken[i + 1]?.start ?? start + 5; // the last line has no time after it
      const end = Math.max(start + 0.5, Math.min(longest, next));
      return { start, end, text, language: guess(text, languages) };
    }),
  );
}

/** YouTube also copies each time in words for screen readers, such as "1 minute, 5 seconds". */
function withoutSpokenTime(text, start) {
  const [label] = text.match(/^(?:\d+ (?:hour|minute|second)s?(?:, )?)+/) ?? [];
  if (!label) return text;
  const size = { hour: 3600, minute: 60, second: 1 };
  const parts = [...label.matchAll(/(\d+) (hour|minute|second)/g)];
  const total = parts.reduce((sum, [, count, unit]) => sum + count * size[unit], 0);
  return total === start ? text.slice(label.length) : text;
}

/** Spreads each line's words over its time, longer words taking longer. */
export function toTimedWords(lines) {
  return lines.flatMap(({ start, end, language, text }) => {
    const words = text.split(/\s+/);
    const total = words.reduce((sum, word) => sum + word.length + 1, 0);
    let at = start;
    return words.map((word) => {
      const from = at;
      at += ((end - start) * (word.length + 1)) / total;
      return { text: word, start: from, end: at, language };
    });
  });
}

async function ask(id, text, apiKey, signal) {
  const response = await fetch(URL_BASE, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      model: MODEL,
      store: false,
      input: [
        {
          type: "video",
          uri: `https://www.youtube.com/watch?v=${id}`,
          resolution: "low",
          processing: { type: "static" }, // the other mode may skip parts of the video
        },
        { type: "text", text },
      ],
      generation_config: { thinking_level: "low", max_output_tokens: 60000 },
    }),
  }).catch((error) => {
    signal.throwIfAborted();
    throw new Error("Gemini could not be reached. Check your connection.", { cause: error });
  });
  const answer = await response.json().catch(() => null);
  if (!response.ok) throw new Error(explain(response.status, answer));
  if (!["completed", "incomplete"].includes(answer?.status)) {
    throw new Error(`Gemini did not finish listening (${answer?.status ?? "no answer"}). Try again.`);
  }
  return answer.steps
    .filter((step) => step.type === "model_output")
    .flatMap((step) => step.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function explain(status, answer) {
  const error = (Array.isArray(answer) ? answer[0] : answer)?.error;
  const message = error?.message ?? "";
  if (/api key/i.test(message) || status === 401) return "Google did not accept this Gemini key. Check it and try again.";
  if (status === 429) return "You have reached your Gemini limit. Try again later, or use the video file.";
  return `Gemini could not hear this video. It must be public, not unlisted or private. (${message || status})`;
}

/** An embedded player for part of a video. */
export function embedUrl(id, start, end) {
  const range = end ? `&start=${Math.floor(start)}&end=${Math.ceil(end)}` : "";
  return `https://www.youtube-nocookie.com/embed/${id}?playsinline=1&rel=0&enablejsapi=1${range}`;
}

/** Asks the embedded player how long the video is. Gives null when it does not say. */
export function videoLength(id) {
  return new Promise((resolve) => {
    const frame = document.createElement("iframe");
    const finish = (length) => {
      clearInterval(timer);
      clearTimeout(limit);
      removeEventListener("message", listen);
      frame.remove();
      resolve(length);
    };
    const listen = ({ source, data }) => {
      if (source !== frame.contentWindow || typeof data !== "string") return;
      try {
        const length = JSON.parse(data).info?.duration;
        if (length > 0) finish(length);
      } catch {}
    };
    const call = () => frame.contentWindow?.postMessage(JSON.stringify({ event: "listening", id: 1 }), "*");
    const timer = setInterval(call, 400);
    const limit = setTimeout(() => finish(null), 10000);
    addEventListener("message", listen);
    frame.src = embedUrl(id);
    frame.className = "measure";
    frame.tabIndex = -1;
    frame.setAttribute("aria-hidden", "true");
    document.body.append(frame);
  });
}
