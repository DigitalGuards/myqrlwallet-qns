# QNS registration app

React, TypeScript, Vite and Tailwind frontend for the existing Hyperion QNS contracts. It uses the QRL Blue palette and wallet patterns from the QuantaPool and QuantaSwap frontends. Connect is pinned to `5.5.0` and the shared pairing modal to `0.6.1`.

## Run locally

Use Node 22.22 or newer. From the repository root:

```sh
nice -n 10 npm --prefix sdk ci
nice -n 10 npm --prefix sdk run build
nice -n 10 npm --prefix app ci
QNS_CONFIG=config/local-qip55.json nice -n 10 npm --prefix app run dev
```

`QNS_CONFIG` is relative to the repository root. An absolute path also works. The default is `config/testnet-512.example.json`, which shows deployment pending and disables on-chain actions. A local deployment supplies `config/local-qip55.json`. The deployment on the test network with 512-bit hashes supplies `config/testnet-512.json`.

Vite serves `qns-config.json` in development and writes it into `dist/` during a build. The browser loads this file at startup. The file uses the existing network-config format: `network`, `chainId`, optional `genesisHash`, `rpcUrl`, `tld`, `qrl2PrecompileSet`, optional `deploymentBlock` and the six contract addresses. A supplied `deploymentBlock` must be a positive safe integer identifying the QNSRegistry deployment receipt block. The undeployed examples use `1` as a placeholder; deployment replaces it with the receipt block. The build copies only those fields. Deployer information, historical addresses and arbitrary metadata are excluded. Serve this runtime file with `Cache-Control: no-store`. Restart the development server or rebuild after changing the selected config. The deployment record and generated build output are ignored by Git.

## Registration behavior

- Searches accept a single label or a full `.qrl` name. The SDK folds ASCII uppercase and applies its existing conservative name profile. It rejects whitespace, Unicode, empty labels, subdomain registration and reserved double-hyphen patterns.
- `FIFSQRLRegistrar.register(bytes32,address)` claims a free label. There is no registration payment, rental term, renewal or commit/reveal in this alpha contract. Every transaction still costs network gas. Availability is checked again before submission; a competing registration can still win before confirmation.
- The app confirms registration, `QNSRegistry.setResolver`, `QRLPublicResolver.setAddr`, and `QRLPublicResolver.setName(bytes32,string)` in order. Saving the forward name record publishes its spelling for discovery from other browsers. It verifies forward resolution before showing completion. A checked primary-name option adds `ReverseRegistrar.setName` and a forward-confirmed reverse lookup.
- The claim card numbers every step and explains its purpose. The current step shows the QNS contract role, short address and function before wallet approval. No Quanta is sent; each approval costs a network fee. Registration is free. Statuses distinguish waiting, wallet approval, a sent transaction awaiting the next block (about a minute on the test network), done, skipped and failed. An interrupted approval without a transaction hash stays waiting until recovery checks it. Transaction links open ShorScan (`https://shorscan.com/tx/`, configured via `explorerTxBase` in `src/site.ts`).
- The resolver has separate `setAddr` and `setName` functions and no multicall entry point. A fresh claim uses four approvals, or five when setting a primary name. Already-correct steps are skipped. During a claim, the approval counter, tracker rows and execution share its frozen SDK plan. Refreshes keep open and future approvals visible; submitted approvals reduce the count through transaction updates. After the claim stops, the counter uses the latest search plan. Verified completion removes the setup button, including after a fresh search or settled recovery.
- Existing owners can complete an interrupted setup. Already-correct steps are skipped. The pending step is saved per account and network before wallet approval. After the wallet returns a transaction hash, the app saves the hash and the SDK reads the submitted transaction's nonce from the chain through `qrl_getTransactionByHash`; the app saves the nonce once available. An interrupted approval remains unresolved until a matching receipt or consumed nonce establishes settlement, including when the saved claim only has a hash or request ID. Both confirmation and name-state checks preserve an unresolved request even if its records already look complete. The user can explicitly discard recovery data after checking wallet activity and cancelling any outstanding approval. A saved, consumed nonce identifies a mined replacement or cancellation. Recovery checks current ownership, resolver, address, spelling and verified reverse records at one block, then resumes from the first incomplete step. The pending panel always offers transaction lookup, direct name-state checks and discard. Transaction recovery validates the sender, contract, exact calldata, value, nonce and chain. Late relay responses require a matching saved request ID. Connect exposes late IDs without an outgoing-ID hook, so its unbound responses use the explicit lookup or name-state recovery path.
- Network and wallet chain IDs, optional genesis hashes, deployed code and registrar/resolver wiring are checked. The SDK rechecks the account and network before each write. Account changes or disconnects stop subsequent steps. An already submitted transaction can still confirm.

