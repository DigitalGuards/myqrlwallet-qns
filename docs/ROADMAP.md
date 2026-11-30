# QNS roadmap

Status, 30 November 2026: the QNS contracts are deployed on a QRL 2.0 test network with chain ID `3151909`, and the registration app is live at https://dotqrl.com. The QIP draft is open as [theQRL/qips pull request 46](https://github.com/theQRL/qips/pull/46). There is no mainnet deployment. Items below are unchanged unless they carry a note of that date.

Updated 2026-08-26.

## QRL 2.0 foundation

- [x] Inspect current go-qrl, Qrysm, Hyperion, genesis generator, and Kurtosis package.
- [x] Define native 64-byte forward and reverse address behavior.
- [x] Convert QNS contract sources to Hyperion only.
- [x] Add SHAKE256 and ML-DSA verifier compiler/runtime groundwork.
- [x] Update SDK ABI encoding and address decoding for 64-byte words.
- [x] Complete full repository validation for the aligned go-qrl, Hyperion, and QNS review trees.
- [x] Run the end-to-end deployment on a local Kurtosis network.
- [x] Verify forward and reverse resolution through the TypeScript SDK.
- [x] Verify direct and wrapped SHAKE256 and ML-DSA-87 calls on the activated slot 3 and slot 6 composition, including invalid and mutated inputs, context boundaries, cross-context rejection, and the exact 64-byte digest boundary.
- [x] Run the live Hyperion registry lifecycle and authorization suite with two funded development accounts.

## Signed records

- [x] Add standalone `QRLSignatureVerifier`.
- [x] Add SDK SHAKE256 and raw precompile payload helpers.
- [ ] Freeze canonical signed-record message encoding.
- [ ] Add ML-DSA public-key resolver records.
- [ ] Add signed reverse updates with nonce and expiry replay protection.
- [ ] Design optional CCIP-style off-chain record storage.

## Naming features

- [x] Registry, root, FIFS registrar, forward resolution, and reverse resolution.
- [x] Text and contenthash storage in the resolver.
- [ ] Add multichain address records if QRL ecosystem clients need them.
- [ ] Add a commit and reveal registrar with renewal economics.
- [ ] Revisit name tokenization after QRC-721 stabilizes.

## Governance and deployment

- [ ] Community review of the precompile QIP draft. (30 November 2026: under review as theQRL/qips pull request 46.)
- [ ] Core-team review of slots and gas. Genesis activation is implemented for the next testnet.
- [ ] QIP submission after reviewer approval. (30 November 2026: the draft is submitted as theQRL/qips pull request 46 and still open.)
- [ ] Fresh deployment on the public 64-byte testnet. (30 November 2026: deployed on a QRL 2.0 test network with chain ID `3151909`.)
- [ ] Wallet and explorer integration.
- [ ] Mainnet deployment after chain ID and `.qrl` governance are final.

The legacy Testnet V2 addresses are historical, are kept out of version control, and will not be reused on the 64-byte chain.
