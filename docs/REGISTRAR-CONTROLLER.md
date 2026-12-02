# QRLRegistrarController

`contracts/hyperion/registry/QRLRegistrarController.hyp` claims a `.qrl` name for the caller in one transaction. The step flow of the names site needs up to five wallet approvals: register, set the resolver, set the address, set the spelling of the name, set the primary name. The controller does the same work behind one call:

```
claim(string label, bool primary) returns (bytes32 node)
primaryEnabled() returns (bool)
```

Nothing in this change is deployed. Nothing in `sdk/` or `app/` uses the controller yet.

## What one claim does

1. Checks the label (below).
2. When `primary` is true, requires the grant described under "Trust" and reverts before any write otherwise.
3. Requires `QNSRegistry.owner(node) == address(0)` and reverts with `NameNotAvailable(node, currentOwner)` otherwise. This covers a name owned by the caller (the step flow finishes those), a name owned by someone else, and a name owned by the controller itself.
4. `FIFSQRLRegistrar.register(labelHash, controller)`. The registrar source in this repository resets the registry resolver and TTL of an unowned name. The registrar deployed on the test network before that change keeps both.
5. `QNSRegistry.setResolver(node, publicResolver)`, and `setTTL(node, 0)` when the TTL is not zero. The controller does not depend on the registrar's reset; the `QNSClaimController` suite runs the claim against a registrar that keeps both.
6. `QRLPublicResolver.clearRecords(node)`. A name returns to unowned when its owner sets the owner to zero, and the records it had on the public resolver stay readable at the current record version. The clear moves the version, so nothing an earlier owner wrote is readable. The step flow on `main` has no clear step: it writes the address and spelling over the earlier owner's records and leaves other records (text, content hash) readable. The `QNSReRegistration` suite shows the leftovers the controller removes. The controller clears on every claim, which costs one small write on a name that never had records.
7. `setAddr(node, msg.sender)` and `setName(node, "<label>.qrl")`. The text is built on chain from the label, so the stored spelling always hashes to the node.
8. `FIFSQRLRegistrar.register(labelHash, msg.sender)`. The controller owns the name at this point, so the registrar takes its transfer path. The event trail ends with `NewOwner` and `Registered` naming the user, as in the step flow.
9. With `primary`: `ReverseRegistrar.setNameForAddr(msg.sender, msg.sender, publicResolver, "<label>.qrl")`.
10. Emits `Claimed(node, owner, label, primary)`.

The controller holds the name only between steps 4 and 8 of one transaction. No call in between reaches `msg.sender` or any address the caller supplied, so no other code runs while the controller is the owner.

## Invariant after a successful claim

- the name's registry owner is the caller, and the controller is not the owner;
- the name's registry resolver is the public resolver and its TTL is zero;
- the public resolver's address record for the name is the caller;
- the public resolver's name record for the name is `<label>.qrl`;
- no record an earlier owner wrote on the name's own node in the public resolver is readable, because the record version moved;
- with `primary`, the caller's reverse record names `<label>.qrl`.

The invariant does not cover subnames. A subname an earlier owner created keeps its owner, resolver and records after the parent is claimed, and a resolver other than the public one keeps its own data. The new owner takes subnames back through the registry (`setSubnodeRecord`), as the `QNSReRegistration` suite shows. The suite `QNSClaimController` pins both limits.

## Label rule

The controller accepts exactly the labels for which the SDK's `normalize` (conservative ASCII profile) returns the label unchanged, with one more limit:

- bytes in `a-z`, `0-9` and `-`; this excludes the dot, so one claim is one label;
- not empty;
- no `--` at positions 3 and 4 (`xn--abc`);
- at most 63 bytes. The SDK has no cap, so a longer label that the page accepts needs the step-by-step flow. The cap of 63 bytes and the refusal of uppercase are rules of this contract.

Uppercase is refused. The SDK folds it, so the page sends the folded label. The label vectors in `test/vectors/claim-labels.json` are claimed in the `QNSClaimController` suite with the exact error each must give, and `test/scripts/claimLabels.test.js` checks the same vectors against the SDK's `normalize` and checks the rule against every string of up to four characters over an alphabet of letters, digits, hyphen, underscore, dot, space and one non-ASCII character.

Unicode normalization is not attempted on chain. The registrar takes any label hash, so the page keeps doing normalization before it hashes.

## Trust

