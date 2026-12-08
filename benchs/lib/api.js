import http from "k6/http";
import { check } from "k6";
import { BASE_URL, authHeaders, bearer, expectOk, parseData } from "./k6lib.js";

export const INSTRUMENTS = ["piano", "guitar", "bass", "drums"];
export const COLORS = ["#3b82f6", "#ef4444", "#10b981", "#f59e0b"];

export function noteBatch(startTicks, count) {
  const notes = [];
  for (let i = 0; i < count; i += 1) {
    notes.push({
      pitch: 48 + (i % 24),
      startTimeTicks: startTicks + i * 480,
      durationTicks: 480,
      velocity: 90,
    });
  }
  return notes;
}

export function trackPayload(name, instrument, color) {
  return { name, instrumentType: instrument, color: color || "#3b82f6" };
}

export function listRooms(token) {
  const res = http.get(`${BASE_URL}/api/v1/rooms`, {
    headers: bearer(token),
    tags: { name: "GET /rooms" },
  });
  expectOk(res, "GET /rooms", (r) => Array.isArray(parseData(r)));
  return res;
}

export function endedRooms(token) {
  const res = http.get(`${BASE_URL}/api/v1/rooms?status=ended`, {
    headers: bearer(token),
    tags: { name: "GET /rooms?status=ended" },
  });
  expectOk(res, "GET /rooms?status=ended", (r) => Array.isArray(parseData(r)?.rooms));
  return res;
}

export function getRoom(token, roomRef) {
  const res = http.get(`${BASE_URL}/api/v1/rooms/${roomRef}`, {
    headers: bearer(token),
    tags: { name: "GET /rooms/:roomId" },
  });
  expectOk(res, "GET /rooms/:roomId", (r) => Boolean(parseData(r)));
  return parseData(res);
}

export function getMe(token) {
  const res = http.get(`${BASE_URL}/api/v1/auth/me`, {
    headers: bearer(token),
    tags: { name: "GET /auth/me" },
  });
  expectOk(res, "GET /auth/me", (r) => Boolean(parseData(r)?.id));
  return res;
}

export function listTracks(token, roomId) {
  const res = http.get(`${BASE_URL}/api/v1/rooms/${roomId}/tracks`, {
    headers: bearer(token),
    tags: { name: "GET /rooms/:roomId/tracks" },
  });
  expectOk(res, "GET /rooms/:roomId/tracks", (r) => Array.isArray(parseData(r)));
  return parseData(res);
}

export function listNotes(token, trackId) {
  const res = http.get(`${BASE_URL}/api/v1/tracks/${trackId}/notes`, {
    headers: bearer(token),
    tags: { name: "GET /tracks/:trackId/notes" },
  });
  expectOk(res, "GET /tracks/:trackId/notes", (r) => Array.isArray(parseData(r)));
  return parseData(res);
}

export function updateTrack(token, trackId, patch) {
  const res = http.put(`${BASE_URL}/api/v1/tracks/${trackId}`, JSON.stringify(patch), {
    headers: authHeaders(token),
    tags: { name: "PUT /tracks/:trackId" },
  });
  expectOk(res, "PUT /tracks/:trackId");
  return parseData(res);
}

export function bulkCreateNotes(token, trackId, notes) {
  const res = http.post(`${BASE_URL}/api/v1/tracks/${trackId}/notes/bulk`, JSON.stringify(notes), {
    headers: authHeaders(token),
    tags: { name: "POST /tracks/:trackId/notes/bulk" },
  });
  expectOk(res, "POST /tracks/:trackId/notes/bulk", (r) => Array.isArray(parseData(r)));
  return parseData(res);
}

export function bulkUpdateNotes(token, trackId, patches) {
  const res = http.put(`${BASE_URL}/api/v1/tracks/${trackId}/notes/bulk`, JSON.stringify(patches), {
    headers: authHeaders(token),
    tags: { name: "PUT /tracks/:trackId/notes/bulk" },
  });
  expectOk(res, "PUT /tracks/:trackId/notes/bulk", (r) => Array.isArray(parseData(r)));
  return parseData(res);
}

export function bulkDeleteNotes(token, trackId, noteIds) {
  const res = http.request(
    "DELETE",
    `${BASE_URL}/api/v1/tracks/${trackId}/notes/bulk`,
    JSON.stringify({ noteIds }),
    { headers: authHeaders(token), tags: { name: "DELETE /tracks/:trackId/notes/bulk" } }
  );
  expectOk(res, "DELETE /tracks/:trackId/notes/bulk", (r) => parseData(r)?.deleted >= 0);
  return parseData(res);
}

export function askAi(token, question) {
  const res = http.post(`${BASE_URL}/api/v1/ai/ask`, JSON.stringify({ question }), {
    headers: authHeaders(token),
    tags: { name: "POST /ai/ask" },
  });
  expectOk(res, "POST /ai/ask", (r) => {
    const body = parseData(r);
    return Boolean(body) && typeof body.answer === "string" && body.answer.length > 0;
  });
  return res;
}

export function checkScore(token, tracks) {
  const res = http.post(`${BASE_URL}/api/v1/ai/check`, JSON.stringify({ tracks }), {
    headers: authHeaders(token),
    tags: { name: "POST /ai/check" },
  });
  expectOk(res, "POST /ai/check", (r) => {
    const body = parseData(r);
    return Boolean(body) && Array.isArray(body.issues);
  });
  return res;
}

export function getSharedPage(token) {
  const res = http.get(`${BASE_URL}/shared/${token}`, { tags: { name: "GET /shared/:token" } });
  check(res, {
    "GET /shared/:token 2xx": (r) => r.status === 200 || r.status === 404,
    "GET /shared/:token HTML": (r) => /html/i.test(r.headers["Content-Type"] || r.headers["content-type"] || ""),
  });
  return res;
}