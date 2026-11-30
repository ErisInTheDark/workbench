/*
 * Exports:
 * - OpenDesignModel: one chat model an Open Design account may use, with the limits OpenCode needs.
 * - readOpenDesignCatalogue: amr-link's `/v1/models` listing as chat models, or null when the body is no listing.
 */
import { z } from "workbench-shared/schema";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";

export interface OpenDesignModel {
  id: string;
  name: string;
  context: number;
  output: number;
  /** OpenCode input kinds, text first. */
  input: string[];
}

const listingSchema = z.object({ data: z.array(z.unknown()) });
const rowSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1).optional(),
  kind: z.string().optional(),
  type: z.string().optional(),
  architecture: z.object({
    input_modalities: z.array(z.string()).optional(),
    output_modalities: z.array(z.string()).optional(),
  }).loose().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).loose();

const VIDEO_KINDS = new Set(["video", "videos", "video_generation", "video_generations"]);
const INPUT_KINDS = new Set(["image", "audio", "video", "pdf"]);
/** The listing omits limits for some models; these match what OpenCode assumes for an unknown model. */
const FALLBACK = { context: 200_000, output: 32_000 };
/**
 * Output budgets the listing overstates: asking for more is refused with a 400 naming no field, so every turn of a client
 * that sends the listed budget fails (measured by the magpie Open Design plugin).
 */
const OUTPUT_CAPS: Readonly<Record<string, number>> = { "glm-5.3-flash": 131_072, "gemini-3.8-flash": 65_536 };

const positive = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;

export function readOpenDesignCatalogue(body: unknown): OpenDesignModel[] | null {
  const listing = conformToZodSchema(listingSchema, body);
  if (!listing.success) return null;
  return listing.data.data.flatMap((raw): OpenDesignModel[] => {
    const row = rowSchema.safeParse(raw);
    if (!row.success) return [];
    const { id, name, kind, type, architecture, metadata } = row.data;
    const outputs = architecture?.output_modalities;
    if (VIDEO_KINDS.has((kind ?? type ?? "").toLowerCase()) || (outputs && !outputs.includes("text"))) return [];
    const output = positive(metadata?.context_budget) ?? FALLBACK.output;
    return [{
      id, name: name ?? id,
      context: positive(metadata?.context_limit) ?? FALLBACK.context,
      output: Math.min(output, OUTPUT_CAPS[id] ?? output),
      input: ["text", ...new Set((architecture?.input_modalities ?? []).filter(input => INPUT_KINDS.has(input)))],
    }];
  });
}