The EIP-6963 picker accepts MyQRLWallet Extension and the upstream QRL Web3 Wallet. Web and mobile wallets use the shared `@qrlwallet/connect-ui` modal, including its QR, copy, web-wallet and app-link actions. Stored relay sessions reconnect, also after a page reload or a browser restart: since `@qrlwallet/connect` 5.3.0 the stored session carries the dApp key and presents it when it rejoins. A session stored by an earlier version is dropped once, and the visitor pairs again without reloading the page. Requests to a paired wallet carry the account exactly as the wallet reported it (QIP-55 mixed case), because the relay SDK compares `from` with it exactly; the lower-case form is used for comparisons, storage keys and chain reads. Fresh pairing is an explicit action; a backgrounded wallet retains its session. Wallet and app disconnect paths retire the active connection.

The displayed name state has one owner, `useNameState.refreshName`. It reads availability, ownership and the connected owner's setup records at the same chain block after searches, confirmed or skipped steps, failures, recovery checks, and account or network changes. A refresh clears the previous result while reading. Request generations and wallet/config/provider identity prevent older responses from changing the current result. Recovery reads refresh the display even when receipt validation fails or confirmation remains pending.

## Owned names and lookups

The SDK scans native 64-byte `NewOwner` event topics under `.qrl` and the registry's `Transfer` events from `deploymentBlock` in pages of at most 2,000 blocks. It orders the ownership changes by block and log index and reads the current owner at a fixed block only for the saved and primary-name hints and for names whose last ownership change names the account, so the number of reads follows the account's own history. Names whose last ownership change names another account are skipped. A listing checks at most 500 names, in this order: hints whose last ownership change names the account; the 25 most recently saved hints that have no ownership change or were released (they cover a claim whose log is not served yet; saving a name again moves it to the newest position); the newest matches; then the remaining such hints, which can go unchecked when the account's own names reach the bound. Searched names that were never registered therefore cannot use up the bound, and they are left out of the unchecked count. Published spellings only label results. When names are left unchecked, My names says how many in one line: "12 more names from this address's history were not checked. Search for a name to check it." It reduces the page size when the endpoint reports a smaller range limit, retrying the same starting block. Range refusals without a numeric limit halve the page size down to one block. If `deploymentBlock` is absent, the scan starts at block 1 and My names displays a notice that the list may be incomplete. Log scans never start at genesis. This includes names transferred into the account and excludes names transferred away. RPC failures are shown explicitly.

The registrar and registry publish label hashes. They do not publish their spellings. The app publishes each claimed spelling through the existing resolver name record. It reads `NameChanged` logs and uses verified primary names plus spellings saved by searches in this browser as additional hints. Every spelling is hashed again before use. An owned record with an unknown spelling remains visible with its name hash. Searching the spelling associates it with that record. Records claimed outside this app may have no published spelling; their hashes remain visible until a verified spelling is available.

My names checks forward records and the verified primary name at the ownership snapshot. Each row states what is ready or missing. A failed ownership or record read gives that candidate its own error and Retry name records action, while other verified names retain their actions. Primary-name forward verification runs within the same per-name reads. Shared network, reverse-record and log failures remain retryable list errors. Finish name setup and Make primary name open the selected name in the claim card, refresh its state, and request only the missing approvals. Completed primary names have no setup action. This applies equally to names claimed through other apps and names transferred into the account. A resolver's stored spelling is accepted only after its hash matches the owned node.

Forward lookup supports normalized names, including subdomains. Address lookup displays a primary name only when it resolves back to the full 64-byte address.

## Site builds

One code base builds two sites. Build-time settings select the site identity. `app/src/site.ts` holds all of it as plain data, `vite.config.ts` resolves it once and injects it as one constant, so a build contains only its own site. `src/site-bundle.test.ts` builds each site and fails when one carries the other's hosts, titles or links.

