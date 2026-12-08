import { buildOptions } from "../lib/k6lib.js";
import { askAi, checkScore } from "../lib/api.js";
import { registerAndLogin } from "../lib/auth.js";

export const options = buildOptions();

const USER_PREFIX = __ENV.USER_PREFIX || "benchai";
const ACCOUNT_COUNT = Number(__ENV.ACCOUNT_COUNT || 10);

const CHECK_TRACKS = [
  {
    name: "钢琴",
    instrumentType: "piano",
    notes: [
      { pitch: 120, startTimeTicks: 0, durationTicks: 240, velocity: 90 },
      { pitch: 60, startTimeTicks: 480, durationTicks: 480, velocity: 90 },
      { pitch: 62, startTimeTicks: 960, durationTicks: 480, velocity: 90 },
      { pitch: 64, startTimeTicks: 1440, durationTicks: 480, velocity: 90 },
    ],
  },
  {
    name: "贝斯",
    instrumentType: "bass",
    notes: [
      { pitch: 40, startTimeTicks: 0, durationTicks: 480, velocity: 90 },
      { pitch: 41, startTimeTicks: 480, durationTicks: 480, velocity: 90 },
    ],
  },
];

const QUESTIONS = [
  "什么是五度圈",
  "大三和弦和小三和弦的区别",
  "拍号和节拍的关系",
  "如何练习音阶",
  "说一下调式的主要类型",
];

export function setup() {
  const accounts = [];
  for (let i = 0; i < ACCOUNT_COUNT; i += 1) {
    const username = `${USER_PREFIX}_${i}_${Date.now().toString(36)}_${Math.random()
      .toString(36)
      .slice(2, 6)}`;
    accounts.push(registerAndLogin(username).token);
  }
  return { tokens: accounts };
}

export default function (data) {
  const token = data.tokens[(__VU + __ITER) % data.tokens.length];

  checkScore(token, CHECK_TRACKS);

  if (__ITER % 2 === 0) {
    askAi(token, QUESTIONS[(__VU + __ITER) % QUESTIONS.length]);
  }
}