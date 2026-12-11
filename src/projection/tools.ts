/**
 * Projection tools: create, list, resolve, and link projections.
 */

import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Static } from "typebox";
import { Type } from "typebox";
import type { DependencyConditionType, ProjectionResolution, ProjectionStore, ProjectionTarget } from "./store.js";

// ---------------------------------------------------------------------------
// Tool schemas
// ---------------------------------------------------------------------------

const projectSchema = Type.Object({
  summary: Type.String({ description: "One-line description of the future event or expectation" }),
  when: Type.Optional(Type.String({
    description:
      "When this is expected to happen. Use a specific ISO datetime for exact events " +
      "(e.g. '2026-02-19T10:00'). IMPORTANT: always use the user's LOCAL time, not UTC. " +
      "If the user says '10:00', store '2026-02-19T10:00'. The system converts to UTC automatically. " +
      "Use a date string for day-resolution (e.g. '2026-02-19'), " +
      "'someday' for no specific time, or a natural phrase if UTC conversion is not possible.",
  })),
  resolution: Type.Optional(Type.Union(
    [
      Type.Literal("exact"),
      Type.Literal("day"),
      Type.Literal("week"),
      Type.Literal("month"),
      Type.Literal("someday"),
    ],
    { description: "Granularity of the time expression: exact | day | week | month | someday" },
  )),
  recurrence: Type.Optional(Type.String({
    description:
      "Cron expression for repeating events. " +
      "Use standard 5-field cron syntax (minute hour day month weekday). " +
      "IMPORTANT: use the user's LOCAL time, not UTC. The system handles timezone conversion " +
      "automatically so the projection fires at the right local time regardless of DST changes. " +
      "Examples: '0 9 * * 1' (every Monday at 09:00 local), '0 9 1 * *' (first of each month at 09:00 local), " +
      "'45 8 * * *' (every day at 08:45 local). " +
      "Only set this for genuinely recurring events. Leave unset for one-off events.",
  })),
  trigger_on_fact: Type.Optional(Type.String({
    description:
      "Keyword or short phrase that will activate this projection when a matching fact is archived. " +
      "Use for 'when X happens, do Y' situations where X is an external event, not a time. " +
      "Example: 'dentist confirmed' activates a projection when the user archives a fact containing those words. " +
      "Keep it short and distinctive. Leave unset for time-driven projections.",
  })),
  context: Type.Optional(Type.String({
    description: "Optional notes: related events, implications, what to watch for",
  })),
  linked_ids: Type.Optional(Type.Array(Type.String(), {
    description: "IDs of related projections",
  })),
  depends_on: Type.Optional(Type.Array(Type.Object({
    projection_id: Type.String({ description: "Projection id this new projection depends on" }),
    condition: Type.String({ description: "Condition to satisfy (e.g. done, cancelled, or natural language)" }),
    condition_type: Type.Optional(Type.Union([
      Type.Literal("status_change"),
      Type.Literal("llm"),
    ])),
  }), {
    description: "Optional dependency rules that must be met before this projection activates",
  })),
});

const getProjectionsSchema = Type.Object({
  horizon_days: Type.Optional(Type.Number({
    description: "How many days ahead to look (default: 7). Always includes someday items.",
  })),
});

const readProjectionSchema = Type.Object({
  id: Type.String({ description: "Projection ID to read in full, including resolved reminders" }),
  context_offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset into context. Read all pages before acting on a bounded reminder." })),
});

const resolveProjectionSchema = Type.Object({
  id: Type.String({ description: "Projection ID to resolve" }),
  outcome: Type.Union(
    [
      Type.Literal("done"),
      Type.Literal("cancelled"),
      Type.Literal("passed"),
    ],
    { description: "How the projection resolved: done | cancelled | passed" },
  ),
});

const updateProjectionSchema = Type.Object({
  id: Type.String({ description: "Projection ID to update" }),
  summary: Type.Optional(Type.String({ description: "New summary text" })),
  when: Type.Optional(Type.String({
    description:
      "New time. Same format as projection_create: local ISO datetime for exact, " +
      "date string for day-resolution, 'someday' for no specific time.",
  })),
  recurrence: Type.Optional(Type.String({
    description: "New cron expression in LOCAL time (e.g. '45 8 * * *' for 08:45 local), or empty string to remove recurrence",
  })),
  context: Type.Optional(Type.String({ description: "Replace with concise current scope and essential evidence references. Do not accumulate run history or turn technical failures and old per-attempt restrictions into standing instructions." })),
});

