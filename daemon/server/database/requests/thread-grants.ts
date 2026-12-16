/*
 * Exports:
 * - threadGrantRequests: database requests for the standing grants threads hold.
 */
import WorkbenchThreadGrantStore, { type ThreadGrantCommand } from "../../thread/WorkbenchThreadGrantStore.ts";
import { defineDatabaseRequest } from "./define-database-request.ts";

export const threadGrantRequests = {
  executeThreadGrants: defineDatabaseRequest({
    run: ({ database }, command: ThreadGrantCommand) => new WorkbenchThreadGrantStore(database).execute(command),
  }),
};
