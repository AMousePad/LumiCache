import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { cacheModeEndpoint } from "../src/shared";
import { messages } from "./fixtures";

test("operator callbacks register and run LumiCache RPC independently for each account", async () => {
  const globals = globalThis as unknown as { spindle: unknown };
  const original = globals.spindle;
  const scope = new AsyncLocalStorage<{ user: string; delegated?: boolean }>();
  const account = () => scope.getStore()?.user ?? "owner";
  const key = (name: string) => account() + "/" + name;
  type Handler = (ctx: { requesterExtensionId: string }) => Promise<unknown>;
  const handlers = new Map<string, Handler>(), values = new Map<string, unknown>();
  const reads: string[] = [];
  let frontend!: (data: unknown, user: string) => void;
  let switched!: (event: unknown, user: string) => void;
  const rpcPool = {
    handle(name: string, handler: Handler) { handlers.set(key(name), handler); },
    sync(name: string, value: unknown) {
      // Spindle discards writes under the expired permissions of a returned handler.
      if (!scope.getStore()?.delegated) values.set(key(name), value);
    },
    unregister(name: string) { values.delete(key(name)); },
    async read(name: string) { reads.push(key(name)); return values.get(key(name)); },
  };
  const call = (user: string, name: "cat" | "phoneline", request: unknown) =>
    scope.run({ user, delegated: true }, () => {
      const requesterExtensionId = name === "cat" ? "another_one" : "lumiagent";
      values.set(key(name === "cat" ? "another_one.cache_request" : "lumiagent.phoneline_request"), request);
      return handlers.get(key(name))!({ requesterExtensionId });
    });
  const connection = Promise.withResolvers<void>();
  globals.spindle = {
    host: { capabilities: { "account-scoped-rpc-pool-v1": 1, "interceptor-context-v1": 1, "uuid-v1": 1 } },
    uuid: { v4: async () => crypto.randomUUID() },
    rpcPool, registerInterceptor() {}, onFrontendMessage(fn: typeof frontend) { frontend = fn; },
    on(name: string, fn: typeof switched) { if (name === "CHAT_SWITCHED") switched = fn; },
    userStorage: { getJson: async () => null, exists: async () => false },
    connections: { get: async () => { await connection.promise; return { id: "connection", provider: "custom" }; } },
    sendToFrontend() {},
  };
  try {
    await import("../src/backend");
    expect(values.get("owner/status")).toEqual({ version: 1 });
    expect(values.has("guest/status")).toBe(false);
    expect(await call("owner", "phoneline", { op: "describe" })).toMatchObject({ extension: { id: "lumicache" } });
    await expect(call("owner", "phoneline", { op: "system_prompt", userId: "guest" })).rejects.toThrow("account");

    scope.run({ user: "owner" }, () => frontend({}, "owner"));
    scope.run({ user: "guest" }, () => switched({ chatId: "chat" }, "guest"));
    expect(values.get("guest/status")).toEqual({ version: 1 });
    const check = (userId: string) => ({ op: "check", id: "same", userId, chatId: "chat", slotId: "slot",
      connectionId: "connection", model: "model", messages: messages(userId) });
    await expect(call("guest", "cat", check("owner"))).rejects.toThrow("account");
    await expect(call("guest", "phoneline", { op: "system_prompt", userId: "owner" })).rejects.toThrow("account");
    for (const user of ["guest", "owner"]) {
      expect(await call(user, "phoneline", { op: "system_prompt", userId: user })).toHaveProperty("text");
      await call(user, "cat", check(user));
    }
    // A second tab must not replace a pending review's cancellation controller.
    scope.run({ user: "guest" }, () => frontend({}, "guest"));
    await call("guest", "cat", { op: "cancel", id: "same" });
    connection.resolve();
    for (let i = 0; i < 100 && !(values.has("guest/cat_result.same") && values.has("owner/cat_result.same")); i++) await Bun.sleep(1);
    expect(values.get("guest/cat_result.same")).toMatchObject({ status: "error" });
    expect(values.get("owner/cat_result.same")).toEqual({ status: "done", messages: messages("owner") });
    for (const user of ["guest", "owner"]) expect(reads).toContain(user + "/" + cacheModeEndpoint(user));
    const finish = { op: "finish", id: "same", userId: "owner", success: false };
    await expect(call("guest", "cat", finish)).rejects.toThrow("account");
    await call("guest", "cat", { ...finish, userId: "guest" });
    expect(values.has("guest/cat_result.same")).toBe(false);
    expect(values.has("owner/cat_result.same")).toBe(true);
  } finally {
    globals.spindle = original;
  }
});
