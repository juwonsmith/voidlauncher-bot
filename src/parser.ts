import { z } from "zod";
import { parseDecimalAmount } from "./amounts.js";
import { isEvmLaunchpad, type CoinIdeaInput, type Launchpad, type Proposal } from "./types.js";

const launchpads = new Set<Launchpad>(["pumpfun", "bonk", "bags", "robinhood", "elysium"]);
// These become link buttons, and Telegram refuses a whole message over a link it doesn't accept.
const httpUrl = z.string().url().refine((value) => /^https?:\/\//i.test(value), { message: "Links must start with https:// or http://." });

export const ideaSchema = z.object({
  launchpad: z.enum(["pumpfun", "bonk", "bags", "robinhood", "elysium"]),
  name: z.string().min(2).max(32),
  symbol: z
    .string()
    .min(2)
    .max(10)
    .regex(/^[A-Za-z0-9]+$/, "Symbol must be 2-10 letters or numbers."),
  description: z.string().min(10).max(500),
  website: httpUrl.optional(),
  telegram: httpUrl.optional(),
  twitter: httpUrl.optional(),
  image: z
    .string()
    .refine((value) => value.startsWith("telegram:") || httpUrl.safeParse(value).success, {
      message: "Image must be a valid URL or Telegram upload."
    })
    .optional(),
  devBuySol: z.number().positive().max(5).optional(),
  // ETH on Robinhood Chain, HYPE on Elysium.
  // 0 launches with no initial buy (Pons' launchToken, Elysium's plain createLaunch).
  devBuyEth: z.number().min(0).max(50).optional(),
  pairAsset: z
    .string()
    .trim()
    .refine((value) => /^(w?hype|usdc|0x[0-9a-fA-F]{40})$/i.test(value), { message: "Pair must be HYPE, USDC or a token address." })
    .optional(),
  holderRewardBps: z.union([z.literal(0), z.literal(100), z.literal(300)]).optional(),
  pumpfunCashback: z.boolean().optional(),
  pumpfunFeeShares: z.string().max(500).optional(),
  // Only the wizard sets these, after quoting the price; the paste format never reads them.
  customCaPosition: z.enum(["start", "end"]).optional(),
  customCaPattern: z.string().min(1).max(8).optional(),
  customCaFeeSol: z.number().nonnegative().optional()
});

export function parseIdea(text: string): CoinIdeaInput {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const firstLine = lines.shift() ?? "";
  const [, rawLaunchpad] = firstLine.split(/\s+/, 2);
  const launchpad = normalizeLaunchpad(rawLaunchpad);
  const fields = new Map<string, string>();

  let lastField = "";
  for (const line of lines) {
    const separatorIndex = line.indexOf(":");
    const key = line.slice(0, Math.max(0, separatorIndex)).trim().toLowerCase();
    if (!IDEA_FIELDS.has(key)) {
      // A description can run over several lines. Anything else is a typo, and skipping it would launch without it.
      if (lastField === "description" && !/^[a-z/ ]{1,20}:/i.test(line)) {
        fields.set(lastField, `${fields.get(lastField)} ${line}`);
        continue;
      }
      throw new Error(`I don't know what "${line.slice(0, 60)}" is. Start each line with one of: ${IDEA_FIELD_NAMES}.`);
    }
    fields.set(key, line.slice(separatorIndex + 1).trim());
    lastField = key;
  }
  assertFieldsFit(launchpad, fields);

  const rawIdea = {
    launchpad,
    name: fields.get("name"),
    symbol: (fields.get("symbol") ?? fields.get("ticker"))?.replace(/^\$/, ""),
    description: fields.get("description"),
    website: optional(fields.get("website")),
    telegram: optional(fields.get("telegram")),
    twitter: optional(fields.get("twitter") ?? fields.get("x") ?? fields.get("twitter/x")),
    image: optional(fields.get("image")),
    devBuySol: parseAmount("DevBuySol", fields.get("devbuysol")),
    devBuyEth: fields.has("devbuyeth") ? parseAmount("DevBuyEth", fields.get("devbuyeth")) : parseAmount("DevBuyHype", fields.get("devbuyhype")),
    pairAsset: optional(fields.get("pair") ?? fields.get("pairasset")),
    holderRewardBps: parseRewardPercent(fields.get("holderrewards") ?? fields.get("rewards")),
    pumpfunCashback: parseCashback(fields.get("cashback") ?? fields.get("pumpfuncashback")),
    pumpfunFeeShares: optional(fields.get("feeshares") ?? fields.get("pumpfunfeeshares"))
  };

  return ideaSchema.parse(rawIdea);
}

const IDEA_FIELD_NAMES =
  "Name, Symbol, Description, Website, Telegram, Twitter, Image, DevBuySol, DevBuyEth, DevBuyHype, Pair, HolderRewards, FeeShares";
const IDEA_FIELDS = new Set([
  ...IDEA_FIELD_NAMES.toLowerCase().split(", "),
  "ticker",
  "x",
  "twitter/x",
  "pairasset",
  "rewards",
  // Pump.fun ended cashback. Older templates still carry the line, so "off" is fine and "on" is told why not.
  "cashback",
  "pumpfuncashback",
  "pumpfunfeeshares"
]);

/** Refuses a setting the chosen launchpad doesn't have, instead of dropping it. */
function assertFieldsFit(launchpad: Launchpad, fields: Map<string, string>): void {
  const only = (names: string[], fits: boolean, where: string) => {
    const used = names.find((name) => fields.get(name));
    if (used && !fits) throw new Error(`${used} is only for ${where}, and this idea is for ${launchpad}.`);
  };
  only(["devbuysol"], !isEvmLaunchpad(launchpad), "Solana launchpads");
  only(["devbuyeth"], launchpad === "robinhood", "Robinhood Chain");
  only(["devbuyhype", "pair", "pairasset", "holderrewards", "rewards"], launchpad === "elysium", "Elysium");
  only(["cashback", "pumpfuncashback", "feeshares", "pumpfunfeeshares"], launchpad === "pumpfun", "Pump.fun");
}

/** An amount field, naming it when it isn't a number. */
function parseAmount(field: string, value: string | undefined): number | undefined {
  if (!value) return undefined;
  const amount = parseDecimalAmount(value);
  if (amount === undefined) throw new Error(`${field} must be a number, like 0.01.`);
  return amount;
}

/** "1%", "1" or "3%" -> basis points. */
function parseRewardPercent(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const percent = Number(value.replace("%", "").trim());
  if (![0, 1, 3].includes(percent)) throw new Error("HolderRewards must be 0%, 1% or 3%.");
  return percent * 100;
}

/** Only "off" is left to say: an idea that asks for cashback is refused rather than launched as something else. */
function parseCashback(value: string | undefined): boolean | undefined {
  const cashback = parseOptionalBoolean(value);
  if (cashback) throw new Error("Pump.fun no longer accepts new cashback coins. Remove the Cashback line to launch without it.");
  return cashback;
}

function parseOptionalBoolean(value: string | undefined): boolean | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  if (["true", "yes", "on", "1", "enabled"].includes(normalized)) return true;
  if (["false", "no", "off", "0", "disabled"].includes(normalized)) return false;
  throw new Error(`Invalid boolean value: ${value}`);
}

