import type { InlineKeyboardButton } from "telegraf/types";
import { config } from "./config.js";
import { NO_FEE_SHARES } from "./feeShares.js";
import { formatShare, shareOf, sum } from "./groupBuy.js";
import { launchpadSupportsMode } from "./launchPolicy.js";
import { cashbackNote, effectiveFeeShares } from "./launchSettings.js";
import { ROBINHOOD_EXPLORER_URL } from "./launchpads/robinhoodChain.js";
import { evmNativeSymbol, isEvmLaunchpad, type CoinIdeaInput, type LaunchResult, type Proposal } from "./types.js";

export const telegramReplyOptions = {
  parse_mode: "HTML" as const,
  link_preview_options: { is_disabled: true }
};

export function helpMessage(): string {
  return [
    "<b>VoidLauncher</b>",
    "",
    "&#9889; <b>Launch in one message</b>",
    "Send a picture with the caption <code>/launch Void Cat $VCAT</code>. Send <code>/launch</code> on its own for everything it can take.",
    "",
    "&#9673; <b>Or step by step</b>",
    "Use <code>/idea</code> for the guided wizard, then launch with buttons.",
    "",
    "<b>Fast start</b>",
    "<code>/idea pumpfun Example Cat ECAT</code>",
    "<code>/idea bonk Example Dog EDOG</code>",
    "<code>/idea bags Example Bag EBAG</code>",
    "<code>/idea robinhood Example Hood EHOOD</code>",
    "<code>/idea elysium Example Pair EPAIR</code>",
    "",
    "<b>Power template</b>",
    "<pre>/idea pumpfun",
    "Name: Example Cat",
    "Symbol: ECAT",
    "Description: Community meme coin for testing.",
    "Website: https://example.com",
    "Telegram: https://t.me/example",
    "Twitter: https://x.com/example",
    "Image: https://example.com/logo.png",
    "DevBuySol: 0.01</pre>",
    "",
    "&#9989; Launching from the group wallet needs an admin's approval. Launching your own idea from your own wallet doesn't.",
    ...(config.GROUP_FIRST_BUY_ENABLED
      ? ["&#9678; Group first buy: turn it on under a Pump.fun coin, and members can buy as it launches, each from their own wallet."]
      : []),
    "&#128188; Group wallet launches use the group launch wallet.",
    "&#127890; Bags launches use the group launch wallet.",
    "&#129001; Robinhood Chain launches use the Robinhood ETH wallet.",
    "&#128995; Elysium launches use the same EVM wallet, funded with HYPE. Pair a coin with HYPE, USDC or any token; holders earn a share of every trade in it.",
    "&#128176; Creator fees: <code>/claimfees</code> claims them into the group wallet; the group's owner exports its key in a DM with <code>/exportgroupwallet</code>."
  ].join("\n");
}

export function helpKeyboard(): InlineKeyboardButton[][] {
  return [
    [
      { text: "Pump.fun", url: "https://pump.fun" },
      { text: "Bonk", url: "https://letsbonk.fun" }
    ],
    [
      { text: "Bags", url: "https://bags.fm" },
      { text: "Robinhood Chain", url: "https://docs.robinhood.com/chain/" }
    ],
    [{ text: "Elysium", url: "https://elysium.kinetiq.xyz" }]
  ];
}

export function proposalMessage(proposal: Proposal, heading = "New Coin Idea"): string {
  const links = proposalLinks(proposal);
  const submittedBy = proposal.createdByUsername
    ? `@${escapeHtml(proposal.createdByUsername)}`
    : `<code>${proposal.createdBy}</code>`;

  return [
    `&#128138; <b>${escapeHtml(heading)} #${proposal.id}</b>`,
    "",
    `&#128313; <b>${escapeHtml(proposal.name)}</b> | <code>$${escapeHtml(proposal.symbol)}</code>`,
    `&#9673; Launchpad: <b>${launchpadName(proposal.launchpad)}</b>`,
    `&#128205; Status: <b>${statusLabel(proposal.status)}</b>`,
    isEvmLaunchpad(proposal.launchpad)
      ? `&#128176; Initial Buy: <b>${proposal.devBuyEth ?? "default"} ${evmNativeSymbol(proposal.launchpad)}</b>`
      : `&#128176; Dev Buy: <b>${proposal.devBuySol ?? "default"} SOL</b>`,
    proposal.launchpad === "elysium" ? `&#128279; Paired With: <b>${escapeHtml(proposal.pairAsset ?? "HYPE")}</b>` : undefined,
    proposal.launchpad === "elysium"
      ? `&#127873; Holder Rewards: <b>${
          proposal.holderRewardBps === undefined ? `default (${config.ELYSIUM_HOLDER_REWARD_BPS / 100}%)` : `${proposal.holderRewardBps / 100}%`
        }</b> of every trade`
      : undefined,
    proposal.launchpad === "pumpfun"
      ? `&#129309; Fee Share: <b>${feeShareLabel(proposal)}</b>`
      : undefined,
    cashbackNote(proposal),
    proposal.customCaPattern
      ? `&#129689; Custom CA: <b>${proposal.customCaPosition === "start" ? "starts" : "ends"} with ${escapeHtml(
          proposal.customCaPattern
        )}</b> (+${proposal.customCaFeeSol ?? 0} SOL at launch)`
      : undefined,
    "",
    
    `&#128221; ${escapeHtml(proposal.description)}`,
    links.length > 0 ? `Links: ${links.join(" | ")}` : undefined,
    "",
    `&#128100; Submitted by ${submittedBy}`
  ]
    .filter(Boolean)
    .join("\n");
}

