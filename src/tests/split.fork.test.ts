import assert from "node:assert/strict";
import { ethers } from "ethers";
import {
  CHAINS,
  CHAIN_IDS,
  createRouter,
} from "../index.js";
import { getMulticallVersion } from "../core/splitMulticall.js";
import {
  SplitSafetyError,
  validateSplitPortfolio,
} from "../core/splitSafety.js";
import { ARBITRUM_FORK_FIXTURE } from "./fixtures/arbitrumFork.js";
import {
  ARBITRUM_SPLIT_SWAP_FAILURE,
  ARBITRUM_SPLIT_SWAP_FAILURE_PATH,
} from "./fixtures/arbitrumSplitSwapFailure.js";
import { setSplitRoutingEnabledForTesting } from "../core/splitFeature.js";

// Split routing is disabled in releases (src/core/splitFeature.ts); this
// manual suite re-enables it in-process to exercise the dormant implementation.
setSplitRoutingEnabledForTesting(true);

const ERC20_ABI = [
  "function approve(address spender,uint256 amount) returns (bool)",
  "function allowance(address owner,address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
];

function requireLocalForkUrl(): string {
  const raw = process.env[ARBITRUM_FORK_FIXTURE.rpcEnv];
  if (!raw) {
    throw new Error(
      `${ARBITRUM_FORK_FIXTURE.rpcEnv} is required; start the pinned Anvil fork documented in README.md`,
    );
  }
  const parsed = new URL(raw);
  const loopback = parsed.hostname === "127.0.0.1"
    || parsed.hostname === "localhost"
    || parsed.hostname === "::1"
    || parsed.hostname === "[::1]";
  if (!loopback) {
    throw new Error(
      `${ARBITRUM_FORK_FIXTURE.rpcEnv} must point to loopback Anvil, got ${parsed.hostname}`,
    );
  }
  return raw;
}

function sumMinimumOutput(
  splits: NonNullable<Awaited<ReturnType<ReturnType<typeof createRouter>["splitSwap"]>>["splits"]>,
): bigint {
  return splits.reduce((sum, leg) => sum + BigInt(leg.minAmountOut), 0n);
}

function assertCapturedFailureRejected(): void {
  const amountIn = BigInt(ARBITRUM_SPLIT_SWAP_FAILURE.amountIn);
  let remaining = amountIn;
  const legs = ARBITRUM_SPLIT_SWAP_FAILURE.sharesBps.map((share, index) => {
    const gross = index === ARBITRUM_SPLIT_SWAP_FAILURE.sharesBps.length - 1
      ? remaining
      : amountIn * BigInt(share) / 10_000n;
    remaining -= gross;
    return {
      amountIn: gross,
      expectedOut: 1n,
      amounts: [gross, gross, 1n, 1n],
      path: [...ARBITRUM_SPLIT_SWAP_FAILURE_PATH],
      adapters: [...ARBITRUM_SPLIT_SWAP_FAILURE.adapterSequence],
    };
  });

  assert.throws(
    () => validateSplitPortfolio({
      requestedAmountIn: amountIn,
      tokenIn: ARBITRUM_SPLIT_SWAP_FAILURE.tokenIn,
      tokenOut: ARBITRUM_SPLIT_SWAP_FAILURE.tokenOut,
      legs,
    }),
    (error: unknown) => error instanceof SplitSafetyError
      && error.code === "TOKEN_CYCLE",
    "captured cyclic duplicate shape must be rejected before submission",
  );
}

