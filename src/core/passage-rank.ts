/**
 * Query-focused passage selection for fetched pages.
 *
 * Splits content into heading-aware chunks and ranks them with BM25. Tokens are
 * lowercased Latin/number words plus character bigrams for CJK runs, so it works
 * for Chinese/Japanese/Korean without a segmenter or any external model. All
 * offsets and lengths are UTF-16 code units (string indices), the same unit as
 * web_fetch's contentOffset.
 */

export interface Passage {
  /** Offset of the passage in the full content. */
  offset: number;
  /** Length of the passage. */
  chars: number;
  /** Nearest Markdown heading above the passage, when one exists. */
  heading?: string;
  text: string;
  score: number;
}

export interface PassageSelection {
  passages: Passage[];
  /** Number of chunks the content was split into. */
  totalPassages: number;
}

const TARGET_CHUNK_CHARS = 800;
const MAX_CHUNK_CHARS = 1_600;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD = /[\p{L}\p{N}]/u;

export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  let word = "";
  let cjkRun: string[] = [];
  const flushWord = (): void => {
    if (word.length > 1 || /\p{N}/u.test(word)) tokens.push(word);
    word = "";
  };
  const flushCjk = (): void => {
    if (cjkRun.length === 1) tokens.push(cjkRun[0]!);
    for (let i = 0; i + 1 < cjkRun.length; i += 1) tokens.push(cjkRun[i]! + cjkRun[i + 1]!);
    cjkRun = [];
  };
  for (const char of text.toLowerCase()) {
    if (CJK.test(char)) {
      flushWord();
      cjkRun.push(char);
    } else if (WORD.test(char)) {
      flushCjk();
      word += char;
    } else {
      flushWord();
      flushCjk();
    }
  }
  flushWord();
  flushCjk();
  return tokens;
}

interface Chunk {
  offset: number;
  text: string;
  heading?: string;
}

/** Groups lines into chunks of roughly TARGET_CHUNK_CHARS, breaking at headings and blank lines. */
export function chunkContent(content: string): Chunk[] {
  const chunks: Chunk[] = [];
  let heading: string | undefined;
  let start = 0;
  let current: string[] = [];
  let currentChars = 0;
  let currentHeading: string | undefined;
  let cursor = 0;

  const flush = (): void => {
    const text = current.join("");
    if (text.trim().length > 0) {
      chunks.push({ offset: start, text, ...(currentHeading === undefined ? {} : { heading: currentHeading }) });
    }
    current = [];
    currentChars = 0;
  };

  for (const line of content.split(/(?<=\n)/u)) {
    const lineChars = line.length;
    const headingMatch = /^#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line.trimEnd());
    const blank = line.trim().length === 0;
    if (headingMatch !== null || (blank && currentChars >= TARGET_CHUNK_CHARS) || currentChars + lineChars > MAX_CHUNK_CHARS) {
      flush();
    }
    if (headingMatch !== null) heading = headingMatch[1];
    if (current.length === 0) {
      start = cursor;
      currentHeading = heading;
    }
    current.push(line);
    currentChars += lineChars;
    cursor += lineChars;
  }
  flush();
  return chunks;
}

/**
 * Returns the passages most relevant to `question`, in document order, whose
 * combined length fits `maxChars`. Passages with no matching term are never returned.
 */
export function selectPassages(
  content: string,
  question: string,
  options: { maxPassages: number; maxChars: number },
): PassageSelection {
  const chunks = chunkContent(content);
  const queryTerms = [...new Set(tokenize(question))];
  if (chunks.length === 0 || queryTerms.length === 0) return { passages: [], totalPassages: chunks.length };

  const docs = chunks.map((chunk) => {
    const counts = new Map<string, number>();
    // The heading is part of what a passage is about.
    for (const token of tokenize(`${chunk.heading ?? ""}\n${chunk.text}`)) counts.set(token, (counts.get(token) ?? 0) + 1);
    let length = 0;
    for (const count of counts.values()) length += count;
    return { counts, length };
  });
  const avgLength = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
  const k1 = 1.2;
  const b = 0.75;
  const idf = new Map<string, number>();
  for (const term of queryTerms) {
    const df = docs.filter((doc) => doc.counts.has(term)).length;
    idf.set(term, Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)));
  }

  const scored = chunks.map((chunk, index) => {
    const doc = docs[index]!;
    let score = 0;
    for (const term of queryTerms) {
      const tf = doc.counts.get(term) ?? 0;
      if (tf === 0) continue;
      score += idf.get(term)! * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * doc.length / avgLength));
    }
    return { chunk, score };
  }).filter((entry) => entry.score > 0);

  scored.sort((left, right) => right.score - left.score || left.chunk.offset - right.chunk.offset);
  const picked: Passage[] = [];
  let used = 0;
  for (const { chunk, score } of scored) {
    if (picked.length >= options.maxPassages) break;
    const remaining = options.maxChars - used;
    if (remaining <= 0) break;
    // The top passage is always returned, cut to the budget if necessary; later ones must fit whole.
    if (chunk.text.length > remaining && picked.length > 0) continue;
    let chars = Math.min(chunk.text.length, remaining);
    const last = chunk.text.charCodeAt(chars - 1);
    if (chars < chunk.text.length && chars > 1 && last >= 0xd800 && last <= 0xdbff) chars -= 1;
    const text = chunk.text.slice(0, chars);
    picked.push({
      offset: chunk.offset,
      chars,
      ...(chunk.heading === undefined ? {} : { heading: chunk.heading }),
      text,
      score: Math.round(score * 1000) / 1000,
    });
    used += chars;
  }
  picked.sort((left, right) => left.offset - right.offset);
  return { passages: picked, totalPassages: chunks.length };
}
