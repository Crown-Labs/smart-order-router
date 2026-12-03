# Kittycorn Smart Order Router

Fork of [Uniswap Smart Order Router](https://github.com/Uniswap/smart-order-router), synchronized through `04c7c0b` (4.31.10). Kittycorn package version: **5.0.2**.

Kittycorn integration supports **Base Sepolia (84532) only**, using the deployed Bank/Router/Quoter and USDC, USDT, WETH from `@kittycorn-labs/v4-sdk`. Obsolete Kittycorn chain/address overrides were removed. Ordinary upstream Uniswap chain support remains available.

## Install, build, test

Use Node.js 22+. SOR consumes the six published Kittycorn SDK packages at exact versions; a sibling SDK checkout is no longer required for installation or CI.

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck:cli
npm test -- --maxWorkers=2
npm run pack:release
```

After releasing SDK changes, synchronize all six packages and the lockfile with one command:

```sh
npm run sdk:update
```

The command checks npm's latest versions before changing dependencies and stops if the six packages are not aligned yet. To choose a specific complete release, use `npm run sdk:update -- 2.0.1`. `make sdk-update` is an alias. Commit the resulting package.json and package-lock.json.

The build cleans generated output and regenerates TypeChain. Packing validates that installed SDK versions match the declared exact versions. `npm run npm:publish` builds, typechecks and runs tests (including native calldata against installed SDKs) before publishing. CI installs the same locked npm releases; it no longer builds a separate SDK checkout.

## Quote current Base Sepolia pools

Set `JSON_RPC_PROVIDER_BASE_SEPOLIA` in this repository's `.env` or your shell, then:

```sh
make quote
```

The CLI loads `smart-order-router/.env`; exported variables take precedence over matching keys in that file. `RPC_BASE_SEPOLIA_FORK_URL` is also accepted when `JSON_RPC_PROVIDER_BASE_SEPOLIA` is empty. `.env.example` lists the supported settings. No private key is required, and the CLI does not load the sibling contracts repository's `.env`.

This reads a quote at one block. It never signs or broadcasts. `DEBUG_ROUTING=true` enables diagnostic logs; provider diagnostics may include RPC information, so do not share them unredacted.

`routeString:` uses the original full path format, for example `[V4] 100.00% = USDC -- 0% [conversion]tUSDC -- 0.01% [pool ID]tUSDT -- 0% [conversion]USDT`. The actual log prints complete 32-byte IDs: zero for synthetic conversion edges and the real PoolManager ID for AMM pools. Split legs are comma-separated with their percentages. It does not collapse a Tokenize path to just `USDC -> USDT`.

For executable parameters:

```ts
import { AlphaRouter, SwapType } from '@kittycorn-labs/smart-order-router'
import { CurrencyAmount, Percent, TradeType } from '@kittycorn-labs/sdk-core'
import { Protocol } from '@kittycorn-labs/router-sdk'
import { KITTYCORN_BASE_SEPOLIA as config } from '@kittycorn-labs/v4-sdk'

const router = new AlphaRouter({ chainId: 84532, provider })
const result = await router.route(
  CurrencyAmount.fromRawAmount(config.tokens[0].underlying, '1000000'),
  config.tokens[1].underlying,
  TradeType.EXACT_INPUT,
  {
    type: SwapType.KITTYCORN,
    recipient,
    slippageTolerance: new Percent(1, 100),
    // Omit both for direct KittycornRouter execution (ordinary ERC20 allowance).
    universalRouter: deployedKittycornUniversalRouter,
    deadline: Math.floor(Date.now() / 1000) + 300,
  },
  { blockNumber: await provider.getBlockNumber(), protocols: [Protocol.V4] }
)
// Review result.quote and result.route, then send result.methodParameters.
```

The new Universal Router requires token approval to Permit2 plus Permit2 spender approval to the new router. Direct KittycornRouter uses ordinary ERC20 approval and has no deadline argument. Native ETH is supported with explicit `universalRouter` and `deadline`: use `Ether.onChain(84532)` as the currency. The Universal Router wraps ETH into WETH before pool settlement and unwraps WETH into ETH on output; native input needs no token approval. Direct KittycornRouter execution remains ERC20-only, and direct tToken endpoints are unsupported. Standard SDK builders reject Tokenize conversion edges rather than encoding them as real pools.

`SwapType.KITTYCORN` defaults to V4 discovery and rejects explicitly requested V2/V3/mixed protocols before RPC work, because those routes cannot be encoded by the Kittycorn action router. `distributionPercent` must be an integer from 1 to 100; the full-size 100% quote is always included even when the increment does not divide 100.

## Tokenize bootstrap volume

Base Sepolia retains the intended fee-generation policy: seek at least `tokenizeRoutePercent: 5` percent through a **real pool containing a registered Tokenize**, even if the total quote is slightly worse. The default `maxTokenizeQuoteLossBps: 50` limits raw quote degradation to 0.5% versus the unconstrained best route. This price preference is separate from execution slippage.

Both fields are routing config options. Set `tokenizeRoutePercent: 0` to disable the preference. If Tokenize already provides the best route, it can receive more than 5%, including 100%. If no feasible route meets the loss budget, fall back to best price. Missing/zero-liquidity quotes do not cause a crash. Exact-input percentages apply to input volume; exact-output percentages apply to requested output volume. A single-route request cannot force a 95/5 split, so use `maxSplits >= 2` when splitting is desired.

The optimizer preserves the original quote set and searches a constrained alternative. Conversion edges may be shared across split legs; actual AMM pools cannot be reused. ERC4626 rates are loaded at the quote block, with virtual assets/shares included; moving latest rates are not cached under an unversioned key. Execution supports splits mixing ordinary underlying pools and Tokenize pools.

## Local fork execution test

Build the sibling Universal Router with `make build`. Start a dedicated Anvil node on Base Sepolia; the following uses a shell RPC variable, not a private key:

```sh
anvil --fork-url "$JSON_RPC_PROVIDER_BASE_SEPOLIA" --chain-id 84532 --port 18546
```

In another terminal, set the wallet holding the test underlyings:

```sh
export CHECK_ACCOUNT="$ACCOUNT"
npm run check:fork
```

To check native input/output against an existing router on the local fork (8 cases covering USDC/USDT, both directions and both trade types):

```sh
CHECK_NATIVE=true CHECK_REQUIRE_TOKENIZE=true CHECK_MAX_QUOTE_LOSS_BPS=500 CHECK_UNIVERSAL_ROUTER="$UNIVERSAL_ROUTER" npm run check:fork
```

The check accepts only a localhost Anvil URL (`ANVIL_RPC_URL` can change the port), impersonates the configured funded test wallet locally, deploys the new router, and executes all six token directions with exact input/output through both direct and Universal Router paths. It checks real balances, input/output limits, cleared approvals, and EIP-170 size, then restores its snapshots. This is not a public-chain broadcast.

To exercise a forced Tokenize split even when the testnet's ordinary pool price is far from parity, use this **test-only** loss-budget override:

```sh
CHECK_INPUT=USDT CHECK_MAX_QUOTE_LOSS_BPS=10000 CHECK_REQUIRE_TOKENIZE=true npm run check:fork
```

Offline unit tests cover the price-loss cap and fallback behavior separately. The old mainnet Hardhat route suite and Oclif CLI were removed; the remaining remote provider tests under `test/integ/providers` require their corresponding RPCs and are not part of `npm test`. Kittycorn execution is covered by the local fork check above.

## Publish and deploy

Publish the six SDK packages first (`bun run g:release` in `sdks`), then run `npm run sdk:update` in SOR. SOR 5.0.1 mistakenly pinned SDK 2.0.0; use 5.0.2 for the native fix. After the build/tests above:

```sh
npm run npm:publish
```

For a manual release from the three sibling checkouts, run each line separately (Node.js 22+, Bun 1.3.10 and Foundry 1.4.4 are required):

```sh
cd /Users/0xmaxma/Desktop/crown-labs/sdks
bun install --frozen-lockfile --ignore-scripts
bun run g:abis
bun run g:build
bun run g:test
bun run g:pack
npm login
bun run g:release
cd /Users/0xmaxma/Desktop/crown-labs/smart-order-router
npm ci --ignore-scripts
npm run sdk:update
npm run build
npm run typecheck:cli
npm test -- --maxWorkers=2
npm run pack:release
npm run npm:publish
cd /Users/0xmaxma/Desktop/crown-labs/universal-router
npm ci --ignore-scripts
git submodule update --init --recursive
make build
make test
```

Set `RPC_BASE_SEPOLIA_FORK_URL` to your RPC in that shell. If the `deployer` keystore does not exist, create it once with `cast wallet import deployer --interactive`; enter the key at the hidden prompt, never in a command or this repository. Then:

```sh
make deploy chain=base-sepolia sender="$CHECK_ACCOUNT"
make deploy chain=base-sepolia broadcast=true wallet=deployer
make deploy-check chain=base-sepolia router=<new-universal-router-address>
```

Replace the final placeholder with the printed deployed address. SDK versions are currently 2.0.1 and the corrected SOR release is 5.0.2; npm versions are immutable, so use a new version for a subsequent release. The publishing commands above publish real packages, while only the deployment command with `broadcast=true` sends a public transaction.

Alternatively run **Release Kittycorn router** manually in GitHub Actions with `NPM_TOKEN` in the `npm-release` environment. Neither normal pushes nor `pack:release` publish anything.

The SOR is an npm library: no smart contract is deployed from this repository. Deploy the new KittycornUniversalRouter using `make deploy chain=base-sepolia broadcast=true wallet=deployer` in `universal-router`, verify it with that repository's `make deploy-check`, and configure its address in the application. Existing Kittycorn Bank, Tokenize contracts, and LPs are reused.

## Dependency security

Ethers v5 currently pins a vulnerable WebSocket dependency. Applications consuming these packages must put the following override in their **root** package.json (dependency-package overrides are ignored by npm):

```json
{ "overrides": { "@ethersproject/providers": { "ws": "8.23.0" } } }
```

Run `npm install` and `npm audit` after adding it. This repository already applies the override. A clean consumer install was checked with the same setting. It must remain until upstream Ethers v5 updates its pin or the integration migrates to a compatible replacement.

A Low advisory remains in Ethers v5's transitive `elliptic` dependency ([GHSA-848j-6mx2-7j84](https://github.com/advisories/GHSA-848j-6mx2-7j84)); upstream reports no patched version. Our production code builds quotes/calldata and uses external RPC signers; it does not generate ECDSA signatures from user private keys. This is a scope assessment, not a fix or a zero-vulnerability claim. Do not use Ethers v5 local-wallet signing as a workaround for deployment keystores.

## Maintenance scope

Runtime dependencies no longer install Solidity compiler/Hardhat trees for ABI imports. Eight source ABI snapshots in `abi/` have pinned provenance and checksums in `scripts/abi-sources.json`. Run `npm run check:abis` locally and `npm run check:abis -- --verify-upstream` when updating them. OP Stack fee estimation calls the canonical GasPriceOracle directly with the same unsigned transaction envelope, avoiding the unused Optimism bridge SDK.

`npm run check:liquidity` sweeps exact-input sizes for each token direction on the dedicated local Anvil fork. It compares default routing, Tokenize-only and ordinary-only pools, executes each quote with 1% slippage, then restores the same state. Local faucet/wrapped-ETH funding removes wallet balance as the limiting factor. `.reports/liquidity.json` records the block, amounts, venue share, price degradation, and execution results. Grid upper bounds are not claims of an absolute swap maximum. See [measured Base Sepolia limits](REVIEW.md#liquidity-execution--base-sepolia-block-56910426) and [machine-readable evidence](audit/liquidity-base-sepolia.json). Add `CHECK_REFINE=true` to execute additional amounts around the 1% and 5% price-degradation boundaries; these percentages compare against the smallest quote in the same mode, not oracle parity or the transaction slippage limit. `CHECK_INPUT=USDC CHECK_OUTPUT=USDT` limits a run to one direction. Quotes use the canonical fork block; synthetic local funding never changes pool reserves. Run on a fresh dedicated node, with no other process modifying its state.

Jest also retains the Low development-only `deepmerge` advisory ([GHSA-gcqx-w48m-w2h4](https://github.com/advisories/GHSA-gcqx-w48m-w2h4)), with no patched release. It merges trusted local test configuration, not swap input. CI fails for Moderate or higher advisories; Low exceptions remain visible in full audit output.
