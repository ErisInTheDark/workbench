/*
 * Exports:
 * - ThreadIdMentionPart: a run of plain text or one standalone uuid that may name a thread.
 * - splitThreadIdMentions: split text around standalone uuids; uuids inside paths, file names or longer identifiers stay text.
 * - isThreadIdMention: whether a whole string is one uuid.
 */

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// Not glued to identifier, path or file-name characters; a trailing full stop still ends a sentence.
const STANDALONE_UUID = new RegExp(`(?<![\\w./\\\\-])${UUID}(?![\\w/\\\\-]|\\.\\w)`, "giu");
const WHOLE_UUID = new RegExp(`^${UUID}$`, "iu");

export type ThreadIdMentionPart = { kind: "text"; text: string } | { kind: "thread"; threadId: string };

export function splitThreadIdMentions(text: string): ThreadIdMentionPart[] {
  const parts: ThreadIdMentionPart[] = [];
  let last = 0;
  for (const match of text.matchAll(STANDALONE_UUID)) {
    if (match.index > last) parts.push({ kind: "text", text: text.slice(last, match.index) });
    parts.push({ kind: "thread", threadId: match[0] });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ kind: "text", text: text.slice(last) });
  return parts;
}

export function isThreadIdMention(text: string) {
  return WHOLE_UUID.test(text);
}
