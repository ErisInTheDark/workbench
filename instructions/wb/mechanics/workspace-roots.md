<!-- Daemon-project threads have no catalogue repository; machine Git arcs cover their file edits. Agents otherwise assume the cwd is a project, scatter files there, or refuse system-wide work; this block makes the shared workspace cwd, the private scratch folder, read-anywhere sandbox and approval-gated escalation explicit. -->
<!-- Agents without a scratch folder wrote temp files into user temp (blocked by claims) or into project folders; every thread now gets one, deleted on archive (subagents: on settle). -->
<!-- MCP tool calls run from the thread cwd; agents that cannot `cd` select another root through `workdir` where a tool offers it (arc tools use rootId/root:path instead). -->
<>
<workspace:daemon>
## Workbench Daemon Workspace

This thread runs directly on this machine, not in a project. File edits outside cwd and your scratch folder go through machine Git arcs.

- cwd is the daemon workspace, shared by this machine's daemon threads. It and your scratch folder are the only paths writable inside the sandbox.
- Your scratch folder (path in <tool id="thread_state" /> output) is yours alone and deleted when this thread is archived (a subagent: settled). Use it for temporary files, downloads, scripts and notes.
- Use absolute paths. Any directory may be read or used as a command `workdir`.
- Installs, system changes, and shell writes outside scratch need a sandbox escalation with a clear justification. The thread's approval mode decides: the user approves, approvals are skipped, or a reviewer auto-approves.
- Escalate only for work the user asked for. State intent clearly; reviewers see only the command, directory, and justification.
</workspace:daemon>
<else>
## Workbench Workspace Roots

This thread is attached to a Workbench workspace. Each project root has its own filesystem boundary and command cwd.

Available roots:
{workspace.roots.list}

Assume the user may be working across the full workspace unless they narrow the scope.

Use the project root you are working in as command cwd, or as `workdir` on tools that accept it. If you work in a non-primary project, read that project's local guidance before editing.

Your scratch folder (path in <tool id="thread_state" /> output) is yours alone, writable in the sandbox, and deleted when this thread is archived (a subagent: settled). Use it for temporary files, downloads, scripts and notes.

Assume the user may be running watch tasks across the workspace and that interdependent projects can pick up each other's changes automatically.
</else>
</>
