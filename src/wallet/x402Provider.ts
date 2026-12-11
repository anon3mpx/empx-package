// ─── x402 RPC Provider Adapter ────────────────────────────────────────────────
//
// Wraps an ethers JsonRpcProvider so every RPC call to an x402 endpoint is
// paid automatically.  Implements the client side of the x402 protocol
// (https://github.com/coinbase/x402/tree/main/specs), versions 1 and 2, for
// the `exact` scheme on EVM networks via EIP-3009 TransferWithAuthorization.
//
// FLOW:
//
//   1. Client sends the JSON-RPC request to the x402 endpoint.
//   2. Server responds 402 with the payment options:
//        v2: base64 JSON in the `PAYMENT-REQUIRED` header (body may mirror it)
//        v1: JSON response body
//   3. Client picks the cheapest EIP-3009 option on one of its payment
//      chains, enforces the per-call cap, and signs a TransferWithAuthorization
//      (client-generated nonce + validity window).
//   4. Client retries ONCE with the signed payload:
//        v2: `PAYMENT-SIGNATURE` header    v1: `X-PAYMENT` header
//   5. Server verifies + settles and returns the RPC result, with a
//      settlement receipt in `PAYMENT-RESPONSE` (v1: `X-PAYMENT-RESPONSE`).
//
// WHO PAYS: the owner of `paymentSigner`.  It must be a key held by software
// (backend, bot, agent) — every RPC call needs a fresh signature, so a
// browser wallet would prompt on every call.
//
// NOT SUPPORTED: Permit2 / ERC-7710 asset transfer methods, Circle Gateway
// nanopayments (`extra.name === "GatewayWalletBatched"`), non-EVM payment
// networks, and session/credit-drawdown auth (SIWX + JWT).  Options using
// these are skipped during selection.

import {
  FetchRequest,
  JsonRpcProvider,
  Network,
  getAddress,
  hexlify,
  isAddress,
  randomBytes,
  toUtf8String,
  type FetchGetUrlFunc,
  type Signer,
} from "ethers";
import { EmpxError } from "../core/errors.js";
import { ERROR_CODES } from "../types.js";

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * One acceptable way to pay, as listed in a 402 response's `accepts` array.
 * v2 uses `amount` + CAIP-2 `network` ("eip155:8453"); v1 uses
 * `maxAmountRequired` + a network name ("base").
 */
export interface PaymentRequirements {
  scheme: string;
  network: string;
  /** v2: amount in atomic token units. */
  amount?: string;
  /** v1: amount in atomic token units. */
  maxAmountRequired?: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  /** For EIP-3009 assets: the token's EIP-712 domain `name` and `version`. */
  extra?: Record<string, unknown>;
  /** v1 only. */
  resource?: string;
  description?: string;
  mimeType?: string;
}

/** @deprecated Renamed to {@link PaymentRequirements} to match the x402 spec. */
export type PaymentRequirement = PaymentRequirements;

/** The decoded 402 challenge. */
export interface PaymentRequired {
  x402Version: number;
  error?: string;
  /** v2 only. */
  resource?: { url: string; description?: string; mimeType?: string };
  accepts: PaymentRequirements[];
  /** v2 only. Echoed back in the payment payload per spec. */
  extensions?: Record<string, unknown>;
}

export interface ExactEvmAuthorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
}

/** Payload sent on the paid retry (`PAYMENT-SIGNATURE` / `X-PAYMENT`). */
export interface PaymentPayload {
  x402Version: number;
  /** v1 only. */
  scheme?: string;
  /** v1 only. */
  network?: string;
  /** v2 only. */
  resource?: PaymentRequired["resource"];
  /** v2 only. */
  accepted?: PaymentRequirements;
  payload: { signature: string; authorization: ExactEvmAuthorization };
  /** v2 only. */
  extensions?: Record<string, unknown>;
}

/** Settlement receipt from `PAYMENT-RESPONSE` / `X-PAYMENT-RESPONSE`. */
export interface SettlementResponse {
  success: boolean;
  transaction: string;
  network: string;
  payer?: string;
  errorReason?: string;
  amount?: string;
}

export interface X402PaymentInfo {
  endpoint: string;
  x402Version: number;
  network: string;
  /** EVM chain ID the payment settles on. */
  paymentChainId: number;
  asset: string;
  amount: string;
  payTo: string;
  payer: string;
  /** Settlement receipt, when the server returned one. */
  settlement?: SettlementResponse;
}

