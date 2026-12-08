const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { keccak_512 } = require("@noble/hashes/sha3.js");
const { loadSdk } = require("../../scripts/lib/sdk");
const { checkPowers } = require("../../scripts/lib/checkPowers");
const { governanceMock } = require("./helpers/governanceMock");
const { makeRedactor, parseArguments, planController, runControllerPlan } = require("../../scripts/lib/controllerPlan");

const addr = (byte) => `Q${byte.repeat(64)}`;
const CONTRACTS = {
    QNSRegistry: addr("01"), Root: addr("02"), FIFSQRLRegistrar: addr("03"),
    ReverseRegistrar: addr("04"), QRLPublicResolver: addr("05"), QRLSignatureVerifier: addr("06"),
};
const CONTROLLER = addr("c1");
const SIGNER = addr("aa");
const OWNER = addr("bb");
const SECRET = "token-secret-123";
const makeConfig = (extra = {}) => ({
    network: "Plan fixture", chainId: 3151999, tld: "qrl", qrl2PrecompileSet: "qrl2-pq-v1", genesisHash: `0x${"12".repeat(64)}`,
    rpcUrl: `https://rpc.example.test/${SECRET}`, deployer: SIGNER, contracts: { ...CONTRACTS }, ...extra,
});
const word = (address) => address.slice(1);
const wordOf = (value) => value.toString(16).padStart(128, "0");

// A chain that answers like a fresh deployment and records every write.
function fakeChain(sdk, overrides = {}) {
    const events = [];
    const state = { owner: SIGNER, enabled: false, primaryAfterGrant: true, ...overrides };
    const chain = {
        events,
        async assertNetwork() { events.push("network"); },
        async hasCode() { return state.noCode !== true; },
        async sender() { return SIGNER; },
        async deploy(args) {
            events.push(`deploy ${args.join(",")}`);
            return CONTROLLER;
        },
        async send(to, data) {
            events.push(`send ${to} ${data}`);
            state.enabled = true;
        },
        async call(to, signature, args = []) {
            if (signature === state.failRead) throw new Error("read failed");
            if (signature === "defaultResolver()") return `0x${word(state.defaultResolver ?? CONTRACTS.QRLPublicResolver)}`;
            if (signature === "qns()") return `0x${word(state.controllerQns ?? CONTRACTS.QNSRegistry)}`;
            if (signature === "baseNode()") return `0x${sdk.abi.bytes32Word(state.baseNode ?? sdk.nodeToHex(sdk.namehash("qrl")))}`;
            if (signature === "registrar()") return `0x${word(state.registrar ?? CONTRACTS.FIFSQRLRegistrar)}`;
            if (signature === "reverseRegistrar()") return `0x${word(CONTRACTS.ReverseRegistrar)}`;
            if (signature === "resolver()") return `0x${word(CONTRACTS.QRLPublicResolver)}`;
            if (signature === "primaryEnabled()") return `0x${wordOf((state.enabled ? state.primaryAfterGrant : state.preGranted === true) ? 1n : 0n)}`;
            if (signature === "owner(bytes32)") {
                if (state.failRead === "owner(bytes32)") throw new Error("read failed");
                const qrl = sdk.nodeToHex(sdk.namehash("qrl"));
                return `0x${word(args[0] === qrl ? (state.qrlOwner ?? CONTRACTS.FIFSQRLRegistrar) : (state.reverseNodeOwner ?? CONTRACTS.ReverseRegistrar))}`;
            }
            if (signature === "owner()") return `0x${word(state.owner)}`;
            if (signature === "controllers(address)") {
                assert.deepEqual(args, [CONTROLLER]);
                return `0x${wordOf(state.enabled ? 1n : 0n)}`;
            }
            throw new Error(`Unexpected call ${signature}`);
        },
    };
    return chain;
}

const collect = () => {
    const lines = [];
    return { lines, log: (line) => lines.push(line) };
};

