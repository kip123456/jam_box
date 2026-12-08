import { beforeAll, describe, expect, it } from "vitest";

beforeAll(() => {
  // client.ts 在模块顶层创建 axios 实例时会经 user store 读取 localStorage（node 环境无此对象）
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
    configurable: true,
  });
});

describe("resolveApiBaseUrl", () => {
  it("生产环境使用 https 基址时正常返回", async () => {
    const { resolveApiBaseUrl } = await import("../../frontend/src/api/client");
    const base = resolveApiBaseUrl({ PROD: true, VITE_API_BASE_URL: "https://api.jambox.example/api/v1" });

    expect(base).toBe("https://api.jambox.example/api/v1");
  });

  it("生产环境配置 http 基址时拒绝（禁止明文传输 token）", async () => {
    const { resolveApiBaseUrl } = await import("../../frontend/src/api/client");
    expect(() =>
      resolveApiBaseUrl({ PROD: true, VITE_API_BASE_URL: "http://api.jambox.example/api/v1" })
    ).toThrow(/https/);
  });

  it("生产环境未配置基址时默认回退到 http，仍需拒绝", async () => {
    const { resolveApiBaseUrl } = await import("../../frontend/src/api/client");
    expect(() => resolveApiBaseUrl({ PROD: true })).toThrow(/https/);
  });

  it("开发环境允许 http 基址用于本地联调", async () => {
    const { resolveApiBaseUrl } = await import("../../frontend/src/api/client");
    const base = resolveApiBaseUrl({ PROD: false, VITE_API_BASE_URL: "http://localhost:3000/api/v1" });

    expect(base).toBe("http://localhost:3000/api/v1");
  });

  it("开发环境未配置基址时回退到 localhost", async () => {
    const { resolveApiBaseUrl } = await import("../../frontend/src/api/client");
    expect(resolveApiBaseUrl({ PROD: false })).toBe("http://localhost:3000/api/v1");
  });
});