async function run(): Promise<void> {
  const rpcUrl = requireLocalForkUrl();
  const provider = new ethers.JsonRpcProvider(
    rpcUrl,
    ARBITRUM_FORK_FIXTURE.chainId,
    { staticNetwork: true },
  );
  const chainConfig = CHAINS[CHAIN_IDS.ARBITRUM];
  const previousEnablement = chainConfig.SPLIT_EXECUTION_ENABLED;
  let snapshotId: string | undefined;
  let impersonating = false;

  try {
    const [clientVersion, network, initialBlock] = await Promise.all([
      provider.send("web3_clientVersion", []),
      provider.getNetwork(),
      provider.getBlockNumber(),
    ]);
    assert.match(String(clientVersion), /anvil/i, "fork RPC must identify as Anvil");
    assert.equal(network.chainId, BigInt(ARBITRUM_FORK_FIXTURE.chainId));
    assert.equal(
      initialBlock,
      ARBITRUM_FORK_FIXTURE.blockNumber,
      "fork must start at the permanent pinned block",
    );
    assert.equal(
      chainConfig.SPLIT_EXECUTION_ENABLED,
      true,
      "Arbitrum split execution is enabled in the SDK registry",
    );

    const [routerCode, multicallCode, multicallVersion] = await Promise.all([
      provider.getCode(chainConfig.ROUTER_ADDRESS),
      provider.getCode(ARBITRUM_FORK_FIXTURE.multicall),
      getMulticallVersion(provider, ARBITRUM_FORK_FIXTURE.multicall),
    ]);
    assert.notEqual(routerCode, "0x", "underlying router bytecode is present");
    assert.notEqual(multicallCode, "0x", "multicall bytecode is present");
    assert.equal(multicallVersion, 1, "pinned Arbitrum multicall is V1");

    snapshotId = String(await provider.send("evm_snapshot", []));
    await provider.send("anvil_impersonateAccount", [ARBITRUM_FORK_FIXTURE.holder]);
    impersonating = true;
    await provider.send("anvil_setBalance", [
      ARBITRUM_FORK_FIXTURE.holder,
      ethers.toQuantity(ethers.parseEther("10")),
    ]);

    const signer = await provider.getSigner(ARBITRUM_FORK_FIXTURE.holder);
    const usdc = new ethers.Contract(ARBITRUM_FORK_FIXTURE.tokenIn, ERC20_ABI, signer);
    const weth = new ethers.Contract(ARBITRUM_FORK_FIXTURE.tokenOut, ERC20_ABI, provider);
    const holderBalance = BigInt(await usdc["balanceOf"](ARBITRUM_FORK_FIXTURE.holder));
    assert.ok(
      holderBalance >= ARBITRUM_FORK_FIXTURE.quoteAmounts.at(-1)!,
      "pinned holder has enough USDC for every candidate amount",
    );

    const router = createRouter(CHAIN_IDS.ARBITRUM, provider);

    let selectedAmount: bigint | undefined;
    for (const amount of ARBITRUM_FORK_FIXTURE.quoteAmounts) {
      const preview = await router.quoteSplitSwap(
        amount,
        ARBITRUM_FORK_FIXTURE.tokenIn,
        ARBITRUM_FORK_FIXTURE.tokenOut,
        ARBITRUM_FORK_FIXTURE.holder,
        {
          routing: "auto",
          maxSplits: 3,
          minSavingsBps: 0,
          slippageBps: 300,
        },
      );
      if (preview.routing === "split") {
        selectedAmount = amount;
        break;
      }
    }
    assert.ok(selectedAmount, "pinned fork must expose a beneficial distinct-route split");

    const approval = await usdc["approve"](
      ARBITRUM_FORK_FIXTURE.multicall,
      selectedAmount,
    );
    await approval.wait();
    assert.equal(
      BigInt(await usdc["allowance"](
        ARBITRUM_FORK_FIXTURE.holder,
        ARBITRUM_FORK_FIXTURE.multicall,
      )),
      selectedAmount,
      "post-approval allowance is exact",
    );

    const prepared = await router.splitSwap(
      selectedAmount,
      ARBITRUM_FORK_FIXTURE.tokenIn,
      ARBITRUM_FORK_FIXTURE.tokenOut,
      ARBITRUM_FORK_FIXTURE.holder,
      {
        routing: "split",
        sender: ARBITRUM_FORK_FIXTURE.holder,
        maxSplits: 3,
        minSavingsBps: 0,
        slippageBps: 300,
      },
    );
    assert.equal(prepared.routing, "split");
    assert.ok(prepared.splits && prepared.splits.length >= 2);
    const routeIds = prepared.splits.map((leg) => leg.routeId);
    assert.ok(routeIds.every((routeId): routeId is string => Boolean(routeId)));
    assert.equal(new Set(routeIds).size, routeIds.length, "executed route IDs are distinct");
    assert.equal(prepared.calldata.to.toLowerCase(), ARBITRUM_FORK_FIXTURE.multicall.toLowerCase());
    assert.equal(prepared.validation?.valid, true, "prepared batch passed sender-aware validation");

    const revalidation = await router.validateSplitSwap(
      prepared,
      ARBITRUM_FORK_FIXTURE.holder,
    );
    assert.equal(revalidation.valid, true, "prepared batch revalidates immediately before send");

    const [inputBefore, outputBefore, multicallInputBefore, multicallOutputBefore] =
      await Promise.all([
        usdc["balanceOf"](ARBITRUM_FORK_FIXTURE.holder),
        weth["balanceOf"](ARBITRUM_FORK_FIXTURE.holder),
        usdc["balanceOf"](ARBITRUM_FORK_FIXTURE.multicall),
        weth["balanceOf"](ARBITRUM_FORK_FIXTURE.multicall),
      ]).then((values) => values.map(BigInt));

    const transaction = await signer.sendTransaction({
      to: prepared.calldata.to,
      data: prepared.calldata.data,
      value: BigInt(prepared.calldata.value),
    });
    const receipt = await transaction.wait();
    assert.equal(receipt?.status, 1, "local atomic multicall succeeds");

    const [inputAfter, outputAfter, multicallInputAfter, multicallOutputAfter] =
      await Promise.all([
        usdc["balanceOf"](ARBITRUM_FORK_FIXTURE.holder),
        weth["balanceOf"](ARBITRUM_FORK_FIXTURE.holder),
        usdc["balanceOf"](ARBITRUM_FORK_FIXTURE.multicall),
        weth["balanceOf"](ARBITRUM_FORK_FIXTURE.multicall),
      ]).then((values) => values.map(BigInt));

    assert.equal(inputBefore - inputAfter, selectedAmount, "input accounting is exact");
    assert.ok(
      outputAfter - outputBefore >= sumMinimumOutput(prepared.splits),
      "recipient output delta meets aggregate minimum",
    );
    assert.equal(multicallInputAfter, multicallInputBefore, "multicall retains no input residue");
    assert.equal(multicallOutputAfter, multicallOutputBefore, "multicall retains no output residue");

    assertCapturedFailureRejected();

    // Exact approval is consumed. If a fresh preview still finds a split, the
    // executable auto flow must reject every candidate at the common allowance
    // gate and return the ordinary SDK route.
    assert.equal(
      BigInt(await usdc["allowance"](
        ARBITRUM_FORK_FIXTURE.holder,
        ARBITRUM_FORK_FIXTURE.multicall,
      )),
      0n,
      "exact split allowance is consumed",
    );
    const postExecutionPreview = await router.quoteSplitSwap(
      selectedAmount,
      ARBITRUM_FORK_FIXTURE.tokenIn,
      ARBITRUM_FORK_FIXTURE.tokenOut,
      ARBITRUM_FORK_FIXTURE.holder,
      { routing: "auto", maxSplits: 3, minSavingsBps: 0, slippageBps: 300 },
    );
    assert.equal(postExecutionPreview.routing, "split", "fallback proof begins with a split candidate");
    const automaticFallback = await router.splitSwap(
      selectedAmount,
      ARBITRUM_FORK_FIXTURE.tokenIn,
      ARBITRUM_FORK_FIXTURE.tokenOut,
      ARBITRUM_FORK_FIXTURE.holder,
      {
        routing: "auto",
        sender: ARBITRUM_FORK_FIXTURE.holder,
        maxSplits: 3,
        minSavingsBps: 0,
        slippageBps: 300,
      },
    );
    assert.equal(automaticFallback.routing, "single", "failed split validation falls back safely");
    assert.notEqual(
      automaticFallback.calldata.to.toLowerCase(),
      ARBITRUM_FORK_FIXTURE.multicall.toLowerCase(),
      "fallback targets the ordinary router",
    );

    console.log(JSON.stringify({
      chainId: ARBITRUM_FORK_FIXTURE.chainId,
      forkBlock: ARBITRUM_FORK_FIXTURE.blockNumber,
      multicallVersion,
      selectedAmount: selectedAmount.toString(),
      splitCount: prepared.splits.length,
      routeIds,
      gasEstimate: revalidation.gasEstimate,
      transactionHash: transaction.hash,
    }, null, 2));
    console.log("split.fork: pinned local atomic execution proof passed");
  } finally {
    chainConfig.SPLIT_EXECUTION_ENABLED = previousEnablement;
    if (impersonating) {
      await provider.send("anvil_stopImpersonatingAccount", [
        ARBITRUM_FORK_FIXTURE.holder,
      ]).catch(() => undefined);
    }
    if (snapshotId !== undefined) {
      await provider.send("evm_revert", [snapshotId]).catch(() => undefined);
    }
    provider.destroy();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
