# QNS: QRL Name Service

QNS gives QRL 2.0 addresses readable `.qrl` names. It is a port of ENS v1, the Ethereum Name Service, to QRL 2.0: the same registry, root, reverse registrar, first-come registrar and public resolver model. A name resolves to a native QRL 2.0 address, and an address can publish a primary name that clients confirm against the forward record. This repository holds the contracts, a TypeScript SDK, the registration app behind https://dotqrl.com and the scripts that build, test and deploy them.

## How QNS differs from ENS

- **64-byte addresses and ABI words.** A QRL 2.0 address is 64 bytes, written as `Q` followed by 128 hex characters. Every ABI word is 64 bytes, and a `bytes32` value sits left-aligned in its word followed by 32 zero bytes. `addr(bytes32)` returns the native address in one word. Ethereum ABI libraries with 32-byte words cannot encode calls to these contracts, so the SDK carries its own 64-byte codec. See [`docs/ADDRESS-COMPATIBILITY.md`](docs/ADDRESS-COMPATIBILITY.md).
- **Reverse labels.** The label under `addr.reverse` is the Keccak-256 hash of the 128 lowercase hex characters of the address. ENS hashes 40 characters, so the reverse namespace starts fresh on QRL 2.0.
- **Hyperion.** The contracts are written in Hyperion, the QRL 2.0 contract language derived from Solidity. The repository contains no Solidity, and the contract lint gate refuses Solidity and Foundry files.
- **Keccak-256 names, Keccak-512 interfaces.** Namehash and label hashes use Keccak-256, as in ENS. Hyperion 0.4.0 derives function selectors, error selectors and ERC-165 interface ids from the first four bytes of a Keccak-512 hash, and an event's topic 0 is the whole 64-byte Keccak-512 hash of its signature. The selectors and interface ids therefore differ from the ENS ones: `addr(bytes32)` is `0x7714d97b`, and `supportsInterface` answers for `0x423fc3bb`.
- **Post-quantum signatures.** `QRLSignatureVerifier` computes 64-byte SHAKE256 digests and verifies ML-DSA-87 signatures with the context `QNS-SIGN-v1`, through the precompiles at slot 6 (SHAKE256) and slot 3 (ML-DSA-87). ML-DSA has no key recovery, so callers supply the public key. QNS has no ECDSA or `ecrecover` path. The verifier stands alone today: no name or record write depends on it. Its precompile interface is a draft QIP under review at [theQRL/qips#46](https://github.com/theQRL/qips/pull/46). See [`docs/CRYPTO-INTEGRATION.md`](docs/CRYPTO-INTEGRATION.md).

## Status

### Running today

- The contracts are deployed on the QRL v2.0 RC1 Testnet, chain ID `32382`: the registry, the root, the registrar, the reverse registrar, the public resolver, the signature verifier and the controller of the one-approval claim. Their addresses, the genesis hash and the deployment block are in the live site's runtime configuration, https://dotqrl.com/qns-config.json.
- Since 12 Dec 2026 QNS runs on the QRL Foundation's QRL v2.0 RC1 Testnet, chain ID `32382`. Its record starts from [`config/rc1.example.json`](config/rc1.example.json), which pins that network's block 0. Public node access: `https://qrlwallet.com/api/qrl-rpc/rc1`. The registry on RC1 starts empty: a name claimed on an earlier test network has to be claimed again.
- Before that (8 to 12 Dec 2026) QNS ran on the test network with 512-bit block and transaction hashes, chain ID `3151910` ([`config/testnet-512.example.json`](config/testnet-512.example.json), `https://qrlwallet.com/api/qrl-rpc/testnet512`). The scripts refuse chain `3151909` from that version on.
- The registration app runs at https://dotqrl.com. A visitor can search for a name, claim it, set its records and a primary name, list the names an address owns, and look up names and addresses.
- The app sends claims through a browser extension wallet (MyQRLWallet Extension or the QRL Web3 Wallet) or through a web or phone wallet paired with `@qrlwallet/connect`.
- Registration is free on the test network. Each transaction costs a network fee in Quanta.

### Deployed code and current source

The contracts on the test network were built before pull requests 17 and 24. Their source changes reach the chain only with a new deployment:

- Pull request 24: a claim of a released name through `FIFSQRLRegistrar` resets the name's resolver and TTL. The deployed registrar keeps the earlier owner's resolver pointer and TTL.
- Pull request 24: `renounceOwnership` reverts on `Root` and `ReverseRegistrar` for every caller. The deployed contracts still accept it from their owner. Never call it there: renunciation is irreversible.
- Pull request 17: the two `mldsa87verify` calls in `QRLSignatureVerifier` pass prepared local values. Its behavior is unchanged.

The test network keeps the alpha administration described in [`docs/DEPLOYMENT-GOVERNANCE.md`](docs/DEPLOYMENT-GOVERNANCE.md): one externally owned account owns `Root` and `ReverseRegistrar` and is an enabled Root controller. The handoff to a governance contract has not been run.

### Not done yet

- **Mainnet.** QNS is not deployed on a QRL 2.0 mainnet. The roadmap ties a mainnet deployment to a final chain ID and a decision on `.qrl` governance ([`docs/ROADMAP.md`](docs/ROADMAP.md), [`docs/OPEN-QUESTIONS.md`](docs/OPEN-QUESTIONS.md)).
- **A mainnet registrar.** `FIFSQRLRegistrar` is a free first-come, first-served registrar for the test network. It has no price, term, renewal or commit and reveal step, so a competing claim can win before a pending claim confirms. The roadmap plans a commit and reveal registrar with renewal economics. Its rules, including any reserved names, are not defined in this repository.
- **Signed records.** A canonical signed-record encoding, ML-DSA-87 public-key records and signed reverse updates are open roadmap items.
- **Precompile decisions.** The verifier's failure return form, the ML-DSA-87 gas charge and the provenance of the ML-DSA-87 library in go-qrl are open QIP items. See [`docs/security-review-2026-08-23-qrl2/FINDINGS.md`](docs/security-review-2026-08-23-qrl2/FINDINGS.md).
- **Governance handoff.** The handoff and power-check scripts exist. The production governance owner is an open decision.
- **Outside audit.** No outside security audit has been done. The review material in this repository comes from internal reviews (see [Security](#security)).

## Repository layout

```text
contracts/hyperion/   Contract sources, Hyperion only
  vendored/           Ports of ENS v1 contracts and a minimal OpenZeppelin subset (MIT)
  registry/           FIFSQRLRegistrar, QRLRegistrarController
  resolvers/          QRLPublicResolver and its authorization library
  reverse/            QRLAddressReverse, the 64-byte reverse-label encoder
  crypto/             QRLSignatureVerifier
sdk/                  @qns/sdk: namehash, 64-byte ABI, resolution, registration, owned names, SHAKE256 and ML-DSA-87 helpers
app/                  Registration app (React, TypeScript, Vite) for dotqrl.com and the MyQRLWallet Names page
scripts/              Compile, contract lint, semantic runner, fuzzer, formal gate, deploy, handoff, power check, local network
test/                 hyperion/ semantic suites and test host, formal/ proof harnesses, scripts/ unit tests,
                      behavior/ live suite, lint-ratchet/ lint tooling tests
docs/                 Address and crypto design, QIP draft, security review, formal verification, governance, roadmap
config/               Compiler pin, contract lint allowlist, network examples, local network arguments
docker/               Qrysm and genesis-generator images for the local network
```

The files under `vendored/` follow `ensdomains/ens-contracts` at commit `3d477d43959db296e227907a768dc0252fc4edc4` (the upstream "v1.6.2" version bump). `FIFSQRLRegistrar` and `QRLPublicResolver` sit outside `vendored/` and derive from ENS `FIFSRegistrar` and `PublicResolver`. [`contracts/hyperion/vendored/DIFFS.md`](contracts/hyperion/vendored/DIFFS.md) records every intentional difference from upstream for all of them; it counts an unlisted difference as a defect.

## Contracts

Sources are under `contracts/hyperion/`. The deploy script deploys the first six.

| Contract | Source | Role | Origin |
| --- | --- | --- | --- |
| `QNSRegistry` | `vendored/registry/` | Owner, resolver and TTL of every node; operator approvals | ENS `ENSRegistry`, renamed; same authorization, events and records |
| `Root` | `vendored/root/` | Owns the root node. Controllers assign unlocked top-level labels; the owner manages controllers, locks labels and sets the root resolver | ENS `Root`; `renounceOwnership` disabled in the current source |
| `ReverseRegistrar` | `vendored/reverseRegistrar/` | Owns `addr.reverse`; lets an address claim and name its reverse node | ENS `ReverseRegistrar`; 128-character reverse labels; `renounceOwnership` disabled in the current source |
| `FIFSQRLRegistrar` | `registry/` | Owns `qrl`; free first-come claims of `.qrl` names | Derived from ENS `FIFSRegistrar`; adds a `Registered` event, `available(bytes32)` and the resolver and TTL reset on a fresh claim |
| `QRLRegistrarController` | `registry/` | Claims a `.qrl` name for the caller in one transaction: register, resolver, address, spelling and optionally the primary name. Not deployed yet; [`docs/REGISTRAR-CONTROLLER.md`](docs/REGISTRAR-CONTROLLER.md) | QNS |
| `QRLPublicResolver` | `resolvers/` | Address, name, text and contenthash records; record versions | Derived from ENS `PublicResolver`; writes need the node owner, and the trusted reverse registrar may also call `setName`; no operator approvals, delegates or multichain addresses |
| `QRLSignatureVerifier` | `crypto/` | SHAKE256 digest and ML-DSA-87 verification with `QNS-SIGN-v1` | QNS |
| `QRLAddressReverse` | `reverse/` | Library: a 64-byte address as 128 lowercase hex characters, used by `ReverseRegistrar` | QNS |
| `QRLResolverAuthorization` | `resolvers/` | Library: the resolver's write predicates, which the formal gate proves | QNS |

`Controllable`, `ResolverBase`, the resolver profile interfaces, `Ownable` and `ERC165` come from `vendored/`. The mappings `controllers`, `locked` and `recordVersions` use explicit typed getters so full 64-byte keys survive both code generators.

## Build and test

### Requirements

- Node.js 20.19 or newer. The app needs Node.js 22.22 or newer.
- For the compiler-based gates: the pinned Hyperion 0.4.0 compiler, a `hyptest` built from the same commit, and a qrvmone build, as sibling checkouts `../hyperion` and `../qrvmone`. Other locations work through `HYPERION_COMPILER` (or `HYPC_BIN`), `HYPERION_SOURCE_DIR`, `HYPERION_HYPTEST` and `QRVMONE_LIBRARY`.
- For the formal gate: a second build of the same Hyperion commit with Z3 support (`USE_Z3=ON`), and ripgrep (`rg`).

```bash
npm ci
npm --prefix sdk ci
npm test
```

`npm test` runs `compile`, `lint:contracts`, `test:semantic`, `test:scripts`, `sdk:typecheck` and `sdk:test` in that order.

### Pinned compiler

[`config/hyperion-toolchain.json`](config/hyperion-toolchain.json) pins the Hyperion 0.4.0 release: the commit `52ac040998f45a9ddaf857d4898159b56de0bc93`, the exact version string `0.4.0+commit.52ac0409.Linux.g++` and the SHA-256 of `hypc-static-linux` from https://github.com/theQRL/hyperion/releases/tag/v0.4.0. `npm run compile`, the contract lint gate and the fuzzer read `hypc --version`, hash the binary and stop on any difference. The semantic runner and the deploy script verify the artifact manifest that records this identity. The hash pins one binary: a compiler built elsewhere from the same commit passes only when it is byte-identical. A static build of the same commit made from source on 8 December 2026 has other bytes and gives the same ABI and bytecode for every deployable contract. The release prints no pre-release warning.

`npm run compile` builds the six deployable contracts with optimized via-IR (200 runs) into `build/hyperion/`. Its `manifest.json` records the codegen mode, the `qrl2-pq-v1` precompile target, the compiler identity, a hash of the whole source tree and the source, ABI and bytecode hashes of each contract.

### Gates

| Command | What it checks | In CI |
| --- | --- | --- |
| `npm run lint:contracts` | Source rules, plus every contract compiled in four codegen modes with no compiler warning outside the reviewed allowlist | Source rules only |
| `npm run test:semantic` | Hyperion semantic suites in four codegen modes | No |
| `npm run fuzz`, `npm run fuzz:long` | Stateful differential fuzzing against a reference model | No |
| `npm run verify:formal` | Model-checker proofs of selected security properties | No |
| `npm run test:scripts` | Unit tests of the deploy, handoff, power-check, lint, fuzz-model and artifact scripts, with mocked providers | Yes |
| `npm run sdk:typecheck`, `npm run sdk:test` | SDK formatting, type-aware lint, types and unit tests | Yes |
| App checks (see [Registration app](#registration-app)) | Formatting, type-aware lint, types, tests and both site builds | Yes |
| `npm run test:behavior` | Lifecycle and authorization cases against deployed contracts; skips unless `QNS_BEHAVIOR=1` | Skip path only |

The four codegen modes are legacy and via-IR, each with and without the optimizer.

### Contract lint

`npm run lint:contracts` applies these source rules and then compiles in all four modes:

- no Solidity sources and no Foundry or Slither configuration in the repository;
- exactly one `pragma hyperion >=0.0;` per file;
- no `tx.origin`, no inline assembly, and a checked result for every low-level call;
- explicit visibility on state variables and functions;
- an event for every public or external state change, emitted directly or through a helper in the same contract.

Six more rules guard against entries of the upstream [Hyperion known-bugs list](https://github.com/theQRL/hyperion/blob/main/docs/bugs.json):

| Rule | Source requirement | Guarded bug |
| --- | --- | --- |
| `verifier-arguments` | Every `mldsa87verify` and `xmssverify` argument is a declared, in-scope value or memory local | `VerifierStorageArgumentCopiedAfterLaterArguments` |
| `delete-memory-bytes` | Memory byte elements are cleared with `b[i] = 0`; indexed `delete` only on targets proven safe | `MemoryByteArrayElementDeleteClearsWholeWord` |
| `storage-internal-function` | No internal function types in state variables, storage collections or struct fields | `UnsetPackedInternalFunctionPointerJumpsToZero` |
| `depositroot-storage` | `depositroot` receives literals or plain locals; storage bytes are copied into memory first | `DepositRootStorageArgumentReadAfterLaterArguments` |
| `stale-returndatasize` | In assembly, no saved `returndatasize()` is used after a later call | `ReturndatacopyWithStaleSizeRemoved` |
| `unchecked-constant` | Constants with non-literal initializers are read in checked code and enter `unchecked` blocks through locals | `ConstantEvaluatedInFirstUseArithmeticMode` |

These rules read source tokens, scopes and data locations and treat unclear shapes conservatively. `test/scripts/lintContracts.test.js` covers rejected and accepted forms for each.

Exceptions live in [`config/contract-lint-allowlist.json`](config/contract-lint-allowlist.json). Each entry carries a reason and a SHA-256 fingerprint of the exact code or diagnostic it covers, so a new or changed finding fails, and so does an unused entry. The six known-bug rules and the `tx-origin`, `hyperion-only` and `pragma` rules cannot be allowlisted. The file holds 4 source exceptions (implicit visibility on two `QNSRegistry` mappings; two `Root` setters whose event the registry emits) and 16 compiler warnings (shadowing warnings in `QNSRegistry` and `ReverseRegistrar`). All of them are in upstream ENS code. `npm run lint:contracts:source` runs the source rules without a compiler.

### Semantic suites

`npm run test:semantic` runs the hyptest suites in `test/hyperion/semantic/` on qrvmone, under all four codegen modes. They cover every external function of the six contracts with their revert data, events and authorization matrices, 64-byte address edge cases, re-registration, the shared vectors in `sdk/src/fixtures/qns-vectors.json`, real ML-DSA-87 signatures, and a regression for full-width `address` and `bytes32` mapping keys. The runner builds a patched test host under `build/evidence/`: it verifies slot 3 frames with `@theqrl/mldsa87` and drops the logs of reverted call frames, as a chain does. The suites pass with `hyptest` from Hyperion 0.4.0 (commit 52ac0409) on theQRL/qrvmone commit `fb5e58703b0d4108485386cf74640681c6ae7e6c` (0.13.0).

### Stateful fuzzer

`npm run fuzz` first runs a self-test: the fuzzer must detect each of nine faults planted in its reference model. It then runs 300 seeded sequences of 25 steps in each codegen mode. `npm run fuzz:long` runs 20,000 sequences of 30 steps on the deployed build (optimized via-IR). Every step compares status, return data and logs with a JavaScript reference model, and 425 views are compared after every step. A mismatch prints the seed, a replay command and a minimized sequence. `--sequences`, `--length`, `--seed` and `--jobs` (or `QNS_FUZZ_SEQUENCES`, `QNS_FUZZ_LENGTH`, `QNS_FUZZ_SEED`, `QNS_FUZZ_JOBS`) adjust a run. The recorded long-run result is in [`docs/FORMAL-SECURITY-VERIFICATION.md`](docs/FORMAL-SECURITY-VERIFICATION.md).

### Formal checks

```bash
HYPERION_FORMAL_COMPILER=../hyperion/build-formal/hypc/hypc npm run verify:formal
```

Set `HYPERION_Z3_LIBRARY_DIR` when the Z3 library is outside the loader path. The script requires the compiler's version string to name the pinned commit and refuses a build from a modified source tree. It checks that every named property exists, then requires exact results: 37 CHC targets and 24 BMC targets proved safe, and 9 reachability witnesses reached, so no BMC property holds vacuously. Any unsafe, unproved, missing or extra target fails the gate.

The properties cover the 64-byte digest boundary and the exact verifier dispatch, the `QNS-SIGN-v1` context bytes, the resolver's owner-only and `setName` predicates, 64-byte reverse-label arithmetic, registry authority and frame conditions, `Controllable` and `Ownable` effects, and the resolver record version. The model treats SHAKE256 and ML-DSA-87 as deterministic uninterpreted functions, so cryptographic correctness rests on test vectors and the libraries. The pinned model checker cannot prove guards written with custom errors; the semantic suites and the fuzzer cover those. The property list, assumptions and dated results are in [`docs/FORMAL-SECURITY-VERIFICATION.md`](docs/FORMAL-SECURITY-VERIFICATION.md).

### Continuous integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every pull request to `main`, weekly and on demand:

- scripts job: `npm run test:scripts`, `npm run lint:contracts:source`, the behavior suite's skip path, and `npm audit` (production dependencies at moderate, all dependencies at high);
- SDK job: lint through the ratchet, type check with formatting and lint, build, tests and `npm audit` of production dependencies;
- app job: formatting, lint through the ratchet, type check, tests, the `names` and `dotqrl` builds, and `npm audit`.

[`.github/workflows/lint-tooling-ci.yml`](.github/workflows/lint-tooling-ci.yml) runs the lint ratchet's integration suite when the lint tooling or a package's lint inputs change, and weekly.

Hosted runners have no `hypc` build, so CI runs none of the compiler-based gates: compilation, the compiler half of the contract lint, the semantic suites, the fuzzer, the formal gate and the live behavior suite run locally.

## Security

### Review material

- [`docs/security-review-2026-08-23-qrl2/`](docs/security-review-2026-08-23-qrl2/): the internal review of the QRL 2.0 port, with recon and threat model, findings `QRL2-001` to `QRL2-011`, open questions and evidence.
- [`docs/FORMAL-SECURITY-VERIFICATION.md`](docs/FORMAL-SECURITY-VERIFICATION.md): the attacker model, the trusted computing base, every proved property, evidence classes and model limits.
- [`config/contract-lint-allowlist.json`](config/contract-lint-allowlist.json): every reviewed contract lint exception with its reason.
- [`docs/LINT-CENSUS.md`](docs/LINT-CENSUS.md): the TypeScript lint setup and its census for the SDK and app (23 October 2026).
- [`contracts/hyperion/vendored/DIFFS.md`](contracts/hyperion/vendored/DIFFS.md): every change against the ENS and OpenZeppelin sources.
- [`docs/DEPLOYMENT-GOVERNANCE.md`](docs/DEPLOYMENT-GOVERNANCE.md): every administrative power and how it moves.

### Fixes from internal reviews

- Pull request 2: resolver record writes need the node owner; the trusted reverse registrar keeps `setName` only.
- Pull request 4: the five resolved findings of the August 2026 review: reverse labels over the full 64-byte address, local test-account precedence over a private seed, loopback-only local network ports, deployment records out of version control, and image provenance checks.
- Pull request 16: the ordered handoff and the read-only power check. Its review made execution require the hash of a reviewed dry run.
- Pull request 17: source rules for the Hyperion known bugs, which cannot be allowlisted.
- Pull request 24: a fresh claim resets the resolver and TTL, `renounceOwnership` is disabled on `Root` and `ReverseRegistrar`, and the owned-names list checks a bounded set of names.
- Pull request 33: the SDK rechecks a receipt once before it reports a replaced transaction and compares transaction hashes without regard to case; the owned-names log cache is scoped to the genesis hash and never returns logs above the current head; resolver replies with truncated, misaligned or non-zero-padded bytes, or invalid UTF-8, are rejected, and a reverse name answer of that kind reads as no primary name; a late receipt with the matching hash counts as confirmed; extension wallet listeners are released reliably.
- Pull request 34: local Docker builds use an empty build context and a `.dockerignore`; the compile and lint scripts run `hypc` with an allowlisted environment, which keeps secrets such as `TESTNET_SEED` out of those child processes; configuration files with private values are ignored by git, and the deploy script keeps the configuration file's mode; the power check also verifies the `qns()` pointer of `Root`, `FIFSQRLRegistrar`, `ReverseRegistrar` and `QRLPublicResolver`, the registrar's base node and the verifier's code, and treats all-zero code as absent; the contract lint inspects modifiers and file-level functions, treats a low-level call result overwritten before its check as unchecked, and refuses allowlisting of `tx-origin`, `hyperion-only` and `pragma`; the formal gate pins the compiler commit; the deploy script hashes labels from their UTF-8 bytes, saves each address as soon as its contract is deployed, and probes the ML-DSA-87 precompile with a mutated signature and a wrong context before the first transaction; CI builds both sites and audits dependencies.

### Reporting a vulnerability

Report a vulnerability privately to security@digitalguards.nl. Include reproduction steps, the impact you see and the affected commit. Please do not disclose it publicly before a fix is coordinated.

## Registration app

The app in [`app/`](app/README.md) searches for `.qrl` names, claims a free name and sets it up in confirmed steps (registration, resolver, address record, published name record, and an optional primary name), then verifies forward resolution. It resumes interrupted claims, lists the names an address owns, and resolves names and addresses. Address lookup shows a primary name only when that name resolves back to the same 64-byte address.

One code base builds two sites, selected with `VITE_SITE`:

- `VITE_SITE=dotqrl`: the dedicated site at https://dotqrl.com. Its transaction links open ShorScan.
- `VITE_SITE=names` (the default): the MyQRLWallet Names page.

`QNS_CONFIG` selects the network record at build time, relative to the repository root. The default, `config/rc1.example.json`, shows the deployment as pending. The build writes only browser-safe fields into `app/dist/qns-config.json`.

```bash
npm --prefix sdk ci
npm --prefix sdk run build
npm --prefix app ci
QNS_CONFIG=config/local-qip55.json npm --prefix app run dev
VITE_SITE=dotqrl npm --prefix app run build
```

Wallets: the EIP-6963 picker accepts MyQRLWallet Extension and the QRL Web3 Wallet. Web and phone wallets pair through `@qrlwallet/connect` with the shared `@qrlwallet/connect-ui` modal, and on a phone the wallet option opens the wallet app. A paired session is restored after a page reload or a browser restart, with `@qrlwallet/connect` 5.5.0, which the app uses. Checks, recovery rules and the owned-names logic are in [`app/README.md`](app/README.md).

## Local QRL 2.0 network

The scripts start a local QRL 2.0 network with Kurtosis, chain ID `3151908`, with both precompiles active from genesis.

Prerequisites: Docker, Kurtosis, git, `sha256sum`, ripgrep (`rg`) and `socat`; a sibling `../go-qrl` checkout that contains the SHAKE256 and ML-DSA-87 precompiles (or `GO_QRL_DIR`); and a sibling `../qrl-package` checkout, the Kurtosis package with 64-byte genesis accounts (or `QRL_PACKAGE_DIR`).

```bash
npm run build:local-network
npm run kurtosis:start
kurtosis enclave inspect qrl2-qns-pq
```

- `build:local-network` builds the go-qrl image from the sibling checkout, the Qrysm beacon and validator images from `cyyber/qrysm@b53fd7c4`, and the genesis generator from `theQRL/qrl-genesis-generator@6a11fbce` with a tracked patch that sets `qrl2PQPrecompilesTime: 0`. Image labels record the source revision and the content or patch hash.
- `kurtosis:start` uses [`config/kurtosis-qns.yaml`](config/kurtosis-qns.yaml). It checks the image labels against the current sources (`QNS_FORCE_REBUILD=1` forces new images) and fails when any service port maps to a host address outside loopback. It then starts a `socat` proxy at `http://127.0.0.1:32002`, under the user's systemd instance when available and as a checked process otherwise.
- `npm run kurtosis:stop` stops the proxy and the enclave together.

### Deploy and exercise

```bash
cp config/local-qip55.example.json config/local-qip55.json
npm run compile
QNS_CONFIG=config/local-qip55.json QNS_PUBLIC_DEV_ACCOUNT=0 npm run deploy:testnet
npm run sdk:build
QNS_CONFIG=config/local-qip55.json QNS_PUBLIC_DEV_ACCOUNT=0 npm run register -- alice
QNS_CONFIG=config/local-qip55.json npm run verify:pq
QNS_BEHAVIOR=1 QNS_PUBLIC_DEV_ACCOUNT=0 npm run test:behavior
```

The network record must declare `"qrl2PrecompileSet": "qrl2-pq-v1"`. Before its first transaction, the deploy script verifies the compiler, source, ABI and bytecode hashes and the chain ID, and probes the SHAKE256 and ML-DSA-87 precompiles on the live chain. It saves each contract address to the record as soon as that contract is deployed.

`QNS_PUBLIC_DEV_ACCOUNT` selects one of the published development accounts of the Kurtosis package. It works only with a loopback RPC URL and chain ID `3151908` (set `QNS_PUBLIC_DEV_CHAIN_ID` in the same command for another local chain ID), and it takes precedence over `TESTNET_SEED`. Other networks need the deployer's own key: a 34-word ML-DSA-87 mnemonic or a 102-character extended-seed hex value, in a file that only its owner can read (`--seed-file <path>` or `QNS_DEPLOYER_SEED_FILE`) or in `TESTNET_SEED`. On the pinned test network the scripts refuse every published development account, whatever the source. Keep seeds out of tracked files and shell history.

### Administration and handoff

After deployment, `Root` owns the root node, `FIFSQRLRegistrar` owns `qrl` and `ReverseRegistrar` owns `addr.reverse`. The deploying account owns `Root` and `ReverseRegistrar`, is a Root controller and directly owns `reverse`. Both top-level labels start unlocked, and the resolver's trusted reverse registrar is `ReverseRegistrar`.

`npm run handoff` moves these powers to a reviewed final owner in a fixed order. It defaults to a dry run that prints every call and a plan hash, and `npm run handoff -- --execute <hash>` runs only a plan with that hash. The handoff never renounces ownership. Locking a label is permanent, and locking `qrl` while `FIFSQRLRegistrar` owns it binds `.qrl` to that registrar for good. `npm run check:powers` reads every owner, controller, lock and trust relation at one block and exits 1 on any unexpected power; `--report-only` reports the current state. [`docs/DEPLOYMENT-GOVERNANCE.md`](docs/DEPLOYMENT-GOVERNANCE.md) holds the configuration, the ordered checklist and the recovery limits.

### History

On 2026-08-26 the full local flow ran on a network with chain ID `3151908`: six contracts deployed, a fresh `.qrl` name resolved forward and in reverse through the SDK, all nine direct and wrapped precompile checks passed, and the live behavior suite passed its eight cases. That run used the Hyperion compiler of that date. On 2026-08-23 the published Qrysm `latest` images predated the 64-byte changes, which is why the scripts build pinned images from source. The records of those runs are in [`docs/FORMAL-SECURITY-VERIFICATION.md`](docs/FORMAL-SECURITY-VERIFICATION.md) and [`docs/security-review-2026-08-23-qrl2/`](docs/security-review-2026-08-23-qrl2/).

## Documentation

- [`docs/ADDRESS-COMPATIBILITY.md`](docs/ADDRESS-COMPATIBILITY.md): 64-byte addresses, ABI layout and reverse labels.
- [`docs/CRYPTO-INTEGRATION.md`](docs/CRYPTO-INTEGRATION.md): SHAKE256 and ML-DSA-87 interfaces and the QNS signing profile.
- [`docs/draft-qrl2-pq-precompiles.md`](docs/draft-qrl2-pq-precompiles.md): the QIP draft for the two precompiles.
- [`docs/FORMAL-SECURITY-VERIFICATION.md`](docs/FORMAL-SECURITY-VERIFICATION.md): the formal gate and the evidence behind it.
- [`docs/security-review-2026-08-23-qrl2/`](docs/security-review-2026-08-23-qrl2/): the internal review of the QRL 2.0 port.
- [`docs/DEPLOYMENT-GOVERNANCE.md`](docs/DEPLOYMENT-GOVERNANCE.md): administrative powers, the handoff and the power check.
- [`docs/LINT-CENSUS.md`](docs/LINT-CENSUS.md): the TypeScript lint setup and census.
- [`docs/ROADMAP.md`](docs/ROADMAP.md), [`docs/OPEN-QUESTIONS.md`](docs/OPEN-QUESTIONS.md), [`docs/PORT-PLAN.md`](docs/PORT-PLAN.md): direction, open decisions and the migration plan. Each opens with a status note of 30 November 2026; the text below it predates the test-network deployment and the QIP submission.
- [`contracts/hyperion/README.md`](contracts/hyperion/README.md), [`contracts/hyperion/vendored/README.md`](contracts/hyperion/vendored/README.md), [`contracts/hyperion/vendored/DIFFS.md`](contracts/hyperion/vendored/DIFFS.md): the contract tree, the ENS pin and every upstream difference.
- [`sdk/README.md`](sdk/README.md) and [`app/README.md`](app/README.md): the SDK and the registration app.

## License

GPL-3.0, see [`LICENSE`](LICENSE). The QNS contracts carry `GPL-3.0-or-later` headers. The files under `contracts/hyperion/vendored/` keep the MIT license of their ENS and OpenZeppelin sources, see [`contracts/hyperion/vendored/LICENSE`](contracts/hyperion/vendored/LICENSE).
