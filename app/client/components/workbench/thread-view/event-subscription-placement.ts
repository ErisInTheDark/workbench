/*
 * Exports:
 * - EventSubscriptionPlaces: where a thread's subscription rows stood when the pointer entered its panel.
 * - EventSubscriptionPlacement: `place` splits subscriptions into listening and paused rows, keeping held places while the pointer
 *   is in the panel; `hold` records the places shown; `adopt` moves rows the user paused or resumed in held places at once.
 */

/** Row ids in subscription order, and which of them show as paused. */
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
 * order they showed, so changes the user did not make move nothing under the pointer; rows that arrived since go after.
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

function hold(subscriptions: readonly Placeable[]): EventSubscriptionPlaces {
  return {
    order: subscriptions.map(subscription => subscription.id),
    paused: new Set(subscriptions.filter(subscription => subscription.paused === true).map(subscription => subscription.id)),
  };
}

/** The user's own pause or resume shows at once, like the sidebar's placement hold folding in the user's moves. */
function adopt(held: EventSubscriptionPlaces, ids: readonly string[], paused: boolean): EventSubscriptionPlaces {
  const next = new Set(held.paused);
  for (const id of ids) {
    if (paused) next.add(id);
    else next.delete(id);
  }
  return { ...held, paused: next };
}

export const EventSubscriptionPlacement = { place, hold, adopt };
