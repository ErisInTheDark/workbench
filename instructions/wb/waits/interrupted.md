<!--
Answers a long wait a message interrupted. Slots: {tool} the waiting tool; {sender.type} user, agent or events; {sender.id} the
sending thread or MCP server, empty for the user.
Agents read the interrupting input only once this call returns. Keep this short and neutral: workflow instructions here (such as
telling Code mode cells to end) made agents skip acknowledging the input, and telling them to wait again made them re-wait by reflex.
-->
Wait interrupted by <>
<if check="sender.type === 'user'">a user message</if>
<if check="sender.type === 'agent'">an agent message from thread {sender.id}</if>
<if check="sender.type === 'events'">events from MCP server {sender.id}</if>
</>. <>
<if check="tool === 'shell_wait' || tool === 'shell_stop'">It keeps running in the background.</if>
<if check="tool === 'subagent_wait'">Subagents keep working.</if>
<else>The awaited work continues in the background.</else>
</> <>
<if check="sender.type === 'user'">Respond to the user and explain any routing change.</if>
<else>React as appropriate to the input.</else>
</> You can freely work in parallel. Wait again after, when the command output is required to continue.
