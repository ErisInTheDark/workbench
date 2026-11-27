/*
 * Exports:
 * - CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG: the CLI flag confirming a call may wait for an away user.
 * - ConfirmBlockUntilUserAvailabilityField: the optional tool field confirming the same; spread into each asking tool's input schema.
 * - ConfirmBlockUntilUserAvailabilityBodyField: that confirmation in a command's daemon request body.
 * - UserAwayError: an agent asked the user while no connected app marks them available; recognised across reloads by name.
 * - UserAvailability: namespace reading the confirmation from CLI flags into request bodies, building away failures and recognising them.
 */
import { z } from "workbench-shared/schema";

export const CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG = "--confirm-block-until-user-availability";

export const ConfirmBlockUntilUserAvailabilityField = {
  confirm_block_until_user_availability: z.literal(true).optional().describe(
    "Optional; omit by default. Set only after this call failed because the user is away and nothing else on your todo list remains; the call then waits for the user.",
  ),
};

/** The same confirmation as a command request body carries it to the daemon. */
export const ConfirmBlockUntilUserAvailabilityBodyField = {
  confirmBlockUntilUserAvailability: z.literal(true).optional(),
};

type ConfirmInput = { confirm_block_until_user_availability?: true | undefined };

const USER_AWAY_ERROR_NAME = "UserAwayError";

export class UserAwayError extends Error {
  override readonly name = USER_AWAY_ERROR_NAME;
}

export namespace UserAvailability {
  /** Tool input from a command line carrying the confirmation flag. */
  export function cliInput(flags: { has(flag: string): boolean }): ConfirmInput {
    return flags.has(CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG) ? { confirm_block_until_user_availability: true } : {};
  }

  /** Request body fields carrying a tool input's confirmation. */
  export function body(input: ConfirmInput): { confirmBlockUntilUserAvailability: true } | Record<string, never> {
    return input.confirm_block_until_user_availability ? { confirmBlockUntilUserAvailability: true } : {};
  }

  /** The away failure of a call that itself accepts `confirm_block_until_user_availability`. */
  export function away() {
    return new UserAwayError("The user is away. Continue all work you can do without them. Only once nothing else remains on your todo list, retry this call with confirm_block_until_user_availability: true to wait for their answer.");
  }

  /** The away failure of a call that cannot confirm blocking itself and must ask for network access up front instead. */
  export function awayForNetwork(target: string) {
    return new UserAwayError(`The user is away, so this thread cannot ask to reach ${target} now. Continue all work you can do without them. Only once nothing else remains on your todo list, ask with network_request and confirm_block_until_user_availability: true, then retry.`);
  }

  export function isAway(error: unknown): error is Error {
    return error instanceof Error && error.name === USER_AWAY_ERROR_NAME;
  }
}
