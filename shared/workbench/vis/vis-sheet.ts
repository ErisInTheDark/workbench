/*
 * Exports:
 * - VisLayoutSchema/VisLayout: what a check page's frame reports about its stories: each story's id, title, current
 *   view, options questions (values and current pick) and state names.
 * - VisPageSchema/VisPage: a check page's whole report: its stories, the control ids it read and what it reported.
 * - VisSheetFrame/VisSheet: one labelled frame of a story sheet and the control overrides it draws under; one story's frames.
 * - visSheets: every story's sheet (or only the named stories', by id or title): the story as picked, then once per other
 *   value of each question it asks, then once per other view (its states, or its demo while a state is picked).
 */
import { z } from "workbench-shared/schema";
import { VisControlIdSchema, visStoryViewId, type VisControls } from "./vis-contract";
import { VIS_MAX_REPORT_LENGTH, VIS_MAX_REPORTS } from "./vis-frame";

const text = z.string().max(500);

export const VisLayoutSchema = z.array(z.object({
  id: z.string().min(1).max(200),
  title: text,
  /** The story's view as picked: null for its demo, else a state's name. */
  view: z.string().max(200).nullable(),
  questions: z.array(z.object({ id: VisControlIdSchema, label: text, values: z.array(text).max(100), picked: text })).max(200),
  states: z.array(z.string().min(1).max(200)).max(50),
})).max(200);
export type VisLayout = z.infer<typeof VisLayoutSchema>;

export const VisPageSchema = z.object({
  stories: VisLayoutSchema,
  /** Every control id the page read through `wb.state.get`. */
  read: z.array(VisControlIdSchema).max(10_000),
  /** What the page reported about itself through `wb.report`. */
  errors: z.array(z.string().min(1).max(VIS_MAX_REPORT_LENGTH)).max(VIS_MAX_REPORTS),
});
export type VisPage = z.infer<typeof VisPageSchema>;

export interface VisSheetFrame { label: string; controls: VisControls }
export interface VisSheet { id: string; title: string; frames: VisSheetFrame[] }

export function visSheets(layout: VisLayout, stories?: readonly string[]): { sheets: VisSheet[]; unmatched: string[] } {
  const unique = layout.filter((story, index) => layout.findIndex(other => other.id === story.id) === index);
  const named = stories?.length ? unique.filter(story => stories.includes(story.id) || stories.includes(story.title)) : unique;
  const unmatched = (stories ?? []).filter(name => !unique.some(story => story.id === name || story.title === name));
  const sheets = named.map(story => {
    const view = visStoryViewId(story.id);
    // A stored view naming no state any more shows the demo, as the story itself does.
    const picked = story.view !== null && story.states.includes(story.view) ? story.view : null;
    return {
      id: story.id,
      title: story.title,
      frames: [
        { label: picked === null ? "as picked" : `as picked (state: ${picked})`, controls: {} },
        ...story.questions.flatMap(question => question.values.filter(value => value !== question.picked).map(value => ({
          label: `${question.label}: ${value}`, controls: { [question.id]: JSON.stringify(value) },
        }))),
        ...picked === null ? [] : [{ label: "demo", controls: { [view]: "null" } }],
        ...story.states.filter(state => state !== picked).map(state => ({ label: `state: ${state}`, controls: { [view]: JSON.stringify(state) } })),
      ],
    };
  });
  return { sheets, unmatched };
}