- `VITE_SITE=names|dotqrl` (default `names`): `names` is the MyQRLWallet Names page as before. `dotqrl` is the dedicated site for `dotqrl.com`: its own header, home, About section, footer, icons, share card and network label, and nothing loaded from another host. Its icons and manifest live in `app/public-dotqrl/`. The layouts of both sites are in both bundles until the old page is retired; removing the `names` layout from the `dotqrl` build is a follow-up for then.
- Optional text and link of the `dotqrl` site. Every value is plain text, rendered as text and never as HTML, and an empty value counts as absent. A value that is too long, spans several lines or is malformed stops the build.
  - `VITE_PARTNER_LINE`: replaces the partner line in the footer and About (up to 240 characters). The default names DigitalGuards and MyQRLWallet.
  - `VITE_MAINNET_LINE`: replaces "Mainnet rules will be published before launch." in the About section (up to 240 characters).
  - `VITE_HERO_LINE`: a quiet line under the hero sentence (up to 240 characters). Absent by default.
  - `VITE_PARTNER_LINK`: one extra link in the About section and the footer, written `Label|https://host/`. The label is plain text of up to 40 characters, and the URL must be https without credentials. Absent by default. The footer of the `dotqrl` site always links https://www.theqrl.org/ (label `theqrl.org`). When the extra link points to theqrl.org itself (with or without `www.`, any path or port), the fixed link is left out, so the footer has one link per site; a subdomain such as `docs.theqrl.org` is a site of its own.

The `dotqrl` site has one look: `styles/dotqrl.css` holds the structure and `styles/look.css` the colour and type tokens. It follows the system light or dark setting through CSS only. Headers for `dotqrl.com` are in `app/deploy/dotqrl.com.headers.md`.

## Checks

```sh
nice -n 10 npm --prefix app run format:check
nice -n 10 npm --prefix app run lint
nice -n 10 npm --prefix app run typecheck
nice -n 10 npm --prefix app test
nice -n 10 npm --prefix app run build
```

The SDK and app use strict type-checked lint with no type assertions except `as const`, no non-null assertions and no explicit `any`. Tests cover normalization, availability, native ABI writes, confirmed ordering, rejection, reverts, pending recovery, account/network changes, ownership transfers, wallet lifecycle and the rendered registration flow with an in-memory provider. Unit tests and browser mocks do not establish device pairing or live-network qualification. Run the wallet acceptance checks and a funded-account claim on the configured network before release.

## Lead deployment

Install root dependencies with `npm ci`. Make the compiler matching `config/hyperion-toolchain.json` available through the documented default path or the `HYPERION_COMPILER` environment variable. Keep the funded deployer's key in a file that only its owner can read (`chmod 600`) and name it with `--seed-file <path>` or `QNS_DEPLOYER_SEED_FILE`; `TESTNET_SEED` in the environment also works. The loader accepts a 102-character extended-seed hex value or a 34-word ML-DSA-87 mnemonic. Keep `QNS_PUBLIC_DEV_ACCOUNT` unset: on the pinned test network the scripts refuse every published development account.

From the repository root, run:

```sh
cp -n config/testnet-512.example.json config/testnet-512.json
nice -n 10 npm run compile && QNS_CONFIG=config/testnet-512.json nice -n 10 npm run deploy:testnet -- --seed-file <path>
```

The script requires an explicit `QNS_CONFIG` selecting an existing file. Review the copied target configuration before running it. The script validates the same schema used by the app before initialization, verifies the reviewed compiler/artifacts, chain ID, genesis and precompile capabilities, checks funding, deploys the six contracts, wires `.qrl` and `addr.reverse`, and saves the addresses plus the QNSRegistry deployment receipt block for event scanning. It verifies network identity before each write. It refuses a configuration that already lists a deployed contract, and it refuses the tracked `*.example.json` files. The deployer retains the alpha administration roles described in the root README. The script writes each address into the configuration as soon as its contract is deployed and adds `deployedAt` only after the last step, so a failed deployment leaves a partly written record of the contracts already on chain. Keep that file as the record of what was deployed, review the completed steps and retain the script's output. Start the next attempt from `config/testnet-512.example.json` copied under a new name in `config/`, which git ignores.

Then build the app with `QNS_CONFIG=config/testnet-512.json nice -n 10 npm --prefix app run build`. The browser reads the chain through the record's `rpcUrl`, so it must be a public HTTPS node address. Publishing `dist/` and conducting a live wallet check are separate release steps. This implementation does not deploy a network or generate a deployer key.
