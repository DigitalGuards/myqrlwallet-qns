const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
    isLoopbackRpcUrl,
    isPublishedDevAccount,
    loadDeployerFromEnvironment,
    loadBehaviorCounterparty,
    parsePublicDevSeeds,
    publicDevChainId,
    selectSeedFile,
    takeSeedFileArgument,
} = require("../../scripts/lib/loadDeployer");
const { PUBLIC_GENESIS } = require("../../scripts/lib/networkIdentity");
const { PUBLISHED_DEV_ACCOUNTS } = require("../../scripts/lib/publicDevAccounts");

const PINNED = PUBLIC_GENESIS[3151910];
const LOCAL_GENESIS = `0x${"d9".repeat(64)}`;
const OWN_ADDRESS = `Q${"34".repeat(64)}`;

// A web3 stand-in that records the seeds it is given and answers with a chosen address.
function fakeWeb3(address = OWN_ADDRESS) {
    const seeds = [];
    const wallet = { add() {} };
    return {
        seeds,
        qrl: {
            accounts: {
                seedToAccount(seed) {
                    seeds.push(seed);
                    return { address };
                },
                wallet,
            },
            wallet,
        },
    };
}

function seedFile(t, contents = `0x${"ab".repeat(51)}\n`, mode = 0o600) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "qns-seed-file-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, "deployer.seed");
    fs.writeFileSync(file, contents, { mode });
    fs.chmodSync(file, mode);
    return file;
}

test("rejects public fixture selectors on the pinned network even through loopback", () => {
    assert.throws(() => loadDeployerFromEnvironment({}, {
        repoRoot: "/unused",
        rpcUrl: "http://127.0.0.1:8545",
        chainId: 3151910,
        genesisHash: PINNED,
        env: { QNS_PUBLIC_DEV_ACCOUNT: "0", QNS_PUBLIC_DEV_CHAIN_ID: "3151910" },
    }), /restricted to the local Kurtosis/);
    // The earlier test network is retired for every source.
    assert.throws(() => loadDeployerFromEnvironment({}, {
        repoRoot: "/unused",
        rpcUrl: "http://127.0.0.1:32002",
        chainId: 3151909,
        env: { QNS_PUBLIC_DEV_ACCOUNT: "0", QNS_PUBLIC_DEV_CHAIN_ID: "3151909" },
    }), /restricted to the local Kurtosis/);
});

test("the pinned chain needs its verified block 0 before a key is loaded", (t) => {
    const web3 = fakeWeb3();
    assert.throws(() => loadDeployerFromEnvironment(web3, {
        repoRoot: "/unused",
        rpcUrl: "http://127.0.0.1:8545",
        chainId: 3151910,
        env: {},
        seedFile: seedFile(t),
    }), /needs the verified genesis hash/);
    assert.deepEqual(web3.seeds, []);
});

test("a seed file supplies the deployer by argument or environment", (t) => {
    const file = seedFile(t);
    const options = { repoRoot: "/unused", rpcUrl: "https://rpc.example.test", chainId: 3151910, genesisHash: PINNED };
    const byArgument = fakeWeb3();
    assert.equal(loadDeployerFromEnvironment(byArgument, { ...options, env: {}, seedFile: file }).address, OWN_ADDRESS);
    assert.deepEqual(byArgument.seeds, [`0x${"ab".repeat(51)}`]);
    const byEnvironment = fakeWeb3();
    loadDeployerFromEnvironment(byEnvironment, {
        ...options,
        env: { QNS_DEPLOYER_SEED_FILE: file, TESTNET_SEED: `0x${"cd".repeat(51)}` },
    });
    assert.deepEqual(byEnvironment.seeds, [`0x${"ab".repeat(51)}`]);
});