/** `apiLaunch`: show the button that spends the bot's own wallet. Only for configured admins. `groupBuy`: it can have one. */
export function proposalKeyboard(proposal: Proposal, options: { apiLaunch?: boolean; groupBuy?: { on: boolean } } = {}): InlineKeyboardButton[][] {
  const rows: InlineKeyboardButton[][] = [];
  const linkButtons: InlineKeyboardButton[] = [];

  if (proposal.website) linkButtons.push({ text: "Website", url: proposal.website });
  if (proposal.telegram) linkButtons.push({ text: "Telegram", url: proposal.telegram });
  if (proposal.twitter) linkButtons.push({ text: "Twitter/X", url: proposal.twitter });
  if (proposal.image && isPublicDisplayUrl(proposal.image)) {
    linkButtons.push({ text: "Image", url: proposal.image });
  }

  for (let index = 0; index < linkButtons.length; index += 2) {
    rows.push(linkButtons.slice(index, index + 2));
  }

  if (proposal.status === "pending") {
    rows.push([
      { text: "Approve", callback_data: `approve:${proposal.id}` },
      // Its creator can launch it from their own wallet without waiting for an admin (see skipsApproval).
      ...(launchpadSupportsMode("personal", proposal.launchpad) ? [{ text: "Launch Me", callback_data: `launch_me:${proposal.id}` }] : [])
    ]);
  }

  if (proposal.status === "approved") {
    if (proposal.launchpad === "bags") {
      rows.push([{ text: "Launch Group", callback_data: `launch_group:${proposal.id}` }]);
    } else if (isEvmLaunchpad(proposal.launchpad)) {
      rows.push([
        { text: "Launch Group", callback_data: `launch_group:${proposal.id}` },
        { text: "Launch Me", callback_data: `launch_me:${proposal.id}` }
      ]);
    } else {
      // Personal launches sign Pump.fun only on Solana (see launchpadSupportsMode).
      rows.push([
        { text: "Launch Group", callback_data: `launch_group:${proposal.id}` },
        ...(proposal.launchpad === "pumpfun" ? [{ text: "Launch Me", callback_data: `launch_me:${proposal.id}` }] : []),
        ...(options.apiLaunch ? [{ text: "Launch API", callback_data: `launch:${proposal.id}` }] : [])
      ]);
    }
  }

  if (proposal.launchpad === "pumpfun" && proposal.status !== "launched" && proposal.status !== "rejected") {
    rows.push([{ text: "Fees", callback_data: `fees_menu:${proposal.id}` }]);
    if (options.groupBuy) rows.push([groupBuyButton(proposal.id, options.groupBuy.on)]);
  }

  if (proposal.status === "pending" || proposal.status === "approved") {
    rows.push([{ text: "Reject", callback_data: `reject_prompt:${proposal.id}` }]);
  }

  return rows;
}

export function groupBuyButton(proposalId: number, on: boolean): InlineKeyboardButton {
  return { text: `◎ Group First Buy: ${on ? "On" : "Off"}`, callback_data: `gb_open:${proposalId}` };
}

