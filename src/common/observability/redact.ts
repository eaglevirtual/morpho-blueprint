// Strips provider credentials out of anything on its way to the observability sink.
//
// This is load-bearing rather than defensive: the app's own failure payloads carry credentialed
// URLs. `fetchJsonResponse` reports the failing URL verbatim, and the RPC proxy passes it the
// configured RPC URL, which for most providers embeds the API key in the path
// (`https://eth-mainnet.g.alchemy.com/v2/<key>`). Viem errors embed the same URL in their message
// and stack. Without this, every RPC blip would ship the key to log storage.

const REDACTED = "[redacted]";
// URL query values are rewritten through `URLSearchParams`, which would percent-encode brackets.
const REDACTED_QUERY_VALUE = "redacted";

// Short values are not credentials, and redacting them would blank out unrelated substrings
// (an env var set to "1" would rewrite every "1" in the payload).
const MIN_SECRET_LENGTH = 8;
// Floor for values identified only by their variable's name, where a false positive silently
// destroys unrelated text (`SOME_TOKEN=production` blanking every "production").
const MIN_NAMED_SECRET_LENGTH = 16;

// Env vars whose value is a bare credential.
const SECRET_ENV_VAR_PATTERN = /(?:API_KEY|_KEY|TOKEN|SECRET|PASSWORD)$/i;
// Env vars holding a URL whose path or query carries a provider credential. Matches `RPC_URL`
// anywhere in the name, so a fork's `RPC_URL_BASE` or `BASE_RPC_URL_2` is covered as well as this
// app's `MAINNET_RPC_URL_1`. A fork naming its variable without "RPC_URL" at all (say
// `ALCHEMY_MAINNET_ENDPOINT`) gets no redaction — the naming convention is the contract, and it is
// documented in .env.example.
const RPC_URL_ENV_VAR_PATTERN = /RPC_URL/i;

// Query parameter names that carry a credential (`?apikey=`, `?dkey=`, `?token=`, ...).
const SECRET_QUERY_PARAM_PATTERN = /key|token|secret|auth|password|passwd|pwd/i;

