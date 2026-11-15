// The QR code on the page that follows sign-up. Someone who signed up on a laptop scans
// it with her phone's camera, and her messages app opens with the text to Tirwen ready.
// The modules come from the `qr` package. The drawing is done here, as an inline <svg>
// of plain shapes, because the pages' Content-Security-Policy allows no image address,
// no data address and no script.

import encodeQR from "qr";

/**
 * What the code holds: the line's number and the prepared text, and nothing the page does
 * not already show her.
 *
 * The form is SMSTO:number:message, written as it is and not percent-encoded. No single
 * form is documented to carry a message on both phones. Apple's page for the sms: scheme
 * says an address must hold no message text, and documents nothing about what the Camera
 * does with a QR code. RFC 5724's sms:number?body= is what Android takes in a link, and
 * iPhone wants &body= there, so an address cannot be written once for both. SMSTO is the
 * form QR readers have long shared: ZXing parses "smsto:number(:body)" and takes the body
 * raw, and Google's ML Kit reads "a 'SMS:' or similar" code into a number and a message.
 * It has not been tried on a real phone from this page.
 */
export function signUpQrContent(number: string, text: string): string {
  return `SMSTO:${number}:${text}`;
}

/** The blank border a scanner needs round the code, in modules. Four is what the standard asks. */
const QUIET_MODULES = 4;

/** The side of the drawn code in CSS pixels: about 6 cm on a laptop screen, so that a
 * module of a code this short is 5 or 6 pixels and reads at arm's length. */
const SIDE_PX = 232;

/**
 * Draws the code for `content` as one <svg> element. Nothing of `content` is written into
 * the markup: it is only in the pattern, so no value needs escaping here. The colours are
 * fixed, black on white, whatever the page around it uses, because a scanner needs the
 * contrast. The text alternative says what the picture is for and does not repeat the
 * sign-up code.
 */
export function qrSvg(content: string): string {
  // Medium error correction (15%). A screen is clean, so there is no damage for a higher
  // level to repair, and a higher level would make the code denser and its modules smaller
  // at the same size. Medium still leaves room for glare and a camera's moire.
  const rows = encodeQR(content, "raw", { ecc: "medium", border: QUIET_MODULES });
  const side = rows.length;
  let path = "";
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x += 1;
        continue;
      }
      let run = 1;
      while (row[x + run]) {
        run += 1;
      }
      path += `M${x},${y}h${run}v1h-${run}z`;
      x += run;
    }
  });
  return `<svg class="qr" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" width="${SIDE_PX}" height="${SIDE_PX}" role="img" aria-label="QR code that opens a text to Tirwen on your phone" shape-rendering="crispEdges"><rect width="${side}" height="${side}" fill="#fff"/><path fill="#000" d="${path}"/></svg>`;
}
