import { afterAll, beforeEach, describe, expect, it } from "vitest";
import supertest from "supertest";
import { createApp } from "../../backend/src/index";
import prisma from "../../backend/src/lib/prisma";

const request = supertest(createApp());

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

const ERROR_SHAPE = { code: expect.any(Number), msg: expect.any(String), data: null };

async function registerAndLogin(username: string) {
  const res = await request
    .post("/api/v1/auth/register")
    .send({ username, password: "Passw0rd!" });
  const login = await request
    .post("/api/v1/auth/login")
    .send({ username, password: "Passw0rd!" });
  return {
    id: login.body.data.user.id as string,
    token: login.body.data.accessToken as string,
  };
}

async function createRoom(token: string, name = "契约测试房间") {
  const res = await request
    .post("/api/v1/rooms")
    .set(auth(token))
    .send({ name, isPublic: true });
  return res.body.data.id as string;
}

async function createTrack(token: string, roomId: string) {
  const res = await request
    .post(`/api/v1/rooms/${roomId}/tracks`)
    .set(auth(token))
    .send({ name: "钢琴", instrumentType: "piano" });
  return res.body.data.id as string;
}

beforeEach(async () => {
  await prisma.roomMember.deleteMany({});
  await prisma.note.deleteMany({});
  await prisma.track.deleteMany({});
  await prisma.room.deleteMany({});
  await prisma.user.deleteMany({});
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("未匹配路由与请求体解析错误", () => {
  it("未知路径返回 404「接口不存在」且响应体为统一错误结构", async () => {
    const res = await request.get("/api/v1/not-a-real-endpoint");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 404, msg: "接口不存在", data: null });
  });

  it("未知方法命中已有路径前缀同样返回 404 统一结构", async () => {
    const owner = await registerAndLogin("contract_user");
    const roomId = await createRoom(owner.token);

    const res = await request.patch(`/api/v1/rooms/${roomId}`).set(auth(owner.token));

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 404, msg: "接口不存在", data: null });
  });

  it("非法 JSON 请求体返回 400 且不泄露解析堆栈", async () => {
    const owner = await registerAndLogin("contract_json");

    const res = await request
      .post("/api/v1/rooms")
      .set(auth(owner.token))
      .set("Content-Type", "application/json")
      .send('{"name": "破掉的 json", ');

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject(ERROR_SHAPE);
    expect(res.body.code).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain("Unexpected end of JSON input");
    expect(JSON.stringify(res.body)).not.toContain("at ");
    expect(await prisma.room.count()).toBe(0);
  });

  it("错误响应只包含 code / msg / data 三个字段", async () => {
    const res = await request.get("/api/v1/not-a-real-endpoint");

    expect(Object.keys(res.body).sort()).toEqual(["code", "data", "msg"]);
    expect(res.body).not.toHaveProperty("stack");
    expect(res.body).not.toHaveProperty("error");
  });
});

describe("鉴权失败的统一响应", () => {
  it("需要登录的入口缺少 Authorization 头返回 401 未登录", async () => {
    const res = await request.post("/api/v1/rooms").send({ name: "未登录建房" });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ code: 401, msg: "未登录", data: null });
  });

  it("需要登录的入口 Authorization 缺少 Bearer 前缀返回 401 未登录", async () => {
    const owner = await registerAndLogin("contract_bearer");

    const res = await request
      .post("/api/v1/rooms")
      .set("Authorization", owner.token)
      .send({ name: "缺前缀" });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ code: 401, msg: "未登录", data: null });
  });

  it("伪造令牌返回 401 令牌无效", async () => {
    const res = await request
      .post("/api/v1/rooms")
      .set("Authorization", "Bearer eyJhbGciOiJIUzI1NiJ9.fake.token")
      .send({ name: "伪造令牌" });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ code: 401, msg: "令牌无效", data: null });
    expect(await prisma.room.count()).toBe(0);
  });

  it("可选登录入口：?status=ended 未登录返回 401，公开列表匿名可访问", async () => {
    const anonymousList = await request.get("/api/v1/rooms");
    expect(anonymousList.status).toBe(200);
    expect(anonymousList.body.code).toBe(0);

    const ended = await request.get("/api/v1/rooms?status=ended");
    expect(ended.status).toBe(401);
    expect(ended.body).toEqual({ code: 401, msg: "未登录", data: null });
  });
});

