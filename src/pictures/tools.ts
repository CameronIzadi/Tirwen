// The tool for her kept pictures: delete_my_pictures. docs/pictures.md, "How she deletes
// her photos".
//
// It is built by a factory that src/agent/tools.ts hands its helpers to, so this folder
// imports only types from there and the two files do not load each other.

import { z } from "zod";
import type { ActionRow } from "../actions/outbox.js";
import type { TextStatus, ToolContext, ToolDef } from "../agent/tools.js";
import type { Tx } from "../db/client.js";
import type { Trust } from "../db/schema.js";

/** The parts of src/agent/tools.ts this tool is built from. */
export interface PictureToolKit {
  tool<Args>(def: ToolDef<Args>): ToolDef<Args>;
  HER_WORDS_ONLY: readonly Trust[];
  recordText(
    ctx: ToolContext,
    tx: Tx,
    key: string,
    body: string,
  ): Promise<{ action: ActionRow; created: boolean }>;
  dispatchText(ctx: ToolContext, action: ActionRow): Promise<TextStatus>;
  mayText(ctx: ToolContext): boolean;
}

/** What she is told when there was nothing to delete. */
export const NO_PICTURES_TEXT = "I am not keeping any pictures for you.";

/**
 * What she is told after her pictures were deleted. Fixed wording, with the one thing
 * code cannot delete said plainly: the copies in the thread on her own phone.
 */
export function picturesDeletedText(count: number): string {
  if (count <= 0) {
    return NO_PICTURES_TEXT;
  }
  const what = count === 1 ? "the 1 picture" : `the ${count} pictures`;
  return `I have deleted ${what} I was keeping for you. Copies may still be in this message thread on your phone.`;
}

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function pictureTools(kit: PictureToolKit): ToolDef<any>[] {
  const deleteMyPictures = kit.tool({
    name: "delete_my_pictures",
    description:
      "Delete every picture Metis keeps for her: the photos she sent and any pictures made for her. Use it when she asks to delete her photos or pictures. Code deletes them and texts her how many were deleted, so do not tell her yourself.",
    // Strict and empty: there is nothing for the model to choose. It is all of them.
    args: z.strictObject({}),
    trust: kit.HER_WORDS_ONLY,
    async run(ctx) {
      const keeper = ctx.pictureKeeper;
      if (!keeper) {
        return {
          ok: false,
          error: "pictures are not kept here, so there is nothing to delete. Tell her that.",
        };
      }
      if (!kit.mayText(ctx)) {
        // Deleting without telling her would leave her not knowing it was done.
        return {
          ok: false,
          error:
            "no more texts can go to her in this run, and she is told of this by a text. Nothing was deleted. Stop here.",
        };
      }
      const deleted = await keeper.deleteAll(ctx.scope);
      const key = ctx.nextKey("pictures-deleted");
      // On a second try at this event the first try's text is the one on record, with
      // the count from when the pictures were really deleted.
      const { action } = await ctx.scope.run((tx) =>
        kit.recordText(ctx, tx, key, picturesDeletedText(deleted)),
      );
      const status = await kit.dispatchText(ctx, action);
      const done = { deleted_now: deleted };
      switch (status) {
        case "sent":
        case "already_sent":
          return {
            ok: true,
            status: "deleted_and_she_was_told",
            ...done,
            note: "Her pictures are deleted and code has texted her so. Do not say it again.",
          };
        case "unknown":
          return {
            ok: false,
            status: "deleted_text_unknown",
            ...done,
            note: "Her pictures are deleted. The text that tells her could not be confirmed. Do not send another.",
          };
        case "in_progress":
          return {
            ok: true,
            status: "deleted_text_on_its_way",
            ...done,
            note: "Her pictures are deleted and the text that tells her is on its way. Do not say it again.",
          };
        default:
          return {
            ok: false,
            status: "deleted_text_not_sent",
            ...done,
            note: "Her pictures are deleted, but the text that tells her did not go out. Tell her in your own reply that her pictures were deleted and that copies may still be in the thread on her phone.",
          };
      }
    },
  });
  return [deleteMyPictures];
}
