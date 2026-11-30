/*
 * Exports:
 * - MessageTemplateFields: optional `messageFile`/`messageArgs` input fields a command adds beside its message text field.
 * - MessageTemplateInputSchema: reads those fields from any parsed command input.
 * - refineMessageTemplateInput: require exactly one of the text or `messageFile`, and args only beside a file.
 * - parseMessageTemplateFlags: read `--message`, `--message-file` and repeatable `--arg key=value` CLI flags.
 * - renderWorkbenchMessageTemplate: render a template file inside the caller's folder as instruction Markdown: `<link href>` imports,
 *   overrides, strict `{name}` slots and stripped comments; recipient selectors stay for delivery to resolve.
 * - hasRecipientSelectors: whether rendered template text still holds selectors only a recipient's own daemon can resolve.
 */
import path from "node:path";
import { z } from "workbench-shared/schema";
import { createInstructionFileGeneration } from "../instructions/instruction-file-generation";
import { stripWorkbenchInstructionHtmlComments } from "../instructions/instruction-context-filter";
import { listMarkdownProseRanges } from "../instructions/markdown-code";

export const MessageTemplateFields = {
  messageFile: z.string().trim().min(1).optional().describe(
    "Instead of the text: a Markdown template inside the working directory, rendered like instruction files: `<link href=\"./x\" />` imports, "
    + "`{name}` slots filled from messageArgs, comments stripped, `<harness:…>`/`<model …>` selectors resolved for the recipient.",
  ),
  messageArgs: z.record(z.string(), z.string()).optional()
    .describe("messageFile slot values; every prose slot needs one and every value must be used."),
};

export const MessageTemplateInputSchema = z.object(MessageTemplateFields).passthrough();

/** Exactly one of the text or its template; args only beside a template. */
export function refineMessageTemplateInput(
  input: { message?: string | undefined; messageFile?: string | undefined; messageArgs?: Record<string, string> | undefined },
  context: z.RefinementCtx,
) {
  if (Boolean(input.message) === Boolean(input.messageFile)) {
    context.addIssue({ code: "custom", message: "Exactly one of message or messageFile is required." });
  }
  if (input.messageArgs && !input.messageFile) context.addIssue({ code: "custom", message: "messageArgs needs messageFile." });
}

/** `--message`, or `--message-file` with repeatable `--arg key=value`; the first `=` splits, so values keep their own. */
export function parseMessageTemplateFlags(flags: { optional(name: string): string | null; repeated(name: string): string[] }) {
  const message = flags.optional("--message") ?? undefined;
  const messageFile = flags.optional("--message-file") ?? undefined;
  const args = flags.repeated("--arg").map((entry) => {
    const split = entry.indexOf("=");
    if (split < 1) throw new Error(`--arg takes <key>=<value>: ${entry}`);
    return [entry.slice(0, split), entry.slice(split + 1)] as const;
  });
  return { message, messageFile, ...(args.length ? { messageArgs: Object.fromEntries(args) } : {}) };
}

export async function renderWorkbenchMessageTemplate(cwd: string, file: string, args: Readonly<Record<string, string>> = {}) {
  const relative = path.relative(cwd, path.resolve(cwd, file));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`messageFile must name a file inside the working directory: ${file}`);
  }
  const generation = await createInstructionFileGeneration({ rootPath: cwd, scopeLabel: "the working directory" });
  const rendered = await generation.render(relative.split(path.sep).join("/"), args, { strict: true });
  const text = stripWorkbenchInstructionHtmlComments(rendered).trim();
  if (!text) throw new Error(`messageFile rendered no text: ${file}`);
  return text;
}

const RECIPIENT_SELECTOR = /<\/?(?:harness|model|shell|role|workspace|setting|available):[^<>\n]+>|<model matches="|<docs tools="|<\/?else>|<\/?>/u;

export function hasRecipientSelectors(text: string) {
  return listMarkdownProseRanges(text).some(([start, end]) => RECIPIENT_SELECTOR.test(text.slice(start, end)));
}