describe("跨房间越权访问", () => {
  it("非成员访问他人房间的轨道与音符全部返回 403 且无数据落库", async () => {
    const owner = await registerAndLogin("contract_owner");
    const outsider = await registerAndLogin("contract_outsider");
    const roomId = await createRoom(owner.token, "房主的房间");
    const trackId = await createTrack(owner.token, roomId);
    const outsiderRoom = await createRoom(outsider.token, "外人的房间");

    const getTrack = await request
      .get(`/api/v1/tracks/${trackId}`)
      .set(auth(outsider.token));
    expect(getTrack.status).toBe(403);
    expect(getTrack.body).toEqual({ code: 403, msg: "不是房间成员", data: null });

    const createInOthers = await request
      .post(`/api/v1/rooms/${roomId}/tracks`)
      .set(auth(outsider.token))
      .send({ name: "偷加轨道", instrumentType: "guitar" });
    expect(createInOthers.status).toBe(403);
    expect(createInOthers.body).toEqual({ code: 403, msg: "不是房间成员", data: null });

    const updateTrack = await request
      .put(`/api/v1/tracks/${trackId}`)
      .set(auth(outsider.token))
      .send({ name: "改名" });
    expect(updateTrack.status).toBe(403);
    expect(updateTrack.body.msg).toBe("不是房间成员");

    const createNote = await request
      .post(`/api/v1/tracks/${trackId}/notes`)
      .set(auth(outsider.token))
      .send({ pitch: 60, startTimeTicks: 0, durationTicks: 480 });
    expect(createNote.status).toBe(403);
    expect(createNote.body.msg).toBe("不是房间成员");

    expect(await prisma.track.count({ where: { roomId } })).toBe(1);
    expect(await prisma.track.count({ where: { roomId: outsiderRoom } })).toBe(0);
    expect(await prisma.note.count()).toBe(0);
  });

  it("公开房间详情任何人均可读，非成员无 role 且不存在独立成员列表接口", async () => {
    const owner = await registerAndLogin("contract_owner2");
    const outsider = await registerAndLogin("contract_outsider2");
    const roomId = await createRoom(owner.token);

    const detail = await request
      .get(`/api/v1/rooms/${roomId}`)
      .set(auth(outsider.token));
    expect(detail.status).toBe(200);
    expect(detail.body.data.isMember).toBe(false);
    expect(detail.body.data.role).toBeNull();

    const members = await request
      .get(`/api/v1/rooms/${roomId}/members`)
      .set(auth(outsider.token));
    expect(members.status).toBe(404);
    expect(members.body).toEqual({ code: 404, msg: "接口不存在", data: null });
  });

  it("私有房间详情对非成员隐藏 tracks（数据隔离）", async () => {
    const owner = await registerAndLogin("contract_owner3");
    const outsider = await registerAndLogin("contract_outsider3");
    const created = await request
      .post("/api/v1/rooms")
      .set(auth(owner.token))
      .send({ name: "私有房间", isPublic: false, password: "secret123" });
    const roomId = created.body.data.id as string;
    await createTrack(owner.token, roomId);

    const asOutsider = await request
      .get(`/api/v1/rooms/${roomId}`)
      .set(auth(outsider.token));
    expect(asOutsider.status).toBe(200);
    expect(asOutsider.body.data.isMember).toBe(false);
    expect(asOutsider.body.data.tracks).toEqual([]);

    const asOwner = await request
      .get(`/api/v1/rooms/${roomId}`)
      .set(auth(owner.token));
    expect(asOwner.body.data.isMember).toBe(true);
    expect(asOwner.body.data.tracks).toHaveLength(1);

    expect(JSON.stringify(asOutsider.body)).not.toContain("passwordHash");
  });
});

describe("路径参数非法值", () => {
  it("资源 id 不存在时返回 404 而非 500", async () => {
    const owner = await registerAndLogin("contract_missing");

    const track = await request
      .get("/api/v1/tracks/does-not-exist")
      .set(auth(owner.token));
    expect(track.status).toBe(404);
    expect(track.body).toEqual({ code: 404, msg: "轨道不存在", data: null });

    const room = await request
      .get("/api/v1/rooms/does-not-exist")
      .set(auth(owner.token));
    expect(room.status).toBe(404);
    expect(room.body).toEqual({ code: 404, msg: "房间不存在", data: null });
  });

  it("超长 path 参数不会被当作合法 id 处理（返回 404）", async () => {
    const owner = await registerAndLogin("contract_longid");

    const res = await request
      .get(`/api/v1/tracks/${"x".repeat(500)}`)
      .set(auth(owner.token));

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject(ERROR_SHAPE);
  });
});