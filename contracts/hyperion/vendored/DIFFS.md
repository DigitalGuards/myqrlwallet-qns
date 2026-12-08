# Vendored contract differences

Upstream pin: `ensdomains/ens-contracts` commit `3d477d43959db296e227907a768dc0252fc4edc4`, dated 2025-12-08 (the upstream version bump titled "v1.6.2"; upstream publishes no `v1.6.2` git tag, so the commit hash is the pin).

This file records every intentional divergence from the pinned upstream sources. Anything not listed here is a bug in either the port or this log.

## Hyperion conversion (all files)

- Sources converted from Solidity to `.hyp`; imports rewritten to relative Hyperion paths. Hyperion is the canonical source language; there is no generated Solidity mirror.
- `pragma solidity >=0.8.4` replaced by `pragma hyperion >=0.0`, which drops the language-version floor. `ERC165.hyp` relies on the implicit `IERC165` interface override rule; revisit the floor once Hyperion adopts release versioning.
- SPDX headers added to upstream files that shipped without one (`ENSRegistry`, `ReverseRegistrar`, `Root`, `Controllable`, `IReverseRegistrar`).

## Ownership compatibility

The in-tree `openzeppelin/access/Ownable.hyp` follows the OpenZeppelin v5 shape: constructor takes an initial owner, unauthorized access reverts with the `OwnableUnauthorizedAccount` / `OwnableInvalidOwner` custom errors (upstream ENS vendored OZ v4 `require` strings), and `Context`/`_msgSender()` is dropped in favor of raw `msg.sender`.

- `root/Controllable.hyp` calls `Ownable(msg.sender)`.
- `root/Root.hyp` inherits `Controllable` once and removes redundant direct `Ownable` inheritance.
- `reverseRegistrar/ReverseRegistrar.hyp` inherits `Controllable` once. Its `Ownable(addr).owner()` interface check remains.
- `root/Root.hyp` and `reverseRegistrar/ReverseRegistrar.hyp` override `renounceOwnership` as a `pure` function that reverts with `RenounceOwnershipDisabled()` for every caller. Upstream inherits the OpenZeppelin function, which leaves the contract without an owner. The selector is unchanged; ownership moves only through `transferOwnership`. The in-tree `Ownable` keeps the upstream behavior.

## Hyperion 0.4.0 selectors (December 2026)

Since Hyperion 0.4.0 a function or error selector is the first four bytes of the Keccak-512 hash of its signature, an event's topic 0 is the whole 64-byte Keccak-512 hash, and `type(I).interfaceId` follows the new selectors. The `keccak256` builtin stays Keccak-256, so namehash, label hashes and reverse labels are unchanged.

- `root/Root.hyp` sets `INTERFACE_META_ID` to `type(IERC165).interfaceId` (0x423fc3bb). Upstream writes `bytes4(keccak256("supportsInterface(bytes4)"))`, which is 0x01ffc9a7 and under 0.4.0 names no function of the contract. `Root.supportsInterface` answers true for 0x423fc3bb and false for 0x01ffc9a7.

## QRL 2.0 mapping getter safety

The upstream public mappings `Controllable.controllers`, `Root.locked`, and `ResolverBase.recordVersions` use private backing mappings plus explicit typed getters. Their external names, parameter types, return types, selectors, and storage slots remain unchanged.

This source-level divergence preserves complete native 64-byte `address` and left-aligned `bytes32` mapping keys. Legacy Hyperion generated mapping getters clean these keys through a 256-bit path on the 512-bit QRVM. `ReverseRegistrar` calls `controllers(msg.sender)`, and `QRLPublicResolver` calls `recordVersions(node)` to use the explicit accessors internally. The `QNSExplicitMappingAccessors.hyp` regression exercises paired alias-shaped keys in `Controllable._controllers` through `controllers(address)`, `Root._locked` through `locked(bytes32)`, and `ResolverBase._recordVersions` through `recordVersions(bytes32)`, under default and optimized legacy and via-IR codegen. It checks independent controller enablement, label locks and per-node version increments. The registry records, registry operator approvals and resolver record-value mappings receive separate lifecycle suite coverage.

## Registry

`registry/QNSRegistry.hyp` omits the deprecated `public` constructor visibility. All authorization, event ordering, approval, and record semantics match upstream byte for byte.

## QRL 2.0 reverse labels

`reverseRegistrar/ReverseRegistrar.hyp` serializes all 64 bytes of a native QRL 2.0 address as 128 lowercase hexadecimal ASCII characters before applying Keccak-256. The upstream ENS implementation serializes 20-byte addresses as 40 characters.