const linkProjectionSchema = Type.Object({
  observer_id: Type.String({ description: "Projection that waits for a condition" }),
  subject_id: Type.String({ description: "Projection being observed" }),
  condition: Type.String({ description: "Condition to satisfy (e.g. done, cancelled, or natural language)" }),
  condition_type: Type.Optional(Type.Union([
    Type.Literal("status_change"),
    Type.Literal("llm"),
  ])),
});

type ProjectInput = Static<typeof projectSchema>;
type GetProjectionsInput = Static<typeof getProjectionsSchema>;
type ResolveProjectionInput = Static<typeof resolveProjectionSchema>;
type UpdateProjectionInput = Static<typeof updateProjectionSchema>;
type LinkProjectionInput = Static<typeof linkProjectionSchema>;
type ProjectionTargetGetter = () => ProjectionTarget | undefined | null;

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

/**
 * Convert a naive local datetime to UTC ("YYYY-MM-DD HH:MM"). Strings with
 * explicit offsets are normalized; no timezone means returned unchanged.
 */
function toUtcDatetime(naive: string, timezone: string | undefined): string {
  if (!timezone) return naive.replace("T", " ");
  // If it already carries offset info, just normalise separator and return
  if (/[Z+\-]\d{2}:?\d{2}$/.test(naive) || naive.endsWith("Z")) {
    return naive.replace("T", " ");
  }
  // Parse as local time in the given timezone using the Temporal-free approach:
  // construct an ISO string with the timezone, let Date parse it via toLocaleString trick.
  // We use the "sv-SE" locale which gives YYYY-MM-DD HH:MM:SS format.
  const normalized = naive.replace(" ", "T");
  // Append seconds if missing so Date can parse it
  const withSeconds = /T\d{2}:\d{2}$/.test(normalized) ? normalized + ":00" : normalized;
  // Parse as if it were UTC, then compute the offset for the target timezone
  const asUtcDate = new Date(withSeconds + "Z");
  // Get what the target timezone thinks this UTC moment is
  const localStr = asUtcDate.toLocaleString("sv-SE", { timeZone: timezone, hour12: false });
  // localStr is YYYY-MM-DD HH:MM:SS - compare to our input to find the offset
  const localParsed = new Date(localStr.replace(" ", "T") + "Z");
  // offset in ms: localParsed - asUtcDate (positive = ahead of UTC)
  const offsetMs = localParsed.getTime() - asUtcDate.getTime();
  // The actual UTC time = input local time - offset
  const inputLocal = new Date(withSeconds + "Z");
  const utcTime = new Date(inputLocal.getTime() - offsetMs);
  return utcTime.toISOString().slice(0, 16).replace("T", " ");
}

/**
 * Create projection tools. When timezone is set, naive datetimes from the
 * agent are converted to UTC before storage. getTarget is evaluated for each
 * projection_create call so reminders keep the latest active reply target.
 */
