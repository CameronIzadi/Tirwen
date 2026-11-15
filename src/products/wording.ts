// Every word she is sent about products a search found is built here, by code, from stored
// rows. None of it is model output, so what she reads and what is stored cannot differ.

/** What these texts need to know about one stored product. */
export interface ProductWords {
  name: string;
  shop: string;
  priceCents: number;
  options: readonly string[];
  pageUrl: string | null;
}

/** A stored price the way she would read it: "$189" or "$24.50". */
export function priceText(priceCents: number): string {
  const dollars = Math.floor(priceCents / 100);
  const cents = priceCents % 100;
  return cents === 0 ? `$${dollars}` : `$${dollars}.${String(cents).padStart(2, "0")}`;
}

/**
 * The text that shows her products. One line a product, and no number at the start of a
 * line: a product can be picked by nothing, so her "2" must never look like an answer to
 * this text. The page address goes on a line of its own, and is left out altogether when
 * `withAddresses` is false, for a text that would be the first of her thread.
 */
export function productsText(
  rows: readonly ProductWords[],
  options: { withAddresses: boolean },
): string {
  const lines = ["Here is what I found:"];
  for (const row of rows) {
    const sizes = row.options.length > 0 ? ` Comes in: ${row.options.join(", ")}.` : "";
    lines.push(`${row.name}, ${priceText(row.priceCents)}, at ${row.shop}.${sizes}`);
    if (options.withAddresses && row.pageUrl !== null) {
      lines.push(row.pageUrl);
    }
  }
  return lines.join("\n");
}

/**
 * What the model is told about one stored product. The name, the shop and the sizes or
 * shades are a catalogue's words, cleaned before they were stored. The model needs the id
 * to name the product. It is given neither address: it has no use for one, and no tool
 * takes one.
 */
export function productForModel(row: {
  id: string;
  name: string;
  shop: string;
  priceCents: number;
  options: readonly string[];
  pictureUrl: string | null;
  shownAt: Date | null;
}): Record<string, unknown> {
  return {
    product_id: row.id,
    name: row.name,
    shop: row.shop,
    price: priceText(row.priceCents),
    options: [...row.options],
    has_picture: row.pictureUrl !== null,
    shown: row.shownAt !== null,
  };
}