test("arguments: dry run by default, --deploy and --send-grant are explicit", () => {
    assert.deepEqual(parseArguments([], {}), { deploy: false, sendGrant: false, notes: [] });
    assert.deepEqual(parseArguments(["--dry-run"], {}), { deploy: false, sendGrant: false, notes: [] });
    assert.deepEqual(parseArguments(["--deploy"], {}), { deploy: true, sendGrant: false, notes: [] });
    assert.deepEqual(parseArguments(["--send-grant", "--deploy"], {}), { deploy: true, sendGrant: true, notes: [] });
    for (const bad of [["--send-grant"], ["--dry-run", "--deploy"], ["--execute"], ["--deploy", "--deploy"], ["now"]]) {
        assert.throws(() => parseArguments(bad, {}), /Usage|needs --deploy|cannot be combined/, bad.join(" "));
    }
});

test("arguments: npm consuming --dry-run forces a dry run", () => {
    const mode = parseArguments(["--deploy", "--send-grant"], { npm_config_dry_run: "true" });
    assert.equal(mode.deploy, false);
    assert.equal(mode.sendGrant, false);
    assert.match(mode.notes[0], /npm consumed --dry-run/);
});

test("the dry run prints the plan without touching a chain and never prints the RPC address", async () => {
    const sdk = await loadSdk();
    const { lines, log } = collect();
    const untouched = new Proxy({}, { get() { assert.fail("a dry run must not use the chain"); } });
    const plan = await runControllerPlan({ config: makeConfig(), sdk, mode: parseArguments([], {}), chain: untouched, log });
    const text = lines.join("\n");
    assert.equal(plan.controller, null);
    assert.match(text, /Dry run: nothing was deployed or sent\./);
    assert.match(text, new RegExp(`registrar +${CONTRACTS.FIFSQRLRegistrar}`));
    assert.match(text, new RegExp(`reverseRegistrar +${CONTRACTS.ReverseRegistrar}`));
    assert.match(text, new RegExp(`resolver +${CONTRACTS.QRLPublicResolver}`));
    assert.match(text, /ReverseRegistrar\.setController\(<controller address, known after --deploy>, true\)/);
    assert.match(text, /"contracts": \{ "QRLRegistrarController": "<controller address, known after --deploy>" \}/);
    assert.match(text, /"powerCheck": \{ "reverseControllers": \["<controller address, known after --deploy>"\] \}/);
    assert.equal(text.includes(SECRET), false);
    assert.equal(text.includes("rpc.example.test"), false);
});

test("the plan refuses a record without the contracts it wires or that already lists a controller", async () => {
    const sdk = await loadSdk();
    for (const name of ["FIFSQRLRegistrar", "ReverseRegistrar", "QRLPublicResolver", "QNSRegistry"]) {
        const config = makeConfig();
        config.contracts[name] = null;
        assert.throws(() => planController(config, sdk), new RegExp(`no ${name}`));
    }
    assert.throws(() => planController(makeConfig({ tld: "eth" }), sdk), /qrl TLD/);
    const listed = makeConfig();
    listed.contracts.QRLRegistrarController = CONTROLLER;
    assert.throws(() => planController(listed, sdk), /already lists a QRLRegistrarController/);
    const zero = makeConfig();
    zero.contracts.ReverseRegistrar = `Q${"0".repeat(128)}`;
    assert.throws(() => planController(zero, sdk), /Invalid ReverseRegistrar/);
});

test("--deploy deploys, verifies and prints the exact grant call without sending it", async () => {
    const sdk = await loadSdk();
    const chain = fakeChain(sdk);
    const { lines, log } = collect();
    const config = makeConfig({ powerCheck: { reverseControllers: [OWNER] } });
    const plan = await runControllerPlan({ config, sdk, mode: parseArguments(["--deploy"], {}), chain, log });
    // Hyperion 0.4.0 selector: the first four bytes of the Keccak-512 hash (hypc prints af3ec70f).
    const selector = `0x${Buffer.from(keccak_512(Buffer.from("setController(address,bool)", "utf8"))).subarray(0, 4).toString("hex")}`;
    assert.equal(selector, "0xaf3ec70f");
    const data = selector + word(CONTROLLER) + wordOf(1n);
    assert.deepEqual(chain.events, [
        "network",
        `deploy ${CONTRACTS.FIFSQRLRegistrar},${CONTRACTS.ReverseRegistrar},${CONTRACTS.QRLPublicResolver}`,
    ]);
    assert.equal(plan.controller, CONTROLLER);
    assert.deepEqual(plan.grant, { to: CONTRACTS.ReverseRegistrar, method: "setController(address,bool)", args: [CONTROLLER, true], data });
    assert.deepEqual(plan.reverseControllers, [OWNER, CONTROLLER]);
    const text = lines.join("\n");
    assert.match(text, new RegExp(`Deployed QRLRegistrarController at ${CONTROLLER}`));
    assert.match(text, new RegExp(`data +${data}`));
    assert.match(text, new RegExp(`"QRLRegistrarController": "${CONTROLLER}"`));
    assert.match(text, new RegExp(`"reverseControllers": \\["${OWNER}","${CONTROLLER}"\\]`));
    assert.match(text, /Grant not sent: pass --send-grant/);
    assert.equal(text.includes(SECRET), false);
});