test("a seed file readable by other users is refused without showing its value", (t) => {
    const secret = `0x${"ef".repeat(51)}`;
    const file = seedFile(t, secret, 0o644);
    assert.throws(
        () => loadDeployerFromEnvironment(fakeWeb3(), {
            repoRoot: "/unused", rpcUrl: "http://127.0.0.1:8545", chainId: 3151910, genesisHash: LOCAL_GENESIS,
            env: {}, seedFile: file,
        }),
        (error) => /chmod 600/.test(error.message) && !error.message.includes("efef")
    );
    assert.throws(
        () => loadDeployerFromEnvironment(fakeWeb3(), {
            repoRoot: "/unused", rpcUrl: "http://127.0.0.1:8545", chainId: 3151910, genesisHash: LOCAL_GENESIS,
            env: {}, seedFile: path.dirname(file),
        }),
        /not a regular file/
    );
});

test("a published development account never deploys on the pinned network", (t) => {
    const published = PUBLISHED_DEV_ACCOUNTS[3];
    assert.equal(isPublishedDevAccount(published, "/unused", {}), true);
    assert.equal(isPublishedDevAccount(OWN_ADDRESS, "/unused", {}), false);
    const file = seedFile(t);
    for (const rpcUrl of ["http://127.0.0.1:8545", "https://rpc.example.test"]) {
        assert.throws(
            () => loadDeployerFromEnvironment(fakeWeb3(published), {
                repoRoot: "/unused", rpcUrl, chainId: 3151910, genesisHash: PINNED, env: {}, seedFile: file,
            }),
            /published development account/
        );
        assert.throws(
            () => loadDeployerFromEnvironment(fakeWeb3(published), {
                repoRoot: "/unused", rpcUrl, chainId: 3151910, genesisHash: PINNED,
                env: { TESTNET_SEED: `0x${"ab".repeat(51)}` },
            }),
            /published development account/
        );
    }
    // A local copy of the network, told by its own block 0, may use the published accounts.
    assert.equal(
        loadDeployerFromEnvironment(fakeWeb3(published), {
            repoRoot: "/unused", rpcUrl: "http://127.0.0.1:8545", chainId: 3151910, genesisHash: LOCAL_GENESIS,
            env: {}, seedFile: file,
        }).address,
        published
    );
});

test("one deployer source at a time", (t) => {
    const file = seedFile(t);
    assert.throws(
        () => loadDeployerFromEnvironment(fakeWeb3(), {
            repoRoot: "/unused", rpcUrl: "http://127.0.0.1:32002", chainId: 3151908,
            env: { QNS_PUBLIC_DEV_ACCOUNT: "0" }, seedFile: file,
        }),
        /Choose one deployer/
    );
    assert.throws(() => selectSeedFile({ QNS_DEPLOYER_SEED_FILE: "/tmp/a.seed" }, "/tmp/b.seed"), /different files/);
    assert.equal(selectSeedFile({ QNS_DEPLOYER_SEED_FILE: "/tmp/a.seed" }, "/tmp/a.seed"), "/tmp/a.seed");
    assert.equal(selectSeedFile({}, undefined), undefined);
});

test("splits the seed file argument off a script's arguments", () => {
    assert.deepEqual(takeSeedFileArgument(["alice", "--seed-file", "/k/s"]), { seedFile: "/k/s", rest: ["alice"] });
    assert.deepEqual(takeSeedFileArgument(["--seed-file=/k/s", "--deploy"]), { seedFile: "/k/s", rest: ["--deploy"] });
    assert.deepEqual(takeSeedFileArgument(["--deploy"]), { seedFile: undefined, rest: ["--deploy"] });
    assert.throws(() => takeSeedFileArgument(["--seed-file"]), /needs the path/);
    assert.throws(() => takeSeedFileArgument(["--seed-file", "--deploy"]), /needs the path/);
    assert.throws(() => takeSeedFileArgument(["--seed-file=a", "--seed-file=b"]), /once/);
});

