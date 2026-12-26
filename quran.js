// Checks quoted Quran words against the Tanzil text stored in data/.
//
// Only an exact run of words found in one place in the Quran is verified. Anything close is shown
// with the verse it resembles, because one different word can be a transcription slip or a misquote.

import { comparable } from "./transcript.js?v=777e93d37e";

const MIN_WORDS = 4; // shorter runs are common phrases, not evidence of a verse
const CLOSE = 0.6; // similarity needed to show a verse as a possible match
const BASMALA_WORDS = 4;
const SPELLING = { "ٱ": "ا", "ى": "ي", "ی": "ي", "ک": "ك", "ة": "ه", "ء": "" };
// Common spellings that differ from Tanzil's by more than nameKey evens out.
const OTHER_NAMES = {
  3: ["Ali Imran", "Aal Imran", "Imran"],
  20: ["Taha"],
  36: ["Ya-Sin"],
  92: ["Al-Layl"],
  93: ["Ad-Duha"],
  94: ["Al-Inshirah"],
};

/** Arabic words with vowel marks and common spelling differences removed. */
export function arabicWords(text) {
  return comparable(text)
    .map((word) => word.replace(/[ٱىیکةء]/g, (letter) => SPELLING[letter]))
    .filter((word) => /[\u0600-\u06ff]/.test(word));
}

/** Builds the checker from the three Tanzil files: verses to show, verses to compare, surah list. */
export function makeQuran(displayFile, cleanFile, metadataFile) {
  const display = readVerses(displayFile);
  const words = [];
  const verseOf = [];
  const shown = []; // the same words as written in the text to show
  const positions = new Map();
  for (const { surah, verse, text } of readVerses(cleanFile).values()) {
    shown.push(...display.get(`${surah}:${verse}`).text.split(" ").filter((word) => arabicWords(word).length));
    for (const word of arabicWords(text)) {
      if (!positions.has(word)) positions.set(word, []);
      positions.get(word).push(words.length);
      words.push(word);
      verseOf.push([surah, verse]);
    }
  }
  const surahs = readSurahs(metadataFile);
  const sameVerse = (a, b) => verseOf[a][0] === verseOf[b][0] && verseOf[a][1] === verseOf[b][1];

  function matchAt(start, end) {
    const [surah, first] = verseOf[start];
    const last = verseOf[end - 1][1];
    const startsVerse = start === 0 || !sameVerse(start - 1, start);
    const endsVerse = end === words.length || !sameVerse(end, end - 1);
    return { surah, first, last, start, end, whole: startsVerse && endsVerse };
  }

  function exact(wanted) {
    const size = wanted.length;
    return (positions.get(wanted[0]) ?? [])
      .filter(
        (start) =>
          start + size <= words.length &&
          wanted.every((word, i) => words[start + i] === word) &&
          verseOf[start][0] === verseOf[start + size - 1][0],
      )
      .map((start) => matchAt(start, start + size));
  }

  /** The verses most like these words, or null when nothing is close. */
  function closest(wanted) {
    const votes = new Map();
    wanted.forEach((word, offset) => {
      const places = positions.get(word) ?? [];
      for (const position of places) {
        const start = position - offset;
        votes.set(start, (votes.get(start) ?? 0) + 1 / places.length);
      }
    });
    let best = null;
    let bestScore = CLOSE;
    for (const [start] of [...votes].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
      const first = Math.max(start, 0);
      const last = Math.min(start + wanted.length, words.length);
      if (last <= first || verseOf[first][0] !== verseOf[last - 1][0]) continue;
      const score = similarity(words.slice(first, last), wanted);
      if (score >= bestScore && (!best || score > bestScore)) {
        best = matchAt(first, last);
        bestScore = score;
      }
    }
    return best;
  }

  function finding(match, verified, note) {
    let text = "";
    for (let v = match.first; v <= match.last; v++) {
      text += (text && " ") + display.get(`${match.surah}:${v}`).text;
    }
    return {
      verified,
      note,
      verse: describe(match),
      place: `${surahs[match.surah - 1].name} ${describe(match)}`,
      verseText: text,
    };
  }

  function checkTranslation(stated) {
    const note = "There is no Arabic to compare.";
    const { surah, verses } = parseSource(stated ?? "");
    if (surah && verses.length && verses.every((v) => v >= 1 && v <= surahs[surah - 1].verses)) {
      const first = Math.min(...verses);
      const last = Math.max(...verses);
      if (last - first < 10) {
        return finding({ surah, first, last }, false, `${note} This is the verse the speaker named.`);
      }
    }
    return { verified: false, note };
  }

  function sourceProblem(match, stated) {
    if (!stated) return null;
    const { surah, verses } = parseSource(stated);
    if (!surah) {
      return `The words match this verse, but the stated source (${stated}) was not understood.`;
    }
    if (surah !== match.surah) {
      return `The speaker named ${surahs[surah - 1].name}, but the words are from this verse.`;
    }
    if (verses.some((v) => v < match.first || v > match.last)) {
      return `The speaker gave a different verse number (${stated}).`;
    }
    if (!verses.length && /\b(verse|ayah?|ayat)\b|آي[ةه]|الآي/i.test(stated)) {
      return `The words match this verse, but the stated number was not understood (${stated}).`;
    }
    return null;
  }

  /** Reads "Al-Baqarah 153", "chapter 2 verse 153" or "2:153" as a surah and verses. */
  function parseSource(stated) {
    const pair =
      stated.match(/\b(\d+)\s*:\s*(\d+)(?:\s*[-–]\s*(\d+))?/) ??
      stated.match(/\b(?:chapter|surah?|surat)\s+(\d+)\D+(\d+)(?:\s*[-–]\s*(\d+))?/i);
    if (pair) {
      const surah = Number(pair[1]);
      const known = surah >= 1 && surah <= surahs.length;
      return { surah: known ? surah : null, verses: pair.slice(2).filter(Boolean).map(Number) };
    }
    const source = ` ${nameKey(stated)} `;
    const named = surahs.filter((s) =>
      [s.name, s.arabic, s.english, ...(OTHER_NAMES[s.number] ?? [])].some((name) =>
        source.includes(` ${nameKey(name)} `),
      ),
    );
    return {
      surah: named.length === 1 ? named[0].number : null,
      verses: (stated.match(/\d+/g) ?? []).map(Number),
    };
  }

  function check(spoken, stated) {
    const wanted = arabicWords(spoken);
    if (!wanted.length) return checkTranslation(stated);
    if (wanted.length < MIN_WORDS) {
      return { verified: false, note: "Too few Arabic words to identify a verse." };
    }
    const matches = exact(wanted);
    if (!matches.length) {
      const near = closest(wanted);
      if (!near) return { verified: false, note: "No matching verse was found." };
      return finding(near, false, "Close to this verse, but the words differ.");
    }
    if (matches.length > 1) {
      const places = matches.slice(0, 5).map(describe).join(", ");
      const more = matches.length > 5 ? ` and ${matches.length - 5} more` : "";
      return { verified: false, note: `These words appear in ${places}${more}.` };
    }
    const problem = sourceProblem(matches[0], stated);
    if (problem) return finding(matches[0], false, problem);
    const note = matches[0].whole ? "The words match." : "The words match part of the passage.";
    const { start, end } = matches[0];
    return { ...finding(matches[0], true, note), verseWords: shown.slice(start, end) };
  }

  return { check, parseSource };
}