test("--send-grant sends the one admin call when the signer owns the ReverseRegistrar and verifies it", async () => {
    const sdk = await loadSdk();
    const chain = fakeChain(sdk, { owner: SIGNER });
    const { lines, log } = collect();
    const plan = await runControllerPlan({ config: makeConfig(), sdk, mode: parseArguments(["--deploy", "--send-grant"], {}), chain, log });
    const sends = chain.events.filter((event) => event.startsWith("send "));
    assert.deepEqual(sends, [`send ${CONTRACTS.ReverseRegistrar} ${plan.grant.data}`]);
    assert.match(lines.join("\n"), /Grant sent and verified/);
});

test("--send-grant only prints the call when the signer does not own the ReverseRegistrar", async () => {
    const sdk = await loadSdk();
    const chain = fakeChain(sdk, { owner: OWNER });
    const { lines, log } = collect();
    await runControllerPlan({ config: makeConfig(), sdk, mode: parseArguments(["--deploy", "--send-grant"], {}), chain, log });
    assert.deepEqual(chain.events.filter((event) => event.startsWith("send ")), []);
    assert.match(lines.join("\n"), new RegExp(`Grant not sent: the ReverseRegistrar is owned by ${OWNER}`));
});

test("a failed postcondition or a wrong deployment stops the run", async () => {
    const sdk = await loadSdk();
    const run = (overrides, args = ["--deploy"]) =>
        runControllerPlan({ config: makeConfig(), sdk, mode: parseArguments(args, {}), chain: fakeChain(sdk, overrides), log() {} });
    await assert.rejects(run({ noCode: true }), /No code at the configured/);
    await assert.rejects(run({ registrar: addr("ee") }), /different registrar/);
    await assert.rejects(run({ controllerQns: addr("ee") }), /different registry/);
    await assert.rejects(run({ baseNode: `0x${"ab".repeat(32)}` }), /different base node/);
    await assert.rejects(run({ preGranted: true }), /must not hold the grant yet/);
    await assert.rejects(run({ primaryAfterGrant: false }, ["--deploy", "--send-grant"]), /not enabled/);
    await assert.rejects(runControllerPlan({ config: makeConfig(), sdk, mode: parseArguments(["--deploy"], {}), chain: null, log() {} }), /needs a chain connection/);
});

test("the command line plans a record on disk as a dry run without a signer or dotenv", async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "qns-plan-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, "record.json");
    const record = makeConfig();
    delete record.deployer;
    fs.writeFileSync(file, JSON.stringify(record));
    const previous = process.env.QNS_CONFIG;
    process.env.QNS_CONFIG = file;
    t.after(() => {
        if (previous === undefined) delete process.env.QNS_CONFIG;
        else process.env.QNS_CONFIG = previous;
    });
    const lines = [];
    t.mock.method(console, "log", (line) => lines.push(String(line)));
    t.mock.method(require("dotenv"), "config", () => assert.fail("The plan must not load dotenv"));
    t.mock.method(require("dotenv"), "parse", () => assert.fail("The plan must not read .env"));
    const { main } = require("../../scripts/plan-controller-deploy");
    const plan = await main([]);
    assert.equal(plan.controller, null);
    assert.match(lines.join("\n"), /Dry run: nothing was deployed or sent\./);
    assert.equal(lines.join("\n").includes(SECRET), false);
});

test("a seed file without --deploy is refused before the record is read", async () => {
    const { main } = require("../../scripts/plan-controller-deploy");
    await assert.rejects(main(["--seed-file", "/keys/deployer.seed"]), /--seed-file needs --deploy/);
    await assert.rejects(main(["--deploy", "--seed-file"]), /needs the path of the deployer seed file/);
});

