<docs tools="request_user_input request_user_input_wait message_wait subagent_wait subagent_queue git_arc_wait">
<!-- Prevent agents from restarting a lifecycle wait, polling it, or treating a Code cell yield as completion. Agents waiting on sibling claims slept in a shell (without a yield, so steers couldn't wake it) instead of calling git_arc_wait, hence "never sleep". -->
<!-- Subagent waits own a required yield window across CLI and providers, capped at 30 min so a stuck child cannot hold its parent asleep all night; the call ends, not the children. Other steer-interruptible waits offer Claude/OpenCode MCP-layer `timeoutMs`; Codex cells yield instead. Re-calling an answered wait is safe: waits re-read state, undelivered messages persist, queue places survive. Polling with short windows burns turns, so it stays forbidden. Shell and user-server `mcp_call` `yield_ms` answers while the work runs on, early on a user steer so it is not held behind the window (agent messages and MCP events wait, so sibling chatter cannot fragment a long command into many yields); its turn ending stops it, so agents must collect it with `shell_wait` within the turn. Where calls yield, every shell and user-server call must be bounded: neither `yield_ms` nor a timeout stops it after 5 s, and one without `yield_ms` still gains a steer-only yield window at 15 s, so a forgotten field never sleeps through the user. -->
## Workbench Long Waits

<harness:codex>
Use one blocking Workbench wait in one Code mode cell. Use only one long-wait cell at a time.

Use this Code mode shape. Replace the example tool and input with the Workbench Long Wait named by the owning mechanic:

```js
// @exec: {"yield_time_ms": 1500000, "max_output_tokens": 10000}
const result = await tools.mcp__wb__example_wait_command({});
for (const item of result.content ?? []) {
  if (item.type === "text") text(item.text);
}
```

Both `functions.exec` and `functions.wait` block until the cell completes or 25 minutes passes. Cell completion wakes the current attached call immediately. If 25 minutes passes first, the tool returns `Script running with cell ID <id>`.

After a still-running result, call `functions.wait` with the returned cell id:

```json
{
  "cell_id": "<id>",
  "yield_time_ms": 1500000,
  "max_tokens": 10000
}
```

If `functions.wait` returns another still-running result, call it again with the same cell id and arguments. Repeat until the cell completes. Scoped reloads preserve the call. A steer interrupts only tools that declare steer interruption; `request_user_input` and `request_user_input_wait` survive steers.

Never restart a still-running call. After `subagent_wait` yields, inspect progress before waiting again. Do not add script timeouts, sleep, poll, start parallel waits, or write timeout commentary. A Code-cell yield is not a lifecycle deadline, failure or reason to mark blocked.

If a steer interrupts the wait, apply it before more work.
</harness:codex>
<harness:opencode>
Use one blocking Workbench wait in one `execute` call. Await the owning `tools.wb.*` tool directly and return its result. The same program may run independent finite WB calls concurrently. Do not restart, sleep, poll, add a script timeout, or start another wait. The call remains owned until the tool returns.

`subagent_wait` uses `yield_ms`; other steer-interruptible waits use `timeoutMs`. Yielding/timing out isn't failure: inspect progress, then wait again if needed. Long shell commands and slow MCP calls take `yield_ms`: they run on until your turn ends; collect them with `shell_wait`.

If a steer interrupts the wait, apply it before more work.
</harness:opencode>
<harness:claude>
A wait blocks until it returns. `subagent_wait` uses `yield_ms`; other steer-interruptible waits use `timeoutMs`. Yielding/timing out isn't failure: inspect progress, then wait again if needed. Long shell commands and slow MCP calls take `yield_ms`: they run on until your turn ends; collect them with `shell_wait`. Never sleep in a shell to wait for Workbench state, poll with short windows or start a parallel wait; use the owning Workbench wait.

If a steer interrupts the wait, apply it before more work.
</harness:claude>
</docs>
