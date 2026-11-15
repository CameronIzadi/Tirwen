// The one text that tells her how a request for pictures went. Fixed wording, built by
// code from the settled rows. docs/pictures.md, "Code sends the pictures" and "What she is
// told when it fails". Nothing of the maker's own words is ever in it.

/**
 * Why a picture was not made, as stored on its row. A short fixed list, so that the text
 * for her can tell a refusal under the maker's rules from any other failure.
 */
export const MAKE_ERRORS = {
  rules: "the image maker would not make it under its rules",
  refused: "the image maker refused the request",
  unknown: "the outcome of the request is not known",
  referenceGone: "a picture it was to be made from is no longer kept",
  notAPicture: "what the image maker returned was not a picture that can be kept",
  notKept: "the picture was made and could not be kept",
  tooLate: "the request ran out of time before this picture was asked for",
  neverAsked: "the request ended before this picture was asked for",
  interrupted: "the request was interrupted while this picture was being made",
} as const;

/** One picture of a request, as far as the text needs to know it. */
export interface SettledMake {
  position: number;
  label: string;
  status: "planned" | "asking" | "made" | "failed" | "unknown";
  error: string | null;
  /** The kept picture a made row led to, when it is still kept. */
  pictureId?: string | undefined;
}

export const MADE_BY_AI_LINE = "Made by AI.";
export const PICTURES_UNKNOWN_TEXT =
  "I asked for your pictures and could not confirm that they were made. I have not tried again. If you still want them, ask me again.";
export const PICTURES_REFUSED_TEXT =
  "The image service would not make those pictures. I have not tried again.";
export const PICTURES_FAILED_TEXT =
  "I could not make the pictures you asked for. I have not tried again.";

/**
 * The text for a settled request, and the pictures it carries, in the order of the
 * request. The lines carry no numbers: a number in a text of ours could be read against
 * her next message as a pick of an open time.
 */
export function picturesMadeText(rows: readonly SettledMake[]): {
  body: string;
  pictures: { made: string }[];
} {
  const inOrder = [...rows].sort((a, b) => a.position - b.position);
  const made: { label: string; pictureId: string }[] = [];
  const notMade: SettledMake[] = [];
  for (const row of inOrder) {
    if (row.status === "made" && typeof row.pictureId === "string") {
      made.push({ label: row.label, pictureId: row.pictureId });
    } else {
      notMade.push(row);
    }
  }
  if (made.length === 0) {
    // A made row whose picture is gone was deleted since: nothing about it is unknown.
    if (notMade.some((row) => row.status === "unknown" || row.status === "asking")) {
      return { body: PICTURES_UNKNOWN_TEXT, pictures: [] };
    }
    const failures = notMade.filter((row) => row.status === "failed");
    if (failures.length > 0 && failures.every((row) => row.error === MAKE_ERRORS.rules)) {
      return { body: PICTURES_REFUSED_TEXT, pictures: [] };
    }
    return { body: PICTURES_FAILED_TEXT, pictures: [] };
  }
  const lines = [
    made.length === 1
      ? "Here is the picture you asked for:"
      : `Here are the ${made.length} pictures you asked for:`,
    ...made.map((row) => `- ${row.label}`),
  ];
  // A picture whose outcome nobody knows may have been made and charged for, so it is
  // never said to have failed.
  const unconfirmed = notMade.filter(
    (row) => row.status === "unknown" || row.status === "asking",
  ).length;
  const failed = notMade.length - unconfirmed;
  if (failed > 0) {
    lines.push(`${failed} more could not be made, and I have not tried again.`);
  }
  if (unconfirmed > 0) {
    lines.push(
      unconfirmed === 1
        ? "For 1 more I could not confirm whether it was made. I have not tried again."
        : `For ${unconfirmed} more I could not confirm whether they were made. I have not tried again.`,
    );
  }
  lines.push(MADE_BY_AI_LINE);
  return { body: lines.join("\n"), pictures: made.map((row) => ({ made: row.pictureId })) };
}
