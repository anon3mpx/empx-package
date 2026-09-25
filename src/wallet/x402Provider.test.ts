// ─── x402Provider — unit tests ────────────────────────────────────────────────
//
// Drives the full provider → 402 → sign → retry path against a mocked HTTP
// transport (FetchRequest.registerGetUrl), so no live endpoint or funds are
// needed.  The QuickNode-shaped fixture mirrors a real 402 captured from
// https://x402.quicknode.com/base-mainnet.

import {
  FetchRequest,
  JsonRpcProvider,
  Wallet,
  toUtf8Bytes,
  toUtf8String,
  verifyTypedData,
  type FetchGetUrlFunc,
  type GetUrlResponse,
} from "ethers";
import {
  createX402Provider,
  parsePaymentRequired,
  quicknodeX402Endpoint,
  selectPaymentRequirements,
  PRESET_X402_ENDPOINTS,
  type PaymentPayload,
  type PaymentRequired,
  type X402PaymentInfo,
} from "./x402Provider.js";
import { createRouter } from "../router.js";

let pass = 0;
let fail = 0;
const failures: string[] = [];

function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(
      () => { pass++; console.log(`  ✓ ${name}`); },
      (e: any) => { fail++; failures.push(`${name}: ${e.message}`); console.log(`  ✗ ${name} — ${e.message}`); },
    );
}

function assertEq<T>(actual: T, expected: T, label = "") {
  if (actual !== expected) throw new Error(`${label ? label + ": " : ""}expected ${String(expected)}, got ${String(actual)}`);
}

function assert(cond: unknown, message: string) {
  if (!cond) throw new Error(message);
}

async function assertRejects(fn: () => Promise<unknown>, match: string): Promise<any> {
  try {
    await fn();
  } catch (e: any) {
    if (!String(e.message).includes(match)) throw new Error(`threw "${e.message}" but expected match "${match}"`);
    return e;
  }
  throw new Error("expected rejection, none happened");
}

