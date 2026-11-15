// The tools for the things timers come from. Only types are imported from the agent's tool
// registry, which imports this file: a value imported back would make a cycle.

import { eq } from "drizzle-orm";
import { z } from "zod";
import type { ToolDef } from "../agent/tools.js";
import { upkeepItems } from "../db/schema.js";

const stopUpkeep: ToolDef<{ upkeep_id: string }> = {
  name: "stop_upkeep",
  description:
    "Stop the nudges for one of her upkeep items, when she says she no longer wants them. Takes the upkeep_id from what you know.",
  args: z.object({ upkeep_id: z.uuid() }),
  // Only her own message stops a nudge. A report from outside or a timer cannot.
  trust: ["customer"],
  async run(ctx, args) {
    const stopped = await ctx.scope.run((tx) =>
      tx
        .update(upkeepItems)
        .set({ nextDueAt: null })
        .where(eq(upkeepItems.id, args.upkeep_id))
        .returning({ id: upkeepItems.id }),
    );
    return stopped.length > 0
      ? { ok: true }
      : { ok: false, error: "that is not one of her upkeep items" };
  },
};

/** Every tool this folder adds. The agent's registry spreads this in, so a new one is added here only. */
// biome-ignore lint/suspicious/noExplicitAny: the list holds tools with different argument types.
export const TIMER_TOOLS: ToolDef<any>[] = [stopUpkeep];