The controller has no owner, no admin function, no storage beyond six immutables (the five getters and the `addr.reverse` node), no payable function and no upgrade hook. Its constructor refuses (`WiringMismatch`) each of these conditions, and the `QNSClaimController` suite breaks each one on its own:

1. the registrar, the reverse registrar or the resolver has no code (three conditions; a zero address included);
2. the registry the registrar reports has no code (the zero address or any other address without code);
3. the reverse registrar or the resolver reports another registry (two conditions);
4. the resolver does not trust the given reverse registrar;
5. the default resolver of the reverse registrar is not the given resolver;
6. the base node is not `qrl` (the `.qrl` suffix is written into records);
7. the registry owner of `qrl` is not the registrar;
8. the registry owner of `addr.reverse` is not the reverse registrar.

The last two would otherwise deploy a controller whose every claim reverts, and the default-resolver check makes the reverse registrar's default resolver and the controller's resolver the same contract at deployment, as the SDK and the power check require. A later change of the default resolver does not change what the controller writes: it always passes its own resolver. `npm run plan:controller` reads the owners and the default resolver before `--deploy` and before `--send-grant`, and reads all five getters of the deployed controller afterwards.

Step 9 needs the controller to be a controller on the ReverseRegistrar (`setController(controller, true)`, owner only). The grant is a separate decision of the owner:

- A ReverseRegistrar controller can write the reverse record of any address. This is the power the grant hands over. The controller code passes `msg.sender` as the address, as the owner, and nothing else; the ABI of `claim` has no other address. A calling contract gets a reverse record for its own address.
- If the controller code had a defect, the defect could use that power. The code is short, has no external input besides the label and the flag, and calls only the four immutable QNS contracts.
- `primaryEnabled()` is true while the grant holds and the registry lists the ReverseRegistrar as the direct owner of `addr.reverse`. Without the second part, a primary write after `addr.reverse` moved would revert deep in the registry with an error that names nothing; the check turns that into `PrimaryNotEnabled` before any write. The rule is narrow: when `addr.reverse` is held by an account that approved the reverse registrar as its operator, the write would work but `primaryEnabled()` is false, and the caller sets the primary name with its own transaction. Without the grant, or after `addr.reverse` moved to another reverse registrar, `claim(label, true)` reverts with `PrimaryNotEnabled` before any write, and `claim(label, false)` works. The page reads `primaryEnabled()` and falls back to `claim(label, false)` plus the user's own primary-name transaction.
- The power check reports an enabled ReverseRegistrar controller that is not in `powerCheck.reverseControllers` as `UNEXPECTED_HOLDER`. Add the entry after the grant is on chain; before that, the check reports `MISSING_CONTROLLER`.

## Gas

One claim with a primary name for a fresh caller, measured in the suite from the harness (the figure includes the hop through a calling contract). In the deployed codegen mode (via-IR, optimized) a 7-byte label costs 329,861 gas and a 63-byte label 435,047. The other modes: legacy 420,750 and 527,891, legacy optimized 363,186 and 471,491, via-IR 608,001 and 771,772. The suite bounds the short label below 700,000 and the longest label below 850,000 in every mode.

## What it does not do

- No protection against name sniping. A pending claim is visible before it confirms, and anyone can register the label first. A commit and reveal step would live in this contract later.
- No fees and no expiry.
- A name registered to the controller directly (anyone can do that through the registrar) or transferred to it stays owned by the controller and cannot be claimed through it. The registry has no way to move it. The same call registers the label to any other address for free, so this adds a way to spoil a label that the free registrar already allows.
- A label longer than 63 bytes is refused.
- A name the caller already owns reverts. Finishing a partly set up name stays with the step flow.

## Deployment

`npm run plan:controller` reads a deployment record (`QNS_CONFIG`) and by default prints the plan without any network access or key: the constructor arguments, the one admin call (`ReverseRegistrar.setController(<controller>, true)`), the record entry (`contracts.QRLRegistrarController`) and the `powerCheck.reverseControllers` entry. `-- --deploy` deploys the controller with the record's deployer account and prints the same plan with the real address. `-- --deploy --send-grant` also sends the admin call when the signing account owns the ReverseRegistrar, and only prints it otherwise. The RPC address of the record, its host, port and path are removed from everything the script prints, error causes included. The address of a deployed controller is printed before any later read. The SDK's contract list (`CONTRACT_NAMES`) does not include the controller yet, so `parseNetworkConfig` drops the record entry until the SDK change lands.