// The planner's powerCheck entry goes through the real power check.
test("the printed powerCheck entry makes the power check pass, and only the grant matters", async () => {
    const sdk = await loadSdk();
    const run = (fixture) => checkPowers({ ...fixture, log: () => {} });
    const has = (report, power, kind) => report.violations.some((violation) => violation.power === power && violation.kind === kind);
    const power = `ReverseRegistrar.controllers(${CONTROLLER})`;
    const entry = (fixture) => planController(fixture.config, sdk, CONTROLLER).reverseControllers;

    const granted = await governanceMock({ complete: true });
    granted.state.code[CONTROLLER] = "0x6000";
    granted.setController("ReverseRegistrar", CONTROLLER, true);
    granted.config.powerCheck = { reverseControllers: entry(granted) };
    const ok = await run(granted);
    assert.deepEqual(ok.violations, []);
    assert.equal(ok.exitCode, 0);

    const unlisted = await governanceMock({ complete: true });
    unlisted.state.code[CONTROLLER] = "0x6000";
    unlisted.setController("ReverseRegistrar", CONTROLLER, true);
    assert.ok(has(await run(unlisted), power, "UNEXPECTED_HOLDER"));

    const ungranted = await governanceMock({ complete: true });
    ungranted.state.code[CONTROLLER] = "0x6000";
    ungranted.setController("ReverseRegistrar", CONTROLLER, true);
    ungranted.setController("ReverseRegistrar", CONTROLLER, false);
    ungranted.config.powerCheck = { reverseControllers: entry(ungranted) };
    assert.ok(has(await run(ungranted), power, "MISSING_CONTROLLER"));
});

test("the dry run prints the real merged list of existing entries", async () => {
    const sdk = await loadSdk();
    const { lines, log } = collect();
    await runControllerPlan({ config: makeConfig({ powerCheck: { reverseControllers: [OWNER] } }), sdk, mode: parseArguments([], {}), log });
    assert.match(lines.join("\n"), new RegExp(`"reverseControllers": \\["${OWNER}","<controller address, known after --deploy>"\\]`));
});

test("--deploy and --send-grant refuse a registry that does not hold the wiring, before any deploy", async () => {
    const sdk = await loadSdk();
    const run = (overrides, args) =>
        runControllerPlan({ config: makeConfig(), sdk, mode: parseArguments(args, {}), chain: fakeChain(sdk, overrides), log() {} });
    for (const [overrides, pattern] of [[{ qrlOwner: addr("ee") }, /owner of qrl/], [{ reverseNodeOwner: addr("ee") }, /owner of addr\.reverse/], [{ defaultResolver: addr("ee") }, /default resolver of the ReverseRegistrar/]]) {
        const chain = fakeChain(sdk, overrides);
        await assert.rejects(runControllerPlan({ config: makeConfig(), sdk, mode: parseArguments(["--deploy"], {}), chain, log() {} }), pattern);
        assert.equal(chain.events.some((event) => event.startsWith("deploy")), false);
        await assert.rejects(run(overrides, ["--deploy", "--send-grant"]), pattern);
    }
    // The grant path reads the wiring again: the registry changes after the deploy.
    const chain = fakeChain(sdk, { owner: SIGNER });
    let reads = 0;
    const original = chain.call.bind(chain);
    chain.call = async (to, signature, args) => {
        if (signature === "owner(bytes32)" && (reads += 1) > 2) return `0x${word(addr("ee"))}`;
        return original(to, signature, args);
    };
    await assert.rejects(
        runControllerPlan({ config: makeConfig(), sdk, mode: parseArguments(["--deploy", "--send-grant"], {}), chain, log() {} }),
        /owner of qrl/,
    );
    assert.deepEqual(chain.events.filter((event) => event.startsWith("send ")), []);
});

test("a read that fails after the deploy still prints the controller address first and names it in the error", async () => {
    const sdk = await loadSdk();
    const { lines, log } = collect();
    await assert.rejects(
        runControllerPlan({ config: makeConfig(), sdk, mode: parseArguments(["--deploy"], {}), chain: fakeChain(sdk, { failRead: "registrar()" }), log }),
        new RegExp(`read failed \\(QRLRegistrarController is deployed at ${CONTROLLER}\\)`),
    );
    assert.match(lines[0], new RegExp(`Deployed QRLRegistrarController at ${CONTROLLER}`));
});