const describe = ({ surah, first, last }) =>
  first === last ? `${surah}:${first}` : `${surah}:${first}-${last}`;

/** A spelling-tolerant form, so "Al-Baqarah" and "Al-Baqara" compare as equal. */
function nameKey(name) {
  const arabic = arabicWords(name).map((word) => word.replace(/^ال/, ""));
  if (arabic.length) return arabic.join(" ");
  const words = name.toLowerCase().replace(/['’ʿʾ`]/g, "").match(/[a-z]+/g) ?? [];
  const article = /^(al|an|ar|as|ash|at|ad|adh|az|the|surah?|surat|chapter)$/;
  const named = words.filter((word) => !article.test(word));
  return (named.length ? named : words)
    .map((w) => w.replaceAll("ee", "i").replaceAll("oo", "u").replace(/(.)\1+/g, "$1").replace(/h$/, ""))
    .join(" ");
}

function readVerses(file) {
  const verses = new Map();
  for (const line of file.split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    let [surah, verse, text] = line.split("|");
    // Tanzil writes the basmala at the start of verse 1. It is not part of the verse, except in
    // Al-Faatiha, where it is the whole of verse 1.
    if (verse === "1" && surah !== "1" && surah !== "9") {
      text = text.split(" ").slice(BASMALA_WORDS).join(" ");
    }
    verses.set(`${surah}:${verse}`, { surah: Number(surah), verse: Number(verse), text });
  }
  return verses;
}

function readSurahs(xml) {
  return [...xml.matchAll(/<sura\s([^>]*)\/>/g)].map(([, attributes]) => {
    const value = (name) =>
      attributes.match(new RegExp(`\\b${name}="([^"]*)"`))[1].replaceAll("&#39;", "'").replaceAll("&apos;", "'");
    return {
      number: Number(value("index")),
      verses: Number(value("ayas")),
      arabic: value("name"),
      name: value("tname"),
      english: value("ename"),
    };
  });
}

/** Twice the number of words in matching blocks, over the total: 1 is identical, 0 is unrelated. */
function similarity(a, b) {
  const matching = (aFrom, aTo, bFrom, bTo) => {
    let size = 0;
    let aAt = 0;
    let bAt = 0;
    for (let i = aFrom; i < aTo; i++) {
      for (let j = bFrom; j < bTo; j++) {
        let k = 0;
        while (i + k < aTo && j + k < bTo && a[i + k] === b[j + k]) k++;
        if (k > size) [size, aAt, bAt] = [k, i, j];
      }
    }
    if (!size) return 0;
    return size + matching(aFrom, aAt, bFrom, bAt) + matching(aAt + size, aTo, bAt + size, bTo);
  };
  return (2 * matching(0, a.length, 0, b.length)) / (a.length + b.length);
}
