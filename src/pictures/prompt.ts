// The written request an image maker is given. docs/pictures.md, "Making pictures": the
// model describes the outfit and the scene, and code adds everything else.

/**
 * The fixed part of every request. It comes first, so that whatever the description says
 * is read after these sentences and inside them. The description is the model's, written
 * from her message and her photos, and is the only part that is not code's.
 */
export const PICTURE_FRAME = [
  "The first reference picture is the person.",
  "Keep her face, body shape, skin tone, hair and apparent age exactly as they are.",
  "Dress her in the clothes shown in the other reference pictures.",
  "She is fully clothed.",
  "Nothing sexual or revealing.",
  "Do not add any text or logos.",
  "Make it look like a natural photograph.",
].join(" ");

/** What stands between the frame and the description. */
export const PICTURE_FRAME_LEAD = "The outfit and the scene:";

/** The whole written request for one picture: the frame, the lead, and the description. */
export function picturePrompt(description: string): string {
  // One line, so that a description cannot open a paragraph of its own that reads as a
  // new set of instructions.
  const said = description.replace(/\s+/g, " ").trim();
  return `${PICTURE_FRAME}\n\n${PICTURE_FRAME_LEAD} ${said}`;
}
