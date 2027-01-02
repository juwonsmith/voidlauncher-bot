// The one-message launch: `/launch Void Cat $VCAT`, as a picture's caption or in reply to one. No Telegram and no
// database in here, so it can be tested on its own. What it reads goes through parseIdea, so it can't accept anything
// a pasted /idea would refuse.
import { parseIdea } from "./parser.js";
import type { CoinIdeaInput, Launchpad } from "./types.js";

const LAUNCHPADS: readonly string[] = ["pumpfun", "bonk", "bags", "robinhood", "elysium"] satisfies Launchpad[];
const BUY_FIELDS: Record<Launchpad, { field: string; unit: string }> = {
  pumpfun: { field: "DevBuySol", unit: "SOL" },
  bonk: { field: "DevBuySol", unit: "SOL" },
  bags: { field: "DevBuySol", unit: "SOL" },
  robinhood: { field: "DevBuyEth", unit: "ETH" },
  elysium: { field: "DevBuyHype", unit: "HYPE" }
};
// "buy:0.05", "buy = 0.05 SOL" anywhere, or "buy 0.05" at the end. An amount must never be read as part of the
// description, or the coin would launch with the default buy instead.
const INLINE_BUY = /(?:^|\s)buy\s*[:=]\s*(\S+(?:\s+(?:sol|eth|hype)(?=\s|$))?)|\sbuy\s+(\d*\.?\d+\s*(?:sol|eth|hype)?)\s*$/gi;
const BUY_LINE = /^(?:first )?buy(?:\s*=\s*(.+)|\s+(\d*\.?\d+\s*(?:sol|eth|hype)?))$/i;
const TICKER_HINT = "Put the ticker after the name, with a $ or in capitals: /launch Void Cat $VCAT";

/** `/launch` with nothing after it, and `/launch 42`, which launches idea #42 from the bot's own wallet. */
export function launchCommandKind(text: string): "usage" | { proposalId: number } | "one-shot" {
  const rest = text.trim().replace(/^\/\S+\s*/, "");
  if (!rest) return "usage";
  return /^\d+$/.test(rest) ? { proposalId: Number(rest) } : "one-shot";
}

/** `/launch` at the start of a picture's caption, for this bot. Telegraf only looks for commands in text messages. */
export function isLaunchCaption(caption: string | undefined, botUsername: string): boolean {
  const match = /^\/launch(?:@(\w+))?(?=\s|$)/i.exec(caption ?? "");
  return Boolean(match) && (match![1] === undefined || match![1].toLowerCase() === botUsername.toLowerCase());
}

/**
 * Reads `/launch [launchpad] <name> <$TICKER> [description] [links] [buy:0.05]`, with more links, a description or
 * `Field: value` lines below. `uploadedImage` is the picture it came with ("telegram:<file id>").
 */
