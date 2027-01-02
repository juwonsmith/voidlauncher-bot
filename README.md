# Telegram Launchpad Bot

This is a starter Telegram bot for turning group coin ideas into moderated launch proposals for Solana launchpads such as Pump.fun / PumpPortal and Bonk-style pools.

It is built for legitimate community launches: proposal capture, admin review, dry-run previews, and an explicit confirmation before anything is spent. Do not use it for market manipulation, fake volume, coordinated dumping, or deceptive promotions.

## What It Does

- `/launch <name> $TICKER`, sent as a picture's caption (or in reply to a picture), sets up a whole launch in one message. `/launch` on its own lists what else it takes.
- `/idea` collects a proposed coin name, ticker, description, links, and target launchpad.
- `/review` lets admins see their group's pending proposals. Configured admins see every group's in a DM.
- `/approve <id>` marks a proposal as approved.
- `/reject <id> <reason>` rejects a proposal.
- Launches from the group wallet or the bot's wallet need an approval. A proposal's creator can launch it from their own wallet (`/launchme <id>`, or the button on its card) without one; an admin can still stop it by rejecting it.
- `/launch <id>` launches an approved proposal from the bot's own signer wallet. Configured admins only.
- Admins are either IDs listed in `.env` (configured admins, who can act anywhere) or Telegram admins of the group a proposal was submitted in (who can act on that group's proposals, in that group).
- Dry-run mode is enabled by default so you can test safely in a group.

## Setup

1. Create a Telegram bot with BotFather and copy the token.
2. Copy `.env.example` to `.env`.
3. Fill `TELEGRAM_BOT_TOKEN` and `ADMIN_TELEGRAM_IDS`.
4. Install dependencies:

```bash
npm install
```

5. Run locally:

```bash
npm run dev
```

## If Commands Do Not Work In A Group

- Restart the bot after code changes with `npm run dev`.
- Make sure `.env` contains the current BotFather token. If you pasted a token anywhere public, revoke it in BotFather and use the new one.
- Add the bot to the group.
- For the wizard, reply to the bot's questions. Telegram privacy mode can block normal non-command group messages from reaching bots.
- Recommended: in BotFather, open `/mybots` -> your bot -> Bot Settings -> Group Privacy -> Turn off, especially if you want users to upload images or type wizard answers freely in the group.
- Use `/skip` for optional wizard fields and `/cancel` to cancel a draft.

## Example Commands

Wallets:

```text
/groupwallet
/groupbalance
/mywallet
/mybalance
```

`/groupwallet` creates one encrypted launch wallet for the Telegram group. `/mywallet` creates one encrypted personal wallet for the user. The bot shows deposit addresses and balances, never private keys.

Wallet private keys can be exported only in DM with the bot:

```text
/exportmywallet
/exportgroupwallet
/exportgroupwallet <group_id>
```

`/exportmywallet` gives a member the keys of their own personal wallets. `/exportgroupwallet` gives a group's wallet keys to that group's owner only: group admins and configured admins can't export a group they don't own. The bot checks with Telegram, so it has to be in the group; if it was removed, the owner adds it back first. Both include the Solana key and, when the wallet exists, the Robinhood Chain key. The PumpPortal API key is only shown to configured admins.

Never run exports in a shared screen/session. Anyone with the private key can drain the wallet.

When a group becomes a supergroup:

Telegram does this on its own, for example when a group gets a public link, and gives the group a new chat id. The bot keeps a group's wallets under its chat id, so when Telegram tells it about the upgrade it moves everything the group owns to the new id: its wallets, its ideas, its launch jobs (including any still queued), its launch history (which the group's daily launch limit counts) and its custom CA orders. Nothing changes for the group, and an old group id or picker button for `/exportgroupwallet` leads to the group as it is now.

A wallet is never overwritten or deleted. If the supergroup already has a wallet on a chain when the upgrade reaches the bot, for example because an admin ran `/groupwallet` there first, that newer wallet stays the group's launch wallet. The old one is kept as it was under the old id. The group is told once. The owner's `/exportgroupwallet` lists it under "Earlier wallets", and `/claimfees` claims its creator fees too.

Groups that upgraded before the bot did this still have their wallets under the old id, where no command reaches them. A configured admin can move them in a DM with the bot:

```text
/migrategroup
/migrategroup <old_group_id> <new_group_id>
```