export interface CreateX402ProviderOptions {
  /**
   * x402-enabled RPC endpoint for ONE chain, e.g.
   * `quicknodeX402Endpoint(CHAIN_IDS.BASE)` or
   * `"https://x402.quicknode.com/base-mainnet"`.
   */
  endpoint: string;
  /**
   * Wallet that signs payment authorisations.  Must hold the payment asset
   * (USDC on Base by default) and be a software-held key — see file header.
   */
  paymentSigner: Signer;
  /**
   * Chain the endpoint serves.  Recommended: pins the provider's network so
   * ethers does not spend paid calls on `eth_chainId` detection.
   */
  chainId?: number;
  /**
   * EVM chains the signer is funded on, in order of preference.  Only
   * payment options on these chains are considered.  Default: `[8453]`
   * (Base).  Use `[84532]` (Base Sepolia) for testnet.
   */
  paymentChainIds?: number[];
  /**
   * Hard cap per call in atomic token units.  Options above the cap are
   * never signed.  Default: `10_000n` (0.01 of a 6-decimal stablecoin).
   */
  maxPaymentPerCallRaw?: bigint;
  /**
   * Max JSON-RPC requests per HTTP request.  Default `1`, because x402
   * endpoints price per HTTP request and may reject batches.
   */
  batchMaxCount?: number;
  /** When true, throws with the selected payment option instead of paying. */
  dryRun?: boolean;
  /** Called after each paid request succeeds. */
  onPayment?: (info: X402PaymentInfo) => void;
  /** @deprecated Never had an effect; ignored. */
  empxMarkupRaw?: bigint;
}

// ─── Endpoint presets ─────────────────────────────────────────────────────────

/** Known x402 RPC gateways.  Append a network slug to get a chain endpoint. */
export const PRESET_X402_ENDPOINTS = Object.freeze({
  /** QuickNode x402 gateway — https://x402.quicknode.com/llms.txt */
  QUICKNODE: "https://x402.quicknode.com",
}) satisfies Readonly<Record<string, string>>;

/**
 * QuickNode x402 network slugs for EVM chains that QuickNode serves as plain
 * EVM JSON-RPC at `/:slug`.  Full list: GET https://x402.quicknode.com/networks
 */
export const QUICKNODE_X402_NETWORKS: Readonly<Record<number, string>> = Object.freeze({
  1: "ethereum-mainnet",
  10: "optimism-mainnet",
  56: "bsc-mainnet",
  137: "matic-mainnet",
  143: "monad-mainnet",
  146: "sonic-mainnet",
  8453: "base-mainnet",
  42161: "arbitrum-mainnet",
  80094: "bera-mainnet",
  84532: "base-sepolia",
});

