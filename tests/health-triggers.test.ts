import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { HealthPanel } from "../src/ui/health";
import { SourceChanges } from "../src/ui/source-events";
import type { HealthReport } from "../src/health/types";

const window = new Window(), saved = globalThis.document;
beforeAll(() => { globalThis.document = window.document as unknown as Document; });
afterAll(() => { globalThis.document = saved; window.happyDOM.abort(); });
const SETTLE = 900;
function fixture(visible: boolean) {
  const events = new Map<string, (payload?: unknown) => void>(); let audits = 0;
  const report = { chatId: "chat", at: 1, preset: "Fixture", provider: "custom", model: "model", findings: [], blocksScanned: 1, entriesScanned: 0 } as HealthReport;
  const ctx = { onBackendMessage: () => () => {}, state: { subscribe: () => () => {} },
    events: { on: (name: string, fn: (payload?: unknown) => void) => { events.set(name, fn); return () => events.delete(name); } } };
  const bridge = { call: async (op: string) => { if (op === "audit") audits++; return report; } };
  const panel = new HealthPanel(ctx as never, bridge as never, () => ({ chatId: "chat" }), async () => ({ available: true }));
  panel.setVisible(visible); panel.start();
  return { panel, audits: () => audits, emit: (name: string, payload?: unknown) => events.get(name)!(payload) };
}
const script = (updated_at: number, flagVersion?: number, find_regex = "a") => ({ id: "slow", script: { id: "slow", find_regex, updated_at,
  metadata: flagVersion === undefined ? {} : { regex_performance: { version: flagVersion } } } });

test("a hidden Health tab never builds a prompt, then runs one check when it opens", async () => {
  const f = fixture(false);
  f.emit("CONNECTED"); f.emit("MESSAGE_EDITED", { chatId: "chat" }); f.emit("GENERATION_ENDED", { chatId: "chat" });
  await Bun.sleep(SETTLE); expect(f.audits()).toBe(0);
  f.panel.setVisible(true); await Bun.sleep(SETTLE); expect(f.audits()).toBe(1);
  f.panel.setVisible(false); f.panel.setVisible(true); await Bun.sleep(SETTLE); expect(f.audits()).toBe(1); f.panel.dispose();
});
test("the Simulation page does not start health checks", async () => {
  const f = fixture(false); f.panel.show("simulation"); f.panel.setVisible(true); await Bun.sleep(SETTLE); expect(f.audits()).toBe(0);
  f.panel.show("health"); await Bun.sleep(SETTLE); expect(f.audits()).toBe(1); f.panel.dispose();
});
test("reconnecting keeps the report and says so instead of checking again", async () => {
  const f = fixture(true); await Bun.sleep(SETTLE); expect(f.audits()).toBe(1);
  expect(f.panel.root.textContent).not.toContain("connection dropped");
  for (let i = 0; i < 5; i++) f.emit("CONNECTED"); await Bun.sleep(SETTLE);
  expect(f.audits()).toBe(1); expect(f.panel.root.textContent).toContain("connection dropped");
  f.emit("MESSAGE_EDITED", { chatId: "chat" }); await Bun.sleep(SETTLE);
  expect(f.audits()).toBe(2); expect(f.panel.root.textContent).not.toContain("connection dropped"); f.panel.dispose();
});
test("a regex slow flag that keeps switching is ignored, and real edits are not", () => {
  const changes = new SourceChanges(), affects = (payload: unknown) => changes.affects("REGEX_SCRIPT_CHANGED", payload, "chat");
  expect(affects(script(5, 5))).toBe(false); expect(affects(script(5))).toBe(false); expect(affects(script(5, 5))).toBe(false);
  expect(affects(script(6, undefined, "b"))).toBe(true); expect(affects(script(6, 6, "b"))).toBe(false);
  expect(new SourceChanges().affects("REGEX_SCRIPT_CHANGED", script(7, 5), "chat")).toBe(true);
  expect(affects({ id: "other" })).toBe(true);
});
test("changes to another chat are ignored however the event names it", () => {
  const changes = new SourceChanges();
  expect(changes.affects("CHAT_CHANGED", { chat: { id: "other" } }, "chat")).toBe(false);
  expect(changes.affects("CHAT_CHANGED", { chat: { id: "chat" } }, "chat")).toBe(true);
  expect(changes.affects("MESSAGE_EDITED", { chatId: "other" }, "chat")).toBe(false);
  expect(changes.affects("PRESET_CHANGED", { id: "preset" }, "chat")).toBe(true);
});
