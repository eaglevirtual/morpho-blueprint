import pRetry, { type Options } from "p-retry";
import { redactSecrets } from "@/common/observability/redact";
import { trackEvent } from "@/common/utils/trackEvent";

// 8s default timeout (just sanity timeout)
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export async function promiseWithRetry<T>(
  p: (attemptCount: number) => PromiseLike<T>,
  options: Partial<Options> = {},
): Promise<T> {
  const defaultPRetryOptions: Options = {
    retries: 1, // Single retry covers rare network issues
    minTimeout: 200, // [ms]
    factor: 2, // Exponential backoff factor
    randomize: true, // Avoid thundering herd effect
    onFailedAttempt: (e) => {
      // Redacted: the message routinely carries the failing URL, and for the RPC proxy that URL
      // embeds the provider API key. Platform stdout is an ingestion surface of its own.
      console.warn(
        redactSecrets(`pRetry attempt failed, trying again: attempt: ${e.attemptNumber}, message: ${e.message}`),
      );
    },
  };

  return pRetry(p, {
    ...defaultPRetryOptions,
    ...options,
  });
}

export type RetryOptions = Partial<Options> | "disabled";
export interface FetchJsonResponseOptions {
  requestOptions?: RequestInit;
  retryOptionOverrides?: RetryOptions;
  /**
   * Suppress the `data-fetch-error` event on failure and log a warning instead. For callers that
   * own a fallback, so a failure they recover from is not reported as an error.
   */
  suppressFailureEvent?: boolean;
}

export async function fetchJsonResponse<T>(url: string | URL, options?: FetchJsonResponseOptions): Promise<T> {
  async function fetchJsonResponse() {
    const response = await fetch(url, {
      ...(options?.requestOptions ?? {}),
      headers: {
        "Content-Type": "application/json",
        ...(options?.requestOptions?.headers ?? {}),
      },
      signal: options?.requestOptions?.signal ?? AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS), // By default we have a timeout on every request
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText} - ${url}`);
    }

    // The native parse error quotes the start of the body. An upstream can echo the request path
    // there, and for a path-keyed RPC URL that is a cut-off piece of the key, which no redactor can
    // match, so the error carries no body text. Other failures (an aborted body read) pass through.
    return response.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) {
        throw new Error(`HTTP ${response.status}: response is not valid JSON - ${url}`);
      }
      throw error;
    });
  }

  try {
    return options?.retryOptionOverrides === "disabled"
      ? await fetchJsonResponse() // Bypass retries
      : await promiseWithRetry(fetchJsonResponse, options?.retryOptionOverrides);
  } catch (e) {
    // Redacted before it reaches stdout: for the RPC proxy this URL embeds the provider API key,
    // and platform logs are themselves an ingestion surface (Vercel log drains).
    // A caller owning a fallback reports once itself, so its per-attempt failure is only a warning.
    const log = options?.suppressFailureEvent ? console.warn : console.error;
    log(redactSecrets(`Fetch failed for ${url} - ${e}`));
    if (!options?.suppressFailureEvent) {
      // The event sink (Vercel Analytics by default) stores the payload too.
      trackEvent("data-fetch-error", {
        url: redactSecrets(url.toString()),
        error: redactSecrets(`${e}`),
      });
    }
    throw new Error("Fetch failed");
  }
}
