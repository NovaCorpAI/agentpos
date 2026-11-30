/**
 * One error type, with a machine-readable code, so an agent (or a store's retry loop) can
 * decide what to do without parsing a sentence.
 */
export const STELLAR8004_ERROR_CODES = [
  "NETWORK_UNSUPPORTED",
  "MAINNET_NOT_CONFIRMED",
  "RPC_URL_REQUIRED",
  "INVALID_INPUT",
  /** The RPC could not be reached or answered something unusable. Retry later. */
  "REGISTRY_UNAVAILABLE",
  /** The registry refused the call. `contractCode` and `contractError` say why. */
  "REGISTRY_REJECTED",
  /** Sent, but the network did not confirm it in time. It may still land: check before resending. */
  "TRANSACTION_UNCONFIRMED",
  "TRANSACTION_FAILED",
] as const;
export type Stellar8004ErrorCode = (typeof STELLAR8004_ERROR_CODES)[number];

export type RegistryName = "identity" | "reputation";

/** Contract error names, by registry, as the deployed contracts define them. */
const CONTRACT_ERRORS: Record<RegistryName, Record<number, string>> = {
  identity: {
    1: "NotOwnerOrApproved",
    2: "UriNotSet",
    3: "AgentNotFound",
    4: "MetadataKeyTooLong",
    5: "MetadataValueTooLong",
    6: "TooManyMetadataKeys",
    7: "ReservedMetadataKey",
    8: "EmptyValue",
  },
  reputation: {
    1: "SelfFeedback",
    2: "FeedbackNotFound",
    3: "InvalidValueDecimals",
    4: "NotOwnerOrApproved",
    5: "AggregateOverflow",
    6: "AgentNotFound",
    7: "EmptyValue",
    8: "ValueOutOfRange",
    9: "ClientAddressesRequired",
  },
};

export function contractErrorName(registry: RegistryName, code: number): string | undefined {
  return CONTRACT_ERRORS[registry][code];
}

export class Stellar8004Error extends Error {
  readonly code: Stellar8004ErrorCode;
  readonly hint: string;
  /** Numeric contract error, when the registry itself refused the call. */
  readonly contractCode: number | undefined;
  /** Its name in the contract (for example `SelfFeedback`). */
  readonly contractError: string | undefined;
  /** Hash of the transaction this error is about, when one was already signed. */
  readonly txHash: string | undefined;
  /** True when the same call may succeed later without any change. */
  readonly retryable: boolean;

  constructor(
    code: Stellar8004ErrorCode,
    message: string,
    hint: string,
    extra: { contractCode?: number; contractError?: string; txHash?: string; cause?: unknown } = {},
  ) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause });
    this.name = "Stellar8004Error";
    this.code = code;
    this.hint = hint;
    this.contractCode = extra.contractCode;
    this.contractError = extra.contractError;
    this.txHash = extra.txHash;
    this.retryable = code === "REGISTRY_UNAVAILABLE" || code === "TRANSACTION_UNCONFIRMED";
  }

  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      hint: this.hint,
      retryable: this.retryable,
      ...(this.contractCode !== undefined ? { contractCode: this.contractCode } : {}),
      ...(this.contractError !== undefined ? { contractError: this.contractError } : {}),
      ...(this.txHash !== undefined ? { txHash: this.txHash } : {}),
    };
  }
}
