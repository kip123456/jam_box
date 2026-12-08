import http from "k6/http";
import { BASE_URL, JSON_HEADERS, parseData } from "./k6lib.js";

export const INSTRUMENTS = ["piano", "guitar", "bass", "drums"];
export const COLORS = ["#3b82f6", "#ef4444", "#10b981", "#f59e0b"];

export function createRoom(token, name) {
  const res = http.post(
    `${BASE_URL}/api/v1/rooms`,
    JSON.stringify({ name, isPublic: true }),
    { headers: { ...JSON_HEADERS, Authorization: `Bearer ${token}` } }
  );
  const room = parseData(res);
  if (!room) throw new Error(`setup create room failed: ${res.status} ${res.body}`);
  return room;
}

export function createTrack(token, roomId, name, instrument, color) {
  const res = http.post(
    `${BASE_URL}/api/v1/rooms/${roomId}/tracks`,
    JSON.stringify({ name, instrumentType: instrument, color: color || "#3b82f6" }),
    { headers: { ...JSON_HEADERS, Authorization: `Bearer ${token}` } }
  );
  const track = parseData(res);
  if (!track) throw new Error(`setup create track failed: ${res.status} ${res.body}`);
  return track;
}

export function seedNotes(token, trackId, count) {
  const notes = [];
  for (let i = 0; i < count; i += 1) {
    notes.push({ pitch: 48 + (i % 24), startTimeTicks: i * 480, durationTicks: 480, velocity: 90 });
  }
  const res = http.post(
    `${BASE_URL}/api/v1/tracks/${trackId}/notes/bulk`,
    JSON.stringify(notes),
    { headers: { ...JSON_HEADERS, Authorization: `Bearer ${token}` } }
  );
  const created = parseData(res);
  if (!Array.isArray(created)) throw new Error(`setup seed notes failed: ${res.status} ${res.body}`);
  return created.map((n) => n.id);
}

export function endRoom(token, roomId) {
  const res = http.post(`${BASE_URL}/api/v1/rooms/${roomId}/end`, "{}", {
    headers: { ...JSON_HEADERS, Authorization: `Bearer ${token}` },
  });
  if (res.status !== 200) throw new Error(`setup end room failed: ${res.status} ${res.body}`);
}

export function shareRoom(token, roomId) {
  const res = http.post(`${BASE_URL}/api/v1/rooms/${roomId}/share`, "{}", {
    headers: { ...JSON_HEADERS, Authorization: `Bearer ${token}` },
  });
  const data = parseData(res);
  if (!data) throw new Error(`setup share room failed: ${res.status} ${res.body}`);
  return data.shareUrl.replace("/shared/", "");
}

export function joinRoom(token, roomRef, password) {
  const res = http.post(
    `${BASE_URL}/api/v1/rooms/${roomRef}/join`,
    JSON.stringify(password ? { password } : {}),
    { headers: { ...JSON_HEADERS, Authorization: `Bearer ${token}` } }
  );
  const data = parseData(res);
  if (!data) throw new Error(`setup join room failed: ${res.status} ${res.body}`);
  return data;
}