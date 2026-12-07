import { afterEach, describe, expect, test } from "vitest";
import { redactSecrets, redactSecretsDeep } from "@/common/observability/redact";

const ALCHEMY_KEY = "aBcDeFgHiJkLmNoPqRsTuVwXyZ012345";
const ALCHEMY_URL = `https://eth-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`;

const ADDED_ENV_KEYS: string[] = [];

function setEnv(name: string, value: string) {
  ADDED_ENV_KEYS.push(name);
  process.env[name] = value;
}

afterEach(() => {
  for (const key of ADDED_ENV_KEYS.splice(0)) {
    delete process.env[key];
  }
});

describe("redactSecrets", () => {
  test("replaces a configured RPC URL with a label naming the variable it came from", () => {
    setEnv("MAINNET_RPC_URL_1", ALCHEMY_URL);

    const redacted = redactSecrets(`Fetch failed for ${ALCHEMY_URL} - TypeError`);

    expect(redacted).not.toContain(ALCHEMY_KEY);
    expect(redacted).toBe("Fetch failed for [redacted:MAINNET_RPC_URL_1] - TypeError");
  });

  test("still strips the credential path when only the tail appears, keeping the provider host", () => {
    setEnv("MAINNET_RPC_URL_1", ALCHEMY_URL);

    // A log line that names the host separately from the path the key lives in
    const redacted = redactSecrets(`POST eth-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY} failed`);

    expect(redacted).not.toContain(ALCHEMY_KEY);
    expect(redacted).toBe("POST eth-mainnet.g.alchemy.com[redacted] failed");
  });

  test("strips a path credential echoed without the query its configured URL carries", () => {
    setEnv("MAINNET_RPC_URL_1", `${ALCHEMY_URL}?network=mainnet`);

    // A log line that repeats the request path, as an upstream error body can
    const redacted = redactSecrets(`upstream said: POST /v2/${ALCHEMY_KEY} not found`);

    expect(redacted).not.toContain(ALCHEMY_KEY);
    expect(redacted).toBe("upstream said: POST /[redacted] not found");
  });

  test("still scrubs the query of a URL whose configured path was replaced", () => {
    setEnv("MAINNET_RPC_URL_1", `${ALCHEMY_URL}?network=mainnet`);

    const redacted = redactSecrets(`POST ${ALCHEMY_URL}?network=base&token=other-credential-value failed`);

    expect(redacted).not.toContain(ALCHEMY_KEY);
    expect(redacted).not.toContain("other-credential-value");
    expect(redacted).toBe("POST https://eth-mainnet.g.alchemy.com/[redacted]?network=base&token=redacted failed");
  });

  test("strips the path when it is echoed decoded, with escapes in any case, or without its trailing slash", () => {
    setEnv("MAINNET_RPC_URL_1", "https://rpc.example.test/v2/demo%2Fbar%3AKEY12345/?network=mainnet");

    expect(redactSecrets("POST /v2/demo/bar:KEY12345 failed")).toBe("POST /[redacted] failed");
    expect(redactSecrets("POST /v2/demo%2Fbar%3AKEY12345 failed")).toBe("POST /[redacted] failed");
    expect(redactSecrets("POST /v2/demo%2fbar%3aKEY12345/ failed")).toBe("POST /[redacted] failed");
    expect(redactSecrets("POST /v2/demo%2fbar%3AKEY12345 failed")).toBe("POST /[redacted] failed");
  });

  test("leaves the host alone when it contains the configured path", () => {
    setEnv("MAINNET_RPC_URL_1", "https://mainnet.rpc.example/mainnet?token=configured-token-value");

    const redacted = redactSecrets(
      "POST https://mainnet.rpc.example/mainnet?network=base&token=other-token-value failed",
    );

    expect(redacted).not.toContain("other-token-value");
    expect(redacted).toBe("POST https://mainnet.rpc.example/[redacted]?network=base&token=redacted failed");
  });

  test("strips the path from a URL's raw path, query values and fragment, and matches it literally", () => {
    setEnv("MAINNET_RPC_URL_1", "https://rpc.example.test/v2/tenant(a)/KEY12345?network=mainnet");

    expect(redactSecrets("POST https://rpc.example.test/v2/tenant(a)/KEY12345 failed")).toBe(
      "POST https://rpc.example.test/[redacted] failed",
    );
    expect(redactSecrets("POST https://rpc.example.test/v2/tenant(a)/KEY12345/../health failed")).toBe(
      "POST https://rpc.example.test/[redacted]/../health failed",
    );
    expect(
      redactSecrets("GET https://proxy.example.test/health?upstream=/v2/tenant(a)/KEY12345#/v2/tenant(a)/KEY12345"),
    ).toBe("GET https://proxy.example.test/health?upstream=/[redacted]#/[redacted]");
    expect(redactSecrets("POST /v2/tenanta/KEY12345 failed")).toBe("POST /v2/tenanta/KEY12345 failed");
  });

  test("finds the host after extra slashes, and keeps a decoded path from hiding the query", () => {
    setEnv("MAINNET_RPC_URL_1", "https://mainnet.rpc.example/mainnet?token=configured-token-value");

    expect(redactSecrets("POST https:////mainnet.rpc.example/mainnet?token=other-token-value failed")).toBe(
      "POST https:////mainnet.rpc.example/[redacted]?token=redacted failed",
    );

    setEnv("MAINNET_RPC_URL_1", "https://rpc.example.test/v2/demo%3Fkey%3D12345?network=mainnet");

    expect(redactSecrets("GET https://rpc.example.test/v2/demo?key=12345&token=other-token-value")).not.toContain(
      "other-token-value",
    );
  });

  test("strips a path in a query value next to a scrubbed credential field", () => {
    setEnv("MAINNET_RPC_URL_1", `${ALCHEMY_URL}?network=mainnet`);

    expect(
      redactSecrets(`GET https://proxy.example.test/health?upstream=/v2/${ALCHEMY_KEY}&token=other-token-value`),
    ).toBe("GET https://proxy.example.test/health?upstream=/[redacted]&token=redacted");
  });

  test("strips a configured path that contains a nested URL", () => {
    setEnv("MAINNET_RPC_URL_1", "https://rpc.example.test/forward/https://target.example/KEY12345?network=mainnet");

    expect(redactSecrets("POST /forward/https://target.example/KEY12345 failed")).toBe("POST /[redacted] failed");
  });

  test("redacts a long run of letters in linear time", () => {
    setEnv("MAINNET_RPC_URL_1", `${ALCHEMY_URL}?network=mainnet`);
    const text = "x".repeat(200_000);

    const start = performance.now();
    expect(redactSecrets(text)).toBe(text);
    // A backtracking scheme match took tens of seconds on this input.
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  test("strips a bare credential env value wherever it appears", () => {
    setEnv("MORPHO_API_KEY", "super-secret-api-key-value");

    expect(redactSecrets("x-api-key: super-secret-api-key-value")).toBe("x-api-key: [redacted]");
  });

  test("strips credential-looking query parameters even when not sourced from env", () => {
    const redacted = redactSecrets("failed: https://lb.drpc.org/eth?dkey=abc123def456&network=eth");

    expect(redacted).toContain("dkey=redacted");
    expect(redacted).not.toContain("abc123def456");
    // Non-credential params are untouched
    expect(redacted).toContain("network=eth");
  });

  test("recognizes an encoded credential field name, even with a malformed escape", () => {
    const redacted = redactSecrets("failed: https://rpc.example.test/eth?%74oken=abc123def456&%74oken%ZZ=ghi789jkl012");

    expect(redacted).not.toContain("abc123def456");
    expect(redacted).not.toContain("ghi789jkl012");
  });

  test("ignores NEXT_PUBLIC_ values, which ship in the browser bundle anyway", () => {
    setEnv("NEXT_PUBLIC_REOWN_PROJECT_ID", "public-project-id-1234");

    expect(redactSecrets("project public-project-id-1234")).toBe("project public-project-id-1234");
  });

  test("ignores short env values, which would blank out unrelated substrings", () => {
    setEnv("SHORT_TOKEN", "abc");

    expect(redactSecrets("abc happens to appear everywhere")).toBe("abc happens to appear everywhere");
  });

  test("leaves URLs without credentials byte-identical", () => {
    const message = "Fetch failed for https://api.morpho.org/graphql - 500";

    expect(redactSecrets(message)).toBe(message);
  });
});

describe("redactSecretsDeep", () => {
  test("redacts nested strings, arrays, and cause chains", () => {
    setEnv("MAINNET_RPC_URL_1", ALCHEMY_URL);

    const redacted = redactSecretsDeep({
      message: `HTTP 500: ${ALCHEMY_URL}`,
      error: { cause: { stack: `at fetch (${ALCHEMY_URL})` } },
      urls: [ALCHEMY_URL],
      status: 500,
    });

    expect(JSON.stringify(redacted)).not.toContain(ALCHEMY_KEY);
    // Non-string values pass through unchanged
    expect(redacted.status).toBe(500);
  });

  test("stops recursing past the depth cap rather than following a cycle forever", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    expect(() => redactSecretsDeep(cyclic)).not.toThrow();
  });
});

describe("redactSecrets — credentials outside the URL path", () => {
  test("redacts an RPC URL carrying its credential in the userinfo", () => {
    const url = "https://alice:s3cretPassw0rd@rpc.example.com/";
    setEnv("MAINNET_RPC_URL_1", url);

    const redacted = redactSecrets(`Fetch failed for ${url} - TypeError`);

    expect(redacted).not.toContain("s3cretPassw0rd");
    // Named after the variable it came from, which beats the bare host for an on-call engineer
    expect(redacted).toBe("Fetch failed for [redacted:MAINNET_RPC_URL_1] - TypeError");
  });

  test("redacts the password even when it appears without the surrounding URL", () => {
    setEnv("MAINNET_RPC_URL_1", "https://alice:s3cretPassw0rd@rpc.example.com/");

    expect(redactSecrets("auth failed for s3cretPassw0rd")).toBe("auth failed for [redacted]");
  });

  test("redacts an RPC URL carrying its credential in the hostname", () => {
    // The tail is just "/", so the origin-preserving form cannot reach this one
    const url = "https://aBcDeFgHiJkLmNoPqRsTuVwXyZ012345.rpc.example.com/";
    setEnv("MAINNET_RPC_URL_1", url);

    expect(redactSecrets(`HTTP 500: ${url}`)).toBe("HTTP 500: [redacted:MAINNET_RPC_URL_1]");
  });

  test("does not blank an ordinary word that happens to sit in a *_TOKEN variable", () => {
    setEnv("SOME_TOKEN", "production");

    expect(redactSecrets("environment is production")).toBe("environment is production");
  });
});

describe("redactSecretsDeep — pruning", () => {
  test("prunes past the depth cap rather than passing the subtree through unredacted", () => {
    setEnv("MAINNET_RPC_URL_1", ALCHEMY_URL);

    // 8 levels deep, past MAX_REDACT_DEPTH
    let deep: Record<string, unknown> = { url: ALCHEMY_URL };
    for (let i = 0; i < 8; i++) {
      deep = { nested: deep };
    }

    expect(JSON.stringify(redactSecretsDeep(deep))).not.toContain(ALCHEMY_KEY);
  });

  test("breaks cycles so the result stays JSON-serializable", () => {
    const cyclic: Record<string, unknown> = { name: "root" };
    cyclic.self = cyclic;

    // The sink JSON.stringifies the payload; a surviving cycle would throw and drop the record
    expect(() => JSON.stringify(redactSecretsDeep(cyclic))).not.toThrow();
  });

  test("keeps a repeated (non-cyclic) sibling reference intact", () => {
    const shared = { note: "shared" };

    expect(redactSecretsDeep({ a: shared, b: shared })).toEqual({ a: { note: "shared" }, b: { note: "shared" } });
  });
});
