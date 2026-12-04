/*
 * Exports:
 * - default ThreadHeaderActionsContext: the shell header's slot for the shown thread's own buttons, portalled in by
 *   the thread view; null where no header offers one.
 */
import { createContext } from "react";

const ThreadHeaderActionsContext = createContext<HTMLElement | null>(null);
export default ThreadHeaderActionsContext;
