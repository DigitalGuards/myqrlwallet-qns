// Plan and, on request, perform the deployment of QRLRegistrarController for an
// existing QNS deployment record.
//
// Three levels, each needing an explicit flag:
//   default       dry run: prints the plan, touches no network, loads no key
//   --deploy      deploys the controller and prints the grant call, the record
//                 entry and the power-check entry with the real address
//   --send-grant  with --deploy: sends ReverseRegistrar.setController only when
//                 the signing account owns the ReverseRegistrar
// The RPC address of the record is never printed.
const PLACEHOLDER = "<controller address, known after --deploy>";
const REQUIRED = ["QNSRegistry", "FIFSQRLRegistrar", "ReverseRegistrar", "QRLPublicResolver"];

function parseArguments(argv, env = process.env) {
    const flags = new Set(argv);
    const known = ["--dry-run", "--deploy", "--send-grant"];
    if (flags.size !== argv.length || argv.some((arg) => !known.includes(arg))) {
        throw new Error("Usage: plan-controller-deploy.js [--dry-run | --deploy [--send-grant]]");
    }
    if (flags.has("--dry-run") && argv.length > 1) {
        throw new Error("--dry-run cannot be combined with --deploy or --send-grant");
    }
    if (flags.has("--send-grant") && !flags.has("--deploy")) {
        throw new Error("--send-grant needs --deploy");
    }
    const mode = { deploy: flags.has("--deploy"), sendGrant: flags.has("--send-grant"), notes: [] };
    if (env.npm_config_dry_run === "true" && (mode.deploy || mode.sendGrant)) {
        mode.deploy = false;
        mode.sendGrant = false;
        mode.notes.push("npm consumed --dry-run; deployment is refused. Running as a dry run.");
    }
    return mode;
}

function setControllerCall(sdk, reverseRegistrar, controller) {
    const { abi } = sdk;
    return {
        to: reverseRegistrar,
        method: "setController(address,bool)",
        args: [controller, true],
        data: abi.selector("setController(address,bool)") + abi.addressWord(controller) + abi.uintWord(1n),
    };
}

function planController(config, sdk, controller = null) {
    if (config.tld !== "qrl") throw new Error("The controller needs the qrl TLD");
    const contracts = {};
    for (const name of REQUIRED) {
        const value = config.contracts?.[name];
        if (value === null || value === undefined) throw new Error(`The deployment record has no ${name}`);
        const address = sdk.canonicalAddress(value);
        if (address === sdk.abi.ZERO_ADDRESS) throw new Error(`Invalid ${name} address`);
        contracts[name] = address;
    }
    const existing = config.contracts?.QRLRegistrarController;
    if (existing !== undefined && existing !== null) {
        throw new Error("The deployment record already lists a QRLRegistrarController");
    }
    const known = controller === null ? null : sdk.canonicalAddress(controller);
    const reverseControllers = (config.powerCheck?.reverseControllers ?? []).map((address) => sdk.canonicalAddress(address));
    return {
        network: config.network,
        chainId: config.chainId,
        contracts,
        constructorArguments: {
            registrar: contracts.FIFSQRLRegistrar,
            reverseRegistrar: contracts.ReverseRegistrar,
            resolver: contracts.QRLPublicResolver,
        },
        controller: known,
        grant: known === null ? null : setControllerCall(sdk, contracts.ReverseRegistrar, known),
        existingReverseControllers: reverseControllers,
        reverseControllers: known === null ? reverseControllers : [...new Set([...reverseControllers, known])],
    };
}

