import { check } from "k6";
import { buildOptions } from "../lib/k6lib.js";
import {
  listNotes,
  updateTrack,
  bulkCreateNotes,
  bulkUpdateNotes,
  bulkDeleteNotes,
  noteBatch,
} from "../lib/api.js";
import { registerAndLogin } from "../lib/auth.js";
import { createRoom, createTrack, seedNotes } from "../lib/seed.js";

export const options = buildOptions();

const USER_PREFIX = __ENV.USER_PREFIX || "benchwrite";
const ROOM_COUNT = Number(__ENV.ROOM_COUNT || 20);
const NOTES_PER_TRACK = Number(__ENV.NOTES_PER_TRACK || 20);

export function setup() {
  const username = `${USER_PREFIX}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const session = registerAndLogin(username, "BenchPass123");

  const rooms = [];
  for (let i = 0; i < ROOM_COUNT; i += 1) {
    const room = createRoom(session.token, `写入压测房间 ${i} ${Date.now()}`);
    const track = createTrack(session.token, room.id, `轨道 ${i}`, "piano", "#3b82f6");
    const seededIds = seedNotes(session.token, track.id, NOTES_PER_TRACK);
    rooms.push({ id: room.id, trackId: track.id, seededIds });
  }

  return { token: session.token, rooms };
}

export default function (data) {
  const room = data.rooms[(__VU + __ITER) % data.rooms.length];
  const token = data.token;

  const created = bulkCreateNotes(token, room.trackId, noteBatch(100000, 8));
  if (created && created.length > 0) {
    const ids = created.map((n) => n.id);
    const updated = bulkUpdateNotes(
      token,
      room.trackId,
      ids.slice(0, 4).map((id, idx) => ({ id, velocity: 40 + idx * 10 }))
    );
    check(updated, { "bulk 更新返回数组": (arr) => Array.isArray(arr) });

    bulkDeleteNotes(token, room.trackId, ids.slice(4));
  } else {
    check(created, { "bulk 创建返回数组": (arr) => Array.isArray(arr) });
  }

  updateTrack(token, room.trackId, { solo: __ITER % 2 === 0, mute: false });

  if (__ITER % 5 === 0) {
    listNotes(token, room.trackId);
  }
}