export function validateIdea(idea: Partial<CoinIdeaInput>): CoinIdeaInput {
  return ideaSchema.parse(idea);
}

function optional(value: string | undefined): string | undefined {
  return value && value.length > 0 ? value : undefined;
}

function normalizeLaunchpad(value: string | undefined): Launchpad {
  const normalized = value?.toLowerCase();
  if (normalized && launchpads.has(normalized as Launchpad)) {
    return normalized as Launchpad;
  }
  throw new Error("Use `/idea pumpfun`, `/idea bonk`, `/idea bags`, `/idea robinhood`, or `/idea elysium` as the first line.");
}

export function formatProposal(proposal: Proposal): string {
  const lines = [
    `#${proposal.id} ${proposal.name} ($${proposal.symbol})`,
    `Launchpad: ${proposal.launchpad}`,
    `Status: ${proposal.status}`,
    `Description: ${proposal.description}`,
    proposal.website ? `Website: ${proposal.website}` : undefined,
    proposal.telegram ? `Telegram: ${proposal.telegram}` : undefined,
    proposal.twitter ? `Twitter/X: ${proposal.twitter}` : undefined,
    proposal.image ? `Image: ${proposal.image}` : undefined,
    proposal.launchpad === "robinhood" || proposal.launchpad === "elysium"
      ? `Initial buy: ${proposal.devBuyEth ?? "default"} ${proposal.launchpad === "elysium" ? "HYPE" : "ETH"}`
      : `Dev buy: ${proposal.devBuySol ?? "default"} SOL`,
    proposal.launchpad === "elysium" ? `Paired with: ${proposal.pairAsset ?? "HYPE"}` : undefined,
    proposal.launchpad === "elysium" && proposal.holderRewardBps !== undefined
      ? `Holder rewards: ${proposal.holderRewardBps / 100}%`
      : undefined,
    `Submitted by: ${proposal.createdByUsername ?? proposal.createdBy}`
  ].filter(Boolean);

  return lines.join("\n");
}

export function ideaHelp(): string {
  return [
    "Send a proposal like this:",
    "",
    "/idea pumpfun",
    "Name: Example Cat",
    "Symbol: ECAT",
    "Description: Community meme coin for testing.",
    "Website: https://example.com",
    "Telegram: https://t.me/example",
    "Twitter: https://x.com/example",
    "Image: https://example.com/logo.png",
    "DevBuySol: 0.01",
    "",
    "For Robinhood Chain, use <code>/idea robinhood</code> and optionally <code>DevBuyEth: 0.01</code>.",
    "For Elysium, use <code>/idea elysium</code> and optionally <code>Pair: HYPE</code> (or USDC, or a token address), " +
      "<code>HolderRewards: 1%</code> (0%, 1% or 3%) and <code>DevBuyHype: 0.1</code>."
  ].join("\n");
}