function renderPlan(plan, log = console.log) {
    const shown = plan.controller ?? PLACEHOLDER;
    log(`QRLRegistrarController deployment plan (${plan.network}, chain ${plan.chainId})`);
    log("Constructor arguments:");
    for (const [name, value] of Object.entries(plan.constructorArguments)) log(`  ${name.padEnd(17)} ${value}`);
    log("Admin call that grants the primary-name path, sent by the owner of the ReverseRegistrar:");
    log(`  to      ${plan.contracts.ReverseRegistrar}`);
    log(`  method  ReverseRegistrar.setController(${shown}, true)`);
    log(`  data    ${plan.grant ? plan.grant.data : "known after --deploy"}`);
    log("Deployment record entry:");
    log(`  "contracts": { "QRLRegistrarController": "${shown}" }`);
    log("Power-check entry, added after the grant is on chain (earlier it reports MISSING_CONTROLLER):");
    log(`  "powerCheck": { "reverseControllers": ${JSON.stringify([...new Set([...plan.existingReverseControllers, shown])])} }`);
    log("Until the grant is sent, claim(label, true) reverts with PrimaryNotEnabled and claim(label, false) works.");
}

// The controller needs the registrar to own qrl and the reverse registrar to own
// addr.reverse. Otherwise it deploys and every claim reverts.
async function assertWiring(chain, sdk, contracts) {
    const { abi } = sdk;
    const owner = async (name) => abi.decodeAddress(
        await chain.call(contracts.QNSRegistry, "owner(bytes32)", [sdk.nodeToHex(sdk.namehash(name))]));
    if ((await owner("qrl")) !== contracts.FIFSQRLRegistrar) {
        throw new Error("The registry does not list the FIFSQRLRegistrar of the record as owner of qrl; a controller would deploy but every claim would revert");
    }
    if ((await owner("addr.reverse")) !== contracts.ReverseRegistrar) {
        throw new Error("The registry does not list the ReverseRegistrar of the record as owner of addr.reverse; a controller would deploy but every primary-name claim would revert");
    }
    if (abi.decodeAddress(await chain.call(contracts.ReverseRegistrar, "defaultResolver()")) !== contracts.QRLPublicResolver) {
        throw new Error("The default resolver of the ReverseRegistrar is not the QRLPublicResolver of the record; the controller constructor would refuse this wiring");
    }
}

