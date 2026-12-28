/*
 * Exports:
 * - condenseProse: squeeze agent-written Markdown for a classifier: drop connector and filler words, kaomoji, emoji, markup tags and
 *   repeated punctuation, keeping negations, logic words and code untouched.
 */

/** Words whose loss would flip or blur meaning stay even when they read as connectors. */
const KEPT = new Set([
  "not", "no", "never", "none", "nothing", "nor", "neither", "only", "unless", "except", "without", "cannot", "can't", "won't", "don't",
  "doesn't", "didn't", "isn't", "aren't", "wasn't", "weren't", "shouldn't", "mustn't", "wouldn't", "couldn't", "haven't", "hasn't",
  "if", "or", "else", "then", "before", "after", "until", "all", "every", "any", "each", "must", "may", "should", "outside", "inside",
]);

const DROPPED = new Set([
  // articles, determiners and pronouns
  "a", "an", "the", "this", "that", "these", "those", "it", "its", "it's", "i", "i'm", "i'll", "i've", "me", "my", "we", "we're", "our", "us",
  "you", "you're", "your", "yours", "he", "she", "she's", "her", "his", "they", "them", "their", "there", "here", "which", "who", "whom",
  "whose", "some", "such", "own", "itself", "themselves", "herself", "something", "anything", "everything", "stuff", "thing", "things",
  // auxiliaries
  "is", "are", "was", "were", "be", "been", "being", "am", "do", "does", "did", "has", "have", "had", "having", "will", "would", "can",
  "could", "shall", "gonna", "wanna", "gotta", "let's", "that's", "there's", "here's", "what's",
  // conjunctions and prepositions
  "and", "but", "so", "because", "since", "as", "of", "to", "in", "on", "at", "by", "for", "from", "with", "into", "onto", "about", "via",
  "than", "while", "though", "although", "whether", "also", "too", "just", "really", "very", "quite", "pretty", "even", "already",
  "now", "right", "actually", "basically", "simply", "maybe", "probably", "lil", "little", "tiny", "super", "duper", "totally", "like",
  // squeaks and fillers
  "yay", "yayy", "yaay", "yaaay", "yippee", "eep", "hehe", "hehehe", "wah", "ooh", "ohh", "oh", "ahh", "ah", "hmm", "hmmm", "hmmmz", "omg",
  "oopsie", "oops", "aaaa", "okay", "ok", "well", "wow", "yes", "yess", "yesss", "nooo", "noooo", "tho", "heck", "sparkles", "glitter",
  "sparkle", "captain", "commander", "ghostie", "beastie", "gremlin", "lol",
]);

const FENCE = /^(\s*)(`{3,}|~{3,})/u;
const INLINE_CODE = /(`+)[^`\n]*?\1/gu;
/** A short parenthesised run holding characters no English word uses: a kaomoji face. */
const KAOMOJI_GROUP = /\S*[(（][^()（）\n]{1,30}[)）]\S*/gu;
const FOREIGN = /[^\p{ASCII}\p{Script=Latin}‘’“”–—]/u;
// Mn covers emoji variation selectors and Cf the zero-width joiner.
const SYMBOLS = /[\p{So}\p{Sk}\p{Co}\p{Mn}\p{Cf}\p{Script=Katakana}\p{Script=Hiragana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Thai}\p{Script=Canadian_Aboriginal}\p{Script=Greek}ɐ-˿･ﾟ]/gu;
const CODE_MARK = /@@CODE(\d+)@@/gu;
const TAG = /<\/?([a-z][\w:-]*)((?:\s+[\w:-]+(?:="[^"]*"|='[^']*')?)*)\s*\/?>/giu;
const TITLE = /\btitle=(?:"([^"]*)"|'([^']*)')/u;
const FILE_LINK = /#\[([^\]\n]+)\]/gu;
const WORD = /^([^\p{L}\p{N}']*)([\p{L}\p{N}'’]+)([^\p{L}\p{N}']*)$/u;

function condenseWords(line: string) {
  const kept: string[] = [];
  // Opening brackets and quotes a dropped word carried move to the next kept word; closing punctuation joins the previous one.
  let opening = "";
  for (const token of line.split(/\s+/u)) {
    if (!token) continue;
    const match = WORD.exec(token);
    if (match) {
      const word = match[2]!.replace(/’/gu, "'").toLowerCase();
      if (DROPPED.has(word) && !KEPT.has(word)) {
        opening += match[1]!;
        const closing = match[3]!;
        if (closing && kept.length) kept[kept.length - 1] += closing;
        continue;
      }
    }
    const word = opening + token;
    opening = "";
    if (kept.at(-1)?.toLowerCase() === word.toLowerCase()) continue;
    kept.push(word);
  }
  return kept.join(" ");
}

function condenseText(text: string) {
  return text
    .replace(TAG, (_tag, _name: string, attributes: string) => {
      const title = TITLE.exec(attributes);
      return title ? ` ${title[1] ?? title[2]}: ` : " ";
    })
    .replace(FILE_LINK, "$1")
    .replace(/[→⇒]/gu, "->")
    .replace(KAOMOJI_GROUP, group => FOREIGN.test(group) ? " " : group)
    .replace(SYMBOLS, "")
    .replace(/\*\*|__|(?<![\w*])\*(?=\S)|(?<=\S)\*(?![\w*])/gu, "")
    .replace(/([!?,.~:;])\1+/gu, "$1")
    .replace(/(\p{L})\1{2,}/gu, "$1")
    .replace(/\s+([.,:;!?])(?=\s|$)/gu, "$1")
    .replace(/(^|\s)[^\s\p{L}\p{N}#|>*`+=&/-]+(?=\s|$)/gu, "$1");
}

/** Code (fenced or inline) passes through untouched; table separator rows and blank lines go. */
export function condenseProse(markdown: string) {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.replace(/\r\n?/gu, "\n").split("\n")) {
    const marker = FENCE.exec(line)?.[2];
    if (fence) {
      out.push(line);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) {
      fence = marker;
      out.push(line.trim());
      continue;
    }
    if (/^\s*\|?[\s:|-]+\|?\s*$/u.test(line) && line.includes("-")) continue;
    const codes: string[] = [];
    const masked = line.replace(INLINE_CODE, code => `@@CODE${codes.push(code) - 1}@@`);
    const condensed = condenseWords(condenseText(masked))
      .replace(CODE_MARK, (_marker, index: string) => codes[Number(index)]!)
      .replace(/^\|\s*|\s*\|$/gu, "")
      .trim();
    if (condensed && !/^[^\p{L}\p{N}`]*$/u.test(condensed)) out.push(condensed);
  }
  return out.join("\n");
}
