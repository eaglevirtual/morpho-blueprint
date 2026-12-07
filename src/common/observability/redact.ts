// Strips provider credentials out of anything on its way to the observability sink.
//
// This is load-bearing rather than defensive: the app's own failure payloads carry credentialed
// URLs. `fetchJsonResponse` reports the failing URL verbatim, and the RPC proxy passes it the
// configured RPC URL, which for most providers embeds the API key in the path
// (`https://eth-mainnet.g.alchemy.com/v2/<key>`). Viem errors embed the same URL in their message
// and stack. Without this, every RPC blip would ship the key to log storage.

const REDACTED = "[redacted]";
// Query values stay URL-safe: no brackets, which would need percent-encoding.
const REDACTED_QUERY_VALUE = "redacted";
// Keeps the leading slash, so a URL whose path was replaced still parses and its query parameters
// are still scrubbed below.
const REDACTED_PATH = "/[redacted]";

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
// Characters that end a URL's authority, or the URL itself.
const AUTHORITY_END = new Set(["/", "\\", "?", "#", " ", "\t", "\n", "\r", '"', "'", "<", ">", "(", ")"]);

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

/**
 * Regex sources for a configured path as it may appear in text: as configured, percent-decoded, and
 * without a trailing slash. Hex digits in a `%xx` escape match in either case.
 */
function pathSources(pathname: string): string[] {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // A malformed escape has no decoded form.
  }
  const forms = new Set([pathname, decoded].flatMap((path) => [path, path.replace(/\/+$/, "")]));
  return [...forms]
    .filter((path) => path.length >= MIN_SECRET_LENGTH)
    .map((path) =>
      path
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        .replace(/%([0-9a-f])([0-9a-f])/gi, (_, high: string, low: string) => `%${hexDigit(high)}${hexDigit(low)}`),
    );
}

function hexDigit(digit: string): string {
  return /[0-9]/.test(digit) ? digit : `[${digit.toLowerCase()}${digit.toUpperCase()}]`;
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
function collectEnvSecrets(): { secrets: Secret[]; paths: RegExp | undefined } {
  const secrets: Secret[] = [];
  const paths: string[] = [];

  // This module is reachable from isomorphic code (`fetch.ts`), and the browser has no real
  // environment to read. There are no secrets to strip there — the bundle only ever carries
  // `NEXT_PUBLIC_*` values, which are excluded below anyway.
  if (typeof process === "undefined" || !process.env) {
    return { secrets, paths: undefined };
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

      // The path on its own, for a URL that also carries a query: text that repeats only the path
      // matches neither form above. Applied after every literal, so a URL without a query, whose
      // tail is its path, keeps the tail's replacement.
      if (url) {
        paths.push(...pathSources(url.pathname));
      }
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
  secrets.sort((a, b) => b.value.length - a.value.length);
  // Same for paths: one alternation, which takes the first alternative that matches at a position.
  // A source's length tracks the length of the path it matches.
  paths.sort((a, b) => b.length - a.length);
  return { secrets, paths: paths.length > 0 ? new RegExp(paths.join("|"), "g") : undefined };
}

/**
 * The ranges of text holding a URL's host, each from the slashes after `://` to the end of the
 * authority. Found with a linear scan rather than a scheme regex, which backtracks quadratically on
 * long runs of letters.
 */
function authorityRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let index = text.indexOf("://");
  while (index !== -1) {
    const start = index + 1;
    let end = index + 3;
    // WHATWG skips extra slashes before the host (`https:////host`).
    while (end < text.length && (text[end] === "/" || text[end] === "\\")) {
      end++;
    }
    while (end < text.length && !AUTHORITY_END.has(text[end] ?? "")) {
      end++;
    }
    ranges.push([start, end]);
    index = text.indexOf("://", end);
  }
  return ranges;
}

/**
 * Redact configured paths, except a match that starts in a URL's host. A path can also occur there
 * (`/mainnet` in `https://mainnet.rpc.example/mainnet`), and rewriting it would leave a URL that no
 * longer parses. The replacement keeps its leading slash, so the URL around it still parses.
 */
function redactPaths(text: string, paths: RegExp | undefined): string {
  if (!paths) {
    return text;
  }
  const ranges = authorityRanges(text);
  // Matches arrive in order, so one cursor walks the ranges alongside them.
  let next = 0;
  return text.replace(paths, (match, offset: number) => {
    while (next < ranges.length && (ranges[next]?.[1] ?? 0) <= offset) {
      next++;
    }
    const range = ranges[next];
    return range && offset >= range[0] ? match : REDACTED_PATH;
  });
}

function redactSecretQueryParams(text: string): string {
  return text.replace(URL_PATTERN, (match) => {
    const queryStart = match.indexOf("?");
    const hashStart = match.indexOf("#");
    if (queryStart === -1 || (hashStart !== -1 && hashStart < queryStart)) {
      return match;
    }
    const queryEnd = hashStart === -1 ? match.length : hashStart;

    // Fields are rewritten in place rather than through `URLSearchParams`, which re-encodes every
    // field: an untouched value (`upstream=/v2/<key>`) would come out as `%2Fv2%2F<key>`, which the
    // path pass no longer matches, and rewriting untouched URLs makes them harder to correlate.
    let changed = false;
    const fields = match
      .slice(queryStart + 1, queryEnd)
      .split("&")
      .map((field) => {
        const separator = field.indexOf("=");
        const name = separator === -1 ? field : field.slice(0, separator);
        if (!SECRET_QUERY_PARAM_PATTERN.test(decodeQueryName(name))) {
          return field;
        }
        changed = true;
        return `${name}=${REDACTED_QUERY_VALUE}`;
      });

    return changed ? `${match.slice(0, queryStart + 1)}${fields.join("&")}${match.slice(queryEnd)}` : match;
  });
}

// Decoded the way URL parsing decodes it, which keeps a malformed escape as text instead of
// throwing, so `%74oken%ZZ` still reads as a token field.
function decodeQueryName(name: string): string {
  return new URLSearchParams(name).keys().next().value ?? name;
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
  const { secrets, paths } = collectEnvSecrets();

  return (text: string) => {
    let redacted = text;
    for (const { value, replacement } of secrets) {
      redacted = redacted.split(value).join(replacement);
    }
    // Query credentials are scrubbed on both sides of the path pass: a decoded path can contain the
    // `?` that starts a query, and replacing it would hide that query from the scrubber.
    return redactSecretQueryParams(redactPaths(redactSecretQueryParams(redacted), paths));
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
