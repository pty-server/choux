import type { SourceIdentity, QuestionOrigin } from "../../registry/types";

function nonEmptyText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function sourceIdentity(reported: object): SourceIdentity {
  const { turnId, permissionId, tmuxServer, subagentId }: Record<string, unknown> = { ...reported };
  const reportingSubagent = nonEmptyText(subagentId);
  const reportedByMainAgent = subagentId === undefined || subagentId === null;
  return {
    turnId: nonEmptyText(turnId),
    permissionId: nonEmptyText(permissionId),
    tmuxServer: nonEmptyText(tmuxServer),
    subagentId: reportingSubagent,
    ...(reportedByMainAgent || reportingSubagent !== undefined ? {} : { fromUnidentifiedSubagent: true }),
  };
}

export function questionOrigin(value: unknown): QuestionOrigin | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { agent, agentSessionId, tool, toolUseId, pane, at }: Record<string, unknown> = { ...value };
  const agentName = nonEmptyText(agent);
  if (agentName === undefined) return undefined;
  return {
    agent: agentName,
    agentSessionId: nonEmptyText(agentSessionId),
    tool: nonEmptyText(tool),
    toolUseId: nonEmptyText(toolUseId),
    pane: nonEmptyText(pane),
    at: Number.isFinite(at) ? at as number : undefined,
    ...sourceIdentity(value),
  };
}
