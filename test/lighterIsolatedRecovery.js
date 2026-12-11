// S5c fix round 1: the helpers behind the write-ahead crash recovery and the log queries of
// scripts/deploy-lighter-isolated.js (scripts/lighter/recovery.js). The end-to-end interruption
// tests run against the harness (lumina-monorepo harness/deploy/isolated.mjs --recovery-tests).
const { expect } = require("chai");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const hre = require("hardhat");
const { ethers, network, artifacts } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

const R = require("../scripts/lighter/recovery");
const P = require("../scripts/lighter/isolated-params");
const S = require("../scripts/deploy-lighter-isolated");
const { startFaultProxy, remoteProvider } = require("./utils/rpcFaultProxy");

/** A provider whose eth_getLogs refuses ranges wider than `limit` blocks (like a public RPC). */
function rangeLimitedProvider(logs, limit) {
    const calls = [];
    return {
        calls,
        async getLogs({ fromBlock, toBlock }) {
            calls.push([fromBlock, toBlock]);
            if (toBlock - fromBlock + 1 > limit) throw new Error(`block range too large (max ${limit})`);
            return logs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock);
        },
    };
}

describe("Lighter isolated deploy: recovery helpers (S5c)", function () {
    describe("getLogsChunked", function () {
        const logs = [5, 1_234, 9_999, 10_000, 25_001, 40_000].map((b, i) => ({ blockNumber: b, index: i % 2, id: b }));

        it("returns every log of a wide range from an RPC that refuses ranges over N blocks", async function () {
            const provider = rangeLimitedProvider(logs, 1_000);
            const out = await R.getLogsChunked(provider, { address: "0x01" }, 0, 40_000, 5_000);
            expect(out.map((l) => l.id)).to.deep.equal(logs.map((l) => l.id));
            // Ranges were halved below the limit and every block was covered exactly once.
            const ok = provider.calls.filter(([a, b]) => b - a + 1 <= 1_000);
            let next = 0;
            for (const [a, b] of ok) {
                expect(a).to.equal(next);
                next = b + 1;
            }
            expect(next).to.equal(40_001);
        });

        it("a single query when the RPC accepts the range; sorted by block and log index", async function () {
            const shuffled = [{ blockNumber: 7, index: 2 }, { blockNumber: 3, index: 0 }, { blockNumber: 7, index: 1 }];
            const provider = { calls: 0, async getLogs() { this.calls++; return shuffled; } };
            const out = await R.getLogsChunked(provider, {}, 0, 100, 5_000);
            expect(provider.calls).to.equal(1);
            expect(out.map((l) => `${l.blockNumber}:${l.index}`)).to.deep.equal(["3:0", "7:1", "7:2"]);
        });

        it("rethrows once a single-block query is refused", async function () {
            const provider = { async getLogs() { throw new Error("rpc down"); } };
            let err = null;
            try {
                await R.getLogsChunked(provider, {}, 0, 10, 4);
            } catch (e) {
                err = e;
            }
            expect(err?.message).to.equal("rpc down");
        });
    });

    describe("Checkpoint (write-ahead record)", function () {
        let dir;
        let file;
        beforeEach(function () {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), "s5c-cp-"));
            file = path.join(dir, "deploy-checkpoint.json");
            fs.writeFileSync(file, `${JSON.stringify({ environment: "lighter-devnet", chainId: 19529, safeProbe: { queueTx: "0x01" }, exercised: { block: 9 } }, null, 2)}\n`);
        });
        afterEach(function () {
            fs.rmSync(dir, { recursive: true, force: true });
        });

        it("sets, updates and clears isolatedPending and keeps every other key as it was", function () {
            const cp = new R.Checkpoint(file);
            expect(cp.pending).to.equal(null);
            cp.setPending({ step: "create:isolatedTimelock", nonce: 7 });
            cp.updatePending({ hash: "0xabc" });
            expect(cp.pending).to.deep.equal({ step: "create:isolatedTimelock", nonce: 7, hash: "0xabc" });
            const data = JSON.parse(fs.readFileSync(file, "utf8"));
            expect(data.safeProbe).to.deep.equal({ queueTx: "0x01" });
            expect(data.exercised).to.deep.equal({ block: 9 });
            cp.clearPending();
            expect(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")))).to.deep.equal(["environment", "chainId", "safeProbe", "exercised"]);
        });

        it("refuses a second record while one is pending", function () {
            const cp = new R.Checkpoint(file);
            cp.setPending({ step: "a" });
            expect(() => cp.setPending({ step: "b" })).to.throw(/already exists/);
        });

        it("refuses to change a key that is not isolated* (S4c's records stay untouched)", function () {
            const cp = new R.Checkpoint(file);
            const before = fs.readFileSync(file, "utf8");
            const data = cp.read();
            expect(() => cp.write({ ...data, safeProbe: { queueTx: "0x02" } })).to.throw(/non-isolated checkpoint key safeProbe/);
            expect(fs.readFileSync(file, "utf8")).to.equal(before);
            cp.write({ ...data, isolatedSafeHandover: [] });
            expect(cp.read().safeProbe).to.deep.equal({ queueTx: "0x01" });
        });

        it("in no-op mode refuses to write at all", function () {
            const before = fs.readFileSync(file, "utf8");
            const cp = new R.Checkpoint(file, { noop: true });
            expect(() => cp.setPending({ step: "a" })).to.throw(/no-op mode/);
            expect(fs.readFileSync(file, "utf8")).to.equal(before);
        });
    });

    describe("findTxByNonce", function () {
        const deployer = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
        const tx = (nonce, from = deployer, block = 12) => ({ from, nonce, blockNumber: block, hash: `0x${nonce}` });
        const provider = {
            async getTransaction(hash) {
                return hash === "0x5" ? tx(5) : null;
            },
            async getBlockNumber() {
                return 14;
            },
            async getBlock(n) {
                return { prefetchedTransactions: n === 12 ? [tx(4, "0x0000000000000000000000000000000000000001"), tx(4)] : [] };
            },
        };

        it("by the recorded hash, else by scanning blocks from the record's block", async function () {
            expect((await R.findTxByNonce(provider, { deployer, nonce: 5, hash: "0x5", fromBlock: 10 })).hash).to.equal("0x5");
            expect((await R.findTxByNonce(provider, { deployer, nonce: 4, fromBlock: 10 })).from).to.equal(deployer);
            expect(await R.findTxByNonce(provider, { deployer, nonce: 6, fromBlock: 10 })).to.equal(null);
        });
    });

    it("isContractRevert: a contract revert (ethers or JSON-RPC execution error), never a transport error", function () {
        expect(R.isContractRevert({ code: "CALL_EXCEPTION" })).to.equal(true);
        expect(R.isContractRevert({ name: "ProviderError", code: 3, message: "execution reverted", data: "0x" })).to.equal(true);
        expect(R.isContractRevert({ code: -32000, message: "execution reverted" })).to.equal(true);
        expect(R.isContractRevert({ code: -32000, message: "header not found" })).to.equal(false);
        expect(R.isContractRevert({ code: "ECONNREFUSED", message: "connect ECONNREFUSED 127.0.0.1:8545" })).to.equal(false);
        expect(R.isContractRevert({ code: "NETWORK_ERROR" })).to.equal(false);
        expect(R.isContractRevert({ code: "TIMEOUT" })).to.equal(false);
        expect(R.isContractRevert(new Error("socket hang up"))).to.equal(false);
    });
});