test("a failed connection prints neither the RPC host, its port nor the token", async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "qns-plan-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, "record.json");
    const record = makeConfig({ rpcUrl: `http://localhost:1/${SECRET}` });
    delete record.deployer;
    fs.writeFileSync(file, JSON.stringify(record));
    const previous = process.env.QNS_CONFIG;
    process.env.QNS_CONFIG = file;
    t.after(() => {
        if (previous === undefined) delete process.env.QNS_CONFIG;
        else process.env.QNS_CONFIG = previous;
    });
    const output = [];
    t.mock.method(console, "log", (line) => output.push(String(line)));
    const { main, reportFailure } = require("../../scripts/plan-controller-deploy");
    let failure;
    await main(["--deploy"]).catch((error) => { failure = error; });
    assert.ok(failure, "the connection to a closed port must fail");
    reportFailure(failure, (line) => output.push(String(line)));
    const text = output.join("\n");
    assert.ok(text.length > 0);
    for (const secret of [SECRET, "localhost", "127.0.0.1", "::1", ":1/", "ECONNREFUSED 127"]) {
        assert.equal(text.includes(secret), false, `output must not contain ${secret}`);
    }
});

// ---- redaction invariants (fixtures use example.org only)
const PROTECTED_PATTERN = /Q[0-9a-fA-F]{128}|0x[0-9a-fA-F]+/g;
const protectedParts = (text) => text.match(PROTECTED_PATTERN) ?? [];
const address128 = (hex) => `Q${hex.repeat(Math.ceil(128 / hex.length)).slice(0, 128)}`;

test("regression: a path segment of the proxy shape does not cut the network name in the header", async () => {
    const sdk = await loadSdk();
    const config = makeConfig({ network: "testnet-512", rpcUrl: "https://rpc.example.org/api/qrl-rpc/testnet" });
    const plain = collect();
    const redacted = collect();
    const redact = makeRedactor(config.rpcUrl, { network: config.network, chainId: config.chainId });
    await runControllerPlan({ config, sdk, mode: parseArguments([], {}), log: plain.log });
    await runControllerPlan({ config, sdk, mode: parseArguments([], {}), log: (line) => redacted.log(redact(line)) });
    assert.deepEqual(redacted.lines, plain.lines);
    assert.match(redacted.lines[0], /\(testnet-512, chain 3151999\)/);
});

test("regression: short path segments leave printed addresses alone", () => {
    for (const [url, hex] of [["https://rpc.example.org/v1/abc", "00abc1230000def"], ["https://rpc.example.org/200", "2002002001"], ["http://abc:8545", "abcabc0123"]]) {
        const redact = makeRedactor(url);
        const address = address128(hex);
        const calldata = `0x${hex}${hex}200abc`;
        const line = `to ${address} data ${calldata} Deployed QRLRegistrarController at ${address} (QRLRegistrarController is deployed at ${address})`;
        assert.equal(redact(line), line, url);
    }
    const redact = makeRedactor("http://abc:8545");
    assert.equal(redact("connect abc:8545 failed for abc, not abcdef"), "connect <redacted> failed for <redacted>, not abcdef");
});

test("regression: credentials are removed when they appear alone", () => {
    const redact = makeRedactor("https://user1:hunter2pw@rpc.example.org/x");
    assert.equal(redact("bad password hunter2pw"), "bad password <redacted>");
    assert.equal(redact("user user1 refused"), "user <redacted> refused");
    assert.equal(redact("GET https://user1:hunter2pw@rpc.example.org/x failed"), "GET <redacted> failed");
});

test("regression: parts shaped like 0x data are still removed", () => {
    assert.equal(makeRedactor("https://rpc.0xdao.example.org/")("getaddrinfo ENOTFOUND rpc.0xdao.example.org"), "getaddrinfo ENOTFOUND <redacted>");
    const token = "kT9s0xA7Qm2LpZ81bXcR4";
    const redact = makeRedactor(`https://rpc.example.org/v2/${token}`);
    assert.equal(redact(`request to https://rpc.example.org/v2/${token} failed`), "request to <redacted> failed");
    assert.equal(redact(`token ${token} rejected`), "token <redacted> rejected");
    assert.equal(makeRedactor("https://user:0xA7pass@rpc.example.org/")("bad 0xA7pass here"), "bad <redacted> here");
});