test("private behavior tests require a separately supplied owned counterparty", (t) => {
    const options = { repoRoot: "/unused", rpcUrl: "https://rpc.example.test", chainId: 3151910, genesisHash: PINNED, env: {} };
    const file = seedFile(t);
    assert.equal(
        loadBehaviorCounterparty(fakeWeb3(), { ...options, env: { QNS_BEHAVIOR_SECOND_SEED_FILE: file } }).address,
        OWN_ADDRESS
    );
    assert.throws(
        () => loadBehaviorCounterparty(fakeWeb3(PUBLISHED_DEV_ACCOUNTS[1]), {
            ...options, env: { QNS_BEHAVIOR_SECOND_SEED_FILE: file },
        }),
        /counterparty is a published development account/
    );
    assert.throws(() => loadBehaviorCounterparty({}, options), /QNS_BEHAVIOR_SECOND_SEED/);
    const account = { address: `Q${"12".repeat(64)}` };
    const web3 = { qrl: { accounts: {
        seedToAccount: () => account,
        wallet: { add: () => {} },
    } } };
    assert.equal(loadBehaviorCounterparty(web3, {
        ...options,
        env: { QNS_BEHAVIOR_SECOND_SEED: "01".repeat(51) },
    }), account);
});

test("parses public development seeds from the Kurtosis fixture", () => {
    const firstSeed = "01".repeat(51);
    const secondSeed = "ab".repeat(51);
    const source = `
        new_prefunded_account(
            "Q${"12".repeat(64)}",
            "${firstSeed}",
        ),
        new_prefunded_account("Q${"34".repeat(64)}", "${secondSeed}"),
    `;

    assert.deepEqual(parsePublicDevSeeds(source), [firstSeed, secondSeed]);
});

test("recognizes only loopback RPC URLs", () => {
    assert.equal(isLoopbackRpcUrl("http://127.0.0.1:32002"), true);
    assert.equal(isLoopbackRpcUrl("http://localhost:32002"), true);
    assert.equal(isLoopbackRpcUrl("http://[::1]:32002"), true);
    assert.equal(isLoopbackRpcUrl("https://testnet.example:32002"), false);
    assert.equal(isLoopbackRpcUrl("not a URL"), false);
});

test("uses the pinned default or one explicit local development chain ID", () => {
    assert.equal(publicDevChainId({}), 3151908);
    assert.equal(publicDevChainId({ QNS_PUBLIC_DEV_CHAIN_ID: "3151911" }), 3151911);

    for (const value of ["0", "-1", "01", "1.5", "abc", "9007199254740992"]) {
        assert.throws(
            () => publicDevChainId({ QNS_PUBLIC_DEV_CHAIN_ID: value }),
            /positive/
        );
    }
});

test("explicit local public account overrides a configured private seed", (t) => {
    const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-public-fixture-"));
    t.after(() => fs.rmSync(packageDir, { recursive: true, force: true }));

    const constantsDir = path.join(
        packageDir,
        "src",
        "prelaunch_data_generator",
        "genesis_constants"
    );
    fs.mkdirSync(constantsDir, { recursive: true });
    const publicSeed = "01".repeat(51);
    fs.writeFileSync(
        path.join(constantsDir, "genesis_constants.star"),
        `new_prefunded_account("Q${"12".repeat(64)}", "${publicSeed}")\n`
    );

    const selectedSeeds = [];
    const wallet = { add() {} };
    const web3 = {
        qrl: {
            accounts: {
                seedToAccount(seed) {
                    selectedSeeds.push(seed);
                    return { address: `Q${"34".repeat(64)}` };
                },
                wallet,
            },
            wallet,
        },
    };

    loadDeployerFromEnvironment(web3, {
        repoRoot: packageDir,
        rpcUrl: "http://127.0.0.1:32002",
        chainId: 3151908,
        env: {
            QNS_PUBLIC_DEV_ACCOUNT: "0",
            QRL_PACKAGE_DIR: packageDir,
            TESTNET_SEED: `0x${"ab".repeat(51)}`,
        },
    });

    assert.deepEqual(selectedSeeds, [`0x${publicSeed}`]);
});

test("public account selector refuses a non-loopback RPC URL", () => {
    assert.throws(
        () =>
            loadDeployerFromEnvironment({}, {
                repoRoot: os.tmpdir(),
                rpcUrl: "https://testnet.example:32002",
                chainId: 3151908,
                env: { QNS_PUBLIC_DEV_ACCOUNT: "0" },
            }),
        /restricted to the local Kurtosis network/
    );
});