`/migrategroup` on its own checks every basic group that still holds a wallet, asks Telegram which ones became supergroups, and lists the command that moves each. The bot only moves a group once Telegram confirms that the old id became the new one, so a typo can't hand a wallet to another group. Telegram only gives that answer to the bot sending something, so a group that's still a normal group sees the bot "typing" for a moment.

Wallet-funded launches:

```text
/launchgroup <proposal_id>
/launchme <proposal_id>
```

`/launchgroup` spends from the encrypted group wallet and can be used by a configured admin or an admin of the group the proposal came from, inside the group. `/launchme` spends from the caller's personal wallet and can be used by the proposal creator or a configured admin.

Creator fees:

```text
/claimfees
/claimmyfees
```

Every launch makes its launch wallet the coin's fee receiver, so creator fees build up for the group or personal wallet that paid for it. Treat those wallets as disposable: they pay for launches and claim fees.

- `/claimfees`: any bot admin in the group sees what the group's launch wallets can claim and taps **Claim fees**. The fees land in those wallets; the group's owner then moves them by exporting the keys with `/exportgroupwallet` in a DM.
- `/claimmyfees` does the same for a member's personal wallets, which they export with `/exportmywallet`.

What gets claimed:

- Pump.fun: the wallet's creator vaults (bonding curve, and PumpSwap after graduation), plus its share of coins launched with fee sharing ("Creator 100%" and Custom Split), which Pump.fun pays out once a coin's fees pass its payout minimum.
- Bags: every coin the wallet is a fee claimer for.
- Pons (Robinhood Chain): each coin's bonding-curve fees are swept into Pons' fee escrow (the creator gets 70% of the 1% trading fee), then the escrow is claimed in ETH. Pons sweeps graduated coins itself.
- Bonk isn't supported yet: PumpPortal can't claim LetsBonk fees, so it would need Raydium's LaunchLab SDK.

Network fees come out of the launch wallet, so keep about 0.001 SOL or 0.0005 ETH in it.

Dex paid:

```text
/dexpay <token_address>
/dexstatus <token_address>
```

`/dexpay` buys DexScreener's Enhanced Token Info for a Solana token (what traders call "Dex paid": the token's logo, banner, description and links on its DexScreener page), paid from the group's Solana launch wallet. Any Solana token works, whether it launched on Pump.fun, Bonk, Bags or elsewhere, as long as it doesn't have a DexScreener profile yet. Only the group's admins can order, in the group.

1. The bot asks for a description, a square logo, a 3:1 banner (like 1500×500) and links. For a coin the group launched through the bot, the description, logo and links are filled in from the launch, so usually only the banner is new. Photos sent in Telegram are put on IPFS through Pinata, so `PINATA_JWT` is needed for those; https links work as they are.
2. **Get price** asks Bags, which takes the order and builds the payment. Bags quotes the exact price ($300 in November 2026; DexScreener lists the profile at $299). It's paid in **USDC**, so the group wallet needs the price in USDC plus a little SOL for the network fee. USDC goes to the same wallet address as SOL.
3. Before showing the price, the bot checks Bags' payment transaction. It may only move USDC from the group wallet to Bags' own USDC account (opening that account if needed), for no more than Bags' quote and `DEX_ORDER_MAX_USDC`, with a capped network fee. Anything else is refused and nothing is signed. Bags can also take SOL, but it builds that payment as a swap the bot can't check this way, so the bot doesn't use it.
4. **Pay** signs that transaction with the group wallet and sends it once. The bot then tells Bags, and posts in the group when DexScreener approves or rejects the order. `/dexstatus` shows where a token stands.

```env
DEX_ORDERS_ENABLED=true
DEX_ORDER_MAX_USDC=350
```

It needs `BAGS_API_KEY` and is off until `DEX_ORDERS_ENABLED=true`. With `DRY_RUN=true` the bot goes through the steps but asks Bags for nothing and pays nothing.

Per-launch platform fee:

```env
PLATFORM_TREASURY_WALLET=your_treasury_wallet
PLATFORM_FEE_SOL=0.02
```

When enabled, the bot adds the platform fee to preflight balance checks and sends it to the treasury wallet only after a successful live launch. The fee is a separate transfer, so it does not make the Pump.fun create transaction larger. For Bonk, use group-wallet launch so the bot has a wallet available to pay the platform fee.

Production controls:

