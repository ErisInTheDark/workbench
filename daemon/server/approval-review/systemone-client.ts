/*
 * Exports:
 * - SystemOneQuestionsSchema/SystemOneQuestions: typed noul, choice and score questions keyed by caller-chosen ids.
 * - SystemOneStateSchema/SystemOneState: the text or JSON content every question judges.
 * - SystemOneAnswer/SystemOneResult: one typed answer, and a whole reply with the model that answered.
 * - SystemOneEndpoint: where and as whom one request goes.
 * - requestSystemOne: ask a System One endpoint (Jev) questions about one state; every question must come back answered in kind.
 */
import { z } from "workbench-shared/schema";

const json = z.json();
const questionId = z.string().trim().min(1).max(128);

const SystemOneQuestionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("noul"), instructions: json, criteria: z.object({ true: json, false: json }).strict().optional() }).strict(),
  z.object({ type: z.literal("choice"), instructions: json, criteria: z.record(questionId, json) }).strict(),
  z.object({ type: z.literal("score"), instructions: json, criteria: z.array(json).min(2) }).strict(),
]);

export const SystemOneQuestionsSchema = z.record(questionId, SystemOneQuestionSchema)
  .refine(questions => Object.keys(questions).length > 0, "Ask at least one question.");
export type SystemOneQuestions = z.infer<typeof SystemOneQuestionsSchema>;

export const SystemOneStateSchema = json;
export type SystemOneState = z.infer<typeof SystemOneStateSchema>;

const probability = z.number().min(0).max(1);
const AnswerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("noul"), noul: probability }).loose(),
  z.object({ type: z.literal("choice"), choice: z.string(), confidence: probability }).loose(),
  z.object({ type: z.literal("score"), score: z.number(), confidence: probability }).loose(),
]);
export type SystemOneAnswer = z.infer<typeof AnswerSchema>;

const ResponseSchema = z.object({ model: z.string().optional(), answers: z.record(z.string(), AnswerSchema) }).loose();
export interface SystemOneResult {
  model: string | null;
  answers: Record<string, SystemOneAnswer>;
}

export interface SystemOneEndpoint {
  label: string;
  url: string;
  model: string;
  apiKey: string;
}

export async function requestSystemOne(
  endpoint: SystemOneEndpoint,
  request: { state: SystemOneState; questions: SystemOneQuestions },
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<SystemOneResult> {
  const response = await fetchImpl(endpoint.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${endpoint.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: endpoint.model, state: request.state, questions: request.questions }),
    signal,
  });
  if (!response.ok) throw new Error(`${endpoint.label} returned HTTP ${response.status}.`);
  const parsed = ResponseSchema.safeParse(await response.json());
  const unexpected = new Error(`${endpoint.label} returned an unexpected answer shape.`);
  if (!parsed.success) throw unexpected;
  const { model, answers } = parsed.data;
  if (Object.entries(request.questions).some(([id, question]) => answers[id]?.type !== question.type)) throw unexpected;
  return { model: model ?? null, answers };
}