// lighter-devnet-live-v1 L6 (spec 4.7): the script's own reconciliation (reconcilePending) and its
// publication (publishCreate, publishPair) on the in-process network. Records are written and sent
// as the script's deploy() and send() write and send them; the manifest holds the fields recovery reads.
describe("Lighter isolated deploy: recovery rules for a pending record (spec 4.7)", function () {
    const HEAD = "c".repeat(40); // the commit the records were planned from (the script passes git HEAD)
    const SEED = 25_000_000n;
    const SCRIPT = require.resolve("../scripts/deploy-lighter-isolated");
    let dir;

    beforeEach(function () {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "l6-recovery-"));
    });
    afterEach(function () {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    /** A deploy checkpoint as the core deploy leaves it (S4c's keys), for one test. */
    function checkpoint() {
        const file = path.join(dir, "deploy-checkpoint.json");
        fs.writeFileSync(file, `${JSON.stringify({ environment: "lighter-devnet", safeProbe: { queueTx: "0x01" } }, null, 2)}\n`);
        return new R.Checkpoint(file);
    }
    /** The manifest fields recovery and publication use, nothing published yet. */
    async function manifest() {
        const entry = () => ({ address: null, codehash: null });
        return {
            environment: "lighter-devnet",
            chainId: Number((await ethers.provider.getNetwork()).chainId),
            contracts: { isolatedWhitelist: entry(), pairUsdcWeth: entry(), pairWethUsdc: entry() },
            markets: { isolated: [{ name: "USDC/WETH", pair: null }, { name: "WETH/USDC", pair: null }] },
        };
    }
    /** The manifest on disk, written by the script's ManifestFile (the monorepo validator is not part of these tests). */
    function manifestFile(m) {
        const file = path.join(dir, "manifest.json");
        fs.writeFileSync(file, `${JSON.stringify(m, null, 2)}\n`);
        return new S.ManifestFile({ loadManifest() {}, validateManifest() {} }, file, "harness");
    }
    const ctx = (cp, m, deployer, provider) => ({ checkpoint: cp, m, deployer: deployer.address, head: HEAD, beforeSend: () => {}, ...(provider ? { provider } : {}) });
    const codehash = async (address) => ethers.keccak256(await ethers.provider.getCode(address));
    const nonceOf = (signer, tag = "latest") => ethers.provider.getTransactionCount(signer.address, tag);
    const marketOf = (m) => m.markets.isolated.find((x) => x.name === "USDC/WETH");
    async function rejection(promise) {
        try {
            await promise;
        } catch (err) {
            return err;
        }
        throw new Error("expected recovery to stop, it went on");
    }
    async function baseRecord(deployer, step, label) {
        return {
            step,
            label,
            sourceCommit: HEAD,
            chainId: Number((await ethers.provider.getNetwork()).chainId),
            deployer: deployer.address,
            nonce: await nonceOf(deployer),
            fromBlock: await ethers.provider.getBlockNumber(),
        };
    }

    /**
     * A CREATE as deploy() sends it: the write-ahead record, the transaction at its nonce, then its
     * hash. `send: false` stops after the record (a crash at before-send).
     */
    async function recordedCreate(cp, deployer, key, name, { send = true, fees = {} } = {}) {
        const request = await (await ethers.getContractFactory(name, deployer)).getDeployTransaction();
        const rec = { ...(await baseRecord(deployer, `create:${key}`, `deploy ${name}`)), kind: "create", key, contractName: name, dataHash: ethers.keccak256(request.data) };
        rec.expectedAddress = ethers.getCreateAddress({ from: deployer.address, nonce: rec.nonce });
        cp.setPending(rec);
        if (!send) return cp.pending;
        const tx = await deployer.sendTransaction({ ...request, nonce: rec.nonce, ...fees });
        cp.updatePending({ hash: tx.hash });
        return cp.pending;
    }

    /** A pair deploy() as send(..., { keep: true, expectAddress: true }) sends it; returns the record and the receipt. */
    async function recordedPairDeploy(cp, deployer, pd, configData, { send = true } = {}) {
        const data = pd.interface.encodeFunctionData("deploy", [configData]);
        const expected = await pd.connect(deployer).deploy.staticCall(configData);
        const rec = { ...(await baseRecord(deployer, "call:deploy:USDC/WETH", "LightlendPairDeployer.deploy(USDC/WETH)")), kind: "call", to: pd.target, dataHash: ethers.keccak256(data) };
        rec.expectedAddress = ethers.getAddress(expected);
        cp.setPending(rec);
        if (!send) return { rec: cp.pending, receipt: null };
        const tx = await pd.connect(deployer).deploy(configData, { nonce: rec.nonce });
        cp.updatePending({ hash: tx.hash });
        return { rec: cp.pending, receipt: await tx.wait() };
    }

    async function createStack() {
        const [deployer, other] = await ethers.getSigners();
        // Another contract and another deployer transaction, for entries that are not the record's.
        const otherContract = await (await ethers.getContractFactory("LightlendWhitelist", other)).deploy();
        const otherTx = await deployer.sendTransaction({ to: other.address, value: 1n });
        return { deployer, other, otherContract, otherTx };
    }

    async function pairStack() {
        const [deployer, safe] = await ethers.getSigners();
        const Token = await ethers.getContractFactory("MockERC20");
        const usdc = await Token.deploy("USD Coin", "USDC", 6);
        const weth = await Token.deploy("Wrapped Ether", "WETH", 18);
        const oracle = await (await ethers.getContractFactory("MockOracle")).deploy();
        const timelock = await (await ethers.getContractFactory("Timelock")).deploy(safe.address, 172_800);
        const whitelist = await (await ethers.getContractFactory("LightlendWhitelist")).deploy();
        const registry = await (await ethers.getContractFactory("LightlendPairRegistry")).deploy(deployer.address, []);
        const pd = await (await ethers.getContractFactory("LightlendPairDeployer")).deploy({
            circuitBreaker: safe.address,
            comptroller: safe.address,
            timelock: timelock.target,
            lightlendWhitelist: whitelist.target,
            lightlendPairRegistry: registry.target,
        });
        const calc = await (await ethers.getContractFactory("VariableInterestRate")).deploy(...P.rateCalculatorArgs());
        await pd.setCreationCode((await artifacts.readArtifact("LightlendPair")).bytecode);
        await registry.setDeployers([pd.target], true);
        await pd.setSeedAmount(usdc.target, SEED);
        await whitelist.setLightlendDeployerWhitelist([deployer.address], true);
        await usdc.mint(deployer.address, SEED);
        const fundTx = await usdc.transfer(pd.target, SEED);
        const configData = P.encodePairConfig(ethers.AbiCoder.defaultAbiCoder(), {
            asset: usdc.target,
            collateral: weth.target,
            oracle: oracle.target,
            maxOracleDeviation: P.PAIR.maxOracleDeviation,
            rateContract: calc.target,
            fullUtilizationRate: P.PAIR.fullUtilizationRate,
            maxLTV: 75_000n,
            cleanLiquidationFee: 5_000n,
            protocolLiquidationFee: 10_000n,
        });
        return { deployer, pd, calc, fundTx, configData };
    }

    /** The fields recovery reads, as the pair step writes them before it clears the record. */
    async function publishPairFields(m, rec, receipt) {
        m.contracts.pairUsdcWeth = { address: rec.expectedAddress, codehash: await codehash(rec.expectedAddress) };
        marketOf(m).pair = rec.expectedAddress;
        marketOf(m).params = { creationTx: receipt.hash };
    }

    /** What the pair step has read and verified when it publishes (the inputs of the script's publishPair). */
    async function pairFacts(f, rec, receipt) {
        const pair = await ethers.getContractAt("LightlendPair", rec.expectedAddress);
        const logsOf = (c) => receipt.logs.filter((l) => l.address === c.target).map((l) => c.interface.parseLog(l));
        const rateInfo = await pair.exchangeRateInfo();
        return {
            pairAddress: rec.expectedAddress,
            code: await ethers.provider.getCode(rec.expectedAddress),
            rateInfo,
            onChain: { maxOracleDeviation: BigInt(rateInfo.maxOracleDeviation), dirtyLiquidationFee: await pair.dirtyLiquidationFee() },
            config: P.decodePairConfig(ethers.AbiCoder.defaultAbiCoder(), logsOf(f.pd).find((e) => e?.name === "LogDeploy").args.configData),
            seedDeposit: logsOf(pair).find((e) => e?.name === "Deposit"),
            creation: receipt,
            pairDeployerAddress: f.pd.target,
            pair,
            calc: f.calc,
        };
    }

    /** Recovery must stop with the record exactly as it was, and send nothing. */
    async function expectStopKeepingRecord(cp, m, deployer, pattern, provider) {
        const file = fs.readFileSync(cp.file, "utf8");
        const manifestBefore = JSON.stringify(m);
        const nonce = await nonceOf(deployer, "pending");
        const err = await rejection(S.reconcilePending(ctx(cp, m, deployer, provider)));
        expect(err.message).to.match(pattern);
        expect(fs.readFileSync(cp.file, "utf8"), "the pending record is kept as it was").to.equal(file);
        expect(JSON.stringify(m), "the manifest is not changed").to.equal(manifestBefore);
        expect(await nonceOf(deployer, "pending"), "nothing was sent").to.equal(nonce);
        return err;
    }

    /** The script loaded once more with LUMINA_ISOLATED_TEST_CRASH set (it reads the variable when it loads). */
    function scriptWithCrash(point) {
        const cached = require.cache[SCRIPT];
        const before = process.env.LUMINA_ISOLATED_TEST_CRASH;
        process.env.LUMINA_ISOLATED_TEST_CRASH = point;
        delete require.cache[SCRIPT];
        try {
            return require(SCRIPT);
        } finally {
            if (before === undefined) delete process.env.LUMINA_ISOLATED_TEST_CRASH;
            else process.env.LUMINA_ISOLATED_TEST_CRASH = before;
            require.cache[SCRIPT] = cached;
        }
    }
    /** Runs fn with process.exit turned into a throw, so the crash point stops the call and not mocha; returns the exit code. */
    async function crashExit(fn) {
        const exit = process.exit;
        process.exit = (code) => {
            throw Object.assign(new Error(`process.exit(${code})`), { exitCode: code });
        };
        try {
            await fn();
        } catch (err) {
            if (err.exitCode !== undefined) return err.exitCode;
            throw err;
        } finally {
            process.exit = exit;
        }
        throw new Error("the crash point did not fire");
    }
    /** The next run after the crash: files reopened from disk, recovery clears the record, publishes nothing new, sends nothing. */
    async function recoverAfterCrash(manifestPath, checkpointPath, deployer, rec) {
        const cp = new R.Checkpoint(checkpointPath);
        expect(cp.pending, "the crash after the manifest save left the record").to.deep.equal(rec);
        const text = fs.readFileSync(manifestPath, "utf8");
        const m = JSON.parse(text);
        const nonce = await nonceOf(deployer, "pending");
        expect(await S.reconcilePending(ctx(cp, m, deployer))).to.equal(null);
        expect(new R.Checkpoint(checkpointPath).pending, "the record is cleared").to.equal(null);
        expect(JSON.stringify(m), "recovery publishes nothing new").to.equal(JSON.stringify(JSON.parse(text)));
        expect(fs.readFileSync(manifestPath, "utf8"), "the manifest file is unchanged").to.equal(text);
        expect(await nonceOf(deployer, "pending"), "nothing was sent").to.equal(nonce);
        return m;
    }

    describe("rule 1: the record stays (and recovery stops) while the deployer's pending and latest nonces differ", function () {
        it("a recorded CREATE still in the mempool after the wait: stops, keeps the record, sends nothing; once mined it is adopted", async function () {
            const { deployer } = await loadFixture(createStack);
            const cp = checkpoint();
            const m = await manifest();
            let rec;
            await network.provider.send("evm_setAutomine", [false]);
            try {
                rec = await recordedCreate(cp, deployer, "isolatedWhitelist", "LightlendWhitelist");
                expect(await nonceOf(deployer, "pending")).to.equal(rec.nonce + 1);
                expect(await nonceOf(deployer, "latest")).to.equal(rec.nonce);
                await expectStopKeepingRecord(cp, m, deployer, /recovery: the deployer has 1 transaction\(s\) in the mempool/);
                await network.provider.send("evm_mine");
            } finally {
                await network.provider.send("evm_setAutomine", [true]);
            }
            const adopted = await S.reconcilePending(ctx(cp, m, deployer));
            expect(adopted.expectedAddress).to.equal(rec.expectedAddress);
            expect(adopted.receipt.contractAddress).to.equal(rec.expectedAddress);
            // Adoption keeps the record until the contract's checks pass and its entry is published.
            expect(cp.pending).to.deep.equal(rec);
        });
    });

    describe("rule 2: an entry published before the record was cleared is accepted only if address, code hash and receipt match", function () {
        it("a published CREATE that matches the record: the record is cleared without sending", async function () {
            const { deployer } = await loadFixture(createStack);
            const cp = checkpoint();
            const m = await manifest();
            const rec = await recordedCreate(cp, deployer, "isolatedWhitelist", "LightlendWhitelist");
            m.contracts.isolatedWhitelist = { address: rec.expectedAddress, codehash: await codehash(rec.expectedAddress) };
            const manifestBefore = JSON.stringify(m);
            const nonce = await nonceOf(deployer, "pending");
            expect(await S.reconcilePending(ctx(cp, m, deployer))).to.equal(null);
            expect(cp.pending).to.equal(null);
            expect(JSON.stringify(m)).to.equal(manifestBefore);
            expect(await nonceOf(deployer, "pending")).to.equal(nonce);
        });

        const createMismatches = [
            [
                "code hash",
                async (m, rec) => {
                    m.contracts.isolatedWhitelist = { address: rec.expectedAddress, codehash: ethers.keccak256("0x00") };
                },
                /recovery: the manifest already has contracts\.isolatedWhitelist, .*code hash/,
            ],
            [
                "address (another contract, with its own code hash)",
                async (m, rec, f) => {
                    m.contracts.isolatedWhitelist = { address: f.otherContract.target, codehash: await codehash(f.otherContract.target) };
                },
                /recovery: the manifest already has contracts\.isolatedWhitelist, .*address/,
            ],
            [
                "entry, published only in part (code hash set, address null)",
                async (m, rec) => {
                    m.contracts.isolatedWhitelist = { address: null, codehash: await codehash(rec.expectedAddress) };
                },
                /recovery: the manifest already has contracts\.isolatedWhitelist, .*address null/,
            ],
            [
                "receipt (the record names another transaction than the one at its nonce)",
                async (m, rec, f, cp) => {
                    m.contracts.isolatedWhitelist = { address: rec.expectedAddress, codehash: await codehash(rec.expectedAddress) };
                    cp.updatePending({ hash: f.otherTx.hash });
                },
                /recovery: the deployer's transaction at nonce \d+ is 0x[0-9a-f]{64}, not the record's 0x[0-9a-f]{64}/,
            ],
        ];
        for (const [what, tamper, pattern] of createMismatches) {
            it(`a published CREATE whose ${what} does not match the record: stops and keeps the record`, async function () {
                const f = await loadFixture(createStack);
                const cp = checkpoint();
                const m = await manifest();
                const rec = await recordedCreate(cp, f.deployer, "isolatedWhitelist", "LightlendWhitelist");
                await tamper(m, rec, f, cp);
                await expectStopKeepingRecord(cp, m, f.deployer, pattern);
            });
        }

        it("a pair published before the record was cleared (crash between the manifest write and the clear): cleared without sending", async function () {
            const f = await loadFixture(pairStack);
            const cp = checkpoint();
            const m = await manifest();
            const { rec, receipt } = await recordedPairDeploy(cp, f.deployer, f.pd, f.configData);
            await publishPairFields(m, rec, receipt);
            const nonce = await nonceOf(f.deployer, "pending");
            expect(await S.reconcilePending(ctx(cp, m, f.deployer))).to.equal(null);
            expect(cp.pending).to.equal(null);
            expect(await nonceOf(f.deployer, "pending")).to.equal(nonce);
        });

        const pairMismatches = [
            [
                "code hash",
                async (m) => {
                    m.contracts.pairUsdcWeth.codehash = ethers.keccak256("0x00");
                },
                /recovery: the manifest already has contracts\.pairUsdcWeth .*code hash/,
            ],
            [
                "address (the entry names another contract)",
                async (m, f) => {
                    m.contracts.pairUsdcWeth = { address: f.calc.target, codehash: await codehash(f.calc.target) };
                    marketOf(m).pair = f.calc.target;
                },
                /recovery: the manifest already has contracts\.pairUsdcWeth .*address/,
            ],
            [
                "receipt (the manifest's creation transaction is another one)",
                async (m, f) => {
                    marketOf(m).params.creationTx = f.fundTx.hash;
                },
                /recovery: the manifest already has contracts\.pairUsdcWeth .*creation transaction/,
            ],
            [
                "entry, published only in part (addresses null, params.creationTx set)",
                async (m) => {
                    m.contracts.pairUsdcWeth = { address: null, codehash: null };
                    marketOf(m).pair = null;
                },
                /recovery: the manifest already has contracts\.pairUsdcWeth .*address null/,
            ],
        ];
        for (const [what, tamper, pattern] of pairMismatches) {
            it(`a published pair whose ${what} does not match the record: stops and keeps the record`, async function () {
                const f = await loadFixture(pairStack);
                const cp = checkpoint();
                const m = await manifest();
                const { rec, receipt } = await recordedPairDeploy(cp, f.deployer, f.pd, f.configData);
                await publishPairFields(m, rec, receipt);
                await tamper(m, f);
                await expectStopKeepingRecord(cp, m, f.deployer, pattern);
            });
        }
    });

    describe("a record whose transaction was never mined is dropped only while nothing of it is published", function () {
        it("nonce unused, nothing published: the record is dropped (the transaction was never sent)", async function () {
            const { deployer } = await loadFixture(createStack);
            const cp = checkpoint();
            const m = await manifest();
            await recordedCreate(cp, deployer, "isolatedWhitelist", "LightlendWhitelist", { send: false });
            expect(await S.reconcilePending(ctx(cp, m, deployer))).to.equal(null);
            expect(cp.pending).to.equal(null);
        });

        it("nonce unused while the CREATE's entry is published: stops and keeps the record", async function () {
            const f = await loadFixture(createStack);
            const cp = checkpoint();
            const m = await manifest();
            await recordedCreate(cp, f.deployer, "isolatedWhitelist", "LightlendWhitelist", { send: false });
            m.contracts.isolatedWhitelist = { address: f.otherContract.target, codehash: await codehash(f.otherContract.target) };
            await expectStopKeepingRecord(cp, m, f.deployer, /recovery: the manifest already has contracts\.isolatedWhitelist, but the record's transaction \(nonce \d+\) was never mined/);
        });

        it("nonce unused while the pair's market is published in part (only params.creationTx): stops and keeps the record", async function () {
            const f = await loadFixture(pairStack);
            const cp = checkpoint();
            const m = await manifest();
            await recordedPairDeploy(cp, f.deployer, f.pd, f.configData, { send: false });
            marketOf(m).params = { creationTx: f.fundTx.hash };
            await expectStopKeepingRecord(cp, m, f.deployer, /recovery: the manifest already has contracts\.pairUsdcWeth .*was never mined/);
        });
    });

    describe("adoption takes only the record's own transaction and a receipt the node returns", function () {
        it("a replacement (same target and calldata, another hash) mined at the record's nonce: stops and keeps the record", async function () {
            const { deployer } = await loadFixture(createStack);
            const cp = checkpoint();
            const m = await manifest();
            let rec;
            await network.provider.send("evm_setAutomine", [false]);
            try {
                rec = await recordedCreate(cp, deployer, "isolatedWhitelist", "LightlendWhitelist", { fees: { maxFeePerGas: 10n ** 10n, maxPriorityFeePerGas: 10n ** 9n } });
                const request = await (await ethers.getContractFactory("LightlendWhitelist", deployer)).getDeployTransaction();
                const replacement = await deployer.sendTransaction({ ...request, nonce: rec.nonce, maxFeePerGas: 2n * 10n ** 10n, maxPriorityFeePerGas: 2n * 10n ** 9n });
                expect(replacement.hash).to.not.equal(rec.hash);
                await network.provider.send("evm_mine");
            } finally {
                await network.provider.send("evm_setAutomine", [true]);
            }
            expect(await ethers.provider.getTransaction(rec.hash)).to.equal(null); // the recorded one is gone
            await expectStopKeepingRecord(cp, m, deployer, /recovery: the deployer's transaction at nonce \d+ is 0x[0-9a-f]{64}, not the record's/);
        });

        it("a record written without a hash (a stop between the send and the hash update) is still found by the block scan and adopted", async function () {
            const { deployer } = await loadFixture(createStack);
            const cp = checkpoint();
            const m = await manifest();
            const rec = await recordedCreate(cp, deployer, "isolatedWhitelist", "LightlendWhitelist");
            const data = cp.read();
            delete data.isolatedPending.hash;
            cp.write(data);
            const adopted = await S.reconcilePending(ctx(cp, m, deployer));
            expect(adopted.expectedAddress).to.equal(rec.expectedAddress);
            expect(adopted.receipt.contractAddress).to.equal(rec.expectedAddress);
        });

        it("the receipt of the mined transaction is not returned by the node: stops, keeps the record, says so (not a revert)", async function () {
            const { deployer } = await loadFixture(createStack);
            const cp = checkpoint();
            const m = await manifest();
            await recordedCreate(cp, deployer, "isolatedWhitelist", "LightlendWhitelist");
            const proxy = await startFaultProxy(hre);
            try {
                proxy.fail({ method: "eth_getTransactionReceipt", kind: "result", result: null });
                const err = await expectStopKeepingRecord(cp, m, deployer, /recovery: the receipt of 0x[0-9a-f]{64} \(nonce \d+\) is unavailable/, await remoteProvider(hre, proxy.url));
                expect(err.message).to.not.match(/reverted/);
            } finally {
                await proxy.close();
            }
        });

        it("a mined transaction with receipt status 0 is still reported as reverted", async function () {
            const f = await loadFixture(createStack);
            const cp = checkpoint();
            const m = await manifest();
            // A call the record planned, reverting on chain: setting the whitelist from a non-owner.
            const wl = f.otherContract.connect(f.deployer);
            const data = wl.interface.encodeFunctionData("setLightlendDeployerWhitelist", [[f.deployer.address], true]);
            const rec = { ...(await baseRecord(f.deployer, "call:whitelist.add", "LightlendWhitelist.setLightlendDeployerWhitelist")), kind: "call", to: wl.target, dataHash: ethers.keccak256(data) };
            cp.setPending(rec);
            await network.provider.send("evm_setAutomine", [false]);
            try {
                const tx = await f.deployer.sendTransaction({ to: wl.target, data, nonce: rec.nonce, gasLimit: 100_000 });
                cp.updatePending({ hash: tx.hash });
                await network.provider.send("evm_mine");
            } finally {
                await network.provider.send("evm_setAutomine", [true]);
            }
            expect((await ethers.provider.getTransactionReceipt(cp.pending.hash)).status).to.equal(0);
            await expectStopKeepingRecord(cp, m, f.deployer, /recovery: a reverted transaction \(0x[0-9a-f]{64}\) consumed nonce/);
        });
    });

    describe("crash right after the manifest save (LUMINA_ISOLATED_TEST_CRASH=after-save:<step>)", function () {
        it("CREATE: the production publication crashes after save(); reopened from disk, recovery clears the record, publishes nothing new, sends nothing", async function () {
            const { deployer } = await loadFixture(createStack);
            const cp = checkpoint();
            const mf = manifestFile(await manifest());
            const rec = await recordedCreate(cp, deployer, "isolatedWhitelist", "LightlendWhitelist");
            const crashing = scriptWithCrash("after-save:create:isolatedWhitelist");
            const code = await crashExit(() => crashing.publishCreate({ m: mf.data, save: () => mf.save(), checkpoint: cp }, "isolatedWhitelist", rec.expectedAddress));
            expect(code).to.equal(97);
            const m = await recoverAfterCrash(mf.file, cp.file, deployer, rec);
            expect(m.contracts.isolatedWhitelist.address).to.equal(rec.expectedAddress);
        });

        it("pair: the production publication crashes after save(); reopened from disk, recovery clears the record, publishes nothing new, sends nothing", async function () {
            const f = await loadFixture(pairStack);
            const cp = checkpoint();
            const mf = manifestFile(await manifest());
            const { rec, receipt } = await recordedPairDeploy(cp, f.deployer, f.pd, f.configData);
            const facts = await pairFacts(f, rec, receipt);
            const crashing = scriptWithCrash("after-save:call:deploy:USDC/WETH");
            const spec = crashing.PAIRS.find((x) => x.name === "USDC/WETH");
            const code = await crashExit(() => crashing.publishPair({ m: mf.data, save: () => mf.save(), checkpoint: cp }, spec, marketOf(mf.data), facts, rec.step));
            expect(code).to.equal(97);
            const m = await recoverAfterCrash(mf.file, cp.file, f.deployer, rec);
            expect(marketOf(m).pair).to.equal(rec.expectedAddress);
            expect(marketOf(m).params.creationTx).to.equal(receipt.hash);
        });

        it("the after-save crash point is refused off Anvil, as every LUMINA_ISOLATED_TEST_CRASH value", async function () {
            this.timeout(120_000);
            // A stand-in for the monorepo loader and checks module: the run stops before it needs more.
            fs.mkdirSync(path.join(dir, "deployments"));
            fs.mkdirSync(path.join(dir, "scripts", "lib"), { recursive: true });
            const loader = path.join(dir, "deployments", "index.mjs");
            fs.writeFileSync(loader, 'export const resolveSignerSet = () => "live";\nexport function loadManifest() {}\nexport function validateManifest() {}\n');
            fs.writeFileSync(path.join(dir, "scripts", "lib", "checks.mjs"), "export const SAFE_PROXY_RUNTIME_V130 = '0x';\n");
            const cp = checkpoint();
            const mf = manifestFile(await manifest());
            const before = [fs.readFileSync(mf.file, "utf8"), fs.readFileSync(cp.file, "utf8")];
            const env = { ...process.env };
            for (const k of Object.keys(env)) if (k.startsWith("LUMINA_") || k === "HARDHAT_NETWORK") delete env[k];
            Object.assign(env, {
                LUMINA_ISOLATED_PHASE: "deploy",
                LUMINA_MANIFEST: mf.file,
                LUMINA_DEPLOY_CHECKPOINT: cp.file,
                LUMINA_MANIFEST_LOADER: loader,
                LUMINA_ISOLATED_TEST_CRASH: "after-save:create:isolatedTimelock",
            });
            const cli = require.resolve("hardhat/internal/cli/bootstrap");
            const r = spawnSync(process.execPath, [cli, "run", "--no-compile", SCRIPT], { cwd: path.resolve(__dirname, ".."), env, encoding: "utf8" });
            const output = `${r.stdout}${r.stderr}`;
            expect(r.status, output).to.equal(1);
            expect(output).to.match(/LUMINA_ISOLATED_TEST_CRASH is only accepted on an anvil node/);
            expect(output).to.not.match(/TEST CRASH/);
            expect([fs.readFileSync(mf.file, "utf8"), fs.readFileSync(cp.file, "utf8")]).to.deep.equal(before);
        });
    });
});
