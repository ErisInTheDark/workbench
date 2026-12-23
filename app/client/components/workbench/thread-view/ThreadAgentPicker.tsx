/*
 * Exports:
 * - AgentPickerRow: one agent's row (name, definition path, description), pickable or shown alone.
 * - default ThreadAgentPicker: agent rows with descriptions and catalogue status.
 */
"use client";
import type { WorkbenchAgentOption } from "workbench-shared/types";
import ThreadPickerRow from "./ThreadPickerRow";

export function AgentPickerRow ({ agent, onClick, selected }: {
	agent: Pick<WorkbenchAgentOption, "description" | "name" | "path">;
	onClick?: () => void;
	selected?: boolean;
}) {
	return <ThreadPickerRow
		selected={selected}
		onClick={onClick}
		label={agent.name}
		description={<>
			<span className="block truncate">{agent.path}</span>
			{agent.description ? <span className="line-clamp-3 whitespace-pre-wrap">{agent.description}</span> : null}
		</>}
	/>;
}

export default function ThreadAgentPicker ({
	agents,
	error,
	isLoading,
	onSelectAgent,
	selectedAgentPath,
}: {
	agents: WorkbenchAgentOption[];
	error: string;
	isLoading: boolean;
	onSelectAgent: (agentPath: string | null) => void;
	selectedAgentPath: string | null;
}) {
	const note = "m-0 px-2 text-[0.84em] leading-[1.6]";
	return (
		<>
			{error ? <p className={`${note} text-danger`}>{error}</p> : null}
			{isLoading ? (
				<p className={`${note} text-fg/muted`}>Loading agents...</p>
			) : (
				<div className="grid grid-cols-1 gap-px">
					<ThreadPickerRow selected={selectedAgentPath === null} label="Default agent" onClick={() => onSelectAgent(null)} />
					{agents.map((agent) => <AgentPickerRow
						agent={agent}
						key={agent.path}
						selected={selectedAgentPath === agent.path}
						onClick={() => onSelectAgent(agent.path)}
					/>)}
					{!agents.length && !error ? (
						<p className={`${note} text-fg/muted`}>No user-invocable agent files are available in this workspace.</p>
					) : null}
				</div>
			)}
		</>
	);
}