```env
MAX_DEV_BUY_SOL=0
GROUP_DAILY_LAUNCH_LIMIT=0
USER_DAILY_LAUNCH_LIMIT=0
RATE_LIMIT_WINDOW_MS=10000
RATE_LIMIT_MAX_UPDATES=12
LOG_DIR=./logs
HEALTHCHECK_PORT=3001
```

Every live launch now requires a final spend confirmation button. The bot writes admin actions, wallets, queued jobs, and launch attempts to Postgres, and writes searchable JSONL logs to `logs/app.jsonl` and `logs/error.jsonl`. Use `/status` for recent launch attempts and uptime.
Set `MAX_DEV_BUY_SOL`, `GROUP_DAILY_LAUNCH_LIMIT`, or `USER_DAILY_LAUNCH_LIMIT` to `0` to make that control unlimited. `DEFAULT_DEV_BUY_SOL` is only the default wizard value.

Launches confirmed through the bot are stored in a persistent Postgres `launch_jobs` queue. If the bot restarts before a queued job runs, it resumes from the database on startup. See `docs/production.md` for the deployment runbook.

AWS process example with PM2:

```bash
npm install
npm run build
npm install -g pm2
pm2 start dist/index.js --name voidlauncher
pm2 save
pm2 startup
pm2 logs voidlauncher
```

Server hygiene:

- Rotate any Telegram token, API key, or private key that was ever pasted into chat.
- Keep `.env`, `data/`, `logs/`, and wallet backups out of GitHub.
- Back up `WALLET_ENCRYPTION_KEY` (and any `WALLET_ENCRYPTION_LEGACY_KEYS`) and your Postgres database; losing the encryption key can make encrypted wallets unrecoverable. Wallets made under an older key need it listed in `WALLET_ENCRYPTION_LEGACY_KEYS`.
- Use AWS security groups to allow SSH only from your IP. The bot uses Telegram polling, so it does not need public HTTP/HTTPS unless you expose `HEALTHCHECK_PORT`.
- Add log rotation on AWS, for example `pm2 install pm2-logrotate`.

Guided flow:

```text
/idea
```

The bot will ask for launchpad, name, ticker, description, optional links, image/logo, dev buy, then show a preview with submit/cancel buttons.
The image/logo step is required because launch metadata needs an image. Bags launches are available through Launch Group and require `BAGS_API_KEY`.