export function parseOneShot(text: string, uploadedImage?: string): CoinIdeaInput {
  const [firstLine = "", ...body] = text.trim().replace(/^\/\S+[^\S\n]*/, "").split(/\r?\n/);
  const fields: [name: string, value: string][] = [];
  const description: string[] = [];
  const add = (name: string, value: string) => {
    if (fields.some(([used]) => used.toLowerCase() === name.toLowerCase())) {
      throw new Error(name === "Image" ? "Send one picture, not two." : `${name} is in there twice. Keep one.`);
    }
    fields.push([name, value]);
  };
  const addLink = (url: string) => add(linkField(url, uploadedImage !== undefined || fields.some(([name]) => name === "Image")), url);
  if (uploadedImage) add("Image", uploadedImage);

  const words: string[] = [];
  let buy: string | undefined;
  const setBuy = (value: string) => {
    if (buy !== undefined) throw new Error("The first buy is in there twice. Keep one.");
    buy = value.trim();
  };
  const withoutBuy = firstLine.replace(INLINE_BUY, (_, labelled?: string, bare?: string) => {
    setBuy((labelled ?? bare)!);
    return " ";
  });
  for (const word of withoutBuy.split(/\s+/).filter(Boolean)) {
    const link = asLink(word);
    if (link) addLink(link);
    else words.push(word);
  }

  const named = words[0]?.toLowerCase() ?? "";
  const launchpad = (LAUNCHPADS.includes(named) ? named : "pumpfun") as Launchpad;
  if (LAUNCHPADS.includes(named)) words.shift();

  for (const line of body.map((text) => text.trim()).filter(Boolean)) {
    const links = line.split(/\s+/).map(asLink);
    const buyLine = BUY_LINE.exec(line);
    const labelled = /^([a-z/ ]{1,20}):\s*(.*)$/i.exec(line);
    if (links.every((link) => link !== undefined)) links.forEach((link) => addLink(link!));
    else if (buyLine) setBuy(buyLine[1] ?? buyLine[2]);
    else if (!labelled) description.push(line);
    else if (/^(first )?buy$/i.test(labelled[1].trim())) setBuy(labelled[2]);
    // parseIdea knows the field names, and names the line when it isn't one of them.
    else if (labelled[2]) add(canonicalField(labelled[1].trim()), labelled[2]);
  }

  const has = (name: string) => fields.some(([used]) => used.toLowerCase() === name.toLowerCase());
  if (words.length > 0) {
    const { name, symbol, rest } = splitNameAndTicker(words);
    add("Name", name);
    add("Symbol", symbol);
    if (rest) description.unshift(rest);
  }
  if (!has("Name") || !has("Symbol")) throw new Error(TICKER_HINT);
  if (description.length > 0) add("Description", description.join(" "));

  if (buy !== undefined) {
    const { field, unit } = BUY_FIELDS[launchpad];
    const amount = new RegExp(`^(\\S+?)\\s*(?:${unit})?$`, "i").exec(buy)?.[1];
    if (!amount) throw new Error(`The first buy must be an amount in ${unit}, like buy:0.05.`);
    add(field, amount);
  }

  const valueOf = (name: string) => fields.find(([used]) => used.toLowerCase() === name.toLowerCase())![1];
  if (!has("Description")) add("Description", `Meet ${valueOf("Name")} ($${valueOf("Symbol").replace(/^\$/, "").toUpperCase()}).`);

  const idea = parseIdea([`/idea ${launchpad}`, ...fields.map(([name, value]) => `${name}: ${value}`)].join("\n"));
  return { ...idea, symbol: idea.symbol.toUpperCase() };
}

/**
 * "Void Cat $VCAT the cat that jumped": a $ marks the ticker, and what follows describes the coin. Without one, the
 * ticker is the last word and has to be in capitals, or "/launch Void Cat" would launch a coin called Void.
 */
function splitNameAndTicker(words: string[]): { name: string; symbol: string; rest: string } {
  const marked = words.findIndex((word, index) => index > 0 && /^\$[a-z0-9]+$/i.test(word));
  const at = marked > 0 ? marked : words.length - 1;
  if (at < 1 || (marked < 0 && !/^[A-Z0-9]+$/.test(words[at]))) throw new Error(TICKER_HINT);
  const symbol = words[at].replace(/^\$/, "");
  if (symbol.length < 2 || symbol.length > 10) throw new Error("Ticker must be 2-10 letters or numbers.");
  return { name: words.slice(0, at).join(" "), symbol, rest: words.slice(at + 1).join(" ") };
}

/** Other names a field goes by, so the same thing given twice is noticed. */
function canonicalField(name: string): string {
  const known: Record<string, string> = { ticker: "Symbol", symbol: "Symbol", x: "Twitter", "twitter/x": "Twitter", twitter: "Twitter" };
  return known[name.toLowerCase()] ?? name.charAt(0).toUpperCase() + name.slice(1);
}

/** People leave https:// off the two links everyone knows. Anywhere else it's needed, or a name like "Mr.Cat" is a link. */
function asLink(word: string): string | undefined {
  if (/^https?:\/\/\S+$/i.test(word)) return word;
  return /^(www\.)?(t\.me|telegram\.me|x\.com|twitter\.com)\/\S+$/i.test(word) ? `https://${word}` : undefined;
}

function linkField(url: string, hasImage: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`"${url.slice(0, 60)}" isn't a working link.`);
  }
  const host = parsed.hostname.replace(/^(www|mobile)\./, "");
  if (host === "t.me" || host === "telegram.me") return "Telegram";
  if (host === "x.com" || host === "twitter.com") return "Twitter";
  return !hasImage && /\.(png|jpe?g|webp|gif)$/i.test(parsed.pathname) ? "Image" : "Website";
}