/** QuickNode x402 RPC endpoint for `chainId`. */
export function quicknodeX402Endpoint(chainId: number): string {
  const slug = QUICKNODE_X402_NETWORKS[chainId];
  if (!slug) {
    throw new EmpxError(
      ERROR_CODES.INVALID_CHAIN,
      `No QuickNode x402 endpoint mapped for chainId ${chainId}; pass the endpoint URL explicitly`,
      false,
      { chainId, supported: Object.keys(QUICKNODE_X402_NETWORKS).map(Number) },
    );
  }
  return `${PRESET_X402_ENDPOINTS.QUICKNODE}/${slug}`;
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Build an ethers JsonRpcProvider that auto-pays x402 RPC requests.
 *
 * @example
 *   const provider = createX402Provider({
 *     endpoint: quicknodeX402Endpoint(CHAIN_IDS.BASE),
 *     chainId: CHAIN_IDS.BASE,
 *     paymentSigner: new Wallet(process.env.X402_PAYMENT_KEY!),
 *   });
 *   const router = createRouter(CHAIN_IDS.BASE, provider);
 */
export function createX402Provider(opts: CreateX402ProviderOptions): JsonRpcProvider {
  if (!opts.endpoint) throw invalidInput("`endpoint` is required");
  if (!opts.paymentSigner) throw invalidInput("`paymentSigner` is required");

  const request = new FetchRequest(opts.endpoint);
  request.getUrlFunc = createX402GetUrlFunc(opts, request.getUrlFunc);

  const network = opts.chainId != null ? Network.from(opts.chainId) : undefined;
  return new JsonRpcProvider(request, network, {
    staticNetwork: network,
    batchMaxCount: opts.batchMaxCount ?? 1,
  });
}

/**
 * The x402 transport, exposed for custom FetchRequest setups and tests.
 * Wraps `baseGetUrl` (the real HTTP transport): on 402 it signs a payment
 * and retries exactly once — a second 402 is an error, never a second payment.
 */
export function createX402GetUrlFunc(
  opts: CreateX402ProviderOptions,
  baseGetUrl: FetchGetUrlFunc,
): FetchGetUrlFunc {
  const maxPay = opts.maxPaymentPerCallRaw ?? 10_000n;
  const paymentChainIds = opts.paymentChainIds ?? [8453];
  let cachedPayerAddress: Promise<string> | undefined;
  const getPayerAddress = () => {
    if (!cachedPayerAddress) {
      cachedPayerAddress = opts.paymentSigner.getAddress().then(getAddress);
      cachedPayerAddress.catch(() => { cachedPayerAddress = undefined; });
    }
    return cachedPayerAddress;
  };

  return async (req, signal) => {
    const first = await baseGetUrl(req, signal);
    if (first.statusCode !== 402) return first;

    const required = parsePaymentRequired(first.headers, first.body);
    if (!required) {
      throw paymentError("server returned 402 without a parseable x402 payment challenge", {
        endpoint: opts.endpoint,
      });
    }

    const option = selectPaymentRequirements(required, paymentChainIds, maxPay);

    if (opts.dryRun) {
      throw paymentError(
        `[dryRun] would pay ${option.amount} of ${option.requirements.asset} on ${option.requirements.network}`,
        { endpoint: opts.endpoint, dryRun: true, requirements: option.requirements },
      );
    }

    const payload = await createPaymentPayload(required, option, opts.paymentSigner, getPayerAddress);

    const retry = req.clone();
    retry.setHeader(
      required.x402Version === 1 ? "X-PAYMENT" : "PAYMENT-SIGNATURE",
      base64Encode(JSON.stringify(payload)),
    );
    const paid = await baseGetUrl(retry, signal);
    const settlement = parseSettlementResponse(paid.headers);

    if (paid.statusCode === 402) {
      throw paymentError(
        `payment was rejected${settlement?.errorReason ? `: ${settlement.errorReason}` : ""}`,
        { endpoint: opts.endpoint, settlement, requirements: option.requirements },
      );
    }

    if (paid.statusCode >= 200 && paid.statusCode < 300) {
      try {
        opts.onPayment?.({
          endpoint: opts.endpoint,
          x402Version: required.x402Version,
          network: option.requirements.network,
          paymentChainId: option.chainId,
          asset: option.requirements.asset,
          amount: option.amount,
          payTo: option.requirements.payTo,
          payer: payload.payload.authorization.from,
          settlement,
        });
      } catch {
        // Never discard an already-settled paid RPC response due to a user hook error.
      }
    }

    return paid;
  };
}

// ─── Challenge parsing ───────────────────────────────────────────────────────

/** Decode a 402 challenge from the v2 header, falling back to the body (v1, or v2 mirrored). */
export function parsePaymentRequired(
  headers: Record<string, string>,
  body: Uint8Array | null,
): PaymentRequired | null {
  const header = getHeader(headers, "payment-required");
  if (header) {
    const parsed = safeJson(safeBase64Decode(header));
    if (isPaymentRequired(parsed)) return parsed;
  }
  if (body && body.length > 0) {
    const parsed = safeJson(safeUtf8(body));
    if (isPaymentRequired(parsed)) return parsed;
  }
  return null;
}

function isPaymentRequired(value: unknown): value is PaymentRequired {
  const v = value as PaymentRequired | null;
  return (
    v != null &&
    typeof v === "object" &&
    typeof v.x402Version === "number" &&
    Array.isArray(v.accepts)
  );
}

function parseSettlementResponse(headers: Record<string, string>): SettlementResponse | undefined {
  const raw = getHeader(headers, "payment-response") ?? getHeader(headers, "x-payment-response");
  if (!raw) return undefined;
  const parsed = safeJson(safeBase64Decode(raw)) as SettlementResponse | null;
  return parsed && typeof parsed.success === "boolean" ? parsed : undefined;
}

// ─── Option selection ────────────────────────────────────────────────────────

/** x402 v1 network names → EVM chain IDs (v2 uses CAIP-2 "eip155:<id>"). */
const V1_NETWORK_CHAIN_IDS: Readonly<Record<string, number>> = {
  base: 8453,
  "base-sepolia": 84532,
  polygon: 137,
  "polygon-amoy": 80002,
  avalanche: 43114,
  "avalanche-fuji": 43113,
  sei: 1329,
  "sei-testnet": 1328,
  iotex: 4689,
};

function evmChainIdOf(network: string): number | null {
  const caip = /^eip155:(\d+)$/.exec(network);
  if (caip) return Number(caip[1]);
  return V1_NETWORK_CHAIN_IDS[network] ?? null;
}

interface SelectedOption {
  requirements: PaymentRequirements;
  chainId: number;
  amount: string;
}

/**
 * Pick the option to pay: `exact` scheme, EIP-3009 transfer, on one of
 * `paymentChainIds`, within `maxPay`.  Preference: chain order, then price.
 */
export function selectPaymentRequirements(
  required: PaymentRequired,
  paymentChainIds: number[],
  maxPay: bigint,
): SelectedOption {
  const candidates: (SelectedOption & { value: bigint })[] = [];
  for (const requirements of required.accepts) {
    if (requirements?.scheme !== "exact") continue;
    const chainId = evmChainIdOf(String(requirements.network));
    if (chainId == null || !paymentChainIds.includes(chainId)) continue;
    if (!isEip3009Option(requirements)) continue;
    if (!isAddress(requirements.payTo) || !isAddress(requirements.asset)) continue;
    const amount = required.x402Version === 1 ? requirements.maxAmountRequired : requirements.amount;
    if (typeof amount !== "string" || !/^\d+$/.test(amount)) continue;
    candidates.push({ requirements, chainId, amount, value: BigInt(amount) });
  }

  if (candidates.length === 0) {
    throw paymentError(
      `no supported payment option on chains [${paymentChainIds.join(", ")}]`,
      { offered: required.accepts.map((r) => ({ network: r?.network, extra: r?.extra })) },
    );
  }

  candidates.sort((a, b) => {
    const byChain = paymentChainIds.indexOf(a.chainId) - paymentChainIds.indexOf(b.chainId);
    if (byChain !== 0) return byChain;
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  });

  const affordable = candidates.find((c) => c.value <= maxPay);
  if (!affordable) {
    const cheapest = candidates.reduce((m, c) => (c.value < m.value ? c : m));
    throw paymentError(
      `cheapest option costs ${cheapest.amount} but maxPaymentPerCallRaw is ${maxPay}`,
      { cheapest: cheapest.requirements, maxPaymentPerCallRaw: maxPay.toString() },
    );
  }
  const { value: _value, ...selected } = affordable;
  return selected;
}

function isEip3009Option(r: PaymentRequirements): boolean {
  const extra = r.extra ?? {};
  const method = extra.assetTransferMethod;
  return (
    typeof extra.name === "string" &&
    typeof extra.version === "string" &&
    (method === undefined || method === "eip3009") &&
    // Circle Gateway nanopayments sign against a different verifying contract.
    extra.verifyingContract === undefined
  );
}

// ─── EIP-3009 signing ────────────────────────────────────────────────────────

const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

const MAX_AUTH_TIMEOUT_SECONDS = 3_600;
const DEFAULT_AUTH_TIMEOUT_SECONDS = 300;

async function createPaymentPayload(
  required: PaymentRequired,
  option: SelectedOption,
  signer: Signer,
  getPayerAddress: () => Promise<string>,
): Promise<PaymentPayload> {
  const req = option.requirements;
  const now = Math.floor(Date.now() / 1000);
  const rawTimeout = req.maxTimeoutSeconds;
  const timeoutSeconds =
    typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(Math.floor(rawTimeout), MAX_AUTH_TIMEOUT_SECONDS)
      : DEFAULT_AUTH_TIMEOUT_SECONDS;

  const authorization: ExactEvmAuthorization = {
    from: await getPayerAddress(),
    to: getAddress(req.payTo),
    value: option.amount,
    // Same clock-skew allowance as the x402 reference client.
    validAfter: String(now - 600),
    validBefore: String(now + timeoutSeconds),
    nonce: hexlify(randomBytes(32)),
  };

  const signature = await signer.signTypedData(
    {
      name: req.extra!.name as string,
      version: req.extra!.version as string,
      chainId: option.chainId,
      verifyingContract: getAddress(req.asset),
    },
    TRANSFER_WITH_AUTHORIZATION_TYPES,
    authorization,
  );

  if (required.x402Version === 1) {
    return {
      x402Version: 1,
      scheme: req.scheme,
      network: req.network,
      payload: { signature, authorization },
    };
  }
  return {
    x402Version: required.x402Version,
    resource: required.resource,
    accepted: req,
    payload: { signature, authorization },
    ...(required.extensions ? { extensions: required.extensions } : {}),
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function paymentError(message: string, context: Record<string, unknown> = {}): EmpxError {
  return new EmpxError(ERROR_CODES.X402_PAYMENT_FAILED, `x402: ${message}`, false, context);
}

function invalidInput(message: string): EmpxError {
  return new EmpxError(ERROR_CODES.INVALID_INPUT, `createX402Provider: ${message}`);
}

function getHeader(headers: Record<string, string>, name: string): string | undefined {
  if (headers[name] != null) return headers[name];
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? headers[key] : undefined;
}

function safeJson(text: string | null): unknown {
  if (text == null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function safeUtf8(bytes: Uint8Array): string | null {
  try {
    return toUtf8String(bytes);
  } catch {
    return null;
  }
}

function safeBase64Decode(input: string): string | null {
  try {
    return base64Decode(input.trim());
  } catch {
    return null;
  }
}

function base64Encode(input: string): string {
  if (typeof Buffer !== "undefined") return Buffer.from(input, "utf8").toString("base64");
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64Decode(input: string): string {
  if (typeof Buffer !== "undefined") return Buffer.from(input, "base64").toString("utf8");
  return new TextDecoder().decode(Uint8Array.from(atob(input), (c) => c.charCodeAt(0)));
}
