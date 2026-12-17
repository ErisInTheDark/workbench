/*
 * Exports:
 * - EventSubscriptionPlaces: where a thread's subscription rows stood when the pointer entered its panel.
 * - EventSubscriptionPlacement: `place` splits subscriptions into listening and paused rows, keeping held places while the pointer
 *   is in the panel; `hold` records the places shown.
 */

/** Row ids in the order shown, and which of them showed as paused. */
export interface EventSubscriptionPlaces {
  order: readonly string[];
  paused: ReadonlySet<string>;
}

interface Placeable {
  id: string;
  paused?: true | undefined;
}

/**
 * Listening rows, then paused rows, each in subscription order. While places are held, rows stay under the heading and in the
 * order they showed, so pausing or resuming under the pointer moves nothing; rows that arrived since go after.
 */
function place<Subscription extends Placeable>(subscriptions: readonly Subscription[], held: EventSubscriptionPlaces | null) {
  const placedPaused = (subscription: Subscription) => held?.order.includes(subscription.id)
    ? held.paused.has(subscription.id)
    : subscription.paused === true;
  const rank = (subscription: Subscription) => {
    const index = held?.order.indexOf(subscription.id) ?? -1;
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  };
  const ordered = held ? [...subscriptions].sort((left, right) => rank(left) - rank(right)) : subscriptions;
  return {
    listening: ordered.filter(subscription => !placedPaused(subscription)),
    paused: ordered.filter(placedPaused),
  };
}

function hold(placed: { listening: readonly Placeable[]; paused: readonly Placeable[] }): EventSubscriptionPlaces {
  return {
    order: [...placed.listening, ...placed.paused].map(subscription => subscription.id),
    paused: new Set(placed.paused.map(subscription => subscription.id)),
  };
}

export const EventSubscriptionPlacement = { place, hold };
