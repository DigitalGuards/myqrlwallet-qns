// Adapted from the QuantaPool deployer loader (GPL-3.0).
// QRL 2.0 uses 34-word ML-DSA-87 mnemonics and 51-byte extended seeds.
//
// Deployer sources, in this order:
//   QNS_PUBLIC_DEV_ACCOUNT   a published development account by index (local networks only)
//   QNS_DEPLOYER_SEED_FILE   a file with the seed, or the --seed-file argument of a script
//   TESTNET_SEED             the seed itself in the environment
// On a pinned public network no script signs with a published development account,
// whatever the source: such an account must never own or administer QNS there.
const fs = require("fs");
const path = require("path");

const { MLDSA87 } = require("@theqrl/wallet.js");
const { GENESIS_PATTERN, PUBLIC_GENESIS, RETIRED_CHAIN_IDS, isPublicGenesis } = require("./networkIdentity");
const { PUBLISHED_DEV_ACCOUNTS } = require("./publicDevAccounts");

const MNEMONIC_WORDS = 34;
const EXTENDED_SEED_HEX_LENGTH = 102;
const DEFAULT_LOCAL_KURTOSIS_CHAIN_ID = 3151908;
const SEED_FILE_ARGUMENT = "--seed-file";

function loadDeployer(web3, secret) {
    const value = secret?.trim() || "";
    const rawHex = value.replace(/^0x/i, "");
    let seedHex;

    if (
        rawHex.length === EXTENDED_SEED_HEX_LENGTH &&
        /^[0-9a-fA-F]+$/.test(rawHex)
    ) {
        seedHex = `0x${rawHex}`;
    } else if (value.split(/\s+/).length === MNEMONIC_WORDS) {
        const wallet = MLDSA87.newWalletFromMnemonic(value);
        seedHex = wallet.getHexExtendedSeed();
    } else {
        throw new Error(
            `Deployer seed must be a ${MNEMONIC_WORDS}-word ML-DSA-87 mnemonic ` +
                `or a ${EXTENDED_SEED_HEX_LENGTH}-character extended-seed hex value.`
        );
    }

    const account = web3.qrl.accounts.seedToAccount(seedHex);
    web3.qrl.accounts.wallet.add(account);
    if (
        web3.qrl.wallet &&
        web3.qrl.wallet !== web3.qrl.accounts.wallet &&
        typeof web3.qrl.wallet.add === "function"
    ) {
        web3.qrl.wallet.add(seedHex);
    }
    return account;
}

const PREFUNDED_ACCOUNT_PATTERN =
    /new_prefunded_account\(\s*"(Q[0-9a-fA-F]{128})",\s*"([0-9a-fA-F]{102})",?\s*\)/g;

function parsePublicDevSeeds(source) {
    return [...source.matchAll(PREFUNDED_ACCOUNT_PATTERN)].map((match) => match[2]);
}

function parsePublicDevAddresses(source) {
    return [...source.matchAll(PREFUNDED_ACCOUNT_PATTERN)].map((match) => match[1]);
}

function isLoopbackRpcUrl(rpcUrl) {
    let parsed;
    try {
        parsed = new URL(rpcUrl);
    } catch {
        return false;
    }
    return ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
}

function publicDevChainId(env = process.env) {
    const value = env.QNS_PUBLIC_DEV_CHAIN_ID?.trim();
    if (!value) {
        return DEFAULT_LOCAL_KURTOSIS_CHAIN_ID;
    }
    if (!/^(0|[1-9][0-9]*)$/.test(value)) {
        throw new Error("QNS_PUBLIC_DEV_CHAIN_ID must be a positive decimal integer");
    }
    const chainId = Number(value);
    if (!Number.isSafeInteger(chainId) || chainId <= 0) {
        throw new Error("QNS_PUBLIC_DEV_CHAIN_ID must be a positive safe integer");
    }
    return chainId;
}

function packageConstantsPath(repoRoot, env) {
    const packageDir = env.QRL_PACKAGE_DIR
        ? path.resolve(env.QRL_PACKAGE_DIR)
        : path.resolve(repoRoot, "..", "qrl-package");
    return path.join(
        packageDir,
        "src",
        "prelaunch_data_generator",
        "genesis_constants",
        "genesis_constants.star"
    );
}

