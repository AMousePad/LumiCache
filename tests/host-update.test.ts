import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { checkHost, showUpdate } from "../src/host-update";

function fixture() {
  let receive!: (raw: unknown) => void;
  const seen: unknown[] = [];
  const host = {
    manifest: {name: "Test extension"},
    ui: { showModal() { throw new Error("Unexpected modal"); } },
    sendToBackend() {},
    onBackendMessage(fn: typeof receive) { receive = fn; return () => {}; },
  };
  const stop = checkHost(host, ctx => ctx.onBackendMessage((raw: unknown) => { seen.push(raw); }));
  return { seen, receive, stop };
}

test("a startup warning reaches the mounted listener exactly once after support is confirmed", () => {
  const f = fixture();
  const warning = { type: "notify_legacy_card_needs_reimport" };
  f.receive(warning);
  expect(f.seen).toEqual([]);
  f.receive({ type: "lv_host_support", supported: true });
  f.receive({ type: "lv_host_support", supported: true });
  f.receive({ type: "state" });
  expect(f.seen).toEqual([warning, { type: "state" }]);
  f.stop();
  f.receive({ type: "late" });
  expect(f.seen).toHaveLength(2);
});

test("an unloaded extension cannot start after a delayed reply", () => {
  const f = fixture();
  f.receive({ type: "warning" });
  f.stop();
  f.receive({ type: "lv_host_support", supported: true });
  expect(f.seen).toEqual([]);
});

test("an embedded Android server gets one native update notice even when it reports staging", () => {
  const win = new Window();
  const saved = { window: globalThis.window, document: globalThis.document };
  Object.defineProperty(win, "__LUMIVERSE_ANDROID_LOCAL__", { value: true });
  Object.assign(globalThis, { window: win, document: win.document });
  try {
    const root = document.createElement("div");
    const dismissals = new Set<() => void>();
    const host = {
      manifest: { name: "First" },
      ui: { showModal() {
        document.body.append(root);
        return {
          root,
          onDismiss: (fn: () => void) => dismissals.add(fn),
          dismiss() { root.remove(); for (const fn of dismissals) fn(); },
        };
      } },
      onBackendMessage: () => () => {},
      sendToBackend() {},
    };
    const close = showUpdate(host, "staging");
    const off = showUpdate({ ...host, manifest: { name: "Second" } }, "staging");
    const pane = root.shadowRoot!;
    expect(pane.querySelector(".apk")?.textContent).toContain("Check for app updates");
    expect(pane.querySelector(".apk")?.textContent).toContain("next nightly");
    expect(pane.querySelector("canvas, .choices")).toBeNull();
    expect(pane.querySelector(".others b")?.textContent).toBe("Second");
    off();
    expect(pane.querySelector(".others b")).toBeNull();
    close();
    expect(root.isConnected).toBe(false);
  } finally {
    Object.assign(globalThis, saved);
    win.happyDOM.abort();
  }
});