const URL_PATTERN = /https?:\/\/[^\s"'<>()]+/gi;

// Deep structures are bounded rather than trusted: a serialized error can carry a `cause` chain.
const MAX_REDACT_DEPTH = 6;
// Stands in for a pruned branch (too deep, or a cycle).
const TRUNCATED = "[truncated]";

/**
 * The credential-bearing tail of a URL — everything after the origin. The origin is deliberately
 * kept: it names the provider, which is the half that is useful in an incident.
 */
function credentialTail(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const tail = `${url.pathname}${url.search}`;
  return tail.length >= MIN_SECRET_LENGTH ? tail : undefined;
}

interface Secret {
  value: string;
  replacement: string;
}

/**
 * Literal secret values sourced from the environment.
 *
 * Recomputed per call rather than memoized: this only runs on failure paths, and `process.env` is
 * mutated by tests and by `dotenv` loading after module evaluation.
 */
function collectEnvSecrets(): Secret[] {
  const secrets: Secret[] = [];

  // This module is reachable from isomorphic code (`fetch.ts`), and the browser has no real
  // environment to read. There are no secrets to strip there — the bundle only ever carries
  // `NEXT_PUBLIC_*` values, which are excluded below anyway.
  if (typeof process === "undefined" || !process.env) {
    return secrets;
  }

  const push = (value: string | undefined, replacement: string) => {
    if (value && value.length >= MIN_SECRET_LENGTH) {
      secrets.push({ value, replacement });
    }
  };

  for (const [name, value] of Object.entries(process.env)) {
    // `NEXT_PUBLIC_*` values are compiled into the browser bundle, so they are not secrets and
    // redacting them would only destroy context.
    if (!value || name.startsWith("NEXT_PUBLIC_")) {
      continue;
    }

    if (RPC_URL_ENV_VAR_PATTERN.test(name)) {
      // The whole URL first, labelled with the variable it came from. Providers do not agree on
      // where the credential goes: it can be in the path (`/v2/<key>`), in the userinfo
      // (`https://user:pass@host/`), or in the hostname itself (`https://<key>.rpc.example`).
      // Redacting the configured URL verbatim covers all three, and naming the variable is more
      // useful to an on-call engineer than the provider host it replaces.
      push(value, `[redacted:${name}]`);

      let url: URL | undefined;
      try {
        url = new URL(value);
      } catch {
        url = undefined;
      }
      if (url) {
        // Userinfo also leaks on its own, e.g. when a client logs credentials separately.
        push(url.username, REDACTED);
        push(url.password, REDACTED);
      }

      // The origin-preserving form, for the common path-embedded key. Shorter than the full URL,
      // so the sort below tries it second and only when the full URL did not match.
      push(credentialTail(value), REDACTED);
      continue;
    }

    // Matched only by variable name, so the value could be anything — including an ordinary word
    // that happens to sit in a `*_TOKEN` variable, which would then be blanked out of unrelated
    // text. Real credentials are long; a higher floor keeps the false-positive rate near zero.
    if (SECRET_ENV_VAR_PATTERN.test(name) && value.length >= MIN_NAMED_SECRET_LENGTH) {
      push(value, REDACTED);
    }
  }

  // Longest first, so a secret that contains a shorter one is replaced whole rather than in pieces.
  return secrets.sort((a, b) => b.value.length - a.value.length);
}

function redactSecretQueryParams(text: string): string {
  return text.replace(URL_PATTERN, (match) => {
    let url: URL;
    try {
      url = new URL(match);
    } catch {
      return match;
    }

    let changed = false;
    for (const name of [...url.searchParams.keys()]) {
      if (SECRET_QUERY_PARAM_PATTERN.test(name)) {
        url.searchParams.set(name, REDACTED_QUERY_VALUE);
        changed = true;
      }
    }

    // Only rebuild when something was actually redacted: `URL.toString()` normalizes (trailing
    // slashes, escaping), and rewriting untouched URLs would make them harder to correlate.
    return changed ? url.toString() : match;
  });
}

export type Redactor = (text: string) => string;

/**
 * Build a redactor that snapshots the environment once.
 *
 * Collecting secrets walks and sorts the whole environment, so a caller redacting many strings
 * should hoist that cost out of its loop rather than paying it per string — the payload of a public
 * server action has an attacker-controlled number of entries.
 */
export function createRedactor(): Redactor {
  const secrets = collectEnvSecrets();

  return (text: string) => {
    let redacted = text;
    for (const { value, replacement } of secrets) {
      redacted = redacted.split(value).join(replacement);
    }
    return redactSecretQueryParams(redacted);
  };
}

/** Redact configured credentials, then any credential-looking query parameter, from a string. */
export function redactSecrets(text: string): string {
  return createRedactor()(text);
}

/**
 * Recursively redact every string in a payload. Object keys are left alone — they are field names
 * we choose, never credential values.
 */
export function redactSecretsDeep<T>(value: T): T {
  // One snapshot for the whole walk, not one per string.
  return redactValue(value, 0, new Set(), createRedactor()) as T;
}

function redactValue(value: unknown, depth: number, ancestors: Set<object>, redact: Redactor): unknown {
  if (typeof value === "string") {
    return redact(value);
  }

  if (value == null || typeof value !== "object") {
    return value;
  }

  // Both guards prune rather than returning the subtree as-is. Returning it would ship every
  // string below the cap unredacted, and would let a cycle reach `JSON.stringify`, which throws —
  // silently dropping the entire record instead of just the offending branch.
  if (depth >= MAX_REDACT_DEPTH || ancestors.has(value)) {
    return TRUNCATED;
  }

  // Tracks the current path only, not every object seen: a payload that legitimately repeats the
  // same object across siblings should still be redacted in full, not pruned as if it were a cycle.
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => redactValue(entry, depth + 1, ancestors, redact));
    }

    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = redactValue(entry, depth + 1, ancestors, redact);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}
