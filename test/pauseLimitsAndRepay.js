const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

const setup = require("./utils/setup");

const usdc6 = (x) => ethers.parseUnits(x, 6);
const weth18 = (x) => ethers.parseUnits(x, 18);

async function impersonate(addr) {
    await network.provider.send("hardhat_impersonateAccount", [addr]);
    await network.provider.send("hardhat_setBalance", [addr, "0x1000000000000000000"]);
    return ethers.getSigner(addr);
}

async function fund(token, who, pair, amount) {
    await token.mint(who.address, amount);
    await token.connect(who).approve(pair.target, ethers.MaxUint256);
}

/// Deploys a minimal ISwapper stand-in (no mock swapper exists in contracts/mocks/) whose runtime code
/// mints `_amountAssetOutMin` of `assetAddress` (MockERC20.mint) to `msg.sender` (the pair) and returns
/// an ABI-encoded empty `uint256[]`.
async function deployMockSwapper(assetAddress) {
    const [signer] = await ethers.getSigners();
    const assetHex = assetAddress.toLowerCase().replace(/^0x/, "").padStart(40, "0");
    const mintSelector = ethers.id("mint(address,uint256)").slice(2, 10); // 40c10f19
    // Runtime bytecode (68 bytes = 0x44):
    //   0x00: PUSH4 mintSel; PUSH1 0xe0; SHL; PUSH0; MSTORE               // mem[0x00..0x03] = mint selector
    //   0x0a: CALLER; PUSH1 0x04; MSTORE                                  // mem[0x04..0x23] = msg.sender (pair)
    //   0x0e: PUSH1 0x24; CALLDATALOAD; PUSH1 0x24; MSTORE                // mem[0x24..0x43] = amountOutMin
    //   0x14: PUSH0; PUSH0; PUSH1 0x44; PUSH0; PUSH0; PUSH20 asset; GAS; CALL
    //   0x31: PUSH1 0x37; JUMPI; PUSH0; PUSH0; REVERT
    //   0x37: JUMPDEST
    //   0x38: PUSH1 0x20; PUSH0; MSTORE; PUSH0; PUSH1 0x20; MSTORE        // empty uint256[]
    //   0x40: PUSH1 0x40; PUSH0; RETURN
    const rt =
        "63" + mintSelector + "60e01b5f52" +
        "33600452" +
        "602435602452" +
        "5f5f60445f5f73" + assetHex + "5af1" +
        "6037575f5ffd5b" +
        "60205f525f60205260405ff3";
    const len = (rt.length / 2).toString(16).padStart(2, "0");
    const init = `0x60${len}600c60003960${len}6000f3${rt}`;
    const rc = await (await signer.sendTransaction({ data: init })).wait();
    expect(await ethers.provider.getCode(rc.contractAddress)).to.equal(`0x${rt}`);
    return rc.contractAddress;
}

async function deployPairFixture() {
    const core = await setup.deployCore();
    const LIR = await ethers.getContractFactory("LinearInterestRate");
    const interestRate = await LIR.deploy("zero", 80000, 0, 0, 0);

    const { mockTokens } = await setup.deployMockTokens(["USDC", "WETH"], [6, 18]);
    const usdc = mockTokens.USDC;
    const weth = mockTokens.WETH;

    const wethFeed = await setup.deployMockChainlinkOracle((2400n * 10n ** 8n).toString());
    const usdcFeed = await setup.deployMockChainlinkOracle((10n ** 8n).toString());
    const { oracle } = await setup.deployOracle({
        baseToken: weth.target,
        quoteToken: usdc.target,
        chainlinkMultiplyAddress: wethFeed.target,
        chainlinkDivideAddress: usdcFeed.target,
        maxOracleDelay: "1000000",
        timelockAddress: core.timelock.target,
        name: "pauseLimitsAndRepay",
    });

    await weth.mint(core.lightlendPairDeployer.target, weth18("1"));
    const pairAddress = await setup.deployPair({
        lightlendPairRegistry: core.lightlendPairRegistry.target,
        lightlendPairDeployerAddress: core.lightlendPairDeployer.target,
        assetTokenAddress: weth.target,
        collateralTokenAddress: usdc.target,
        interestRateAddress: interestRate.target,
        oracleAddress: oracle.target,
        maxOracleDeviation: "5000",
        fullUtilizationRate: "9500000000",
        maxLTV: "75000",
        cleanLiquidationFee: "10000",
        protocolLiquidationFee: "1000",
    });
    const pair = (await ethers.getContractFactory("LightlendPair")).attach(pairAddress);

    const signers = await ethers.getSigners();
    const [, , , , lender, borrower] = signers;
    const owner = await impersonate(await pair.owner());
    const timelock = await impersonate(await pair.timelockAddress());
    const breaker = await impersonate(await pair.circuitBreakerAddress());

    return { core, pair, usdc, weth, lender, borrower, owner, timelock, breaker };
}

