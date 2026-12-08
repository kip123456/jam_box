import http from "k6/http";
import { BASE_URL, PASSWORD, JSON_HEADERS, parseData } from "./k6lib.js";

export function register(username, password) {
  return http.post(
    `${BASE_URL}/api/v1/auth/register`,
    JSON.stringify({ username, password: password || PASSWORD }),
    { headers: JSON_HEADERS, tags: { name: "setup register" } }
  );
}

export function login(username, password) {
  const res = http.post(
    `${BASE_URL}/api/v1/auth/login`,
    JSON.stringify({ username, password: password || PASSWORD }),
    { headers: JSON_HEADERS, tags: { name: "setup login" } }
  );
  const data = parseData(res);
  if (!data) {
    throw new Error(`setup login failed for ${username}: status=${res.status} body=${res.body}`);
  }
  return { token: data.accessToken, refreshToken: data.refreshToken, userId: data.user.id };
}

export function registerAndLogin(username) {
  const reg = register(username, PASSWORD);
  if (reg.status !== 200 && reg.status !== 409) {
    throw new Error(`setup register failed for ${username}: status=${reg.status} body=${reg.body}`);
  }
  return login(username, PASSWORD);
}