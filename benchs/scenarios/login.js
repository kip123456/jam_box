import { buildOptions, PASSWORD } from "../lib/k6lib.js";
import { login, refresh, getMe } from "../lib/authapi.js";
import { registerAndLogin } from "../lib/auth.js";

// bcrypt(cost=12) 是 CPU 密集的固有开销，登录场景默认给更宽的 p95 阈值
export const options = buildOptions(undefined, { p95: __ENV.P95_MS || 3000 });

const USER_PREFIX = __ENV.USER_PREFIX || "benchlogin";
const ACCOUNT_COUNT = Number(__ENV.ACCOUNT_COUNT || 20);

export function setup() {
  const accounts = [];
  for (let i = 0; i < ACCOUNT_COUNT; i += 1) {
    const username = `${USER_PREFIX}_${i}_${Date.now().toString(36)}_${Math.random()
      .toString(36)
      .slice(2, 6)}`;
    const session = registerAndLogin(username);
    accounts.push({ username, refreshToken: session.refreshToken });
  }
  return { accounts };
}

export default function (data) {
  const account = data.accounts[(__VU + __ITER) % data.accounts.length];

  login(account.username, PASSWORD);

  if (__ITER % 4 === 0) {
    const pair = refresh(account.refreshToken);
    if (pair && pair.accessToken) {
      getMe(pair.accessToken);
    }
  }
}