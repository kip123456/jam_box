import { buildOptions } from "../lib/k6lib.js";
import {
  listRooms,
  getRoom,
  listTracks,
  listNotes,
  updateTrack,
  bulkCreateNotes,
  bulkUpdateNotes,
  bulkDeleteNotes,
  noteBatch,
  getSharedPage,
} from "../lib/api.js";
import { registerAndLogin } from "../lib/auth.js";
import { createRoom, createTrack, seedNotes, endRoom, shareRoom } from "../lib/seed.js";

export const options = buildOptions();

const USER_PREFIX = __ENV.USER_PREFIX || "benchmixed";
const ACCOUNT_COUNT = Number(__ENV.ACCOUNT_COUNT || 10);
const ROOMS_PER_USER = Number(__ENV.ROOMS_PER_USER || 2);
const NOTES_PER_TRACK = Number(__ENV.NOTES_PER_TRACK || 30);

export function setup() {
  const accounts = [];
  const rooms = [];
  const shareTokens = [];

  for (let u = 0; u < ACCOUNT_COUNT; u += 1) {
    const username = `${USER_PREFIX}_${u}_${Date.now().toString(36)}_${Math.random()
      .toString(36)
      .slice(2, 6)}`;
    const session = registerAndLogin(username, "BenchPass123");
    accounts.push({ token: session.token });

    for (let r = 0; r < ROOMS_PER_USER; r += 1) {
      const room = createRoom(session.token, `混合压测房间 ${u}-${r}`);
      const track = createTrack(session.token, room.id, `轨道 ${r}`, ["piano", "bass", "guitar", "drums"][r % 4]);
      seedNotes(session.token, track.id, NOTES_PER_TRACK);
      rooms.push({ id: room.id, trackId: track.id, ownerIndex: u });
    }
  }

  const shareOwner = accounts[0].token;
  const ended = createRoom(shareOwner, `混合分享房间 ${Date.now()}`);
  createTrack(shareOwner, ended.id, "轨道", "piano");
  endRoom(shareOwner, ended.id);
  shareTokens.push(shareRoom(shareOwner, ended.id));

  return { accounts, rooms, shareTokens };
}

export default function (data) {
  const account = data.accounts[__VU % data.accounts.length];
  const ownRooms = data.rooms.filter((r) => r.ownerIndex === __VU % data.accounts.length);
  const room = ownRooms[__ITER % ownRooms.length];
  const token = account.token;

  listRooms(token);
  getRoom(token, room.id);
  listTracks(token, room.id);
  listNotes(token, room.trackId);

  const created = bulkCreateNotes(token, room.trackId, noteBatch(100000, 6));
  if (created && created.length > 0) {
    const ids = created.map((n) => n.id);
    bulkUpdateNotes(
      token,
      room.trackId,
      ids.slice(0, 3).map((id) => ({ id, velocity: 70 }))
    );
    bulkDeleteNotes(token, room.trackId, ids.slice(3));
  }

  updateTrack(token, room.trackId, { solo: __ITER % 2 === 0, mute: false });

  getSharedPage(data.shareTokens[0]);
}