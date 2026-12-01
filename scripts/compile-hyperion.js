// Compile the canonical Hyperion sources with hypc.
// Walks contracts/hyperion/ and compiles each deployable top-level contract,
// emitting ABI + bytecode to build/hyperion/ with a manifest.json.
//
// Adapted from the QuantaPool Hyperion compile script (GPL-3.0).
// Differences: walks nested dirs and supports a DEPLOYABLE allowlist so we
// skip interface-only / abstract files.

const fs = require("fs");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");
const {
    HYPERION_CODEGEN_MODE,
    compilerCodegenArgs,
    createArtifactManifest,
    parseCompilerVersion,
    readHyperionToolchain,
    resolveCompilerPath,
    verifyPinnedCompiler,
} = require("./lib/hyperionArtifacts");

const repoRoot = path.join(__dirname, "..");
const hyperionRoot = path.join(repoRoot, "contracts", "hyperion");
const artifactsDir = path.join(repoRoot, "build", "hyperion");
const DEFAULT_COMPILER_COMMAND = path.join(repoRoot, "..", "hyperion", "build", "hypc", "hypc");
const COMPILER_ENV_KEYS = ["PATH", "LD_LIBRARY_PATH", "TMPDIR", "TMP", "TEMP", "LC_ALL", "LANG"];

// Run hypc with an allowlisted environment so secrets such as TESTNET_SEED never reach the compiler.
// The allowlist covers the compile and lint scripts. The semantic runner and the formal script still pass the full environment.
function compilerEnv(env = process.env) {
    const clean = {};
    for (const key of COMPILER_ENV_KEYS) {
        if (env[key] !== undefined) clean[key] = env[key];
    }
    return clean;
}

// Top-level deployable contracts (relative paths under contracts/hyperion/).
// Interfaces/abstract files compile as transitive deps but are not listed here.
const DEPLOYABLE = [
    "vendored/registry/QNSRegistry.hyp",
    "vendored/root/Root.hyp",
    "vendored/reverseRegistrar/ReverseRegistrar.hyp",
    "registry/FIFSQRLRegistrar.hyp",
    "registry/QRLRegistrarController.hyp",
    "resolvers/QRLPublicResolver.hyp",
    "crypto/QRLSignatureVerifier.hyp",
];

function ensureCompilerAvailable({
    compilerCommand =
        process.env.HYPERION_COMPILER || process.env.HYPC_BIN || DEFAULT_COMPILER_COMMAND,
    toolchain = readHyperionToolchain(),
} = {}) {
    const compilerBinary = resolveCompilerPath(compilerCommand);
    const result = spawnSync(compilerBinary, ["--version"], { encoding: "utf8", env: compilerEnv() });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        throw new Error((result.stderr || result.stdout || "hypc execution failed").trim());
    }
    // The compiler build determines the precompile slots baked into the
    // builtins, so artifact provenance must record exactly which hypc ran.
    const versionOutput = `${result.stdout || ""}\n${result.stderr || ""}`;
    const compilerVersion = parseCompilerVersion(versionOutput);
    const compilerSha256 = verifyPinnedCompiler({
        compilerPath: compilerBinary,
        compilerVersion,
        toolchain,
    });
    console.log(`hypc: ${compilerBinary} (${compilerVersion})`);
    return { compilerPath: compilerBinary, compilerVersion, compilerSha256 };
}

function clearArtifactsDir() {
    fs.mkdirSync(artifactsDir, { recursive: true });
    for (const f of fs.readdirSync(artifactsDir)) {
        fs.rmSync(path.join(artifactsDir, f), { force: true, recursive: true });
    }
}

function discoverPrimaryContractName(source) {
    const matches = [
        ...source.matchAll(
            /^\s*(?:abstract\s+)?contract\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm
        ),
    ];
    if (matches.length === 0) {
        throw new Error("No contract definition found in Hyperion source.");
    }
    // Last contract declared in the file wins; this matches QuantaPool behaviour.
    return matches[matches.length - 1][1];
}

function compileOne(relHypPath, compilerBinary) {
    const sourcePath = path.join(hyperionRoot, relHypPath);
    if (!fs.existsSync(sourcePath)) {
        throw new Error(`Missing canonical Hyperion source: ${relHypPath}`);
    }
    const source = fs.readFileSync(sourcePath, "utf8");
    const contractName = discoverPrimaryContractName(source);

    console.log(`compile ${relHypPath} -> ${contractName}`);
    const compilerArguments = [
        "--abi",
        "--bin",
        `--base-path=${hyperionRoot}`,
        `--allow-paths=${repoRoot},${hyperionRoot}`,
        "--optimize",
        "--optimize-runs=200",
        ...compilerCodegenArgs(HYPERION_CODEGEN_MODE),
        `--output-dir=${artifactsDir}`,
        "--overwrite",
        sourcePath,
    ];
    execFileSync(
        compilerBinary,
        compilerArguments,
        { stdio: ["ignore", "inherit", "inherit"], env: compilerEnv() }
    );

    return {
        sourceFile: relHypPath,
        contractName,
        abiFile: `${contractName}.abi`,
        binFile: `${contractName}.bin`,
    };
}

function compileAll() {
    const { compilerPath, compilerVersion } = ensureCompilerAvailable();
    clearArtifactsDir();

    const entries = DEPLOYABLE.map((sourcePath) => compileOne(sourcePath, compilerPath));

    const manifest = createArtifactManifest({
        compilerPath,
        compilerVersion,
        hyperionRoot,
        artifactsDir,
        contracts: entries,
        codegenMode: HYPERION_CODEGEN_MODE,
    });
    const manifestPath = path.join(artifactsDir, "manifest.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    console.log(`\nWrote ${manifestPath}`);
    console.log(`Compiled ${entries.length} contract(s).`);
}

if (require.main === module) {
    try {
        compileAll();
    } catch (err) {
        console.error(err.message);
        process.exit(1);
    }
}

module.exports = { DEFAULT_COMPILER_COMMAND, compileAll, compilerEnv, ensureCompilerAvailable };
