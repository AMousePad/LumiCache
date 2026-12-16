import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { checkHost, showUpdate, hasDesktopServer } from "../src/host-update";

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

function dialogs(reply: unknown, mount: () => void = () => { throw new Error("Unexpected activation"); }) {
  let receive!: (raw: unknown) => void;
  const opened: {title: string; html: string; error: string; open: boolean}[] = [];
  const host = {
    manifest: {name: "Test extension"},
    ui: { showModal({title}: {title: string}) {
      const entry = {title, html: "", error: "", open: true};
      opened.push(entry);
      const part = (selector: string) => ({
        set textContent(text: string) { if (selector === "pre") entry.error = text; },
        hidden: true,
      });
      const pane = {
        set innerHTML(html: string) { entry.html = html; },
        querySelector: part,
      };
      const root = { dataset: {}, attachShadow: () => pane, addEventListener() {}, removeEventListener() {}, focus() {} };
      return { root: root as unknown as HTMLElement, dismiss() { entry.open = false; }, onDismiss() {} };
    } },
    sendToBackend() {},
    onBackendMessage(fn: typeof receive) { receive = fn; return () => {}; },
  };
  const stop = checkHost(host, mount);
  if (reply) receive(reply);
  return { opened, receive, stop };
}

test("a crashed backend opens a dialog with its error instead of mounting", () => {
  const f = dialogs({ type: "lv_host_support", supported: true, error: "boom" });
  expect(f.opened.map(d => [d.title, d.error])).toEqual([["Test extension · Failed to start", "boom"]]);
  f.receive({ type: "lv_host_support", supported: true });
  expect(f.opened).toHaveLength(1);
  f.stop();
  expect(f.opened[0]!.open).toBe(false);
});

test("a frontend that throws while mounting opens the same dialog", () => {
  const original = console.error;
  console.error = () => {};
  try {
    const f = dialogs({ type: "lv_host_support", supported: true }, () => { throw new Error("mount failed"); });
    expect(f.opened.map(d => d.error)).toEqual(["mount failed"]);
    f.stop();
  } finally {
    console.error = original;
  }
});

test("a silent backend is reported after ten probes and the dialog closes when it answers", () => {
  const original = globalThis.setTimeout;
  const queue: (() => void)[] = [];
  globalThis.setTimeout = ((fn: () => void) => { queue.push(fn); return 0; }) as unknown as typeof setTimeout;
  try {
    let mounted = 0;
    const f = dialogs(null, () => { mounted++; });
    for (let i = 0; i < 8; i++) queue.shift()!();
    expect(f.opened).toHaveLength(0);
    queue.shift()!();
    queue.shift()!();
    expect(f.opened.map(d => d.title)).toEqual(["Test extension · Not responding"]);
    f.receive({ type: "lv_host_support", supported: true });
    expect([f.opened[0]!.open, mounted]).toEqual([false, 1]);
    f.stop();
  } finally {
    globalThis.setTimeout = original;
  }
});

test("only a bundled server outside Android counts as Desktop", async () => {
  const original = globalThis.fetch;
  const check = (reply: () => Response) => {
    globalThis.fetch = (async () => reply()) as unknown as typeof fetch;
    return hasDesktopServer();
  };
  try {
    expect(await check(() => Response.json({ os: { platform: "win32" }, backend: { distribution: "bundled" } }))).toBe(true);
    expect(await check(() => Response.json({ os: { platform: "android" }, backend: { distribution: "bundled" } }))).toBe(false);
    expect(await check(() => Response.json({ os: { platform: "win32" }, backend: { distribution: "source" } }))).toBe(false);
    expect(await check(() => Response.json({ backend: {} }))).toBe(false);
    expect(await check(() => new Response("", { status: 401 }))).toBe(false);
    expect(await check(() => { throw new Error("offline"); })).toBe(false);
  } finally {
    globalThis.fetch = original;
  }
});