export function commandHelpMessage(): string {
  return [
    "<b>Commands</b>",
    "",
    "<b>Everyone</b>",
    "<code>/launch Name $TICKER</code> - launch in one message, as a picture's caption",
    "<code>/idea</code> - open the guided coin idea wizard",
    "<code>/launchme &lt;id&gt;</code> - launch your own idea from your personal wallet, no approval needed",
    "<code>/customca</code> - custom CA prices and tips",
    "<code>/proposal &lt;id&gt;</code> - view an idea from this group, or your own in a DM",
    "<code>/help</code> - show instructions",
    "",
    "<b>Admins</b>",
    "<code>/review</code> - show this group's pending ideas",
    "<code>/approve &lt;id&gt;</code> - approve an idea from this group",
    "<code>/reject &lt;id&gt; reason</code> - reject an idea from this group",
    "<code>/launchgroup &lt;id&gt;</code> - launch with the group wallet",
    "<code>/setfees &lt;id&gt; none|creator|wallet:bps,...</code> - set Pump.fun fee sharing (creator: until approval)",
    "<code>/feesettings &lt;id&gt;</code> - show Pump.fun fee settings",
    "<code>/retryfees &lt;id&gt;</code> - set up fee sharing again after a launch where it failed",
    "<code>/launchcheck</code> - check production readiness",
    "<code>/status</code> - configured admins: uptime, active launches, recent launch attempts",
    "<code>/groupwallet</code> - create/show group wallet",
    "<code>/groupbalance</code> - check group wallet balance",
    "<code>/mywallet</code> - create/show your personal launch wallet",
    "<code>/mybalance</code> - check your personal wallet balance",
    "<code>/rhgroupwallet</code> - create/show Robinhood Chain group wallet",
    "<code>/rhgroupbalance</code> - check Robinhood Chain group wallet balance",
    "<code>/rhmywallet</code> - create/show your Robinhood Chain personal wallet",
    "<code>/rhmybalance</code> - check your Robinhood Chain personal wallet balance",
    "<code>/elygroupwallet</code> - show the group EVM wallet with its Elysium HYPE balance",
    "<code>/elymywallet</code> - show your EVM wallet with its Elysium HYPE balance",
    "<code>/txcheck &lt;signature&gt; [ca]</code> - inspect a launch transaction",
    "",
    "<b>Creator Fees</b>",
    "<code>/claimfees</code> - claim the group wallets' creator fees into those wallets",
    "<code>/claimmyfees</code> - claim your personal wallets' creator fees",
    ...(config.DEX_ORDERS_ENABLED
      ? [
          "",
          "<b>Dex Paid</b>",
          "<code>/dexpay &lt;token&gt;</code> - group admins: pay DexScreener for a token's profile from the group wallet",
          "<code>/dexstatus &lt;token&gt;</code> - check whether a token is Dex paid"
        ]
      : []),
    "",
    "<b>DM Only</b>",
    "<code>/exportgroupwallet</code> - group owners: choose a group you own and export its wallet keys",
    "<code>/exportgroupwallet &lt;group_id&gt;</code> - export a specific group's wallet keys, if you own the group",
    "<code>/exportmywallet</code> - export your personal wallet keys",
    "",
    `Supported launchpads: <b>Pump.fun</b>, <b>Bonk</b>, <b>Bags</b>, <b>Robinhood Chain</b> (via ${
      config.ROBINHOOD_LAUNCHPAD === "bags" ? "Bags" : "Pons"
    }), and <b>Elysium</b> (Elysium Pairs).`
  ].join("\n");
}

