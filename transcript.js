// Timed words grouped into numbered sentences. A word is {text, start, end, language}.

const SENTENCE_END = /[.!?؟۔…]["'”’»)\]]*$/;
const TITLE = /^(Mr|Mrs|Ms|Dr|Prof|St)\.$/i;
const LONG_PAUSE = 1.2; // seconds of silence that end a sentence even without punctuation
const MAX_WORDS = 45; // keeps cut points close together when punctuation is missing

export function toSentences(words, maxWords = MAX_WORDS) {
  const groups = [];
  let current = [];
  const close = () => {
    if (current.length) groups.push(current);
    current = [];
  };
  for (const word of words) {
    const last = current.at(-1);
    if (last && (word.start - last.end >= LONG_PAUSE || word.language !== last.language)) close();
    current.push(word);
    const ended = SENTENCE_END.test(word.text) && !TITLE.test(word.text);
    if (ended || current.length >= maxWords) close();
  }
  close();
  return groups.map((group, i) => ({
    number: i + 1,
    start: group[0].start,
    end: group.at(-1).end,
    text: group.map((word) => word.text).join(" "),
  }));
}

export function textBetween(sentences, first, last) {
  return sentences.slice(first - 1, last).map((s) => s.text).join(" ");
}

export function forPrompt(sentences) {
  return sentences.map((s) => `[${s.number}] (${clock(s.start)}) ${s.text}`).join("\n");
}

export function clock(seconds) {
  const whole = Math.floor(seconds);
  const two = (n) => String(n).padStart(2, "0");
  return `${Math.floor(whole / 3600)}:${two(Math.floor(whole / 60) % 60)}:${two(whole % 60)}`;
}

/** Words without case, punctuation or vowel marks, for comparing quotes with speech. */
export function comparable(text) {
  const kept = text.toLowerCase().normalize("NFKD").replace(/[\p{M}ـ'’ʿʾ`]/gu, "");
  return kept.match(/[\p{L}\p{N}_]+/gu) ?? [];
}

export function containsQuote(text, quote) {
  const wanted = comparable(quote);
  return wanted.length > 0 && ` ${comparable(text).join(" ")} `.includes(` ${wanted.join(" ")} `);
}