// Removes the record's RPC address from text that a failed connection can
// carry: the whole address, its host and port, credentials, the whole path and
// query, and any single path or query part that looks like a token (16
// characters or more). Every Q address and 0x string is set aside first and put
// back unchanged, so a short part of the address cannot cut a printed address
// or calldata. Names and words are matched whole: a host called abc leaves abcdef alone.
const TOKEN_LENGTH = 16;
const PROTECTED = /Q[0-9a-fA-F]{128}|0x[0-9a-fA-F]+/g;
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function makeRedactor(rpcUrl) {
    const whole = new Set();
    const words = new Set();
    const addWhole = (value) => {
        if (typeof value === "string" && value.length > 0) {
            whole.add(value);
            whole.add(encodeURIComponent(value));
        }
    };
    const addWord = (value) => {
        if (typeof value === "string" && value.length > 0) {
            words.add(value);
            words.add(encodeURIComponent(value));
        }
    };
    if (typeof rpcUrl === "string" && rpcUrl.length > 0) {
        addWhole(rpcUrl);
        try {
            const url = new URL(rpcUrl);
            for (const value of [url.href, url.origin, url.host]) addWhole(value);
            addWord(url.hostname);
            if (url.username) addWord(decodeURIComponent(url.username));
            if (url.password) addWord(decodeURIComponent(url.password));
            if (url.pathname.length > 1) addWhole(url.pathname);
            if (url.search.length > 1) addWhole(url.search);
            const parts = [...url.pathname.split("/"), ...[...url.searchParams].flat()];
            for (const part of parts) if (part.length >= TOKEN_LENGTH) addWord(part);
        } catch {
            // Not a URL: the whole text above is all there is to remove.
        }
    }
    const bounded = (value) => new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(value)}(?![A-Za-z0-9_-])`, "g");
    return (text) => {
        const kept = [];
        let out = String(text).replace(PROTECTED, (match) => {
            kept.push(match);
            return String.fromCharCode(0xe000 + kept.length - 1);
        });
        for (const value of [...whole].sort((a, b) => b.length - a.length)) out = out.split(value).join("<redacted>");
        for (const value of [...words].sort((a, b) => b.length - a.length)) out = out.replace(bounded(value), "<redacted>");
        out = out
            .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "<address>")
            .replace(/\[[0-9a-fA-F:]+\](?::\d+)?/g, "<address>")
            .replace(/(?<![0-9A-Za-z:])::1(?![0-9A-Za-z:])/g, "<address>");
        return out.replace(/[\ue000-\uf8ff]/g, (mark) => kept[mark.charCodeAt(0) - 0xe000] ?? mark);
    };
}

async function runControllerPlan({ config, sdk, mode, chain = null, log = console.log }) {
    for (const note of mode.notes ?? []) log(note);
    const dry = planController(config, sdk);
    if (!mode.deploy) {
        renderPlan(dry, log);
        log("Dry run: nothing was deployed or sent.");
        return dry;
    }
    if (!chain) throw new Error("Deployment needs a chain connection");
    const { abi } = sdk;
    await chain.assertNetwork();
    const { contracts } = dry;
    for (const [name, address] of Object.entries(contracts)) {
        if (!(await chain.hasCode(address))) throw new Error(`No code at the configured ${name}`);
    }
    await assertWiring(chain, sdk, contracts);
    const controller = abi.canonicalAddress(await chain.deploy(Object.values(dry.constructorArguments)));
    // The address comes first: a later failure must never hide a live contract.
    log(`Deployed QRLRegistrarController at ${controller}`);
    const afterDeploy = async (step) => {
        try {
            return await step();
        } catch (error) {
            throw new Error(`${error.message} (QRLRegistrarController is deployed at ${controller})`, { cause: error });
        }
    };
    return afterDeploy(async () => {
        const baseNodeWord = `0x${abi.bytes32Word(sdk.nodeToHex(sdk.namehash("qrl")))}`;
        if (abi.decodeAddress(await chain.call(controller, "qns()")) !== contracts.QNSRegistry) {
            throw new Error("The deployed controller reports a different registry");
        }
        if (String(await chain.call(controller, "baseNode()")).toLowerCase() !== baseNodeWord) {
            throw new Error("The deployed controller reports a different base node");
        }
        const reads = {
            registrar: abi.decodeAddress(await chain.call(controller, "registrar()")),
            reverseRegistrar: abi.decodeAddress(await chain.call(controller, "reverseRegistrar()")),
            resolver: abi.decodeAddress(await chain.call(controller, "resolver()")),
        };
        for (const [name, expected] of Object.entries(dry.constructorArguments)) {
            if (reads[name] !== expected) throw new Error(`The deployed controller reports a different ${name}`);
        }
        if (abi.decodeBool(await chain.call(controller, "primaryEnabled()"))) {
            throw new Error("A fresh controller must not hold the grant yet");
        }
        const plan = planController(config, sdk, controller);
        renderPlan(plan, log);
        if (!mode.sendGrant) {
            log("Grant not sent: pass --send-grant, or send the call above from the ReverseRegistrar owner.");
            return plan;
        }
        await assertWiring(chain, sdk, contracts);
        const owner = abi.decodeAddress(await chain.call(contracts.ReverseRegistrar, "owner()"));
        if (owner !== (await chain.sender())) {
            log(`Grant not sent: the ReverseRegistrar is owned by ${owner}, which is not the signing account. Send the call above from the owner.`);
            return plan;
        }
        await chain.send(plan.grant.to, plan.grant.data);
        const granted = abi.decodeBool(await chain.call(contracts.ReverseRegistrar, "controllers(address)", [controller]))
            && abi.decodeBool(await chain.call(controller, "primaryEnabled()"));
        if (!granted) throw new Error("The grant transaction confirmed but the controller is not enabled");
        log("Grant sent and verified: primaryEnabled() is true. Add the power-check entry now.");
        return plan;
    });
}

module.exports = { assertWiring, makeRedactor, parseArguments, planController, renderPlan, runControllerPlan, setControllerCall };
