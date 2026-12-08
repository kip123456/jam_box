import { check } from "k6";

const ENV = typeof __ENV !== "undefined" ? __ENV : {};

export const BASE_URL = (ENV.BACKEND_URL || "http://localhost:3000").replace(/\/+$/, "");

export const PASSWORD = ENV.BENCH_PASSWORD || "BenchPass123";

export const RATE = Number(ENV.RATE || 50);
export const DURATION = ENV.DURATION || "1m";
export const RAMP = ENV.RAMP || "30s";
export const MAX_VUS = Number(ENV.MAX_VUS || 200);
export const P95_MS = Number(ENV.P95_MS || 300);
export const MAX_FAIL_RATE = Number(ENV.MAX_FAIL_RATE || 0.01);

export const JSON_HEADERS = { "Content-Type": "application/json" };

export function authHeaders(token) {
  return { ...JSON_HEADERS, Authorization: `Bearer ${token}` };
}

export function bearer(token) {
  return { Authorization: `Bearer ${token}` };
}

export function buildOptions(extraThresholds, override) {
  const opts = override || {};
  return {
    discardResponseBodies: false,
    scenarios: {
      load: {
        executor: "ramping-arrival-rate",
        startRate: 1,
        timeUnit: "1s",
        preAllocatedVUs: Math.min(50, MAX_VUS),
        maxVUs: MAX_VUS,
        stages: [
          { duration: RAMP, target: RATE },
          { duration: DURATION, target: RATE },
          { duration: RAMP, target: 0 },
        ],
      },
    },
    thresholds: {
      http_req_failed: [`rate<${MAX_FAIL_RATE}`],
      http_req_duration: [`p(95)<${opts.p95 || P95_MS}`, `p(99)<${(opts.p95 || P95_MS) * 3}`],
      ...(extraThresholds || {}),
    },
  };
}

export function envelope(res) {
  try {
    return JSON.parse(res.body);
  } catch (_err) {
    return null;
  }
}

export function parseData(res) {
  const body = envelope(res);
  return body ? body.data : null;
}

export function expectOk(res, label, extra) {
  return check(res, {
    [`${label} 2xx`]: (r) => r.status >= 200 && r.status < 300,
    [`${label} 统一响应格式`]: (r) => {
      const body = envelope(r);
      return body !== null && body.code === 0;
    },
    [`${label} 业务断言`]: (r) => (extra ? extra(r) : true),
  });
}