import http from "k6/http";
import { BASE_URL, authHeaders, expectOk, parseData } from "./k6lib.js";

export function login(username, password) {
  const res = http.post(
    `${BASE_URL}/api/v1/auth/login`,
    JSON.stringify({ username, password }),
    { headers: { "Content-Type": "application/json" }, tags: { name: "POST /auth/login" } }
  );
  expectOk(res, "POST /auth/login", (r) => Boolean(parseData(r)?.accessToken));
  return parseData(res);
}

export function refresh(refreshToken) {
  const res = http.post(
    `${BASE_URL}/api/v1/auth/refresh`,
    JSON.stringify({ refreshToken }),
    { headers: { "Content-Type": "application/json" }, tags: { name: "POST /auth/refresh" } }
  );
  expectOk(res, "POST /auth/refresh", (r) => Boolean(parseData(r)?.accessToken));
  return parseData(res);
}

export function getMe(token) {
  const res = http.get(`${BASE_URL}/api/v1/auth/me`, {
    headers: authHeaders(token),
    tags: { name: "GET /auth/me" },
  });
  expectOk(res, "GET /auth/me", (r) => Boolean(parseData(r)?.id));
  return res;
}