describe("Pause limits restoration and repayAssetWithCollateral pause check", function () {
    describe("Fix 1: unpause() restores configured deposit and borrow limits", function () {
        it("1. pause() then unpause() restores setDepositLimit(A) and setBorrowLimit(B) and enforces both caps", async function () {
            const { pair, usdc, weth, lender, borrower, owner, breaker } = await loadFixture(deployPairFixture);
            const A = weth18("5");
            const B = weth18("2");

            await pair.connect(owner).setDepositLimit(A);
            await pair.connect(owner).setBorrowLimit(B);
            expect(await pair.depositLimit()).to.equal(A);
            expect(await pair.borrowLimit()).to.equal(B);
            expect(await pair.configuredDepositLimit()).to.equal(A);
            expect(await pair.configuredBorrowLimit()).to.equal(B);

            await pair.connect(breaker).pause();
            expect(await pair.depositLimit()).to.equal(0n);
            expect(await pair.borrowLimit()).to.equal(0n);
            expect(await pair.configuredDepositLimit()).to.equal(A);
            expect(await pair.configuredBorrowLimit()).to.equal(B);

            await pair.connect(owner).unpause();
            expect(await pair.depositLimit()).to.equal(A);
            expect(await pair.borrowLimit()).to.equal(B);

            // Deposit above A must still revert ExceedsDepositLimit; deposit within A succeeds
            const seed = (await pair.totalAsset()).amount;
            await fund(weth, lender, pair, weth18("10"));
            await expect(
                pair.connect(lender).deposit(A - seed + 1n, lender.address)
            ).to.be.revertedWithCustomError(pair, "ExceedsDepositLimit");
            await pair.connect(lender).deposit(A - seed, lender.address);

            // Borrow above B must still revert ExceedsBorrowLimit; borrow within B succeeds
            await fund(usdc, borrower, pair, usdc6("50000"));
            await pair.connect(borrower).addCollateral(usdc6("50000"), borrower.address);
            await expect(
                pair.connect(borrower).borrowAsset(B + 1n, 0n, borrower.address)
            ).to.be.revertedWithCustomError(pair, "ExceedsBorrowLimit");
            await pair.connect(borrower).borrowAsset(B, 0n, borrower.address);
        });

        it("2. pair whose limits were never set restores type(uint256).max on pause()/unpause()", async function () {
            const { pair, owner, breaker } = await loadFixture(deployPairFixture);

            expect(await pair.depositLimit()).to.equal(ethers.MaxUint256);
            expect(await pair.borrowLimit()).to.equal(ethers.MaxUint256);
            expect(await pair.configuredDepositLimit()).to.equal(ethers.MaxUint256);
            expect(await pair.configuredBorrowLimit()).to.equal(ethers.MaxUint256);

            await pair.connect(breaker).pause();
            expect(await pair.depositLimit()).to.equal(0n);
            expect(await pair.borrowLimit()).to.equal(0n);

            await pair.connect(owner).unpause();
            expect(await pair.depositLimit()).to.equal(ethers.MaxUint256);
            expect(await pair.borrowLimit()).to.equal(ethers.MaxUint256);
            expect(await pair.configuredDepositLimit()).to.equal(ethers.MaxUint256);
            expect(await pair.configuredBorrowLimit()).to.equal(ethers.MaxUint256);
        });

        it("3. pauseBorrow() then unpause() restores configured borrow limit; same for pauseDeposit()", async function () {
            const { pair, owner, breaker } = await loadFixture(deployPairFixture);
            const A = weth18("10");
            const B = weth18("4");

            await pair.connect(owner).setDepositLimit(A);
            await pair.connect(owner).setBorrowLimit(B);

            await pair.connect(breaker).pauseBorrow();
            expect(await pair.borrowLimit()).to.equal(0n);
            expect(await pair.depositLimit()).to.equal(A);

            await pair.connect(owner).unpause();
            expect(await pair.borrowLimit()).to.equal(B);
            expect(await pair.depositLimit()).to.equal(A);

            await pair.connect(breaker).pauseDeposit();
            expect(await pair.depositLimit()).to.equal(0n);
            expect(await pair.borrowLimit()).to.equal(B);

            await pair.connect(owner).unpause();
            expect(await pair.depositLimit()).to.equal(A);
            expect(await pair.borrowLimit()).to.equal(B);
        });

        it("4. setBorrowLimit(C) and setDepositLimit(D) called during a pause take effect immediately and unpause() keeps them", async function () {
            const { pair, owner, breaker } = await loadFixture(deployPairFixture);
            const A = weth18("10");
            const B = weth18("4");
            const C = weth18("7");
            const D = weth18("12");

            await pair.connect(owner).setDepositLimit(A);
            await pair.connect(owner).setBorrowLimit(B);

            await pair.connect(breaker).pause();
            expect(await pair.borrowLimit()).to.equal(0n);
            expect(await pair.depositLimit()).to.equal(0n);

            await pair.connect(owner).setBorrowLimit(C);
            expect(await pair.borrowLimit()).to.equal(C);
            expect(await pair.depositLimit()).to.equal(0n);

            await pair.connect(owner).setDepositLimit(D);
            expect(await pair.depositLimit()).to.equal(D);

            await pair.connect(owner).unpause();
            expect(await pair.borrowLimit()).to.equal(C);
            expect(await pair.depositLimit()).to.equal(D);
        });

        it("5. two pause() calls in a row followed by unpause() still restore configured limits", async function () {
            const { pair, owner, breaker } = await loadFixture(deployPairFixture);
            const A = weth18("8");
            const B = weth18("3");

            await pair.connect(owner).setDepositLimit(A);
            await pair.connect(owner).setBorrowLimit(B);

            await pair.connect(breaker).pause();
            await pair.connect(breaker).pause();
            expect(await pair.depositLimit()).to.equal(0n);
            expect(await pair.borrowLimit()).to.equal(0n);

            await pair.connect(owner).unpause();
            expect(await pair.depositLimit()).to.equal(A);
            expect(await pair.borrowLimit()).to.equal(B);
        });

        it("6. after revokeBorrowLimitAccessControl(X) and revokeDepositLimitAccessControl(Y), pause() and unpause() leave limits at X / Y", async function () {
            const { pair, owner, timelock, breaker } = await loadFixture(deployPairFixture);
            const A = weth18("10");
            const B = weth18("4");
            const X = weth18("2");
            const Y = weth18("6");

            await pair.connect(owner).setDepositLimit(A);
            await pair.connect(owner).setBorrowLimit(B);

            await pair.connect(timelock).revokeBorrowLimitAccessControl(X);
            await pair.connect(timelock).revokeDepositLimitAccessControl(Y);
            expect(await pair.borrowLimit()).to.equal(X);
            expect(await pair.depositLimit()).to.equal(Y);

            await pair.connect(breaker).pause();
            expect(await pair.borrowLimit()).to.equal(X);
            expect(await pair.depositLimit()).to.equal(Y);

            await pair.connect(owner).unpause();
            expect(await pair.borrowLimit()).to.equal(X);
            expect(await pair.depositLimit()).to.equal(Y);
        });
    });

    describe("Fix 2: repayAssetWithCollateral honours pauseRepay", function () {
        it("reverts with RepayPaused while repay is paused, and succeeds normally once unpaused", async function () {
            const { pair, usdc, weth, lender, borrower, owner, breaker } = await loadFixture(deployPairFixture);

            await fund(weth, lender, pair, weth18("10"));
            await pair.connect(lender).deposit(weth18("10"), lender.address);

            await fund(usdc, borrower, pair, usdc6("10000"));
            await pair.connect(borrower).borrowAsset(weth18("1"), usdc6("5000"), borrower.address);

            const mockSwapper = await deployMockSwapper(weth.target);
            await pair.connect(owner).setSwapper(mockSwapper, true);

            const sharesBefore = await pair.userBorrowShares(borrower.address);
            const collBefore = await pair.userCollateralBalance(borrower.address);

            await pair.connect(breaker).pauseRepay(true);
            expect(await pair.isRepayPaused()).to.equal(true);

            // Both repay paths must revert with RepayPaused
            await expect(
                pair.connect(borrower).repayAssetWithCollateral(
                    mockSwapper,
                    usdc6("1200"),
                    weth18("0.5"),
                    [usdc.target, weth.target]
                )
            ).to.be.revertedWithCustomError(pair, "RepayPaused");

            expect(await pair.userBorrowShares(borrower.address)).to.equal(sharesBefore);
            expect(await pair.userCollateralBalance(borrower.address)).to.equal(collBefore);

            // Unpause repay: existing behaviour is unchanged
            await pair.connect(owner).pauseRepay(false);
            expect(await pair.isRepayPaused()).to.equal(false);

            await pair.connect(borrower).repayAssetWithCollateral(
                mockSwapper,
                usdc6("1200"),
                weth18("0.5"),
                [usdc.target, weth.target]
            );
            expect(await pair.userBorrowShares(borrower.address)).to.be.lt(sharesBefore);
            expect(await pair.userCollateralBalance(borrower.address)).to.equal(collBefore - usdc6("1200"));
        });

        it("reverts with RepayPaused before swapper validation when paused, and BadSwapper when unpaused", async function () {
            const { pair, usdc, weth, lender, borrower, owner, breaker } = await loadFixture(deployPairFixture);

            await fund(weth, lender, pair, weth18("10"));
            await pair.connect(lender).deposit(weth18("10"), lender.address);
            await fund(usdc, borrower, pair, usdc6("10000"));
            await pair.connect(borrower).borrowAsset(weth18("1"), usdc6("5000"), borrower.address);

            const unwhitelisted = ethers.Wallet.createRandom().address;
            await pair.connect(breaker).pauseRepay(true);

            await expect(
                pair.connect(borrower).repayAssetWithCollateral(
                    unwhitelisted,
                    usdc6("100"),
                    0n,
                    [usdc.target, weth.target]
                )
            ).to.be.revertedWithCustomError(pair, "RepayPaused");

            await pair.connect(owner).pauseRepay(false);

            await expect(
                pair.connect(borrower).repayAssetWithCollateral(
                    unwhitelisted,
                    usdc6("100"),
                    0n,
                    [usdc.target, weth.target]
                )
            ).to.be.revertedWithCustomError(pair, "BadSwapper");
        });

        it("checks isRepayPaused before _addInterest()", async function () {
            const { pair, usdc, weth, borrower, timelock, breaker } = await loadFixture(deployPairFixture);

            // Replace rateContract with a no-code address so _addInterest() would revert on the next timestamp
            await pair.connect(timelock).setRateContract(ethers.Wallet.createRandom().address);
            await time.increase(10);

            await pair.connect(breaker).pauseRepay(true);

            await expect(
                pair.connect(borrower).repayAssetWithCollateral(
                    ethers.Wallet.createRandom().address,
                    0n,
                    0n,
                    [usdc.target, weth.target]
                )
            ).to.be.revertedWithCustomError(pair, "RepayPaused");
        });
    });
});