function loadPublicDevSeed(repoRoot, accountIndex, env = process.env) {
    if (!/^(0|[1-9][0-9]*)$/.test(accountIndex)) {
        throw new Error("QNS_PUBLIC_DEV_ACCOUNT must be a non-negative integer");
    }

    const constantsPath = packageConstantsPath(repoRoot, env);
    const seeds = parsePublicDevSeeds(fs.readFileSync(constantsPath, "utf8"));
    const index = Number(accountIndex);
    if (!seeds[index]) {
        throw new Error(
            `Public development account #${index} is absent from ${constantsPath}`
        );
    }
    return seeds[index];
}

/** The published development accounts: the list in this repository plus a local package copy, if any. */
function publishedDevAccounts(repoRoot, env = process.env) {
    const addresses = new Set(PUBLISHED_DEV_ACCOUNTS.map((address) => address.toLowerCase()));
    let source = null;
    try {
        source = fs.readFileSync(packageConstantsPath(repoRoot, env), "utf8");
    } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    }
    if (source !== null) {
        for (const address of parsePublicDevAddresses(source)) addresses.add(address.toLowerCase());
    }
    return addresses;
}

function isPublishedDevAccount(address, repoRoot, env = process.env) {
    if (typeof address !== "string") return false;
    const hex = address.replace(/^(?:Q|q|0x)/, "").toLowerCase();
    return publishedDevAccounts(repoRoot, env).has(`q${hex}`);
}

/**
 * Splits `--seed-file <path>` or `--seed-file=<path>` off a script's arguments.
 * @returns {{ seedFile: string | undefined, rest: string[] }}
 */
function takeSeedFileArgument(argv) {
    const rest = [];
    let seedFile;
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index];
        let value;
        if (argument === SEED_FILE_ARGUMENT) {
            value = argv[++index];
        } else if (argument.startsWith(`${SEED_FILE_ARGUMENT}=`)) {
            value = argument.slice(SEED_FILE_ARGUMENT.length + 1);
        } else {
            rest.push(argument);
            continue;
        }
        if (typeof value !== "string" || !value.trim() || value.startsWith("--")) {
            throw new Error(`${SEED_FILE_ARGUMENT} needs the path of the deployer seed file`);
        }
        if (seedFile !== undefined) throw new Error(`Give ${SEED_FILE_ARGUMENT} once`);
        seedFile = value;
    }
    return { seedFile, rest };
}

/** The seed file named by the argument or by QNS_DEPLOYER_SEED_FILE. Two different files are refused. */
function selectSeedFile(env = process.env, argument = undefined) {
    const fromEnvironment = env.QNS_DEPLOYER_SEED_FILE?.trim() || undefined;
    if (argument !== undefined && fromEnvironment !== undefined &&
        path.resolve(argument) !== path.resolve(fromEnvironment)) {
        throw new Error(`${SEED_FILE_ARGUMENT} and QNS_DEPLOYER_SEED_FILE name different files`);
    }
    return argument ?? fromEnvironment;
}

/** Reads a seed file that only its owner can read. The value never appears in an error. */
function readSeedFile(filePath, label = "deployer seed file") {
    const resolved = path.resolve(filePath);
    // One descriptor for the checks and the read, so a path swapped between them cannot
    // hand over another file. Non-blocking, so a named pipe is refused without waiting.
    let fd;
    try {
        fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    } catch (error) {
        throw new Error(`Cannot read the ${label} ${resolved}: ${error.code ?? "unreadable"}`);
    }
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) throw new Error(`The ${label} ${resolved} is not a regular file`);
        if ((stat.mode & 0o077) !== 0) {
            throw new Error(
                `The ${label} ${resolved} is readable by other users; restrict it with chmod 600`
            );
        }
        if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
            throw new Error(`The ${label} ${resolved} belongs to another user`);
        }
        return fs.readFileSync(fd, "utf8");
    } finally {
        fs.closeSync(fd);
    }
}

