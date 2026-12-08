import { buildOptions } from "../lib/k6lib.js";
import { listRooms, getRoom, getSharedPage, listTracks, listNotes } from "../lib/api.js";
import { registerAndLogin } from "../lib/auth.js";
import { createRoom, createTrack, seedNotes, endRoom, shareRoom } from "../lib/seed.js";

export const options = buildOptions();

const USER_PREFIX = __ENV.USER_PREFIX || "benchread";
const ROOM_COUNT = Number(__ENV.ROOM_COUNT || 10);
const TRACKS_PER_ROOM = Number(__ENV.TRACKS_PER_ROOM || 3);
const NOTES_PER_TRACK = Number(__ENV.NOTES_PER_TRACK || 40);

export function setup() {
  const username = `${USER_PREFIX}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const session = registerAndLogin(username, "BenchPass123");

  const rooms = [];
  const shareTokens = [];
  for (let i = 0; i < ROOM_COUNT; i += 1) {
    const room = createRoom(session.token, `读取压测房间 ${i} ${Date.now()}`);
    const trackIds = [];
    for (let t = 0; t < TRACKS_PER_ROOM; t += 1) {
      const track = createTrack(session.token, room.id, `轨道 ${t}`, ["piano", "bass", "drums"][t % 3], "#3b82f6");
      seedNotes(session.token, track.id, NOTES_PER_TRACK);
      trackIds.push(track.id);
    }
    rooms.push({ id: room.id, roomNumber: room.roomNumber, trackIds });
  }

  const ended = createRoom(session.token, `分享压测房间 ${Date.now()}`);
  createTrack(session.token, ended.id, "轨道", "piano");
  endRoom(session.token, ended.id);
  shareTokens.push(shareRoom(session.token, ended.id));

  return { token: session.token, rooms, shareTokens };
}

export default function (data) {
  const room = data.rooms[(__VU + __ITER) % data.rooms.length];

  listRooms(data.token);
  getRoom(data.token, room.id);
  listTracks(data.token, room.id);
  listNotes(data.token, room.trackIds[(__ITER + __VU) % room.trackIds.length]);
  getSharedPage(data.shareTokens[__VU % data.shareTokens.length]);
}