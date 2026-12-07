import { trackEvent } from "@/common/utils/trackEvent";

// A browser batches reports, but a request is public: the cap keeps one POST from fanning out into
// an unbounded number of events.
const MAX_REPORTS_PER_REQUEST = 20;

// Vercel Analytics, the default `eventCb`, does not accept a property value over 255 characters.
const MAX_PROPERTY_LENGTH = 255;

// The policy is the app's own static header and alone runs past that limit, so it is dropped before
// the cap. The directive and blocked resource go first, so a long page URL or sample cannot push them
// out of the tracked value. The legacy `violated-directive` may carry the whole source list, so it
// comes after the blocked resource.
const POLICY_KEYS = ["originalPolicy", "original-policy"];
const LEADING_KEYS = ["effectiveDirective", "effective-directive", "blockedURL", "blocked-uri", "violated-directive"];

type CspViolationEvent = { type: string; url: string; body: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A field the report leaves out is tracked as an empty string, never as `undefined`.
function toText(value: unknown): string {
  if (value == null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.slice(0, MAX_PROPERTY_LENGTH);
}

function toViolationBody(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const leading = LEADING_KEYS.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]] as const);
  const rest = Object.entries(value).filter(([key]) => !POLICY_KEYS.includes(key) && !LEADING_KEYS.includes(key));
  return Object.fromEntries([...leading, ...rest]);
}

const toReportEvent = (report: Record<string, unknown>): CspViolationEvent => ({
  type: toText(report.type),
  url: toText(report.url),
  body: toText(toViolationBody(report.body)),
});

/**
 * The browser sends one of two shapes. `report-to` (the Reporting API, `application/reports+json`)
 * sends an array of `{ type, url, body }`. The legacy `report-uri` sends one `{ "csp-report": {...} }`
 * object whose fields are the violation itself, so it maps onto the same three fields. A single
 * `{ type, url, body }` object, which the handler accepted before, is still read as one report.
 */
function toCspViolationEvents(payload: unknown): CspViolationEvent[] {
  if (Array.isArray(payload)) {
    return payload.filter(isRecord).slice(0, MAX_REPORTS_PER_REQUEST).map(toReportEvent);
  }
  if (!isRecord(payload)) return [];
  const legacy = payload["csp-report"];
  if (isRecord(legacy)) {
    return [{ type: "csp-violation", url: toText(legacy["document-uri"]), body: toText(toViolationBody(legacy)) }];
  }
  return "type" in payload || "body" in payload ? [toReportEvent(payload)] : [];
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    for (const event of toCspViolationEvents(body)) {
      trackEvent("csp-violation", event);
    }

    return Response.json({ message: "CSP Report received" });
  } catch (error) {
    console.error("CSP Report Error:", error);
    return Response.json({ message: "Error processing CSP report" }, { status: 500 });
  }
}