/** The launch went out but the bot never saw it land: nobody should launch again before looking. */
export function launchUnconfirmedMessage(proposalId: number, sent: { explorerUrl: string; mint?: string }): string {
  return [
    `&#9888; <b>#${proposalId} may have launched. Check before launching again.</b>`,
    "",
    "The launch was sent, but the network didn't confirm it in time. To avoid a second coin and a second dev buy, the bot won't send it again by itself.",
    "",
    `<a href="${escapeAttr(sent.explorerUrl)}">Check it on the explorer</a>. If it isn't there after a few minutes, it didn't launch and you can launch again.`,
    sent.mint ? `&#129689; CA: <code>${escapeHtml(sent.mint)}</code>` : undefined
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

/** `proposalId`: the idea it launched, to point at the command that retries its fee sharing. */
export function launchMessage(result: LaunchResult, proposalId?: number): string {
  const links = result.mint ? launchLinks(result.mint, result.launchpad) : [];

  return [
    result.dryRun ? `&#129514; <b>${escapeHtml(result.message)}</b>` : `&#9673; ${escapeHtml(result.message)}`,
    result.feeSharingUrl ? `&#129309; Fee Share: <a href="${escapeAttr(result.feeSharingUrl)}">Locked</a>` : undefined,
    result.feeSharingError
      ? `&#9888; Fee Share isn't set up: ${escapeHtml(result.feeSharingError)}${
          proposalId === undefined ? "" : ` Try it again with <code>/retryfees ${proposalId}</code>.`
        }`
      : undefined,
    result.platformFeeUrl ? `&#128188; Platform Fee: <a href="${escapeAttr(result.platformFeeUrl)}">Paid</a>` : undefined,
    result.platformFeeError ? `&#9888; Platform Fee: ${escapeHtml(result.platformFeeError)}` : undefined,
    result.mint ? `&#129689; CA: <code>${escapeHtml(result.mint)}</code>` : undefined,
    result.explorerUrl
      ? `&#128269; ${explorerName(result.launchpad)}: <a href="${escapeAttr(result.explorerUrl)}">${explorerName(result.launchpad)}</a>`
      : undefined,
    links.length > 0 ? `&#128279; Links: ${links.join(" | ")}` : undefined,
    ...(result.groupBuy ? ["", ...groupBuyResultLines(result.groupBuy)] : [])
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

/** How a group first buy ended, for everyone to see: how many bought, how much of the coin they hold, and who didn't. */
export function groupBuyResultLines({ members, supply, dropped }: NonNullable<LaunchResult["groupBuy"]>): string[] {
  const named = (outcome: string) => members.filter((member) => member.outcome === outcome).map((member) => escapeHtml(member.name));
  const bought = members.filter((member) => member.outcome === "bought");
  const [failed, unknown] = [named("failed"), named("unknown")];
  const share = formatShare(shareOf(sum(bought.map((member) => member.tokens)), { supply }));
  return [
    bought.length === 0
      ? "◎ Group first buy: nobody's buy is confirmed."
      : `◎ Group first buy: <b>${bought.length} member${bought.length === 1 ? "" : "s"}, ${share} of supply</b>, each in their own wallet.`,
    ...(failed.length > 0 ? [`&#9888; Didn't go through: ${failed.join(", ")}. They keep their SOL, and the bot won't buy for them later.`] : []),
    ...(unknown.length > 0 ? [`&#9888; Couldn't confirm: ${unknown.join(", ")}. Look your wallet up on Solscan before buying again.`] : []),
    ...dropped.map(({ name, reason }) => `Left out: ${escapeHtml(name)}. ${escapeHtml(reason)}`)
  ];
}

export function launchKeyboard(result: LaunchResult): InlineKeyboardButton[][] | undefined {
  if (!result.mint) return undefined;
  const rows: InlineKeyboardButton[][] = [[copyButton("Copy CA", result.mint)]];
  if (result.explorerUrl) rows[0].push({ text: explorerName(result.launchpad), url: result.explorerUrl });
  return rows;
}

/** Where a transaction can be looked up: Solscan only knows Solana. */
export function explorerTxUrl(launchpad: string, signature: string): string {
  if (launchpad === "robinhood") return `${ROBINHOOD_EXPLORER_URL}/tx/${signature}`;
  if (launchpad === "elysium") return `${config.ELYSIUM_EXPLORER_URL}/tx/${signature}`;
  return `https://solscan.io/tx/${signature}`;
}

export function explorerName(launchpad: string): string {
  if (launchpad === "robinhood") return "Blockscout";
  if (launchpad === "elysium") return "Explorer";
  return "Solscan";
}

export function errorMessage(message: string, includeHelp = false): string {
  return ["&#9888; <b>Could not process that</b>", "", escapeHtml(message), includeHelp ? `\n${helpMessage()}` : undefined]
    .filter(Boolean)
    .join("\n");
}

export function wizardQuestionMessage(title: string, body: string): string {
  return [`<b>${escapeHtml(title)}</b>`, "", body].join("\n");
}

export function wizardPreviewMessage(idea: CoinIdeaInput): string {
  const preview: Proposal = {
    ...idea,
    id: 0,
    status: "pending",
    createdBy: 0,
    createdAt: new Date().toISOString()
  };

  return proposalMessage(preview, "Preview");
}

export function wizardPreviewKeyboard(): InlineKeyboardButton[][] {
  return [
    [
      { text: "Submit for Review", callback_data: "wizard:submit" },
      { text: "Cancel", callback_data: "wizard:cancel" }
    ]
  ];
}

export function proposalLinks(proposal: Proposal): string[] {
  const links: string[] = [];
  if (proposal.website) links.push(`<a href="${escapeAttr(proposal.website)}">WEB</a>`);
  if (proposal.telegram) links.push(`<a href="${escapeAttr(proposal.telegram)}">TG</a>`);
  if (proposal.twitter) links.push(`<a href="${escapeAttr(proposal.twitter)}">X</a>`);
  if (proposal.image && isPublicDisplayUrl(proposal.image)) {
    links.push(`<a href="${escapeAttr(proposal.image)}">IMG</a>`);
  }
  return links;
}

function isPublicDisplayUrl(value: string): boolean {
  return !value.startsWith("telegram:") && !value.includes("api.telegram.org/file/bot");
}

function launchLinks(mint: string, launchpad: Proposal["launchpad"]): string[] {
  const encodedMint = encodeURIComponent(mint);
  const links = [];

  if (launchpad === "pumpfun") {
    links.push(`<a href="https://pump.fun/${encodedMint}">Pump.fun</a>`);
  } else if (launchpad === "bonk") {
    links.push(`<a href="https://letsbonk.fun/token/${encodedMint}">Bonk</a>`);
  } else if (launchpad === "bags") {
    links.push(`<a href="https://bags.fm/token/${encodedMint}">Bags</a>`);
  } else if (launchpad === "robinhood") {
    links.push(
      config.ROBINHOOD_LAUNCHPAD === "bags"
        ? `<a href="https://bags.fm/token/${encodedMint}">Bags</a>`
        : `<a href="https://www.ponsfamily.com/launchpad/${encodedMint}">Pons</a>`
    );
    links.push(`<a href="https://robinhoodchain.blockscout.com/token/${encodedMint}">Token</a>`);
    return links;
  } else if (launchpad === "elysium") {
    links.push(`<a href="${escapeAttr(`${config.ELYSIUM_EXPLORER_URL}/token/${encodedMint}`)}">Token</a>`);
    return links;
  }

  links.push(`<a href="${escapeAttr(applyMintTemplate(config.AXIOM_LINK_TEMPLATE, mint))}">Axiom</a>`);
  links.push(`<a href="${escapeAttr(trojanLink(mint))}">Trojan</a>`);
  links.push(`<a href="https://gmgn.ai/sol/token/${encodedMint}">GMGN</a>`);
  links.push(`<a href="${escapeAttr(applyMintTemplate(config.BASED_LINK_TEMPLATE, mint))}">BSD</a>`);

  return links;
}

function applyMintTemplate(template: string, mint: string): string {
  return template
    .replaceAll("{mint}", encodeURIComponent(mint))
    .replaceAll("{ref}", encodeURIComponent(config.TROJAN_REF_CODE ?? ""));
}

function trojanLink(mint: string): string {
  if (config.TROJAN_REF_CODE) {
    return applyMintTemplate(config.TROJAN_LINK_TEMPLATE, mint);
  }

  return `https://t.me/solana_trojanbot?start=${encodeURIComponent(mint)}`;
}

export function copyButton(text: string, value: string): InlineKeyboardButton {
  return { text, copy_text: { text: value } } as unknown as InlineKeyboardButton;
}

export function launchpadName(launchpad: Proposal["launchpad"]): string {
  if (launchpad === "bonk") return "Bonk";
  if (launchpad === "bags") return "BagsApp";
  if (launchpad === "robinhood") return "Robinhood Chain";
  if (launchpad === "elysium") return "Elysium";
  return "Pump.fun";
}

/** An idea's fee sharing as it will launch, as HTML. */
export function feeShareLabel(idea: Pick<CoinIdeaInput, "pumpfunFeeShares">): string {
  const value = effectiveFeeShares(idea);
  if (!value || value === NO_FEE_SHARES) return "None";
  const parts = value.split(",").map((part) => {
    const [wallet, bpsText] = part.split(":");
    const bps = Number(bpsText);
    if (!wallet || !Number.isFinite(bps)) return escapeHtml(part);

    const percent = bps / 100;
    const percentText = Number.isInteger(percent) ? `${percent}%` : `${percent.toFixed(2)}%`;
    if (wallet.toLowerCase() === "creator") return `Creator ${percentText}`;
    return `${shortAddress(wallet)} ${percentText}`;
  });

  return parts.join(" / ");
}

function shortAddress(value: string): string {
  if (value.length <= 12) return escapeHtml(value);
  return `<code>${escapeHtml(value.slice(0, 4))}...${escapeHtml(value.slice(-4))}</code>`;
}

function statusLabel(status: Proposal["status"]): string {
  const labels: Record<Proposal["status"], string> = {
    pending: "Pending Review",
    approved: "Approved",
    rejected: "Rejected",
    launched: "Launched"
  };
  return labels[status];
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function escapeAttr(value: string): string {
  return escapeHtml(value).replace(/"/g, "&quot;");
}