Robinhood Chain launches go to [Pons](https://www.ponsfamily.com/launchpad), the busiest launchpad on that chain, using the group's or your personal Robinhood wallet (`/rhgroupwallet`, `/rhmywallet`). Pons charges a 0.0005 ETH launch fee, read live before each launch, and gives the creator 70% of its 1% trading fee. The logo is uploaded to IPFS through Pinata, and the name, description and links go into the launch transaction itself. Set `ROBINHOOD_LAUNCHPAD=bags` to launch Robinhood proposals on Bags' Robinhood Chain contracts instead.

Fast image flow:

```text
/idea pumpfun Example Cat ECAT
```

The bot pre-fills launchpad, name, and ticker, then asks for the missing details. When it asks for an image, upload the image directly in Telegram or paste an image URL.

Bags fast start:

```text
/idea bags Example Bag EBAG
```

Current Bags SDK/API launches generate the mint internally, so `BAGS_MINT_SUFFIX` must stay empty until Bags supports caller-provided mints.

Power-user paste format:

```text
/idea pumpfun
Name: Example Cat
Symbol: ECAT
Description: Community meme coin for testing.
Website: https://example.com
Telegram: https://t.me/example
Twitter: https://x.com/example
Image: https://example.com/logo.png
DevBuySol: 0.01
```

```text
/review
/approve 1
/launchgroup 1
```

## Launchpad Notes

PumpPortal documentation currently shows Pump.fun creation through IPFS metadata plus a create trade request to `https://pumpportal.fun/api/trade`, and it also documents Bonk token creation with `pool: "bonk"`. Pump.fun’s own UI notes that coin data is locked after creation, so treat metadata review as a hard approval step.

This starter keeps `DRY_RUN=true` by default. Before real launches, you should add:

- a dedicated hot wallet with limited funds,
- credential storage outside chat logs and source control,
- test launches with tiny amounts,
- explicit risk disclosures in the Telegram group,
- checks for trademark, impersonation, illegal content, and misleading claims.

## Security Rules

- Never paste wallet private keys or API keys into Telegram.
- Never commit `.env`.
- If `ALLOW_GROUP_ADMINS=true`, a group's Telegram admins can approve and launch that group's own proposals from that group's wallet. Anyone can create a group, so being a group admin never unlocks the bot's own signer wallet, another group's proposals, `/status` or `/vanityclean`.
- Use a dedicated launch wallet/API key, not a treasury wallet.
- Keep launch amounts small until the whole flow is audited.
- Keep admins limited to trusted Telegram user IDs.

## Paid Custom CAs

People can pay to launch a Pump.fun or Bonk token whose CA starts or ends with text they choose. After the dev buy step, `/idea` offers **Starts with…**, **Ends with…** or **Normal CA (free)**, quotes the fee, and refuses text that would take longer than `CUSTOM_CA_MAX_WAIT_MINUTES` to find.

The search runs on your own machine, not on Render:

1. Set `CUSTOM_CA_FEES_SOL` (for example `3:0.05,4:0.1`), `GRINDER_API_TOKEN` (24+ random characters) and `PLATFORM_TREASURY_WALLET` on Render.
2. On the grinder PC, put the same `GRINDER_API_TOKEN` and `CUSTOM_CA_BOT_URL=https://<your-service>.onrender.com` in `.env`.
3. Run `npm run vanity:custom` and leave it running.

The grinder asks the bot for orders every 15 seconds over HTTPS. The bot answers from memory, so the database can still sleep. When an address is found, the bot checks it, encrypts its key with `WALLET_ENCRYPTION_KEY`, and posts "Custom CA ready" in the group. The address itself stays hidden until launch. The fee is sent to the treasury with the platform fee only after a successful launch. Rejecting a proposal cancels its order.

Each extra character makes the search about 58 times longer. On a 4-core PC (about 40,000 keys a second), 3 characters take seconds, 4 take about 4 minutes, and 5 take about 4 hours. Set `CUSTOM_CA_KEYS_PER_SECOND` to your machine's speed; the grinder prints its attempts every 5 seconds. Bags and Robinhood Chain choose their own addresses, so they can't offer custom CAs.

If Node can't reach the bot from a PC with antivirus TLS scanning, set `NODE_EXTRA_CA_CERTS` to the antivirus root certificate.

### Running the grinder on a Linux server

A small server keeps custom CAs available around the clock. Any Ubuntu 24.04 (or Debian 12) server with 4+ CPU cores works, for example Contabo Cloud VPS 10/20 or Hetzner CX33. It needs no open ports besides SSH.

1. Create the server with Ubuntu 24.04 and your SSH key (or the root password the provider sends).
2. Make sure `GRINDER_API_TOKEN` and `CUSTOM_CA_BOT_URL` are set in your local `.env`, and the same token is set on Render.
3. From this folder on your PC, run:

```bash
npm run grinder:deploy -- root@SERVER_IP
```

This installs Node.js, Rust and the grinder, measures the server's speed, and runs it as the `voidlauncher-grinder` systemd service, which restarts after crashes and reboots. It prints the measured speed; set `CUSTOM_CA_KEYS_PER_SECOND` on Render to that number. Only the grinder files and those two settings are sent; the server never gets the bot token, database URL or wallet key. Run the same command again to update the server after code changes.

- Watch it: `ssh root@SERVER_IP journalctl -u voidlauncher-grinder -f`
- Stop it: `ssh root@SERVER_IP systemctl disable --now voidlauncher-grinder`
- If you log in as a user other than root (such as `ubuntu`), it needs passwordless sudo, which cloud images usually have.

## Pump.fun CA Suffix

Pump.fun token addresses that end in `pump` are vanity mint addresses. They are not automatic when a normal random mint keypair is generated.

You can opt into Pump.fun mints ending in `pump`:

```env
PUMP_MINT_SUFFIX=pump
PUMP_MINT_POOL_SIZE=3
PUMP_MINT_WORKERS=4
```

Finding a 4-character suffix can take millions of attempts. Do not grind during launch. Instead, run the Rust worker ahead of time:

```bash
npm run vanity:worker
```

Keep that worker running until `/launchcheck` shows mints ready:

```text
Pump.fun mint suffix: pump
Pump.fun vanity mints ready: 3
```

When `PUMP_MINT_SUFFIX=pump`, a Pump.fun launch consumes one ready mint from the pool. If the pool is empty, launch fails fast instead of hanging. Keep `PUMP_MINT_SUFFIX=` empty for normal fast random mints.
