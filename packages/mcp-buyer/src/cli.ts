/**
 * `agentpos-buyer`: the HUMAN side of the mandate. init | approve | pending | log | sites | serve.
 */
import { Command } from "commander";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  AgentPOSError,
  FRIENDBOT_URL,
  formatUsdc,
  generateAndStoreKeypair,
  readMandateSession,
} from "@agentpos/core";
import type { MandateSessionState } from "@agentpos/core";
import { Stellar8004, Stellar8004Error, profileFromDataUri } from "@agentpos/stellar8004";
import {
  approve,
  listPending,
  loadProfileWithWarnings,
  mandateAccountSchema,
  saveProfile,
} from "./profile.js";
import type { Profile } from "./profile.js";
import { mandateSchema } from "./mandate.js";
import { formatMarketTable } from "./market.js";
import { buildBuyerServer } from "./server.js";
import { BuyerService } from "./buyer.js";
import { runDemoPurchase } from "./demo.js";
import { runSignerWatch } from "./watch.js";
import { SpendingLog } from "./spending.js";

function report(err: unknown): void {
  if (err instanceof AgentPOSError) {
    console.error(pc.red(`\n${err.code}: ${err.message}`));
    console.error(pc.dim(`hint: ${err.hint}`));
  } else console.error(pc.red(String(err)));
}

/** A registry error, in the shape every other command reports. */
function toAgentPOSError(err: Stellar8004Error): AgentPOSError {
  return new AgentPOSError(
    err.retryable ? "AGENT_REGISTRY_UNAVAILABLE" : "CONFIG_INVALID",
    err.message,
    { hint: err.hint, retryable: err.retryable },
  );
}

function die(err: unknown): never {
  report(err);
  process.exit(1);
}

/**
 * Loads a profile and tells the human about anything that had to be reinterpreted to read it
 * (a retired mandate mode, for instance). Warnings never stop the command: the profile still
 * works, the human just needs to know what it now means.
 */
function loadProfile(name: string): Profile {
  const { profile, warnings } = loadProfileWithWarnings(name);
  for (const w of warnings) {
    console.error(pc.yellow(`\n${w.code}: ${w.message}`));
    console.error(pc.dim(`hint: ${w.hint}`));
  }
  return profile;
}

const program = new Command();
program
  .name("agentpos-buyer")
  .description("Human side of the AgentPOS buyer mandate.")
  .version("0.0.1");
program.option("-p, --profile <name>", "profile name", "default");

