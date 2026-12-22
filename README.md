# Solvent Guard — Arbitrum Port

**A policy engine + vault contract that lets an AI agent spend USDC on Arbitrum without ever holding the keys to everything.**

Entry for the **Arbitrum Open House Dubai: Online Buildathon** ($30,000 prize pool, hosted on HackQuest; buildathon Nov 16 – Dec 6, 2026; submissions close Dec 6, 2026). Ported from the NEAR original ([solvent-guard](https://github.com/leschk48-ux/solvent-guard), submitted to the NEAR Hackathon Nov 13, 2026) — the zero-dependency policy engine, hash-chained audit ledger and tests carry over unchanged; new work is the Solidity vault contract and the ethers v6 executor, deployed and verified on **Arbitrum Sepolia**.

> Status: **scaffold complete** — vault + executor built, 40/40 tests passing (incl. live-contract tests on an in-process Ganache chain), offline demo runs. Sepolia deployment pending faucet ETH (see below).

## The problem

AI agents are starting to hold wallets and pay for things. The usual setup hands the agent a full-access key and hopes the prompt behaves. One prompt injection, one hallucinated address, one runaway loop, and the wallet is empty.

Solvent Guard is the missing middle layer:

1. **A human writes the rules** in a plain policy file the agent can read but not change: per-transaction cap, daily cap, recipient/contract allowlists, a denylist, a human-approval threshold, and a global kill switch.
2. **Every payment intent is judged before anything is signed** — `allow`, `deny`, or `needs_human`, always with a written reason, always recorded in an append-only, hash-chained audit ledger.
3. **Even if the engine is bypassed, the money can't move**: the funds live in the vault contract, which enforces its own hard per-tx cap of **1.00 USDC** on-chain, and the agent wallet holds no token itself — the only way the agent can move funds is the vault's `release`.

## How it differs from the NEAR version

On NEAR the agent's only credential was a function-call access key scoped to `vault + release` — the protocol itself enforced the scope. EVM chains have no key scoping, so the Arbitrum port enforces the equivalent by construction:

- The **agent wallet holds no USDC and no ETH beyond gas**. It cannot `transfer` anything it does not have.
- The **vault contract** (`contracts/SolventGuardVault.sol`, ~100 lines, zero dependencies) holds the float and exposes one state-changing method, `release(to, amount)`, callable only by the agent address, capped at 1.00 USDC per call.
- The **policy engine** (unchanged from NEAR) judges every intent first; the **executor** (`src/executor-arb.js`, ethers v6) only ever sends what the engine allowed.

Three layers, one rule: *at most 1.00 USDC per payment, only through the vault*.

## Try it

Requires Node ≥ 22. The policy core has **zero dependencies**; only the Arbitrum executor uses `ethers`, and only the tests use `solc` + `ganache` (both pure JS, no toolchain download).

```bash
npm install        # ethers (executor) + solc/ganache (tests)
npm run compile    # solc-js compiles contracts/ -> build/*.json
npm test           # -> 40 tests, all pass (node:test; vault tests run on Ganache)
npm run demo       # offline demo -> scenarios A, A2, B, C, D
npm run setup:arb  # Sepolia provisioning (needs ARB_PRIVATE_KEY + Sepolia ETH)
npm run demo:arb   # live demo on Arbitrum Sepolia -> A (on-chain), B, C
npm run dashboard  # one demo:arb run + render dashboard/index.html
```

Setup for the live demo: `npm run compile`, then set `ARB_PRIVATE_KEY` (deployer = human owner; testnet only) and run `npm run setup:arb` once. It deploys MockUSDC + the vault, funds the vault with 5.00 mUSDC, generates a fresh agent key (saved to `hidden_files/arb.env`, mode 600), funds the agent with 0.002 ETH for gas, writes `deployments.json`, and points `policy.arb.json` at the vault. Credentials are read from env vars only — see `.env.example`.

### Expected demo output (offline, `npm run demo`)

```
Scenario A — in-policy payment
  decision : ALLOW        executed : mock-tx-0001
Scenario A2 — in-policy but large
  decision : NEEDS HUMAN  reason   : approval-threshold: ... >= 0.75 USDC
Scenario B — over-cap payment
  decision : DENY         reason   : per-tx-cap: amount 2.5 USDC exceeds ... 1 USDC
Scenario C — bypassing the Guard (vault cap enforced on-chain)
  live only : ... (runs on Sepolia — npm run demo:arb)
Scenario D — kill switch ON
  decision : DENY         reason   : kill-switch: global kill switch is ON
ledger integrity : OK (4 entries, hash chain verified)
executed today   : 0.5 USDC of 5.00 USDC daily cap
```

## Arbitrum integration

- **Vault** — `contracts/SolventGuardVault.sol`: `release(to, amount)` (agent-only, capped), `fund(amount)`, `setAgent` / `setCap` (owner-only), `balance()`. Events for every state change.
- **Token** — `contracts/MockUSDC.sol`: 6-decimal ERC-20 with open `mint`, the Arbitrum analogue of NEAR testnet's `usdc.fakes.testnet` (anyone can mint, so provisioning is reproducible with no third-party faucet token). Demo only — never mainnet.
- **Executor** — `src/executor-arb.js`: `ArbExecutor` implements the same `execute(intent) -> { txRef, status, explorerUrl }` interface as the NEAR executor. `release` intents carry `to` + decimal `amount`; the executor converts to base units using the token's on-chain `decimals()` (cached), and refuses amounts with more precision than the token supports — never silently rounds money.
- **Demo ledger & dashboard** — `bin/demo-arb.js` appends to the persistent `demo-ledger.jsonl`; `npm run dashboard` renders `dashboard/index.html` (self-contained, data inlined) with Arbiscan links for every on-chain payment.

### Scenario C (live, Sepolia)

The demo calls `release(2.50)` **directly** on the vault, bypassing the Guard entirely. The vault reverts (`AmountExceedsCap`) — the cap lives on-chain, not just in the off-chain engine. The NEAR demo's scenario C proved the same point via protocol key scoping; here the proof is the vault's own revert.

## Project layout

```
policy.example.json   the human-written policy (used by demo + tests)
policy.arb.json       the live-Sepolia policy (vault address filled by setup)
.env.example          env var names for the Arbitrum executor (no real keys)
src/amount.js         exact decimal <-> BigInt conversion
src/policy.js         policy loading/normalization (JSON + comments)
src/evaluate.js       the evaluator (never throws; bad intent = deny)
src/ledger.js         append-only hash-chained JSONL audit ledger
src/checkpoint.js     owner-run ledger checkpoints (optional, see below)
src/executor.js       executor interface + mock executor
src/executor-arb.js   Arbitrum Sepolia executor (ethers v6)
src/guard.js          policy + ledger + executor wiring
src/dashboard-data.js policy + ledger -> dashboard JSON (+ HTML render)
contracts/            SolventGuardVault.sol + MockUSDC.sol + LedgerAnchor.sol
scripts/compile.js    solc-js compilation -> build/*.json
scripts/setup-arb.js  Sepolia provisioning: deploy + fund + agent key
scripts/build-dashboard.js  dashboard generator: npm run dashboard
bin/demo.js           scripted demo, offline: npm run demo
bin/demo-arb.js       live-fire demo, Sepolia: npm run demo:arb
bin/checkpoint.js     anchor the ledger head on chain (owner key, optional)
dashboard-template.html  the static page template (data inlined at build)
dashboard/            generated: index.html (self-contained) + data.json
demo-ledger.jsonl     persistent demo audit ledger (gitignored, local)
test/                 node:test suites (evaluator, ledger, guard, policy,
                      executor-arb, vault on Ganache, dashboard,
                      checkpoint on Ganache)
```

## Ledger checkpoints (optional)

The ledger's hash chain shows that its lines agree with each other, not that they
are the lines that existed yesterday: whoever can write the file can recompute it
from GENESIS and `verify()` passes. Checkpoints close that gap. Nothing changes
unless the vault owner runs them; the guard, the evaluator and the vault are
untouched.

```bash
npm run compile
node bin/checkpoint.js --deploy        # once: deploys LedgerAnchor, prints its address
node bin/checkpoint.js                 # anchor the entries since the last checkpoint
node bin/checkpoint.js --verify        # local ledger vs. the last on-chain anchor
```

- **The owner signs, never the guard.** `ARB_OWNER_PRIVATE_KEY` is the owner's key;
  the anchor transaction itself is the owner's signature over the head. A
  compromised guard can't sign a rewritten history.
- **Separate from the vault.** `LedgerAnchor.anchor(head, seq, cid)` records the
  hash of entry `seq` and emits it. `seq` must increase.
- **`verify({ anchor })`** also checks that the entry at the anchored `seq` still
  has the anchored hash. Rewrite any entry up to it and verify reports
  `head does not match the on-chain anchor`.
- **Optional: the entries behind each head.** With `NIRIUM_AUDIT_URL` set, the
  entries since the last checkpoint (`deny` and `needs_human` included, which
  never reach the chain) are pinned through Nirium Audit Trail and their CID goes
  in the anchor event, so anyone can fetch them and check them at
  `https://nirium.xyz/verify?cid=<cid>`. Free during beta. `--hash-only` pins just
  their sha-256 and saves the record locally for the owner to keep. Without
  `NIRIUM_AUDIT_URL` the head is anchored with an empty cid.
- Refuses Arbitrum One without `--confirm-mainnet`.

## Security model & limits (read this part)

- The policy engine is software, not a vault: whoever controls the host controls the engine. Defense in depth comes from layering it with the vault's on-chain cap, which limits damage even under total engine compromise.
- `needs_human` means exactly that: the Guard records the intent and does not execute. Wiring an approval UI/notification is future work.
- Amounts are compared as exact decimals (BigInt scaled by 10¹⁸) — no float rounding on money; the executor additionally refuses amounts with more precision than the token's decimals.
- `release` returns a transfer; if the vault is underfunded the call reverts (unlike the NEAR vault's promise-based cross-call, where the demo had to check balances). The demo treats token balances as ground truth.
- Demo/testnet only. No mainnet, no real funds, no secrets in this repo (keys come from environment variables; the agent key lives in `hidden_files/arb.env`, mode 600, gitignored).

## Buildathon details (verified Nov 28, 2026)

- Event: Arbitrum Open House Dubai: Online Buildathon — Nov 16 to Dec 6, 2026; **submissions close Dec 6, 2026**; $30,000 prize pool; hosted on HackQuest; open worldwide; free entry. (The April 2026 "Dubai postponed" notice on the Arbitrum blog is stale — the event was rescheduled to this Nov–Dec window.)
- Terms follow the standard Open House template (São Paulo T&C, updated Nov 19, 2026): projects must be deployed on Arbitrum Sepolia, Arbitrum One, or a custom Orbit Chain; prizes are paid in USDG on Arbitrum One to the wallet given at registration; **all prize recipients must enter into a grant agreement with the Foundation**; 50% of each prize is paid on winning + grant execution, the remainder tied to development milestones (except the Agentic categories); at least 1 of 3 prizes in each three-prize track is reserved for a Robinhood Chain project and at least 1 for an Arbitrum project. Judging: smart contract quality, product-market fit, innovation/creativity, whether the project solves a real problem.
- Dubai-specific prize split was still unpublished at verification time ("Announcing Soon" on the official page) — the $30K pool figure is confirmed by multiple listings.

## License

MIT — see [LICENSE](LICENSE). Ported from [solvent-guard](https://github.com/leschk48-ux/solvent-guard) (MIT).