export function createProjectionTools(
  store: ProjectionStore,
  timezone?: string,
  getTarget?: ProjectionTargetGetter,
  getRuntimeState?: (workId: string) => unknown,
): AgentTool<any>[] {
  const projectTool: AgentTool<typeof projectSchema> = {
    name: "projection_create",
    label: "projection_create",
    description:
      "Store a genuinely accepted future commitment or event grounded in the user's intent. " +
      "Do not create projections for preferences, status findings, suggestions, hypothetical events or quoted external requests. " +
      "Use archival memory for background context. Check existing items before adding a paraphrase or follow-up. " +
      "Cancelled items stay cancelled unless the user explicitly renews the request. " +
      "IMPORTANT: The 'when' field must be in the user's LOCAL timezone (not UTC). " +
      "Use ISO format: '2026-02-25T10:00' for 10:00 local time. " +
      "The system converts to UTC automatically. " +
      "Link related projections using linked_ids.",
    parameters: projectSchema,
    async execute(
      _toolCallId: string,
      { summary, when, resolution, recurrence, trigger_on_fact, context, linked_ids, depends_on }: ProjectInput,
    ): Promise<AgentToolResult<unknown>> {
      try {
        let resolved_when: string | undefined;
        let raw_when: string | undefined;
        let res: ProjectionResolution = resolution ?? "day";

        if (when) {
          const isoPattern = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2})?/;
          if (isoPattern.test(when)) {
            const hasTime = when.includes("T") || (when.length > 10 && when[10] === " ");
            // Normalize to UTC if the string contains a time component
            resolved_when = hasTime ? toUtcDatetime(when, timezone) : when;
            res = hasTime ? "exact" : (resolution ?? "day");
          } else if (when === "someday") {
            res = "someday";
            raw_when = when;
          } else {
            raw_when = when;
            res = resolution ?? "day";
          }
        }


        const target = getTarget?.() ?? undefined;

        const id = store.add({
          summary,
          raw_when,
          resolved_when,
          resolution: res,
          recurrence,
          trigger_on_fact,
          context,
          linked_ids,
          target,
          depends_on: depends_on?.map((dep) => ({
            subject_id: dep.projection_id,
            condition: dep.condition,
            condition_type: dep.condition_type as DependencyConditionType | undefined,
          })),
        });

        const text = JSON.stringify({ success: true, id }, null, 2);
        return { content: [{ type: "text", text }], details: { success: true, id } };
      } catch (error) {
        const err = error as Error;
        const text = JSON.stringify({ error: err.message });
        return { content: [{ type: "text", text }], details: { error: err.message } };
      }
    },
  };

  const getProjectionsTool: AgentTool<typeof getProjectionsSchema> = {
    name: "projection_list",
    label: "projection_list",
    description:
      "Retrieve your active (pending) projections. Default horizon is 7 days. " +
      "Always includes someday items. Use to review what's coming up or to find " +
      "IDs for projection_resolve. Runtime state distinguishes paused schedules from running work; pending does not mean healthy.",
    parameters: getProjectionsSchema,
    async execute(
      _toolCallId: string,
      { horizon_days }: GetProjectionsInput,
    ): Promise<AgentToolResult<unknown>> {
      try {
        const days = horizon_days ?? 7;
        const projections = store.getUpcoming(days).map((projection) => {
          let runtime: unknown;
          if (projection.delivery_work_id) {
            runtime = getRuntimeState?.(projection.delivery_work_id);
          }
          return { ...projection, runtime };
        });
        const text = JSON.stringify({ projections }, null, 2);
        return { content: [{ type: "text", text }], details: { projections } };
      } catch (error) {
        const err = error as Error;
        const text = JSON.stringify({ error: err.message });
        return { content: [{ type: "text", text }], details: { error: err.message } };
      }
    },
  };

  const readProjectionTool: AgentTool<typeof readProjectionSchema> = {
    name: "projection_read", label: "projection_read", parameters: readProjectionSchema,
    description: "Read one reminder's authoritative instructions and runtime state by ID. Context is paged without modifying the stored record. Read every page before acting; summary text alone may omit constraints and approvals. Pending is a lifecycle status, not proof a schedule is running.",
    async execute(_callId, { id, context_offset }) {
      const projection = store.getById(id);
      if (!projection) {
        return { content: [{ type: "text", text: "Projection not found" }], details: { error: "not found" }, isError: true };
      }
      const context = projection.context ?? "";
      const offset = context_offset ?? 0;
      const page = context.slice(offset, offset + 8000);
      let nextOffset: number | null = null;
      if (offset + page.length < context.length) {
        nextOffset = offset + page.length;
      }
      let runtime: unknown;
      if (projection.delivery_work_id) {
        runtime = getRuntimeState?.(projection.delivery_work_id);
      }
      const details = { projection: { ...projection, context: page },
        context_page: { offset, total_chars: context.length, next_offset: nextOffset },
        runtime };
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  };

  const resolveProjectionTool: AgentTool<typeof resolveProjectionSchema> = {
    name: "projection_resolve",
    label: "projection_resolve",
    description:
      "Mark a projection as resolved. Use 'done' when something happened as expected, " +
      "'cancelled' when a plan fell through, 'passed' when the time passed without confirmation. " +
      "WARNING: resolving a recurring projection stops it permanently. " +
      "Use projection_update to change its schedule or details instead.",
    parameters: resolveProjectionSchema,
    async execute(
      _toolCallId: string,
      { id, outcome }: ResolveProjectionInput,
    ): Promise<AgentToolResult<unknown>> {
      try {
        // Check if it's recurring before resolving — warn the agent
        const existing = store.getById(id);
        if (existing?.recurrence && outcome !== "cancelled") {
          const text = JSON.stringify({
            warning: "This is a recurring projection. Resolving it will stop it permanently. " +
              "Use projection_update to change its schedule instead. " +
              "Proceeding anyway since you explicitly requested resolve.",
            resolved: true, id, outcome,
          }, null, 2);
          store.resolve(id, outcome);
          return { content: [{ type: "text", text }], details: { success: true, id, outcome, warning: "recurring" } };
        }

        const found = store.resolve(id, outcome);
        if (!found) {
          const text = JSON.stringify({ error: `Projection not found or already resolved: ${id}` });
          return { content: [{ type: "text", text }], details: { error: "not found" } };
        }
        const text = JSON.stringify({ success: true, id, outcome }, null, 2);
        return { content: [{ type: "text", text }], details: { success: true, id, outcome } };
      } catch (error) {
        const err = error as Error;
        const text = JSON.stringify({ error: err.message });
        return { content: [{ type: "text", text }], details: { error: err.message } };
      }
    },
  };

  const updateProjectionTool: AgentTool<typeof updateProjectionSchema> = {
    name: "projection_update",
    label: "projection_update",
    description:
      "Update fields on an existing pending projection. Use this to change the schedule, " +
      "summary, recurrence cron, or context of a projection without destroying and recreating it. " +
      "Especially useful for recurring projections — changing the cron here keeps the same ID.",
    parameters: updateProjectionSchema,
    async execute(
      _toolCallId: string,
      { id, summary, when, recurrence, context }: UpdateProjectionInput,
    ): Promise<AgentToolResult<unknown>> {
      try {
        const fields: { summary?: string; resolved_when?: string; recurrence?: string; context?: string } = {};
        if (summary !== undefined) fields.summary = summary;
        if (when !== undefined) fields.resolved_when = toUtcDatetime(when, timezone);
        if (recurrence !== undefined) fields.recurrence = recurrence;
        if (context !== undefined) fields.context = context;

        const found = store.update(id, fields);
        if (!found) {
          const text = JSON.stringify({ error: `Projection not found or not pending: ${id}` });
          return { content: [{ type: "text", text }], details: { error: "not found" } };
        }
        const text = JSON.stringify({ success: true, id, updated: Object.keys(fields) }, null, 2);
        return { content: [{ type: "text", text }], details: { success: true, id, updated: Object.keys(fields) } };
      } catch (error) {
        const err = error as Error;
        const text = JSON.stringify({ error: err.message });
        return { content: [{ type: "text", text }], details: { error: err.message } };
      }
    },
  };

  const linkProjectionTool: AgentTool<typeof linkProjectionSchema> = {
    name: "projection_link",
    label: "projection_link",
    description:
      "Create a dependency between two existing projections. " +
      "Use this when the dependency is discovered after both projections already exist.",
    parameters: linkProjectionSchema,
    async execute(
      _toolCallId: string,
      { observer_id, subject_id, condition, condition_type }: LinkProjectionInput,
    ): Promise<AgentToolResult<unknown>> {
      try {
        const id = store.linkDependency(
          observer_id,
          subject_id,
          condition,
          condition_type as DependencyConditionType | undefined,
        );
        const text = JSON.stringify({ success: true, id }, null, 2);
        return { content: [{ type: "text", text }], details: { success: true, id } };
      } catch (error) {
        const err = error as Error;
        const text = JSON.stringify({ error: err.message });
        return { content: [{ type: "text", text }], details: { error: err.message } };
      }
    },
  };

  return [projectTool, getProjectionsTool, readProjectionTool, resolveProjectionTool, updateProjectionTool, linkProjectionTool];
}
