function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new Error("Operation aborted");
}

/** Resolves or rejects with an operation while enforcing caller cancellation,
 * even when the underlying dependency does not observe AbortSignal itself. */
export function awaitWithAbort<T>(
  operation: PromiseLike<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal === undefined) return Promise.resolve(operation);
  if (signal.aborted) return Promise.reject(abortReason(signal));

  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(abortReason(signal));
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(operation).then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", abort);
    });
  });
}
