/*
 * Exports:
 * - default textFileDocumentPort: a file document's disk reads, guarded saves and plain-text draft, as the port a
 *   text file controller edits through.
 */
import type { TextFileDocumentPort } from "./TextFileDocumentController";
import type { WorkbenchFileDocument } from "./WorkbenchFileStore";

export default function textFileDocumentPort(document: WorkbenchFileDocument): TextFileDocumentPort {
  const { drafts, path } = document;
  return {
    read: async () => {
      const file = await document.read();
      return { content: file.content, mtimeMs: file.mtimeMs };
    },
    save: async (content, expectedMtimeMs, force) => {
      const result = await document.save(content, expectedMtimeMs, force);
      return "actualMtimeMs" in result ? { kind: "conflict", message: result.error } : { kind: "saved", mtimeMs: result.mtimeMs };
    },
    drafts: {
      read: () => {
        const buffer = drafts.getBuffer(path);
        return buffer?.dirty ? { content: buffer.content, mtimeMs: buffer.expectedMtimeMs, history: buffer.history } : null;
      },
      write: ({ baseline, content, history, mtimeMs }) => drafts.setBuffer(path, {
        baselineContent: baseline, content, dirty: true, editorState: content, expectedMtimeMs: mtimeMs, headContent: null,
        history, mode: "plain", pendingWriteConflict: null, saveIssue: null,
      }),
      clear: () => drafts.clearBuffer(path),
      subscribe: listener => drafts.subscribe(() => listener()),
    },
  };
}
