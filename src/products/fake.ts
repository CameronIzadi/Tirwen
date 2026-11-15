// A stand-in for a product catalogue, for tests and local development. It holds a few dozen
// made-up products in memory and reaches nothing: no network, no shop, no real product.
// The shops, the names and the two hosts are invented. Nothing answers at either host.

import {
  type FoundProduct,
  type ProductProvider,
  type ProductQuery,
  ProductSearchError,
} from "./types.js";

/** The words of a text, lower-cased, split on anything that is not a letter or a digit. */
function wordsOf(text: unknown): string[] {
  return typeof text === "string"
    ? text
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word !== "")
    : [];
}

const CLOTHES = ["XS", "S", "M", "L", "XL"];
const SHOES = ["6", "7", "8", "9", "10"];

/** One made-up product: slug, name, shop, price in cents, sizes or shades, extra search words. */
type Entry = readonly [string, string, string, number, readonly string[], string];

const ENTRIES: readonly Entry[] = [
  ["wool-coat-black", "Black Wool Coat", "Harlow & Finch", 18900, CLOTHES, "winter outerwear"],
  ["wool-coat-camel", "Camel Wool Wrap Coat", "Harlow & Finch", 24900, CLOTHES, "winter outerwear"],
  ["puffer-black", "Black Cropped Puffer Jacket", "Northline", 12900, CLOTHES, "coat winter"],
  ["trench-stone", "Stone Cotton Trench Coat", "Marlowe Row", 15900, CLOTHES, "outerwear rain"],
  ["peacoat-navy", "Navy Wool Peacoat", "Northline", 17500, CLOTHES, "coat winter outerwear"],
  ["faux-fur-cream", "Cream Faux Fur Coat", "Odette Studio", 21000, CLOTHES, "winter outerwear"],
  ["blazer-grey", "Grey Check Wool Blazer", "Marlowe Row", 13900, CLOTHES, "jacket work"],
  ["dress-slip-black", "Black Satin Slip Dress", "Odette Studio", 9800, CLOTHES, "evening party"],
  ["dress-wrap-green", "Green Wrap Midi Dress", "Marlowe Row", 11500, CLOTHES, "work day"],
  ["dress-knit-cream", "Cream Knit Sweater Dress", "Harlow & Finch", 12000, CLOTHES, "winter"],
  ["dress-mini-red", "Red Mini Dress", "Odette Studio", 8900, CLOTHES, "party evening"],
  ["dress-maxi-floral", "Floral Maxi Dress", "Sunday Parade", 13500, CLOTHES, "summer"],
  ["dress-shirt-blue", "Blue Striped Shirt Dress", "Sunday Parade", 9900, CLOTHES, "work day"],
  ["dress-velvet-wine", "Wine Velvet Midi Dress", "Odette Studio", 16800, CLOTHES, "evening"],
  ["boots-ankle-black", "Black Leather Ankle Boots", "Tallow Shoes", 16500, SHOES, "shoes"],
  ["boots-knee-brown", "Brown Knee High Boots", "Tallow Shoes", 21500, SHOES, "shoes leather"],
  ["sneakers-white", "White Leather Sneakers", "Northline", 9500, SHOES, "shoes trainers"],
  ["loafers-black", "Black Penny Loafers", "Tallow Shoes", 12800, SHOES, "shoes flats work"],
  ["heels-nude", "Nude Block Heel Sandals", "Tallow Shoes", 11000, SHOES, "shoes heels"],
  ["flats-ballet-red", "Red Ballet Flats", "Sunday Parade", 7900, SHOES, "shoes"],
  ["heels-black-pump", "Black Pointed Pumps", "Tallow Shoes", 13900, SHOES, "shoes heels work"],
  ["bag-tote-tan", "Tan Leather Tote Bag", "Marlowe Row", 18500, [], "handbag work"],
  ["bag-cross-black", "Black Crossbody Bag", "Marlowe Row", 9900, [], "handbag purse"],
  ["bag-mini-green", "Green Mini Shoulder Bag", "Odette Studio", 7500, [], "handbag purse"],
  ["bag-canvas-cream", "Cream Canvas Weekend Bag", "Sunday Parade", 6900, [], "travel tote"],
  ["bag-clutch-gold", "Gold Evening Clutch", "Odette Studio", 5900, [], "bag purse party"],
  ["bag-backpack-black", "Black Nylon Backpack", "Northline", 8500, [], "bag travel"],
  [
    "lipstick-matte",
    "Matte Lipstick",
    "Bloom Beauty",
    2400,
    ["Classic Red", "Rosewood", "Berry", "Nude Pink"],
    "red lip makeup",
  ],
  [
    "lip-gloss",
    "Sheer Lip Gloss",
    "Bloom Beauty",
    1800,
    ["Clear", "Peach", "Rose"],
    "makeup lipgloss",
  ],
  [
    "foundation-skin",
    "Skin Tint Foundation",
    "Bloom Beauty",
    3600,
    ["Fair", "Light", "Medium", "Tan", "Deep", "Rich"],
    "makeup face",
  ],
  [
    "concealer",
    "Creamy Concealer",
    "Bloom Beauty",
    2200,
    ["Fair", "Light", "Medium", "Tan", "Deep"],
    "makeup face",
  ],
  ["mascara-black", "Lengthening Mascara", "Bloom Beauty", 2000, ["Black", "Brown"], "makeup eyes"],
  [
    "blush-cream",
    "Cream Blush",
    "Petal & Pine",
    2600,
    ["Peony", "Apricot", "Mauve"],
    "makeup cheeks",
  ],
  [
    "nail-polish",
    "Gel Effect Nail Polish",
    "Petal & Pine",
    1200,
    ["Cherry Red", "Ballet Pink", "Midnight", "Sage"],
    "nails manicure",
  ],
  ["moisturiser", "Daily Face Moisturiser", "Petal & Pine", 2800, [], "skincare cream"],
  ["hair-oil", "Nourishing Hair Oil", "Petal & Pine", 3200, [], "haircare"],
];