// A pinned public network is told by its verified block 0. Its chain id alone does not tell
// it apart from a local copy, and a tunnelled node has a loopback URL.
function publicNetworkFor(options) {
    const { chainId, genesisHash } = options;
    if (PUBLIC_GENESIS[Number(chainId)] !== undefined && !GENESIS_PATTERN.test(genesisHash ?? "")) {
        throw new Error(
            `Chain ${Number(chainId)} needs the verified genesis hash before a key is loaded`
        );
    }
    return isPublicGenesis(genesisHash);
}

function refusePublishedAccount(account, options, env, role) {
    if (publicNetworkFor(options) && isPublishedDevAccount(account.address, options.repoRoot, env)) {
        throw new Error(
            `The ${role} is a published development account. Its seed is public, so it must ` +
                "never own or administer QNS on this network. Use the operator's own key."
        );
    }
    return account;
}

function loadDeployerFromEnvironment(web3, options) {
    const { repoRoot, rpcUrl, chainId, env = process.env } = options;
    const publicNetwork = publicNetworkFor(options);
    const publicDevAccount = env.QNS_PUBLIC_DEV_ACCOUNT?.trim();
    const seedFile = selectSeedFile(env, options.seedFile);
    if (publicDevAccount && seedFile !== undefined) {
        throw new Error("Choose one deployer: QNS_PUBLIC_DEV_ACCOUNT or a seed file");
    }
    if (publicDevAccount) {
        const expectedChainId = publicDevChainId(env);
        if (
            publicNetwork ||
            RETIRED_CHAIN_IDS.includes(Number(chainId)) ||
            !isLoopbackRpcUrl(rpcUrl) ||
            Number(chainId) !== expectedChainId
        ) {
            throw new Error(
                "QNS_PUBLIC_DEV_ACCOUNT is restricted to the local Kurtosis network " +
                    `(loopback RPC URL, chain ${expectedChainId})`
            );
        }
        const seed = loadPublicDevSeed(repoRoot, publicDevAccount, env);
        return loadDeployer(web3, seed);
    }

    if (seedFile !== undefined) {
        return refusePublishedAccount(loadDeployer(web3, readSeedFile(seedFile)), options, env, "deployer");
    }

    if (env.TESTNET_SEED?.trim()) {
        return refusePublishedAccount(loadDeployer(web3, env.TESTNET_SEED), options, env, "deployer");
    }

    throw new Error(
        "Set QNS_DEPLOYER_SEED_FILE (or pass --seed-file <path>), set TESTNET_SEED, or select " +
            "a published local Kurtosis account with QNS_PUBLIC_DEV_ACCOUNT"
    );
}

function loadBehaviorCounterparty(web3, options) {
    const env = options.env || process.env;
    const secondFile = env.QNS_BEHAVIOR_SECOND_SEED_FILE?.trim();
    if (secondFile) {
        publicNetworkFor(options);
        return refusePublishedAccount(
            loadDeployer(web3, readSeedFile(secondFile, "counterparty seed file")),
            options,
            env,
            "counterparty"
        );
    }
    if (env.QNS_BEHAVIOR_SECOND_SEED?.trim()) {
        publicNetworkFor(options);
        return refusePublishedAccount(loadDeployer(web3, env.QNS_BEHAVIOR_SECOND_SEED), options, env, "counterparty");
    }
    if (!env.QNS_PUBLIC_DEV_ACCOUNT?.trim()) {
        throw new Error(
            "Set QNS_BEHAVIOR_SECOND_SEED_FILE or QNS_BEHAVIOR_SECOND_SEED for the owned test counterparty"
        );
    }
    return loadDeployerFromEnvironment(web3, {
        ...options,
        seedFile: undefined,
        env: {
            ...env,
            QNS_DEPLOYER_SEED_FILE: undefined,
            QNS_PUBLIC_DEV_ACCOUNT: env.QNS_BEHAVIOR_SECOND_ACCOUNT || "1",
        },
    });
}

module.exports = {
    isLoopbackRpcUrl,
    isPublishedDevAccount,
    loadDeployer,
    loadDeployerFromEnvironment,
    loadBehaviorCounterparty,
    loadPublicDevSeed,
    parsePublicDevAddresses,
    parsePublicDevSeeds,
    publicDevChainId,
    readSeedFile,
    selectSeedFile,
    takeSeedFileArgument,
};