test("regression: a one-label host, a short token and a lone percent sign", () => {
    assert.equal(makeRedactor("https://abc/")("ENOTFOUND abc, not abcdef"), "ENOTFOUND <redacted>, not abcdef");
    assert.equal(makeRedactor("https://rpc.example.org/v2/abcd1234efgh")("invalid project id abcd1234efgh"), "invalid project id <redacted>");
    const redact = makeRedactor("https://user:pa%ss@rpc.example.org/api/token12345678");
    assert.equal(redact("password pa%ss, token token12345678"), "password <redacted>, token <redacted>");
});

test("generated addresses: printed data survives and every part of the address goes", () => {
    let seed = 20261202;
    const next = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed;
    };
    const pick = (alphabet, length) => Array.from({ length }, () => alphabet[next() % alphabet.length]).join("");
    const letters = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFXZ";
    const chunk = (length) => (next() % 3 === 0 ? `0x${pick("0123456789abcdefAF", Math.max(1, length - 2))}` : pick(letters, length));
    const size = (max) => 1 + (next() % max);
    for (let round = 0; round < 400; round++) {
        const labelCount = size(3);
        const host = Array.from({ length: labelCount }, () => chunk(size(8))).join(".") + (labelCount === 1 ? "" : ".example.org");
        const hostWithPort = `${host}:${8000 + (next() % 1000)}`;
        const segments = Array.from({ length: size(3) }, () => chunk(size(24)));
        const user = chunk(size(8));
        const password = chunk(size(10));
        const queryValue = chunk(size(20));
        const path = `/${segments.join("/")}`;
        const url = `https://${user}:${password}@${hostWithPort}${path}?k=${queryValue}`;
        const redact = makeRedactor(url);
        const secrets = new Set([url, host, hostWithPort, user, password, path, ...segments, queryValue, "k"]);
        const addresses = [0, 1, 2].map(() => `Q${pick("0123456789abcdef", 128)}`);
        const hashes = [`0x${pick("0123456789abcdef", 64)}`, `0x${pick("0123456789abcdef", 130)}`, `0x${pick("0123456789abcdef", 8)}`];
        const line = `to ${addresses[0]} data ${hashes[0]} Deployed QRLRegistrarController at ${addresses[1]} ${hashes[1]} (QRLRegistrarController is deployed at ${addresses[2]}) ${hashes[2]}`;
        const out = redact(line);
        for (const printed of [...addresses, ...hashes]) {
            if (!secrets.has(printed)) assert.ok(out.includes(printed), `${printed} changed for ${url}`);
        }
        assert.deepEqual(protectedParts(out).filter((part) => !secrets.has(part)), protectedParts(line).filter((part) => !secrets.has(part)), url);
        const alone = (label, value) => `${label}=${value};`;
        const leaky = [
            `connect failed: ${url}`,
            alone("host", host),
            alone("hostport", hostWithPort),
            alone("user", user),
            alone("password", password),
            alone("path", path),
            ...(queryValue.length >= 3 ? [alone("query", queryValue)] : []),
            ...segments.filter((part) => part.length >= 3).map((part, index) => alone(`part${index}`, part)),
        ].join(" ");
        const cleaned = redact(leaky);
        const standalone = (label, value) => value.length >= 3 || label === "hostport" || label === "path" || (label === "host" && value.includes("."));
        for (const [label, value] of [["host", host], ["hostport", hostWithPort], ["user", user], ["password", password], ["path", path], ...(queryValue.length >= 3 ? [["query", queryValue]] : [])]) {
            if (!standalone(label, value)) continue;
            assert.equal(cleaned.includes(alone(label, value)), false, `${label} survived for ${url}`);
        }
        segments.filter((part) => part.length >= 3).forEach((part, index) => {
            assert.equal(cleaned.includes(alone(`part${index}`, part)), false, `part ${part} survived for ${url}`);
        });
        assert.equal(cleaned.includes(url), false, url);
    }
});