export class FakeCatalogue implements ProductProvider {
  readonly name = "fake";
  // Fixed here, at construction, from this file's own settings. Never from an answer.
  readonly pageHosts: readonly string[];
  readonly pictureHosts: readonly string[];
  /** "fail" throws the adapter's own error, as a catalogue that is down would. */
  mode: "ok" | "fail" = "ok";
  /**
   * Listings returned first, exactly as given, whatever was asked. For tests about how
   * the desk treats a hostile or malformed listing.
   */
  extra: FoundProduct[] = [];
  /** Every search received, including ones that then failed. */
  readonly queries: ProductQuery[] = [];
  readonly products: { listing: FoundProduct; words: Set<string> }[];

  constructor(options: { pageBase?: string; pictureBase?: string } = {}) {
    const pageBase = (options.pageBase ?? "https://shop.tirwen.test").replace(/\/+$/, "");
    const pictureBase = (options.pictureBase ?? "https://img.tirwen.test").replace(/\/+$/, "");
    this.pageHosts = [new URL(pageBase).hostname];
    this.pictureHosts = [new URL(pictureBase).hostname];
    this.products = ENTRIES.map(([slug, name, shop, priceCents, options_, keywords]) => ({
      listing: {
        ref: `fake-${slug}`,
        name,
        shop,
        priceCents,
        options: [...options_],
        pageUrl: `${pageBase}/p/${slug}`,
        pictureUrl: `${pictureBase}/p/${slug}.jpg`,
      },
      words: new Set([...wordsOf(name), ...wordsOf(keywords)]),
    }));
  }

  /** Adds a listing of any shape to `extra`, as a catalogue that misbehaves might return it. */
  addRaw(entry: unknown): void {
    (this.extra as unknown[]).push(entry);
  }

  async search(query: ProductQuery): Promise<FoundProduct[]> {
    this.queries.push(query);
    if (this.mode === "fail") {
      throw new ProductSearchError("the stand-in catalogue was told to fail");
    }
    const wanted = wordsOf(query.what);
    const matches = this.products
      .filter(
        ({ listing, words }) =>
          wanted.length > 0 &&
          wanted.every((word) => words.has(word)) &&
          (query.maxPriceCents === undefined || listing.priceCents <= query.maxPriceCents),
      )
      .map(({ listing }) => ({ ...listing, options: [...listing.options] }));
    return [...this.extra, ...matches].slice(0, Math.max(0, query.limit));
  }
}
