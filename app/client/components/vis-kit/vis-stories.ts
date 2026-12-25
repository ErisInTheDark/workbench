/*
 * Exports:
 * - VisStoryEntry: one mounted Story's id and title, in page order.
 * - currentVisStory: the story a page shows: the stored one while it still exists, else the first.
 * - stepVisStory: the story `delta` places from the current one, wrapping round.
 * - registerVisStory: adds a mounted Story to the page's list until the returned cleanup runs.
 * - readVisStories/useVisStories: the page's mounted stories, in the order they mounted, read once or followed.
 */
import { useSyncExternalStore } from "react";

export interface VisStoryEntry { id: string; title: string }

export function currentVisStory(stories: readonly VisStoryEntry[], stored: string | null): string | null {
  return stories.some(story => story.id === stored) ? stored : stories[0]?.id ?? null;
}

export function stepVisStory(stories: readonly VisStoryEntry[], current: string | null, delta: number): string | null {
  if (!stories.length) return null;
  const index = Math.max(0, stories.findIndex(story => story.id === current));
  return stories[(index + delta + stories.length * Math.abs(delta)) % stories.length]!.id;
}

let stories: readonly VisStoryEntry[] = [];
/** Mounted Stories per id: a second one with the same id shares the first one's place until the last unmounts. */
const mounted = new Map<string, number>();
const listeners = new Set<() => void>();

function publish(next: readonly VisStoryEntry[]) {
  stories = next;
  for (const listener of [...listeners]) listener();
}

export function registerVisStory(entry: VisStoryEntry) {
  const count = mounted.get(entry.id) ?? 0;
  mounted.set(entry.id, count + 1);
  if (!count) publish([...stories, entry]);
  return () => {
    const left = (mounted.get(entry.id) ?? 1) - 1;
    if (left) {
      mounted.set(entry.id, left);
      return;
    }
    mounted.delete(entry.id);
    publish(stories.filter(story => story.id !== entry.id));
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function readVisStories() {
  return stories;
}

export function useVisStories() {
  return useSyncExternalStore(subscribe, readVisStories, readVisStories);
}