program
  .command("init")
  .description("Create a buyer profile: encrypted spending wallet + mandate")
  .option("--network <net>", "testnet | mainnet", "testnet")
  .action(async (opts: { network: "testnet" | "mainnet" }) => {
    const name = program.opts<{ profile: string }>().profile;
    p.intro(pc.bold(`AgentPOS buyer profile "${name}"`));
    const passphrase = await p.password({
      message:
        "Passphrase to encrypt the spending wallet (you will set AGENTPOS_BUYER_PASSPHRASE for the MCP server)",
    });
    if (p.isCancel(passphrase)) return p.cancel();
    const maxPerTx = await p.text({ message: "Max per payment (USDC)", initialValue: "10" });
    if (p.isCancel(maxPerTx)) return p.cancel();
    const maxTotal = await p.text({ message: "Max per day (USDC)", initialValue: "50" });
    if (p.isCancel(maxTotal)) return p.cancel();
    const confirmAbove = await p.text({
      message: "Ask me before paying more than (USDC, empty = never)",
      initialValue: "",
    });
    if (p.isCancel(confirmAbove)) return p.cancel();
    const physical = await p.confirm({
      message: "Allow physical goods (uses a locked shipping address)?",
      initialValue: true,
    });
    if (p.isCancel(physical)) return p.cancel();
    let shipping: Profile["shipping"];
    let buyer: Profile["buyer"];
    if (physical) {
      const email = await p.text({ message: "Email for order updates" });
      if (p.isCancel(email)) return p.cancel();
      const nm = await p.text({ message: "Recipient name" });
      if (p.isCancel(nm)) return p.cancel();
      const line1 = await p.text({ message: "Address line 1" });
      if (p.isCancel(line1)) return p.cancel();
      const city = await p.text({ message: "City" });
      if (p.isCancel(city)) return p.cancel();
      const postalCode = await p.text({ message: "Postal code" });
      if (p.isCancel(postalCode)) return p.cancel();
      const country = await p.text({ message: "Country (ISO-2)", initialValue: "US" });
      if (p.isCancel(country)) return p.cancel();
      buyer = { email, name: nm };
      shipping = { name: nm, line1, city, postalCode, country: country.toUpperCase() };
    }
    const keyFile = `buyer-${name}`;
    const { publicKey, path } = generateAndStoreKeypair(keyFile, passphrase);
    const mandate = mandateSchema.parse({
      maxPerTx,
      maxTotal,
      period: "day",
      ...(confirmAbove ? { requireConfirmAboveUsdc: confirmAbove } : {}),
      allowPhysicalGoods: physical === true,
      shippingAddressLocked: true,
    });
    const profile: Profile = {
      name,
      network: opts.network,
      keyFile,
      address: publicKey,
      mandate,
      ...(buyer ? { buyer } : {}),
      ...(shipping ? { shipping } : {}),
      sites: [],
      createdAt: new Date().toISOString(),
    };
    const file = saveProfile(profile);
    if (opts.network === "testnet") {
      p.note(
        `This wallet can also be only a session key of a mandate account, a smart account that holds the funds and enforces the limits on the network.\nGive ${publicKey} to the owner of the account, then run:\n  agentpos-buyer account link --account C... --session <n>`,
        "Optional: pay from a mandate account (testnet)",
      );
      const res = await fetch(`${FRIENDBOT_URL}?addr=${publicKey}`).catch(() => undefined);
      p.note(
        res?.ok
          ? "Funded with test XLM via friendbot."
          : "Fund it at https://faucet.circle.com (USDC) or friendbot (XLM).",
        "Testnet funding",
      );
    } else {
      p.note(
        `Send USDC to ${publicKey} from your own wallet. Keep it small: this is a prepaid card for the agent.`,
        "Funding",
      );
    }
    p.note(
      `Profile: ${file}\nWallet: ${publicKey}\nKey file (encrypted): ${path}\n\nMCP config for Claude:\n  command: agentpos-buyer\n  args: ["serve", "--profile", "${name}"]\n  env: { AGENTPOS_BUYER_PASSPHRASE: "<your passphrase>" }`,
      "Done",
    );
    p.outro("The agent can now buy within this mandate. Edit the JSON file to change limits.");
  });

program
  .command("sites")
  .description("Manage the profile's default store list")
  .argument("<action>", "add | remove | list")
  .argument("[url]")
  .action((action: string, url?: string) => {
    try {
      const profile = loadProfile(program.opts<{ profile: string }>().profile);
      if (action === "list") return console.log(profile.sites.join("\n") || "(none)");
      if (!url)
        throw new AgentPOSError("CONFIG_INVALID", "url required", {
          hint: "agentpos-buyer sites add https://shop.example",
        });
      profile.sites =
        action === "add"
          ? [...new Set([...profile.sites, url])]
          : profile.sites.filter((s) => s !== url);
      saveProfile(profile);
      console.log(pc.green(`${action}: ${url}`));
    } catch (err) {
      die(err);
    }
  });

/** Ledgers close about every five seconds; good enough to tell a human "about 13 days". */
function ledgersToText(ledgers: number): string {
  const hours = (ledgers * 5) / 3600;
  return hours >= 48 ? `about ${Math.round(hours / 24)} days` : `about ${Math.round(hours)} hours`;
}

function printSession(state: MandateSessionState): void {
  const amount = (minor: bigint): string => formatUsdc(minor as never);
  console.log(`session "${state.name}" on token ${state.token}`);
  console.log(`balance of the account: ${amount(state.balance)}`);
  if (state.mandate) {
    const m = state.mandate;
    console.log(`cap per payment: ${amount(m.perPaymentCap)}`);
    console.log(
      `cap per period: ${amount(m.periodCap)} every ${ledgersToText(m.periodLedgers)} (spent now: ${amount(m.spentInPeriod)})`,
    );
    console.log(`sellers it may pay: ${m.sellers.join(", ")}`);
  } else {
    console.log(
      pc.yellow(
        "no mandate policy on this session: the network enforces no cap and no seller list on it",
      ),
    );
  }
  if (state.validUntilLedger === undefined) console.log("the session does not expire");
  else if (state.expired) console.log(pc.red("the session has expired"));
  else
    console.log(
      `the session ends in ${ledgersToText(state.validUntilLedger - state.latestLedger)} (ledger ${state.validUntilLedger})`,
    );
}