- The upstream inline-assembly `sha3HexAddress` body and its `lookup` constant are removed; the function delegates to the QNS-authored library `contracts/hyperion/reverse/QRLAddressReverse.hyp` (fixed-byte indexing; Hyperion's QRVM word is 64 bytes, so the upstream `byte()` lookup-table alignment is not valid for this target).
- This is a consensus-visible QNS change and must stay synchronized with `sdk/src/resolver.ts`. The shared known-answer vector in `sdk/src/fixtures/qns-vectors.json` pins the encoding on both sides.

## Resolver (custom `resolvers/QRLPublicResolver.hyp`, upstream-derived semantics)

- Upstream `PublicResolver`'s `trustedETHController` constructor parameter, immutable field and privileged authorization path are removed. The QNS resolver has no trusted registration-controller bypass.
- The trusted reverse registrar is retained as the immutable `trustedReverseRegistrar`, with its authorization narrowed to `setName` only. `setAddr`, `setText`, `setContenthash` and `clearRecords` require node-owner authority; the registrar's trust grants access only to the name setter.
- Authorization is narrowed to strict name-owner-only writes (`resolvers/QRLResolverAuthorization.hyp`): upstream `PublicResolver`'s operator approvals (`setApprovalForAll`) and per-name delegates (`approve`) are removed, and `ENSRegistry.isApprovedForAll` is not consulted. Note the asymmetry: `ReverseRegistrar` still honors registry operator approvals for reverse claims. Whether resolver writes should honor registry operator approvals is an open design decision.
- `addr(bytes32)` returns the native 64-byte address in one 64-byte ABI word. The upstream multichain profile (`IAddressResolver`, `addr(node,coinType)`, the `AddressChanged` event, `versionable_addresses`) is omitted; `setAddr` emits `AddrChanged` only. Event-sourced indexers built on the upstream schema must key on `AddrChanged`.
- `supportsInterface` advertises the upstream ENS interfaces with the ids Hyperion 0.4.0 computes from Keccak-512 selectors: `IAddrResolver` is 0x7714d97b (ENS: 0x3b3b57de) and ERC-165 itself is 0x423fc3bb (ENS: 0x01ffc9a7). A client ported from Ethereum must query these ids. The `addr` payload is 64 bytes wide: on QRVM every ABI word is 64 bytes, so native clients are unaffected, and tooling ported from 32-byte chains must not decode these replies with the Ethereum ABI. Minting QRL-specific interface IDs is an open design decision.
- `Multicallable`, `ReverseClaimer`, `ABIResolver`, `DNSResolver`, `InterfaceResolver`, and `PubkeyResolver` are out of scope.

## Registrar (custom `registry/FIFSQRLRegistrar.hyp`)

Derived from upstream `FIFSRegistrar` with additions: a `Registered` event, an `available(bytes32)` view, and a custom `NotAvailable` error in place of the upstream bare `require`.

A claim of an unowned name calls `setSubnodeRecord(baseNode, label, owner, address(0), 0)`, so it clears the registry resolver and TTL that an earlier owner left. Upstream `FIFSRegistrar` calls `setSubnodeOwner` on every registration; the QNS registrar keeps that call for a transfer by the current owner.

## OpenZeppelin subset

The files under `openzeppelin/` are small in-tree implementations of the OZ v5 Ownable and ERC-165 behavior required by QNS. They avoid compiler remapping and submodule dependencies. They are MIT-licensed.

## Identifier rename (2026-08-25)

Review feedback: the ported registry still identified itself as ENS. The upstream identifiers were renamed so the code reads as QNS while the MIT notices, the upstream pin and this log keep the provenance:

- `registry/ENS.hyp` `interface ENS` is now `registry/IQNSRegistry.hyp` `interface IQNSRegistry`.
- `registry/ENSRegistry.hyp` `contract ENSRegistry` is now `registry/QNSRegistry.hyp` `contract QNSRegistry`.
- The registry references in `root/Root.hyp`, `reverseRegistrar/ReverseRegistrar.hyp`, `registry/FIFSQRLRegistrar.hyp` and `resolvers/QRLPublicResolver.hyp` are typed `IQNSRegistry` and named `qns` (constructor parameters `_qns` / `qnsAddr`). Each contract also retains an explicit `ens()` compatibility getter for ENS-derived integrations.
- Docstrings say "QNS registry"; ENSIP references stay because they name the standards being followed.

Existing operational selectors, events and storage layout are unchanged. The port adds the `qns()` getter and retains `ens()` as an alias. Contract names, metadata and artifact file names use QNS identifiers. New deployment records use the `QNSRegistry` key.
