const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "../..");
const script = path.join(root, "scripts", "verify-formal.sh");
const { hyperionCommit } = JSON.parse(
    fs.readFileSync(path.join(root, "config", "hyperion-toolchain.json"), "utf8")
);
const skipNoRg = spawnSync("sh", ["-c", "command -v rg"]).status !== 0 && "ripgrep (rg) is not installed";

function runFormal(version, extraEnv = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-formal-test-"));
    try {
        const compiler = path.join(dir, "hypc");
        fs.writeFileSync(
            compiler,
            `#!/bin/sh\necho "hypc, the hyperion compiler commandline interface"\necho "${version}"\n`,
            { mode: 0o755 }
        );
        return spawnSync("bash", [script], {
            cwd: root,
            encoding: "utf8",
            env: { ...process.env, HYPERION_FORMAL_COMPILER: compiler, ...extraEnv },
        });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test("verify-formal rejects a compiler built from another commit or modified tree", { skip: skipNoRg }, () => {
    const wrong = runFormal("Version: 0.2.0-develop.2026.8.27+commit.6f862206.Linux.g++");
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /differs from the pinned Hyperion commit/);

    const dirty = runFormal(`Version: 0.2.0-develop.2026.9.21+commit.${hyperionCommit.slice(0, 8)}.mod.Linux.g++`);
    assert.equal(dirty.status, 1);
    assert.match(dirty.stderr, /modified source tree/);
});

test("verify-formal reports a compiler that cannot start instead of a commit mismatch", { skip: skipNoRg }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-formal-start-"));
    try {
        const compiler = path.join(dir, "hypc");
        fs.writeFileSync(compiler, "#!/bin/sh\necho 'error while loading shared libraries: libz3.so' >&2\nexit 127\n", { mode: 0o755 });
        const result = spawnSync("bash", [script], {
            cwd: root,
            encoding: "utf8",
            env: { ...process.env, HYPERION_FORMAL_COMPILER: compiler },
        });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /could not be started \(exit 127\)/);
        assert.match(result.stderr, /libz3\.so/);
        assert.doesNotMatch(result.stderr, /differs from the pinned/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("verify-formal removes temporary proof output files on failure", { skip: skipNoRg }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qns-formal-tmp-"));
    try {
        const result = runFormal(
            `Version: 0.2.0-develop.2026.9.21+commit.${hyperionCommit.slice(0, 8)}.Linux.g++`,
            { TMPDIR: tmp }
        );
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Formal proof failed/);
        assert.deepEqual(fs.readdirSync(tmp), []);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test("Docker ignore file and qrysm build script exclude repository secrets from Docker build contexts", () => {
    const ignore = fs.readFileSync(path.join(root, ".dockerignore"), "utf8");
    assert.match(ignore, /^\.env$/m);
    assert.match(ignore, /^\.env\.\*$/m);
    const buildScript = fs.readFileSync(path.join(root, "scripts", "build-local-qrysm-images.sh"), "utf8");
    assert.doesNotMatch(buildScript, /"\$\{repo_root\}"\s*$/m);
    assert.match(buildScript, /empty_context_dir/);
});