program
  .command("account")
  .description(
    "Pay from a mandate account: a smart account that enforces the mandate on chain (testnet)",
  )
  .argument("<action>", "link | unlink | show")
  .option("--account <address>", "the mandate account (C...)")
  .option("--session <n>", "context rule id of the session the owner issued for this profile")
  .option(
    "--verifier <address>",
    "verifier contract of the session key (read from the account when omitted)",
  )
  .option("--offline", "link without reading the account from the network (needs --verifier)")
  .action(
    async (
      action: string,
      opts: { account?: string; verifier?: string; session?: string; offline?: boolean },
    ) => {
      try {
        const profile = loadProfile(program.opts<{ profile: string }>().profile);
        if (action === "show") {
          console.log(`session key: ${profile.address}`);
          console.log(
            pc.dim(
              "Give that public key to the owner of the account: the owner issues a session for it.",
            ),
          );
          if (!profile.mandateAccount) return console.log("mandate account: (none)");
          const link = profile.mandateAccount;
          console.log(
            `mandate account: ${link.account}\nverifier: ${link.verifier}\nsession rule: ${link.sessionRule}`,
          );
          const state = await new BuyerService({ profile }).mandateAccountStatus();
          if (state) printSession(state);
          return;
        }
        if (action === "unlink") {
          delete profile.mandateAccount;
          saveProfile(profile);
          return console.log(pc.green("unlinked: payments come from the profile's own wallet"));
        }
        if (action !== "link") {
          throw new AgentPOSError("CONFIG_INVALID", `Unknown action '${action}'`, {
            hint: "agentpos-buyer account link | unlink | show",
          });
        }
        if (profile.network !== "testnet") {
          throw new AgentPOSError("CONFIG_INVALID", "A mandate account can pay on testnet only", {
            hint: "The mandate contracts are not audited. Use a testnet profile.",
          });
        }
        const badLink = (issues?: string[]): AgentPOSError =>
          new AgentPOSError("CONFIG_INVALID", "The mandate account link is not valid", {
            hint: "agentpos-buyer account link --account C... --session <n>. The session is the rule the owner issued for this profile's key; rule 0 is the owner's and is refused.",
            ...(issues ? { details: { issues } } : {}),
          });
        const draft = mandateAccountSchema
          .omit({ verifier: true })
          .safeParse({ account: opts.account, sessionRule: Number(opts.session) });
        if (!draft.success) {
          throw badLink(draft.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
        }
        let verifier = opts.verifier;
        if (!opts.offline) {
          // Ask the network before trusting the link: a typo here would only show up as a
          // refused payment later.
          const state = await readMandateSession({
            network: profile.network,
            account: draft.data.account,
            contextRuleId: draft.data.sessionRule,
          });
          const mine = state.signers.find((signer) => signer.publicKey === profile.address);
          if (!mine) {
            throw new AgentPOSError(
              "CONFIG_INVALID",
              "That session was not issued for this profile's key",
              {
                hint: `The owner must issue the session for ${profile.address} (agentpos-buyer account show prints it).`,
                details: { sessionSigners: state.signers.map((signer) => signer.publicKey) },
              },
            );
          }
          if (verifier && verifier !== mine.verifier) {
            throw new AgentPOSError("CONFIG_INVALID", "The verifier does not match the session", {
              hint: `The session registers this key with ${mine.verifier}. Omit --verifier to use it.`,
            });
          }
          if (state.expired) {
            throw new AgentPOSError("CONFIG_INVALID", "That session has expired", {
              hint: "Ask the owner of the account to issue a new session.",
            });
          }
          verifier = mine.verifier;
          printSession(state);
        }
        const parsed = mandateAccountSchema.safeParse({ ...draft.data, verifier });
        if (!parsed.success) {
          throw badLink(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
        }
        profile.mandateAccount = parsed.data;
        saveProfile(profile);
        console.log(
          pc.green(`linked: ${parsed.data.account} pays, session rule ${parsed.data.sessionRule}`),
        );
        console.log(
          pc.dim(
            "The profile's mandate is still checked first. The account's own caps are the ones the network enforces.",
          ),
        );
      } catch (err) {
        // Not `die`: this command has just talked to the network, and on Windows exiting while
        // its sockets close aborts the process. Report, set the code and let it end by itself.
        report(err);
        process.exitCode = 1;
      }
    },
  );

program
  .command("agent")
  .description(
    "The agent's public identity: register it in the Stellar 8004 registry so stores can check who buys",
  )
  .argument("<action>", "register | show | forget")
  .option("--name <text>", "public name of the agent (software, not a person)")
  .option("--description <text>", "one public sentence about what the agent does")
  .option("--uri <uri>", "use this agent URI instead of the profile packed as a data URI")
  .action(async (action: string, opts: { name?: string; description?: string; uri?: string }) => {
    try {
      const profile = loadProfile(program.opts<{ profile: string }>().profile);
      const caip2 = profile.network === "mainnet" ? "stellar:pubnet" : "stellar:testnet";
      if (action === "forget") {
        delete profile.agentRegistry;
        saveProfile(profile);
        return console.log(
          pc.green("forgotten here: carts go out without the registry id") +
            pc.dim("\nThe entry itself stays in the registry. It is public and permanent."),
        );
      }
      if (action === "show") {
        const entry = profile.agentRegistry;
        if (!entry) {
          console.log("agent registry: (not registered)");
          return console.log(pc.dim("Register with: agentpos-buyer agent register"));
        }
        console.log(`agent ${entry.agentId} on ${entry.network}, owned by ${profile.address}`);
        const registry = new Stellar8004({
          network: entry.network,
          rpcUrl: process.env.AGENTPOS_RPC_URL,
        });
        const [agent, summary] = await Promise.all([
          registry.getAgent(entry.agentId),
          registry.summary(entry.agentId),
        ]);
        if (!agent) return console.log(pc.red("the registry has no such agent"));
        console.log(`owner in the registry: ${agent.owner}`);
        if (agent.owner !== profile.address)
          console.log(pc.red("that is not this profile's key: stores will refuse the claim"));
        const publicProfile = agent.uri ? profileFromDataUri(agent.uri) : undefined;
        console.log(
          publicProfile
            ? `public profile:\n${JSON.stringify(publicProfile, null, 2)}`
            : `agent URI: ${agent.uri ?? "(none)"}`,
        );
        console.log(
          `reputation: ${summary.count} record(s) from ${summary.reviewers.length} author(s)` +
            (summary.count > 0
              ? `, average ${Number(summary.value) / 10 ** summary.decimals}`
              : ""),
        );
        return;
      }
      if (action !== "register") {
        throw new AgentPOSError("CONFIG_INVALID", `Unknown action '${action}'`, {
          hint: "agentpos-buyer agent register | show | forget",
        });
      }
      if (profile.agentRegistry?.network === caip2) {
        throw new AgentPOSError(
          "CONFIG_INVALID",
          `This profile is already agent ${profile.agentRegistry.agentId} on ${caip2}`,
          {
            hint: "A second registration would start a second reputation from zero. Run `agentpos-buyer agent forget` first if that is what you want.",
          },
        );
      }
      let passphrase = process.env.AGENTPOS_BUYER_PASSPHRASE;
      if (!passphrase) {
        const typed = await p.password({ message: "Wallet passphrase (signs the registration)" });
        if (p.isCancel(typed)) return;
        passphrase = typed;
      }
      const service = new BuyerService({ profile, passphrase });
      const preview = opts.uri ? undefined : await service.agentProfile(opts);
      if (preview) {
        console.log(pc.dim("This goes on chain, public and permanent:"));
        console.log(JSON.stringify(preview, null, 2));
      }
      const registered = await service.registerAgent({
        ...opts,
        ...(opts.uri ? { agentUri: opts.uri } : {}),
      });
      profile.agentRegistry = {
        network: registered.network,
        agentId: registered.agentId,
        txHash: registered.txHash,
        registeredAt: new Date().toISOString(),
      };
      saveProfile(profile);
      console.log(pc.green(`registered: agent ${registered.agentId} on ${registered.network}`));
      console.log(pc.dim(`tx ${registered.txHash}`));
      console.log(
        pc.dim(
          "From now on this profile signs its cart requests and sends that id, so a store can check it on the network.",
        ),
      );
    } catch (err) {
      // Same reason as `account`: this command has talked to the network.
      report(err instanceof Stellar8004Error ? toAgentPOSError(err) : err);
      process.exitCode = 1;
    }
  });

program
  .command("pending")
  .description("Carts waiting for your approval")
  .action(() => {
    const name = program.opts<{ profile: string }>().profile;
    const items = listPending(name);
    if (items.length === 0) return console.log("nothing pending");
    for (const it of items)
      console.log(
        `${it.requestedAt}  ${pc.bold(it.cartId)}  ${it.amount}  ${it.site}\n   ${it.summary}`,
      );
  });

program
  .command("approve")
  .description("Approve a cart the agent asked confirmation for")
  .argument("<cartId>")
  .action((cartId: string) => {
    try {
      const a = approve(program.opts<{ profile: string }>().profile, cartId);
      console.log(
        pc.green(
          `approved ${cartId} (${a.amount}) at ${a.site}. Tell the agent to call buy again.`,
        ),
      );
    } catch (err) {
      die(err);
    }
  });

program
  .command("log")
  .description("Spending log. `log void <id>` clears an unresolved payment that did not go through")
  .argument("[action]", "void")
  .argument("[reservation]", "id of the unresolved payment, as the log prints it")
  .action((action?: string, reservation?: string) => {
    const name = program.opts<{ profile: string }>().profile;
    const log = SpendingLog.forProfile(name);
    if (action !== undefined) {
      if (action !== "void" || !reservation) {
        return die(
          new AgentPOSError("CONFIG_INVALID", "Usage: agentpos-buyer log void <reservation id>", {
            hint: "Run `agentpos-buyer log` to see the unresolved payments and their ids.",
          }),
        );
      }
      const pending = log.unresolved().find((e) => e.reservationId === reservation);
      if (!pending) {
        return die(
          new AgentPOSError("CONFIG_INVALID", `No unresolved payment '${reservation}'`, {
            hint: "Run `agentpos-buyer log` to see the unresolved payments and their ids.",
          }),
        );
      }
      log.release(reservation, "voided by the human after checking the wallet");
      return console.log(
        pc.green(
          `voided: ${formatUsdc(BigInt(pending.amountMinor) as never)} no longer counts against the limit`,
        ),
      );
    }
    const entries = log.entries();
    if (entries.length === 0) return console.log("no payments yet");
    let total = 0n;
    for (const e of entries) {
      total += BigInt(e.amountMinor);
      console.log(
        e.state === "unresolved"
          ? pc.yellow(
              `${e.ts}  ${formatUsdc(BigInt(e.amountMinor) as never).padStart(10)}  ${e.site}  ${e.summary}  UNRESOLVED id=${e.reservationId}`,
            )
          : `${e.ts}  ${formatUsdc(BigInt(e.amountMinor) as never).padStart(10)} ${e.asset}  ${e.site}  ${e.summary}  tx=${e.txHash}`,
      );
    }
    console.log(pc.bold(`total ${formatUsdc(total as never)}`));
    if (entries.some((e) => e.state === "unresolved")) {
      console.log(
        pc.yellow(
          "UNRESOLVED: a signed payment left this machine and the store never confirmed it. It counts against the limit. Check the wallet: if the money did not move, run `agentpos-buyer log void <id>`.",
        ),
      );
    }
  });

program
  .command("demo")
  .description("Discover a store, quote a cart, pay it, and show the hash (the reference agent)")
  .argument("<store-url>", "store origin, e.g. https://shop.example")
  .option("--item <id>", "item to buy (default: the cheapest published item)")
  .option("-q, --quantity <n>", "how many", "1")
  .option("--note <text>", "free-text personalization for the line (engraving, dedication)")
  .option("--dry-run", "stop before paying: no wallet and no funds needed")
  .option("--json", "print the run as JSON instead of narrating it")
  .action(
    async (
      storeUrl: string,
      opts: { item?: string; quantity: string; note?: string; dryRun?: boolean; json?: boolean },
    ) => {
      const name = program.opts<{ profile: string }>().profile;
      try {
        let buyerService: BuyerService | undefined;
        let buyer: Profile["buyer"] | undefined;
        let shipping: Profile["shipping"] | undefined;
        if (!opts.dryRun) {
          // The wallet is only needed to pay. A dry run must work on a machine that has never
          // run `init`, because that is the first thing a stranger evaluating us will try.
          const profile = loadProfile(name);
          buyer = profile.buyer;
          shipping = profile.shipping;
          buyerService = new BuyerService({ profile });
        }
        const result = await runDemoPurchase({
          storeUrl,
          itemId: opts.item,
          note: opts.note,
          quantity: Number(opts.quantity),
          dryRun: Boolean(opts.dryRun),
          buyer,
          shipping,
          buyerService,
          onStep: opts.json
            ? undefined
            : (s) => {
                const colour =
                  s.step === "settled" || s.step === "receipt"
                    ? pc.green
                    : s.step === "policy"
                      ? pc.yellow
                      : pc.dim;
                console.log(`${colour(s.step.padEnd(9))} ${s.message}`);
              },
        });
        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log("");
        if (result.paid) {
          console.log(pc.green(`Bought. tx ${result.txHash}`));
          console.log(
            pc.dim(
              `Verify it yourself: https://stellar.expert/explorer/${result.store.network === "stellar:pubnet" ? "public" : "testnet"}/tx/${result.txHash}`,
            ),
          );
        } else if (opts.dryRun) {
          console.log(
            pc.dim(
              "Nothing was paid. Drop --dry-run (and run `agentpos-buyer init`) to buy for real.",
            ),
          );
        }
      } catch (err) {
        die(err);
      }
    },
  );

/** `--attr Fondo=blanco`, repeatable. A pair without `=` is refused with the accepted form. */
function collectAttribute(raw: string, previous: Record<string, string>): Record<string, string> {
  const index = raw.indexOf("=");
  const name = index > 0 ? raw.slice(0, index).trim() : "";
  const value = index > 0 ? raw.slice(index + 1).trim() : "";
  if (name === "" || value === "") {
    throw new AgentPOSError("CONFIG_INVALID", `Invalid --attr '${raw}'`, {
      hint: "Use --attr <name>=<value>, e.g. --attr Fondo=blanco. Repeat the flag for another attribute.",
    });
  }
  return { ...previous, [name]: value };
}

function collectSite(raw: string, previous: string[]): string[] {
  return [...previous, raw];
}

program
  .command("market")
  .description(
    "Market call: ask every store in the mandate for the same thing at once and compare the offers",
  )
  .argument("<what>", 'what you are looking for, e.g. "lamina 30x40"')
  .option("--attr <name=value>", "exact attribute filter, repeatable", collectAttribute, {})
  .option("--max <usdc>", "highest unit price to consider (decimal USDC)")
  .option("--min <usdc>", "lowest unit price to consider (decimal USDC)")
  .option("-q, --qty <n>", "how many units the totals are quoted for", "1")
  .option("--physical", "only goods shipped to an address")
  .option("--digital", "only digital items")
  .option("--site <url>", "extra store for this call, repeatable", collectSite, [])
  .option("--timeout <seconds>", "per-store timeout", "8")
  .option("--json", "print the result as JSON instead of a table")
  .action(
    async (
      what: string,
      opts: {
        attr: Record<string, string>;
        max?: string;
        min?: string;
        qty: string;
        physical?: boolean;
        digital?: boolean;
        site: string[];
        timeout: string;
        json?: boolean;
      },
    ) => {
      const name = program.opts<{ profile: string }>().profile;
      try {
        if (opts.physical && opts.digital) {
          throw new AgentPOSError("CONFIG_INVALID", "--physical and --digital exclude each other", {
            hint: "Pass one of them, or neither to see both kinds of item.",
          });
        }
        const timeout = Number(opts.timeout);
        if (!Number.isFinite(timeout) || timeout <= 0) {
          throw new AgentPOSError("CONFIG_INVALID", `Invalid --timeout '${opts.timeout}'`, {
            hint: "Use a number of seconds greater than zero.",
          });
        }
        const buyerService = new BuyerService({ profile: loadProfile(name) });
        const result = await buyerService.marketCall({
          what,
          ...(Object.keys(opts.attr).length > 0 ? { attributes: opts.attr } : {}),
          ...(opts.max !== undefined ? { maxPriceUsdc: opts.max } : {}),
          ...(opts.min !== undefined ? { minPriceUsdc: opts.min } : {}),
          ...(opts.physical ? { physical: true } : {}),
          ...(opts.digital ? { physical: false } : {}),
          quantity: Number(opts.qty),
          ...(opts.site.length > 0 ? { sites: opts.site } : {}),
          timeoutMs: Math.round(timeout * 1000),
        });
        console.log(opts.json ? JSON.stringify(result, null, 2) : formatMarketTable(result));
      } catch (err) {
        die(err);
      }
    },
  );

program
  .command("watch")
  .description(
    "Signing bridge: poll a buyer-web instance for proposals the human approved there and pay them with the LOCAL wallet (the key never leaves this machine)",
  )
  .argument("<buyer-web-url>", "buyer-web origin, e.g. https://buyer.example")
  .option("-i, --interval <seconds>", "poll interval in seconds", "15")
  .option("--once", "process the queue once and exit (for tests and cron)")
  .action(async (baseUrl: string, opts: { interval: string; once?: boolean }) => {
    const name = program.opts<{ profile: string }>().profile;
    try {
      // The token comes from the environment ONLY: a --token flag would leak it into
      // process lists (`ps`, task managers). It authorizes this daemon against the
      // buyer's own buyer-web instance, nothing else.
      const token = (process.env.AGENTPOS_SIGNER_TOKEN ?? "").trim();
      if (!token) {
        throw new AgentPOSError("CONFIG_INVALID", "AGENTPOS_SIGNER_TOKEN is not set", {
          hint: "Export the same token buyer-web runs with as SIGNER_TOKEN. Environment only, never a flag.",
        });
      }
      const interval = Number(opts.interval);
      if (!Number.isInteger(interval) || interval < 1) {
        throw new AgentPOSError("CONFIG_INVALID", `Invalid --interval '${opts.interval}'`, {
          hint: "Use a whole number of seconds, 1 or more.",
        });
      }
      const profile = loadProfile(name);
      const buyerService = new BuyerService({ profile });
      const base = baseUrl.replace(/\/+$/, "");
      if (!opts.once) {
        console.log(
          pc.dim(
            `watching ${base} every ${interval}s with profile "${name}" (wallet stays on this machine)`,
          ),
        );
      }
      const outcomes = await runSignerWatch({
        baseUrl: base,
        token,
        buyerService,
        intervalMs: interval * 1000,
        once: Boolean(opts.once),
        onLine: (line) => {
          console.log(
            line.startsWith("paid ")
              ? pc.green(line)
              : line.startsWith("failed ") || line.startsWith("WARNING")
                ? pc.red(line)
                : pc.dim(line),
          );
        },
      });
      if (opts.once && outcomes.length === 0) console.log(pc.dim("queue empty, nothing to pay"));
    } catch (err) {
      die(err);
    }
  });

program
  .command("serve")
  .description("Run the MCP server over stdio (for Claude Desktop / Claude Code)")
  .action(async () => {
    const name = program.opts<{ profile: string }>().profile;
    try {
      loadProfile(name);
      const server = buildBuyerServer({ defaultProfile: name });
      await server.connect(new StdioServerTransport());
      console.error(pc.dim(`[agentpos-buyer] MCP server on stdio, profile ${name}`));
    } catch (err) {
      die(err);
    }
  });

program.parseAsync(process.argv).catch(die);
