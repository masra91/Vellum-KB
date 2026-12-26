// The librarian/stage agent catalog (SPEC-0027 PANEL-3) — the Principal-facing list of agents the
// Control Panel's Agents view observes. Each card shows role, status and model. Agent authoring is
// deferred (PANEL §6). Static metadata here; the live bits (resolved model, running/idle status)
// are filled by the main-process helper, which knows the env-requested model + whether the pipeline
// is active. Kept in sync with the pipeline's stage wiring + `resolveJobBehavior`.
import type { AgentView } from './types';
import { stageDisplayName } from './stageLabels';

/** Static metadata for one librarian/stage agent (PANEL-3). */
export interface AgentCatalogEntry {
  key: string;
  label: string;
  role: string;
  /** Whether the agent runs a model (Copilot) vs. deterministic logic — drives the displayed model. */
  agentBacked: boolean;
}

/** The librarian/stage agents, in pipeline order (PANEL-3). Recall + Reflect follow the Enrich stages. */
export const AGENT_CATALOG: AgentCatalogEntry[] = [
  { key: 'archivist', label: stageDisplayName('archivist'), role: 'Keeps a copy of each source exactly as you captured it.', agentBacked: true },
  { key: 'decompose', label: stageDisplayName('decompose'), role: 'Identifies people, places, and concepts in each source.', agentBacked: true },
  { key: 'connect', label: stageDisplayName('connect'), role: 'Matches mentions to entities in your library and links related entities.', agentBacked: true },
  { key: 'claims', label: stageDisplayName('claims'), role: 'Extracts claims from sources and flags uncertain ones for review.', agentBacked: true },
  { key: 'compose', label: stageDisplayName('compose'), role: 'Writes about each entity using its claims and cites the sources.', agentBacked: true },
  { key: 'recall', label: 'Recall (Ask)', role: 'Answers your questions using evidence from your library.', agentBacked: true },
  { key: 'reflect', label: 'Reflect', role: 'Looks for missing links and information that may be out of date.', agentBacked: true },
];

/** Live context the view-model needs (PANEL-3 / SPEC-0048): a per-agent resolver for the model that
 *  actually launches (per-agent pin → global → floor), the per-agent configured picks (for the picker),
 *  and whether the pipeline is running. */
export interface AgentLiveContext {
  /** Resolve the model an agent (by catalog key) actually launches with — its per-agent pin if set,
   *  else the global resolved model. Empty/falsey → "Copilot (default)". */
  resolveModel: (agentKey: string) => string;
  /** SPEC-0048: the persisted per-agent model picks (key → id); absent key = using the global default. */
  configuredModels?: Record<string, string>;
  /** True when a KB pipeline is active — agent-backed stages are then "running" (PANEL-9). */
  pipelineActive: boolean;
}

/**
 * Build the Agents view rows (PANEL-3) — pure: overlay live status + the PER-AGENT resolved model onto
 * the static catalog. An agent-backed agent shows the model it actually launches with (its own pin, or
 * the global) + its configured pick (SPEC-0048); a deterministic agent shows "deterministic". Status is
 * `running` when the pipeline is active, else `idle` (PANEL-9).
 */
export function buildAgentViews(catalog: AgentCatalogEntry[], ctx: AgentLiveContext): AgentView[] {
  return catalog.map((a) => {
    const resolved = ctx.resolveModel(a.key);
    return {
      key: a.key,
      label: a.label,
      role: a.role,
      model: a.agentBacked ? (resolved && resolved.length > 0 ? resolved : 'Copilot (default)') : 'deterministic',
      configuredModel: ctx.configuredModels?.[a.key],
      // Keep the IPC field descriptive until Librarians have editable instructions.
      instructions: a.role,
      status: ctx.pipelineActive ? 'running' : 'idle',
    };
  });
}