test("public account selector refuses a foreign chain ID", () => {
    assert.throws(
        () =>
            loadDeployerFromEnvironment({}, {
                repoRoot: os.tmpdir(),
                rpcUrl: "http://127.0.0.1:32002",
                chainId: 1337,
                env: { QNS_PUBLIC_DEV_ACCOUNT: "0" },
            }),
        /restricted to the local Kurtosis network/
    );
});

test("public account selector accepts an explicitly pinned local chain ID", (t) => {
    const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-public-chain-"));
    t.after(() => fs.rmSync(packageDir, { recursive: true, force: true }));

    const constantsDir = path.join(
        packageDir,
        "src",
        "prelaunch_data_generator",
        "genesis_constants"
    );
    fs.mkdirSync(constantsDir, { recursive: true });
    const publicSeed = "01".repeat(51);
    fs.writeFileSync(
        path.join(constantsDir, "genesis_constants.star"),
        `new_prefunded_account("Q${"12".repeat(64)}", "${publicSeed}")\n`
    );

    const selectedSeeds = [];
    const wallet = { add() {} };
    const web3 = {
        qrl: {
            accounts: {
                seedToAccount(seed) {
                    selectedSeeds.push(seed);
                    return { address: `Q${"34".repeat(64)}` };
                },
                wallet,
            },
            wallet,
        },
    };

    loadDeployerFromEnvironment(web3, {
        repoRoot: packageDir,
        rpcUrl: "http://127.0.0.1:32012",
        chainId: 3151911,
        env: {
            QNS_PUBLIC_DEV_ACCOUNT: "0",
            QNS_PUBLIC_DEV_CHAIN_ID: "3151911",
            QRL_PACKAGE_DIR: packageDir,
        },
    });

    assert.deepEqual(selectedSeeds, [`0x${publicSeed}`]);
});

test("public account selector validates the index format", () => {
    for (const badIndex of ["abc", "-1", "01", "1.5"]) {
        assert.throws(
            () =>
                loadDeployerFromEnvironment({}, {
                    repoRoot: os.tmpdir(),
                    rpcUrl: "http://127.0.0.1:32002",
                    chainId: 3151908,
                    env: { QNS_PUBLIC_DEV_ACCOUNT: badIndex },
                }),
            /non-negative integer/
        );
    }
});

test("public account selector rejects an out-of-range index", (t) => {
    const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-public-range-"));
    t.after(() => fs.rmSync(packageDir, { recursive: true, force: true }));

    const constantsDir = path.join(
        packageDir,
        "src",
        "prelaunch_data_generator",
        "genesis_constants"
    );
    fs.mkdirSync(constantsDir, { recursive: true });
    fs.writeFileSync(
        path.join(constantsDir, "genesis_constants.star"),
        `new_prefunded_account("Q${"12".repeat(64)}", "${"01".repeat(51)}")\n`
    );

    assert.throws(
        () =>
            loadDeployerFromEnvironment({}, {
                repoRoot: packageDir,
                rpcUrl: "http://127.0.0.1:32002",
                chainId: 3151908,
                env: { QNS_PUBLIC_DEV_ACCOUNT: "5", QRL_PACKAGE_DIR: packageDir },
            }),
        /absent from/
    );
});

test("a seed that is neither hex nor a 34-word mnemonic is rejected", () => {
    assert.throws(
        () =>
            loadDeployerFromEnvironment({}, {
                repoRoot: os.tmpdir(),
                rpcUrl: "http://127.0.0.1:32002",
                chainId: 3151908,
                env: { TESTNET_SEED: "definitely not a seed" },
            }),
        /34-word ML-DSA-87 mnemonic/
    );
});

test("throws when no deployer secret is configured at all", () => {
    assert.throws(
        () =>
            loadDeployerFromEnvironment({}, {
                repoRoot: os.tmpdir(),
                rpcUrl: "http://127.0.0.1:32002",
                chainId: 3151908,
                env: {},
            }),
        /QNS_DEPLOYER_SEED_FILE/
    );
});