function assertThrows(fn: () => void, match: string) {
  try {
    fn();
  } catch (e: any) {
    if (!String(e.message).includes(match)) throw new Error(`threw "${e.message}" but expected match "${match}"`);
    return;
  }
  throw new Error("expected throw, none happened");
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

const PAY_TO = "0xF46394adDdA95A3d5bCC1124605E3d15D204623C";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

/** Trimmed copy of QuickNode's live v2 challenge. */
const QUICKNODE_CHALLENGE: PaymentRequired = {
  x402Version: 2,
  resource: { url: "https://x402.quicknode.com/base-mainnet", mimeType: "application/json" },
  accepts: [
    // credit bundle, per-request, Circle Gateway nanopayment — Base Sepolia
    { scheme: "exact", network: "eip155:84532", amount: "1000000", payTo: PAY_TO, maxTimeoutSeconds: 60, asset: BASE_SEPOLIA_USDC, extra: { name: "USDC", version: "2" } },
    { scheme: "exact", network: "eip155:84532", amount: "1000", payTo: PAY_TO, maxTimeoutSeconds: 60, asset: BASE_SEPOLIA_USDC, extra: { name: "USDC", version: "2" } },
    { scheme: "exact", network: "eip155:84532", amount: "100", payTo: PAY_TO, maxTimeoutSeconds: 604900, asset: BASE_SEPOLIA_USDC, extra: { name: "GatewayWalletBatched", version: "1", verifyingContract: "0x0077777d7EBA4688BDeF3E311b846F25870A19B9" } },
    // same three — Base mainnet
    { scheme: "exact", network: "eip155:8453", amount: "10000000", payTo: PAY_TO, maxTimeoutSeconds: 60, asset: BASE_USDC, extra: { name: "USD Coin", version: "2" } },
    { scheme: "exact", network: "eip155:8453", amount: "1000", payTo: PAY_TO, maxTimeoutSeconds: 60, asset: BASE_USDC, extra: { name: "USD Coin", version: "2" } },
    { scheme: "exact", network: "eip155:8453", amount: "100", payTo: PAY_TO, maxTimeoutSeconds: 604900, asset: BASE_USDC, extra: { name: "GatewayWalletBatched", version: "1", verifyingContract: "0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE" } },
    // non-EVM option must be ignored
    { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: "1000", payTo: "2LWbc9Mi6dRUrdEHBttoNS4udDtH1A4xwBdm1EKqcT57", maxTimeoutSeconds: 60, asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", extra: { feePayer: "CPZSjRmyfTS95UjQD8ZdeTEWbQvW9QvEXnn6aGP7yyMN" } },
  ],
  extensions: { "quicknode-session": { info: { expirySeconds: 3600 } } },
};

const V1_CHALLENGE = {
  x402Version: 1,
  error: "Payment required",
  accepts: [
    { scheme: "exact", network: "base-sepolia", maxAmountRequired: "1000", asset: BASE_SEPOLIA_USDC, payTo: PAY_TO, resource: "https://rpc.example/x402", description: "rpc", mimeType: "application/json", maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" } },
  ],
};

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const unb64 = (s: string) => Buffer.from(s, "base64").toString("utf8");

const TX_HASH = "0x" + "ab".repeat(32);

interface MockCall { headers: Record<string, string>; method: string }

/**
 * Install a mock HTTP transport.  `respond` gets the parsed request and the
 * call index and returns status + headers (+ optional raw body); JSON-RPC
 * success bodies are generated automatically for 200s.
 */
function mockTransport(
  respond: (call: MockCall, index: number) => { status: number; headers?: Record<string, string>; body?: string },
): MockCall[] {
  const calls: MockCall[] = [];
  const getUrl: FetchGetUrlFunc = async (req): Promise<GetUrlResponse> => {
    const rpc = JSON.parse(toUtf8String(req.body!));
    const headers: Record<string, string> = {};
    for (const [k, v] of req) headers[k.toLowerCase()] = v;
    const call = { headers, method: rpc.method };
    calls.push(call);
    const r = respond(call, calls.length - 1);
    const result = rpc.method === "eth_chainId" ? "0x2105" : "0x10";
    const body = r.body ?? (r.status === 200 ? JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }) : "{}");
    return { statusCode: r.status, statusMessage: "", headers: r.headers ?? {}, body: toUtf8Bytes(body) };
  };
  FetchRequest.registerGetUrl(getUrl);
  return calls;
}

const quicknode402 = () => ({ status: 402, headers: { "payment-required": b64(JSON.stringify(QUICKNODE_CHALLENGE)) } });
const settled = () => ({
  status: 200,
  headers: { "payment-response": b64(JSON.stringify({ success: true, transaction: TX_HASH, network: "eip155:8453" })) },
});

function decodePayload(header: string): PaymentPayload {
  return JSON.parse(unb64(header));
}

async function run() {
  console.log("\nx402Provider — unit tests\n");

  const defaultGetUrl = FetchRequest.createGetUrlFunc();
  const wallet = new Wallet("0x" + "11".repeat(32)); // burner, never funded
  const endpoint = quicknodeX402Endpoint(8453);

  // ─── Factory + presets ─────────────────────────────────────────────────────

  await test("createX402Provider requires endpoint", () => {
    assertThrows(() => createX402Provider({ endpoint: "", paymentSigner: wallet }), "endpoint");
  });

  await test("createX402Provider requires paymentSigner", () => {
    assertThrows(() => createX402Provider({ endpoint, paymentSigner: undefined as any }), "paymentSigner");
  });

  await test("createX402Provider returns a JsonRpcProvider", () => {
    assert(createX402Provider({ endpoint, paymentSigner: wallet }) instanceof JsonRpcProvider, "expected JsonRpcProvider");
  });

  await test("quicknodeX402Endpoint maps chain IDs to QuickNode slugs", () => {
    assertEq(PRESET_X402_ENDPOINTS.QUICKNODE, "https://x402.quicknode.com");
    assertEq(quicknodeX402Endpoint(8453), "https://x402.quicknode.com/base-mainnet");
    assertEq(quicknodeX402Endpoint(137), "https://x402.quicknode.com/matic-mainnet");
    assertThrows(() => quicknodeX402Endpoint(369), "No QuickNode x402 endpoint");
  });

  // ─── Challenge parsing ─────────────────────────────────────────────────────

  await test("parses v2 challenge from PAYMENT-REQUIRED header", () => {
    const parsed = parsePaymentRequired({ "payment-required": b64(JSON.stringify(QUICKNODE_CHALLENGE)) }, null);
    assertEq(parsed?.x402Version, 2);
    assertEq(parsed?.accepts.length, QUICKNODE_CHALLENGE.accepts.length);
  });

  await test("falls back to the body for v1 challenges", () => {
    const parsed = parsePaymentRequired({}, toUtf8Bytes(JSON.stringify(V1_CHALLENGE)));
    assertEq(parsed?.x402Version, 1);
  });

  await test("returns null for unparseable challenges", () => {
    assertEq(parsePaymentRequired({ "payment-required": "not base64 json" }, toUtf8Bytes("<html>")), null);
  });

  // ─── Option selection ──────────────────────────────────────────────────────

  await test("picks the per-request option, skipping credit bundles and nanopayments", () => {
    const sel = selectPaymentRequirements(QUICKNODE_CHALLENGE, [8453], 10_000n);
    assertEq(sel.amount, "1000");
    assertEq(sel.chainId, 8453);
    assertEq(sel.requirements.asset, BASE_USDC);
  });

  await test("respects paymentChainIds preference order", () => {
    assertEq(selectPaymentRequirements(QUICKNODE_CHALLENGE, [84532, 8453], 10_000n).chainId, 84532);
    assertEq(selectPaymentRequirements(QUICKNODE_CHALLENGE, [8453, 84532], 10_000n).chainId, 8453);
  });

  await test("refuses options above maxPaymentPerCallRaw", () => {
    assertThrows(() => selectPaymentRequirements(QUICKNODE_CHALLENGE, [8453], 999n), "maxPaymentPerCallRaw is 999");
  });

  await test("errors when no option is on a funded chain", () => {
    assertThrows(() => selectPaymentRequirements(QUICKNODE_CHALLENGE, [42161], 10_000n), "no supported payment option");
  });

  await test("skips permit2 options", () => {
    const permit2Only: PaymentRequired = {
      x402Version: 2,
      accepts: [{ ...QUICKNODE_CHALLENGE.accepts[4], extra: { name: "USD Coin", version: "2", assetTransferMethod: "permit2" } }],
    };
    assertThrows(() => selectPaymentRequirements(permit2Only, [8453], 10_000n), "no supported payment option");
  });

  // ─── End-to-end through JsonRpcProvider ────────────────────────────────────

  await test("v2: pays once, retries with a valid PAYMENT-SIGNATURE, reports settlement", async () => {
    const calls = mockTransport((_c, i) => (i === 0 ? quicknode402() : settled()));
    const payments: X402PaymentInfo[] = [];
    const provider = createX402Provider({ endpoint, chainId: 8453, paymentSigner: wallet, onPayment: (p) => payments.push(p) });

    assertEq(await provider.getBlockNumber(), 16, "block number");
    assertEq(calls.length, 2, "HTTP calls");
    assert(!calls[0].headers["payment-signature"], "first call must be unpaid");

    const payload = decodePayload(calls[1].headers["payment-signature"]);
    assertEq(payload.x402Version, 2);
    assertEq(payload.accepted?.amount, "1000");
    assertEq(payload.accepted?.network, "eip155:8453");
    assertEq(payload.resource?.url, QUICKNODE_CHALLENGE.resource!.url);
    assert(payload.extensions?.["quicknode-session"], "extensions must be echoed");

    const auth = payload.payload.authorization;
    assertEq(auth.from, wallet.address);
    assertEq(auth.to, PAY_TO);
    assertEq(auth.value, "1000");
    assert(/^0x[0-9a-f]{64}$/.test(auth.nonce), "nonce must be 32 random bytes");
    assertEq(Number(auth.validBefore) - Number(auth.validAfter), 660, "validity window");

    const recovered = verifyTypedData(
      { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: BASE_USDC },
      {
        TransferWithAuthorization: [
          { name: "from", type: "address" }, { name: "to", type: "address" },
          { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
        ],
      },
      auth,
      payload.payload.signature,
    );
    assertEq(recovered, wallet.address, "signature signer");

    assertEq(payments.length, 1, "onPayment calls");
    assertEq(payments[0].amount, "1000");
    assertEq(payments[0].settlement?.transaction, TX_HASH);
  });

  await test("each call signs a fresh nonce", async () => {
    const calls = mockTransport((c) => (c.headers["payment-signature"] ? settled() : quicknode402()));
    const provider = createX402Provider({ endpoint, chainId: 8453, paymentSigner: wallet });
    await provider.getBlockNumber();
    await provider.send("eth_gasPrice", []);
    const nonces = calls.filter((c) => c.headers["payment-signature"]).map((c) => decodePayload(c.headers["payment-signature"]).payload.authorization.nonce);
    assertEq(nonces.length, 2);
    assert(nonces[0] !== nonces[1], "nonces must differ");
  });

  await test("rejected payment fails after ONE retry — never pays twice", async () => {
    const rejected = { success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:8453" };
    const calls = mockTransport((_c, i) =>
      i === 0 ? quicknode402() : { status: 402, headers: { ...quicknode402().headers, "payment-response": b64(JSON.stringify(rejected)) } },
    );
    const provider = createX402Provider({ endpoint, chainId: 8453, paymentSigner: wallet });
    const err = await assertRejects(() => provider.getBlockNumber(), "insufficient_funds");
    assertEq(err.code, "X402_PAYMENT_FAILED");
    assertEq(calls.length, 2, "HTTP calls");
  });

  await test("v1: reads body challenge and retries with X-PAYMENT", async () => {
    const calls = mockTransport((_c, i) => (i === 0 ? { status: 402, body: JSON.stringify(V1_CHALLENGE) } : { status: 200 }));
    const provider = createX402Provider({ endpoint: "https://rpc.example/x402", chainId: 84532, paymentChainIds: [84532], paymentSigner: wallet });
    await provider.getBlockNumber();
    assertEq(calls.length, 2);
    const payload = decodePayload(calls[1].headers["x-payment"]);
    assertEq(payload.x402Version, 1);
    assertEq(payload.scheme, "exact");
    assertEq(payload.network, "base-sepolia");
    assertEq(payload.payload.authorization.value, "1000");
    assert(!calls[1].headers["payment-signature"], "v1 must not send PAYMENT-SIGNATURE");
  });

  await test("dryRun reports the selected option without signing", async () => {
    const calls = mockTransport(() => quicknode402());
    const provider = createX402Provider({ endpoint, chainId: 8453, paymentSigner: wallet, dryRun: true });
    const err = await assertRejects(() => provider.getBlockNumber(), "[dryRun] would pay 1000");
    assertEq(err.code, "X402_PAYMENT_FAILED");
    assertEq(calls.length, 1, "HTTP calls");
  });

  await test("non-402 responses pass through unpaid", async () => {
    const calls = mockTransport(() => ({ status: 200 }));
    const provider = createX402Provider({ endpoint, chainId: 8453, paymentSigner: wallet });
    await provider.getBlockNumber();
    assertEq(calls.length, 1);
    assert(!calls[0].headers["payment-signature"], "must not pay without a 402");
  });

  await test("chainId pins the network — no paid eth_chainId probes", async () => {
    const calls = mockTransport(() => ({ status: 200 }));
    const provider = createX402Provider({ endpoint, chainId: 8453, paymentSigner: wallet });
    await provider.getBlockNumber();
    await provider.getBlockNumber();
    assertEq(calls.filter((c) => c.method === "eth_chainId").length, 0, "eth_chainId calls");
  });

  await test("router surfaces payment failures as X402_PAYMENT_FAILED, not a retryable NO_ROUTE_FOUND", async () => {
    mockTransport(() => quicknode402());
    const provider = createX402Provider({ endpoint, chainId: 8453, paymentSigner: wallet, maxPaymentPerCallRaw: 1n });
    const router = createRouter(8453, provider);
    const err = await assertRejects(
      () => router.getTradeInfo("1000000", BASE_USDC, "0x4200000000000000000000000000000000000006"),
      "maxPaymentPerCallRaw",
    );
    assertEq(err.code, "X402_PAYMENT_FAILED");
    assertEq(err.retryable, false);
  });

  FetchRequest.registerGetUrl(defaultGetUrl);

  // ─── Summary ───────────────────────────────────────────────────────────────

  console.log(`\n${pass}/${pass + fail} tests passed`);
  if (fail) {
    console.log("\nFAILURES:");
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

run();
