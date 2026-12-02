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
// carry: the whole address, origin, host with port, host name, user name,
// password, whole path, whole query, every query value and every path part of
// 3 characters or more, each also percent-encoded in upper and lower case.
// Matching keeps printed data intact by construction:
//   - A value with a character outside [A-Za-z0-9] (a dotted host name, host:port,
//     the whole address, path or query, a part with a hyphen) is replaced wherever
//     it occurs, except that an end which is a letter or digit must not touch
//     another letter or digit. Then no match takes part of a run of letters and
//     digits, so no Q address and no 0x string loses a character.
//   - A value of letters and digits only (a one-label host such as abc, a user
//     name, a password, a path or query part) is replaced only as a whole word.
//     Hosts, credentials and parts of 16 characters or more are words unless a
//     letter or digit touches them; parts shorter than 16 also keep out of
//     hyphen and underscore neighbours, so testnet stays in testnet-v3-private.
//     A 0x string that equals such a value in full is removed with it.
const MIN_PART_LENGTH = 3;
const TOKEN_LENGTH = 16;
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const safeDecode = (value) => {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
};
const safeEncode = (value) => {
    try {
        return encodeURIComponent(value);
    } catch {
        return value;
    }
};

function makeRedactor(rpcUrl) {
    // value -> { ignoreCase, wide }; a value added twice keeps the stricter flags
    const entries = new Map();
    const add = (value, { ignoreCase = false, wide = false } = {}) => {
        if (typeof value !== "string" || value.length === 0) return;
        const encoded = safeEncode(value);
        const lower = encoded.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());
        for (const form of new Set([value, encoded, lower])) {
            const known = entries.get(form);
            entries.set(form, known ? { ignoreCase: known.ignoreCase || ignoreCase, wide: known.wide && wide } : { ignoreCase, wide });
        }
    };
    const addDecoded = (value, options) => {
        add(value, options);
        add(safeDecode(value), options);
    };
    if (typeof rpcUrl === "string" && rpcUrl.length > 0) {
        add(rpcUrl);
        // The text as written: a URL parser rewrites some hosts (0x2 becomes 0.0.0.2).
        const written = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:([^/?#@]*)@)?(\[[^\]]*\]|[^/?#:]*)(:\d*)?/.exec(rpcUrl);
        if (written) {
            add(written[2], { ignoreCase: true });
            if (written[3]) add(`${written[2]}${written[3]}`, { ignoreCase: true });
            if (written[1] !== undefined) {
                const colon = written[1].indexOf(":");
                for (const value of colon < 0 ? [written[1]] : [written[1].slice(0, colon), written[1].slice(colon + 1)]) {
                    addDecoded(value);
                }
            }
        }
        try {
            const url = new URL(rpcUrl);
            for (const value of [url.href, url.origin]) add(value);
            for (const value of [url.host, url.hostname]) add(value, { ignoreCase: true });
            for (const value of [url.username, url.password]) addDecoded(value);
            if (url.pathname.length > 1) add(url.pathname);
            if (url.search.length > 1) add(url.search);
            // Query keys such as key or token are ordinary words: values only.
            const parts = [...url.pathname.split("/"), ...[...url.searchParams].map(([, value]) => value)];
            for (const part of parts) {
                if (part.length >= MIN_PART_LENGTH) addDecoded(part, { wide: part.length < TOKEN_LENGTH });
            }
        } catch {
            // Not a URL: the whole text added above is all there is to remove.
        }
    }
    const rules = [...entries]
        .sort(([a], [b]) => b.length - a.length)
        .map(([value, { ignoreCase, wide }]) => {
            let before = "";
            let after = "";
            if (/[^A-Za-z0-9]/.test(value)) {
                if (/^[A-Za-z0-9]/.test(value)) before = "(?<![A-Za-z0-9])";
                if (/[A-Za-z0-9]$/.test(value)) after = "(?![A-Za-z0-9])";
            } else {
                const neighbour = wide ? "[A-Za-z0-9_-]" : "[A-Za-z0-9]";
                before = `(?<!${neighbour})`;
                after = `(?!${neighbour})`;
            }
            return new RegExp(`${before}${escapeRegExp(value)}${after}`, ignoreCase ? "gi" : "g");
        });
    return (text) => {
        let out = String(text);
        for (const rule of rules) out = out.replace(rule, "<redacted>");
        return out
            .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "<address>")
            .replace(/\[[0-9a-fA-F:]+\](?::\d+)?/g, "<address>")
            .replace(/(?<![0-9A-Za-z:])::1(?![0-9A-Za-z:])/g, "<address>");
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