test("regression: a value with punctuation never eats the edge of an address or data", () => {
    const address = `Q${"c1".repeat(64)}`;
    const data = `0x${"ab".repeat(32)}`;
    const cases = [
        ["https://rpc.example.org/c1,", `  method  ReverseRegistrar.setController(${address}, true)`],
        ["https://rpc.example.org/1%22", `  "contracts": { "QRLRegistrarController": "${address}" }`],
        ["https://rpc.example.org/0", `see tx/${data}`],
    ];
    for (const [url, line] of cases) assert.equal(makeRedactor(url)(line), line, url);
});

test("secrets glued to a hyphen or underscore are removed, short parts keep their hyphenated neighbours", () => {
    const token = "kT9s0xA7Qm2LpZ81bXcR4";
    const redact = makeRedactor(`https://rpc.example.org/v2/${token}`);
    assert.equal(redact(`key_${token} and ${token}-1`), "key_<redacted> and <redacted>-1");
    assert.equal(makeRedactor("https://abc/")("ENOTFOUND srv-abc"), "ENOTFOUND srv-<redacted>");
    const header = makeRedactor("https://rpc.example.org/api/qrl-rpc/testnet", { network: "testnet-512", chainId: 1 });
    assert.equal(header("plan (testnet-512, chain 1)"), "plan (testnet-512, chain 1)");
});

test("query keys stay, query values go, and percent forms match in either case", () => {
    const redact = makeRedactor("https://rpc.example.org/?token=abc123def456ghi789xyz&key=abcd");
    assert.equal(redact("token=abc123def456ghi789xyz, key=abcd, bad token and key"), "token=<redacted>, key=<redacted>, bad token and key");
    assert.equal(makeRedactor("https://rpc.example.org/api,key99")("GET /api%2ckey99 and /api%2Ckey99"), "GET /<redacted> and /<redacted>");
});

test("a lone surrogate in the record text does not disable the redactor", () => {
    const redact = makeRedactor("https://rpc.example.org/\ud800path");
    assert.equal(redact("getaddrinfo ENOTFOUND rpc.example.org"), "getaddrinfo ENOTFOUND <redacted>");
});

test("regression: a short token is removed beside a hyphen, an underscore or a percent escape", () => {
    assert.equal(makeRedactor("https://rpc.example.org/v2/abcd1234efgh")("url=key_abcd1234efgh -abcd1234efgh"), "url=key_<redacted> -<redacted>");
    assert.equal(makeRedactor("https://rpc.example.org/x/tok3n")("/x%2Ftok3n and /x%2ftok3n"), "/x%2F<redacted> and /x%2f<redacted>");
});

test("regression: the network name and chain id of the record are not secrets on their own", () => {
    const chain = 3151910;
    assert.equal(
        makeRedactor("https://rpc.example.org/api/qrl-rpc/testnet", { network: "testnet-512", chainId: chain })(`(testnet-512, chain ${chain})`),
        `(testnet-512, chain ${chain})`,
    );
    assert.equal(makeRedactor(`https://rpc.example.org/${chain}`, { network: "testnet", chainId: chain })(`(testnet, chain ${chain})`), `(testnet, chain ${chain})`);
    assert.equal(makeRedactor("https://rpc.example.org/testnet", { network: "testnet-512", chainId: 1 })("QRL testnet"), "QRL testnet");
    // Inside a whole form of the address they still go.
    assert.equal(makeRedactor("https://rpc.example.org/api/testnet", { network: "testnet", chainId: 1 })("GET https://rpc.example.org/api/testnet"), "GET <redacted>");
});

test("regression: values of fewer than 3 characters are not secrets, and a lone letter in a credential cuts nothing", () => {
    assert.equal(makeRedactor("https://u:a@rpc.example.org/")("a controller would deploy"), "a controller would deploy");
});

test("regression: query values are removed as written, with a plus sign, and an IPv6 host without brackets", () => {
    assert.equal(makeRedactor("https://rpc.example.org/?key=ab+cd1234efgh")("bad key ab+cd1234efgh"), "bad key <redacted>");
    const redact = makeRedactor("http://[2001:db8::5]:8545/");
    const out = redact("connect ECONNREFUSED 2001:db8::5:8545 address: '2001:db8::5'");
    assert.equal(out.includes("2001:db8::5"), false);
});
