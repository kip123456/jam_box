import * as Y from "yjs";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import supertest from "supertest";
import { createApp } from "../../backend/src/index";
import prisma from "../../backend/src/lib/prisma";
import { registerYjsDoc, removeYjsDoc, persistYjsToRoom } from "../../backend/src/lib/yjs";

const request = supertest(createApp());
const AUTH_BASE = "/api/v1/auth";
const ROOMS = "/api/v1/rooms";
const TRACKS = "/api/v1/tracks";

const OWNER = { username: "tx_owner", password: "Passw0rd123" };

async function registerAndLogin(user: { username: string; password: string }) {
  await request.post(`${AUTH_BASE}/register`).send(user);
  const login = await request.post(`${AUTH_BASE}/login`).send(user);
  return {
    token: login.body.data.accessToken as string,
    id: login.body.data.user.id as string,
  };
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function setupTrack() {
  const owner = await registerAndLogin(OWNER);
  const room = await request
    .post(ROOMS)
    .set(auth(owner.token))
    .send({ name: "事务测试房间", isPublic: true });
  const track = await request
    .post(`${ROOMS}/${room.body.data.id}/tracks`)
    .set(auth(owner.token))
    .send({ name: "钢琴", instrumentType: "piano" });
  return {
    owner,
    roomId: room.body.data.id as string,
    trackId: track.body.data.id as string,
    notesUrl: `${TRACKS}/${track.body.data.id}/notes`,
  };
}

beforeEach(async () => {
  await prisma.shareLink.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.note.deleteMany({});
  await prisma.yjsDoc.deleteMany({});
  await prisma.track.deleteMany({});
  await prisma.roomMember.deleteMany({});
  await prisma.room.deleteMany({});
  await prisma.user.deleteMany({});
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("批量写入事务边界", () => {
  it("POST /notes/bulk 部分记录违反约束时整体回滚，库中不残留半成品", async () => {
    const { owner, notesUrl } = await setupTrack();

    const before = await prisma.note.count();

    const res = await request
      .post(`${notesUrl}/bulk`)
      .set(auth(owner.token))
      .send([
        { pitch: 60, startTimeTicks: 0, durationTicks: 480, velocity: 100 },
        { pitch: 60, startTimeTicks: 0, durationTicks: 480, velocity: 100 },
        { pitch: "abc", startTimeTicks: 240 },
      ]);

    expect(res.status).toBe(400);

    const after = await prisma.note.count();
    expect(after).toBe(before);
  });

  it("POST /notes/bulk 成功时全部落库且数量精确", async () => {
    const { owner, notesUrl } = await setupTrack();

    const res = await request
      .post(`${notesUrl}/bulk`)
      .set(auth(owner.token))
      .send([
        { pitch: 60, startTimeTicks: 0, durationTicks: 480, velocity: 100 },
        { pitch: 64, startTimeTicks: 120, durationTicks: 480, velocity: 100 },
        { pitch: 67, startTimeTicks: 240, durationTicks: 480, velocity: 100 },
      ]);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(3);
    expect(await prisma.note.count()).toBe(3);
  });

  it("PUT /notes/bulk 中间一条 id 不存在时整批回滚，先前记录保持原值", async () => {
    const { owner, notesUrl } = await setupTrack();

    const seeded = await request
      .post(`${notesUrl}/bulk`)
      .set(auth(owner.token))
      .send([
        { pitch: 60, startTimeTicks: 0, durationTicks: 480, velocity: 100 },
        { pitch: 62, startTimeTicks: 120, durationTicks: 480, velocity: 100 },
      ]);
    const [first, second] = seeded.body.data;

    const res = await request
      .put(`${notesUrl}/bulk`)
      .set(auth(owner.token))
      .send([
        { id: first.id, pitch: 72 },
        { id: "not-exists-note", pitch: 74 },
        { id: second.id, pitch: 76 },
      ]);

    expect(res.status).toBeGreaterThanOrEqual(400);

    const rows = await prisma.note.findMany({ orderBy: { startTimeTicks: "asc" } });
    expect(rows).toHaveLength(2);
    expect(rows[0].pitch).toBe(60);
    expect(rows[1].pitch).toBe(62);
  });

  it("DELETE /notes/bulk 只删除属于本轨道的音符，跨轨道 id 被忽略", async () => {
    const { owner, roomId, notesUrl } = await setupTrack();
    const otherTrack = await request
      .post(`${ROOMS}/${roomId}/tracks`)
      .set(auth(owner.token))
      .send({ name: "贝斯", instrumentType: "bass" });
    const otherNotesUrl = `${TRACKS}/${otherTrack.body.data.id}/notes`;

    const mine = await request
      .post(`${notesUrl}/bulk`)
      .set(auth(owner.token))
      .send([{ pitch: 60, startTimeTicks: 0, durationTicks: 480, velocity: 100 }]);
    const others = await request
      .post(`${otherNotesUrl}/bulk`)
      .set(auth(owner.token))
      .send([{ pitch: 40, startTimeTicks: 0, durationTicks: 480, velocity: 100 }]);

    const res = await request
      .delete(`${notesUrl}/bulk`)
      .set(auth(owner.token))
      .send({ noteIds: [mine.body.data[0].id, others.body.data[0].id] });

    expect(res.status).toBe(200);
    expect(res.body.data.deleted).toBe(1);

    expect(await prisma.note.count({ where: { trackId: otherTrack.body.data.id } })).toBe(1);
    expect(await prisma.note.count({ where: { trackId: mine.body.data[0].trackId } })).toBe(0);
  });
});

describe("persistYjsToRoom 事务边界", () => {
  it("已存在的轨道只更新 name/solo/mute，不改 instrumentType 与 position", async () => {
    const { owner, roomId, trackId } = await setupTrack();

    const doc = new Y.Doc();
    const tracks = doc.getMap<Y.Map<unknown>>("tracks");
    const trackMap = new Y.Map<unknown>();
    trackMap.set("name", "改名为电钢");
    trackMap.set("instrumentType", "drums");
    trackMap.set("position", 9);
    trackMap.set("solo", true);
    trackMap.set("mute", true);
    const notes = new Y.Array<Y.Map<unknown>>();
    const noteMap = new Y.Map<unknown>();
    noteMap.set("pitch", 60);
    noteMap.set("startTimeTicks", 0);
    noteMap.set("durationTicks", 480);
    noteMap.set("velocity", 100);
    notes.push([noteMap]);
    trackMap.set("notes", notes);
    tracks.set(trackId, trackMap);

    registerYjsDoc(roomId, doc);
    try {
      const written = await persistYjsToRoom(roomId);
      expect(written).toBe(1);

      const row = await prisma.track.findUnique({ where: { id: trackId } });
      expect(row?.name).toBe("改名为电钢");
      expect(row?.solo).toBe(true);
      expect(row?.mute).toBe(true);
      expect(row?.instrumentType).toBe("piano");
    } finally {
      removeYjsDoc(roomId);
      doc.destroy();
    }

    expect(owner.token).toBeTruthy();
  });

  it("回写时先清空旧音符再写入快照音符，不会残留重复音符", async () => {
    const { owner, roomId, trackId, notesUrl } = await setupTrack();

    await request
      .post(`${notesUrl}/bulk`)
      .set(auth(owner.token))
      .send([
        { pitch: 60, startTimeTicks: 0, durationTicks: 480, velocity: 100 },
        { pitch: 62, startTimeTicks: 480, durationTicks: 480, velocity: 100 },
      ]);
    expect(await prisma.note.count({ where: { trackId } })).toBe(2);

    const doc = new Y.Doc();
    const tracks = doc.getMap<Y.Map<unknown>>("tracks");
    const trackMap = new Y.Map<unknown>();
    trackMap.set("name", "钢琴");
    trackMap.set("instrumentType", "piano");
    trackMap.set("position", 0);
    const notes = new Y.Array<Y.Map<unknown>>();
    const noteMap = new Y.Map<unknown>();
    noteMap.set("pitch", 72);
    noteMap.set("startTimeTicks", 0);
    noteMap.set("durationTicks", 480);
    noteMap.set("velocity", 120);
    notes.push([noteMap]);
    trackMap.set("notes", notes);
    tracks.set(trackId, trackMap);

    registerYjsDoc(roomId, doc);
    try {
      await persistYjsToRoom(roomId);
    } finally {
      removeYjsDoc(roomId);
      doc.destroy();
    }

    const rows = await prisma.note.findMany({ where: { trackId } });
    expect(rows).toHaveLength(1);
    expect(rows[0].pitch).toBe(72);
    expect(owner.token).toBeTruthy();
  });

  it("快照中缺失的轨道会被删除，其音符随级联一起清理", async () => {
    const { owner, roomId, trackId } = await setupTrack();
    const second = await request
      .post(`${ROOMS}/${roomId}/tracks`)
      .set(auth(owner.token))
      .send({ name: "贝斯", instrumentType: "bass" });
    const secondId = second.body.data.id as string;

    const doc = new Y.Doc();
    const tracks = doc.getMap<Y.Map<unknown>>("tracks");
    const trackMap = new Y.Map<unknown>();
    trackMap.set("name", "钢琴");
    trackMap.set("instrumentType", "piano");
    trackMap.set("position", 0);
    trackMap.set("notes", new Y.Array());
    tracks.set(trackId, trackMap);

    registerYjsDoc(roomId, doc);
    try {
      await persistYjsToRoom(roomId);
    } finally {
      removeYjsDoc(roomId);
      doc.destroy();
    }

    expect(await prisma.track.findUnique({ where: { id: secondId } })).toBeNull();
    expect(await prisma.track.findUnique({ where: { id: trackId } })).not.toBeNull();
  });

  it("没有 Yjs 文档时返回 0 且不改动已有 SQLite 数据", async () => {
    const { roomId, trackId } = await setupTrack();

    const written = await persistYjsToRoom(roomId);
    expect(written).toBe(0);
    expect(await prisma.track.findUnique({ where: { id: trackId } })).not.toBeNull();
  });

  it("快照为空数组时返回 0，保留原有轨道数据", async () => {
    const { roomId, trackId } = await setupTrack();

    const doc = new Y.Doc();
    registerYjsDoc(roomId, doc);
    try {
      const written = await persistYjsToRoom(roomId);
      expect(written).toBe(0);
    } finally {
      removeYjsDoc(roomId);
      doc.destroy();
    }

    expect(await prisma.track.findUnique({ where: { id: trackId } })).not.toBeNull();
  });

  it("[BUG] 回写中途失败时应整体回滚，不应留下部分轨道已更新、部分音符被清空的半成品", async () => {
    const { owner, roomId, trackId } = await setupTrack();
    const second = await request
      .post(`${ROOMS}/${roomId}/tracks`)
      .set(auth(owner.token))
      .send({ name: "贝斯", instrumentType: "bass" });
    const secondId = second.body.data.id as string;

    const notesUrl = `${TRACKS}/${trackId}/notes/bulk`;
    await request
      .post(notesUrl)
      .set(auth(owner.token))
      .send([
        { pitch: 60, startTimeTicks: 0, durationTicks: 480, velocity: 100 },
        { pitch: 62, startTimeTicks: 480, durationTicks: 480, velocity: 100 },
      ]);

    const doc = new Y.Doc();
    const tracks = doc.getMap<Y.Map<unknown>>("tracks");

    const firstTrack = new Y.Map<unknown>();
    firstTrack.set("name", "已改名的轨道");
    firstTrack.set("instrumentType", "piano");
    firstTrack.set("position", 0);
    firstTrack.set("notes", new Y.Array());
    tracks.set(trackId, firstTrack);

    const badTrack = new Y.Map<unknown>();
    badTrack.set("name", "非法音轨");
    badTrack.set("instrumentType", "not-an-instrument");
    badTrack.set("position", 1);
    badTrack.set("notes", new Y.Array());
    tracks.set("brand-new-track-id", badTrack);

    registerYjsDoc(roomId, doc);
    try {
      await expect(persistYjsToRoom(roomId)).rejects.toThrow();
    } finally {
      removeYjsDoc(roomId);
      doc.destroy();
    }

    const after = await prisma.track.findUnique({ where: { id: trackId } });
    const notesAfter = await prisma.note.count({ where: { trackId } });

    // 期望：失败后 trackId 的 name 与音符都不变（整体回滚）
    // 实际：name 已变为「已改名的轨道」且音符已被清空，说明循环内的多次写没有事务包裹
    expect(after?.name).toBe("钢琴");
    expect(notesAfter).toBe(2);
    expect(await prisma.track.findUnique({ where: { id: secondId } })).not.toBeNull();
  });
});

describe("约束与级联删除", () => {
  it("删除房间后其成员、轨道、音符被级联清理", async () => {
    const { owner, roomId, trackId, notesUrl } = await setupTrack();
    await request
      .post(notesUrl)
      .set(auth(owner.token))
      .send({ pitch: 60, startTimeTicks: 0, durationTicks: 480, velocity: 100 });

    expect(await prisma.note.count({ where: { trackId } })).toBe(1);
    expect(await prisma.roomMember.count({ where: { roomId } })).toBeGreaterThan(0);

    await prisma.room.delete({ where: { id: roomId } });

    expect(await prisma.track.findUnique({ where: { id: trackId } })).toBeNull();
    expect(await prisma.note.count({ where: { trackId } })).toBe(0);
    expect(await prisma.roomMember.count({ where: { roomId } })).toBe(0);
  });

  it("删除轨道后其音符被级联清理，房间其它轨道不受影响", async () => {
    const { owner, roomId, trackId, notesUrl } = await setupTrack();
    const second = await request
      .post(`${ROOMS}/${roomId}/tracks`)
      .set(auth(owner.token))
      .send({ name: "贝斯", instrumentType: "bass" });
    const secondId = second.body.data.id as string;
    await request
      .post(`${TRACKS}/${secondId}/notes`)
      .set(auth(owner.token))
      .send({ pitch: 40, startTimeTicks: 0, durationTicks: 480, velocity: 100 });
    await request
      .post(notesUrl)
      .set(auth(owner.token))
      .send({ pitch: 60, startTimeTicks: 0, durationTicks: 480, velocity: 100 });

    await prisma.track.delete({ where: { id: trackId } });

    expect(await prisma.note.count({ where: { trackId } })).toBe(0);
    expect(await prisma.note.count({ where: { trackId: secondId } })).toBe(1);
  });

  it("roomMember 的 (roomId,userId) 唯一约束在重复加入时被数据库拦截", async () => {
    const { owner, roomId } = await setupTrack();

    await expect(
      prisma.roomMember.create({ data: { roomId, userId: owner.id, role: "member" } })
    ).rejects.toThrow();
  });

  it("Track.position 允许重复值，数据库无唯一约束（并发调序不会互相阻塞）", async () => {
    const { owner, roomId } = await setupTrack();
    const first = await prisma.track.findFirst({ where: { roomId } });
    const second = await request
      .post(`${ROOMS}/${roomId}/tracks`)
      .set(auth(owner.token))
      .send({ name: "第二轨道", instrumentType: "guitar" });
    const secondId = second.body.data.id as string;

    await prisma.track.update({
      where: { id: secondId },
      data: { position: first!.position },
    });

    const samePosition = await prisma.track.count({
      where: { roomId, position: first!.position },
    });
    expect(samePosition).toBeGreaterThanOrEqual(2);
  });
});