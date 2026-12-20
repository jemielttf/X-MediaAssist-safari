import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { createI18n } from "./i18n-fixture.mjs";

const sources = await Promise.all(["i18n", "core", "popup"].map(name =>
  readFile(new URL(`../Extension/${name}.js`, import.meta.url), "utf8")));

const settle = () => new Promise(resolve => setImmediate(resolve));

function popup(sendMessage, version = "1.2.3") {
  const element = value => ({
    value,
    disabled: false,
    textContent: "",
    listeners: {},
    addEventListener(type, listener) { this.listeners[type] = listener; }
  });

  const elements = Object.fromEntries(
    ["post-url", "save", "status", "reveal", "gif-options", "download-form"].map(id => [id, element("")])
  );
  elements.reveal.hidden = true;
  elements.version = { hidden: true, textContent: "" };
  elements["post-url"].value = "https://x.com/example/status/123";

  const groups = Object.fromEntries(Object.entries({
    format: ["auto", "mp4"],
    "gif-quality": ["95", "85", "70"],
    "gif-fps": ["20", "30", "25", "15"],
    "gif-scale": ["1", "0.75", "0.5"]
  }).map(([name, values]) => {
    let selected = values[0];

    return [name, values.map(value => Object.defineProperty(element(value), "checked", {
      get: () => selected === value,
      set: checked => { if (checked) selected = value; }
    }))];
  }));

  const timers = new Map();

  const context = vm.createContext({
    URL, AbortSignal,
    setTimeout(callback, milliseconds) {
      const timer = {};
      timers.set(timer, { callback, milliseconds });
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); },

    document: {
      documentElement: {},
      getElementById: id => elements[id],
      querySelector(selector) {
        if (selector === "h1 .version") return elements.version;
        const match = selector.match(/^input\[name="([^"]+)"\](?:\[value="([^"]+)"\]|:checked)$/);
        return groups[match[1]].find(control => match[2] ? control.value === match[2] : control.checked);
      },
      querySelectorAll: selector => selector === 'input[name="format"]' ? groups.format : []
    },

    browser: {
      i18n: createI18n("ja"),
      tabs: { query: async () => [] },
      runtime: { sendMessage, getManifest: () => ({ version }) }
    }
  });

  sources.forEach(source => vm.runInContext(source, context));

  return {
    elements, groups, timers,
    submit: () => elements["download-form"].listeners.submit({ preventDefault() {} }),
    expire() {
      const entry = [...timers.entries()].find(([, timer]) => timer.milliseconds === 15000);
      assert.ok(entry, "a pending settings/connection request must have a 15-second deadline");

      timers.delete(entry[0]);
      entry[1].callback();
    }
  };
}

test("popup shows the manifest version before settings load and hides a missing version", () => {
  const pending = () => new Promise(() => {});
  assert.deepEqual(popup(pending, "2.5.1").elements.version, { hidden: false, textContent: "Ver. 2.5.1" });
  assert.deepEqual(popup(pending, "").elements.version, { hidden: true, textContent: "" });
});

test("popup loads GIF defaults and sends the selected options once", async () => {
  const messages = [];
  const options = { quality: 85, maximumFrameRate: 25, scale: 0.75 };

  const ui = popup(async message => {
    messages.push(message);
    if (message.type === "getGIFOptions") return { ok: true, gifOptions: options };
    if (message.type === "checkConnection") return { ok: true, instance: "background" };
    return { ok: true, saved: ["saved.gif"] };
  });

  await settle();
  assert.equal(ui.elements["gif-options"].disabled, false);

  await ui.submit();

  assert.deepEqual(messages.map(message => message.type), ["getGIFOptions", "checkConnection", "downloadPost"]);
  assert.equal(JSON.stringify(messages[2].gifOptions), JSON.stringify(options));
  assert.equal(ui.elements.save.disabled, false);
  assert.equal(ui.elements["gif-options"].disabled, false);
  assert.match(ui.elements.status.textContent, /saved\.gif/);
  assert.equal(ui.timers.size, 0);
});

test("popup captures URL and format together and locks inputs while waiting for settings", async () => {
  let settings;
  const downloads = [];

  const ui = popup(message => {
    if (message.type === "getGIFOptions") return new Promise(resolve => { settings = resolve; });
    if (message.type === "checkConnection") return { ok: true, instance: "background" };
    downloads.push(message);
    return { ok: true, saved: ["example-123-1.gif"] };
  });

  await settle();
  const saving = ui.submit();
  assert.equal(ui.elements["post-url"].disabled, true);
  assert.ok(ui.groups.format.every(control => control.disabled));

  // Even a programmatic change must not change an already submitted request.
  ui.elements["post-url"].value = "https://x.com/example/status/456";
  ui.groups.format[1].checked = true;
  await ui.submit();

  settings({ ok: true, gifOptions: { quality: 95, maximumFrameRate: 20, scale: 1 } });
  await saving;

  assert.deepEqual(downloads.map(m => [m.postId, m.format]), [["123", "auto"]]);
  assert.equal(ui.elements["post-url"].disabled, false);
  assert.ok(ui.groups.format.every(control => !control.disabled));
  assert.equal(ui.elements["gif-options"].disabled, true);

  await ui.submit();
  assert.deepEqual(downloads.map(m => [m.postId, m.format]), [["123", "auto"], ["456", "mp4"]]);
});

test("popup preserves the base-settings retry path after GIF settings fail", async () => {
  const messages = [];

  const ui = popup(async message => {
    messages.push(message);
    if (message.type === "getGIFOptions") throw new Error("settings unavailable");
    if (message.type === "checkConnection") return { ok: true, instance: "background" };
    return { ok: true, saved: ["saved.gif"] };
  });

  await settle();
  assert.match(ui.elements.status.textContent, /保存時に基本設定を再取得/);

  await ui.submit();

  assert.deepEqual(messages.map(message => message.type), ["getGIFOptions", "checkConnection", "downloadPost"]);
  assert.equal(messages[2].gifOptions, undefined);
  assert.equal(ui.elements.save.disabled, false);
  assert.equal(ui.elements["gif-options"].disabled, true);
  assert.match(ui.elements.status.textContent, /saved\.gif/);
  assert.equal(ui.timers.size, 0);
});

test("lost GIF settings and connection replies release the popup without starting or retrying a save", async () => {
  const messages = [];
  let reply;

  const ui = popup(message => {
    messages.push(message);
    return new Promise(resolve => { if (message.type === "getGIFOptions") reply = resolve; });
  });

  const saving = ui.submit();
  await settle();
  assert.equal(ui.elements.save.disabled, true);

  ui.expire();
  await settle();
  assert.deepEqual(messages.map(message => message.type), ["getGIFOptions", "checkConnection"]);

  ui.expire();
  await saving;

  assert.equal(ui.elements.save.disabled, false);
  assert.equal(ui.elements["post-url"].disabled, false);
  assert.ok(ui.groups.format.every(control => !control.disabled));
  assert.equal(ui.elements["gif-options"].disabled, true);
  assert.match(ui.elements.status.textContent, /接続が切れ/);
  assert.equal(ui.timers.size, 0);

  reply({ ok: true, gifOptions: { quality: 70, maximumFrameRate: 15, scale: 0.5 } });
  await settle();

  assert.equal(ui.groups["gif-quality"].find(control => control.checked).value, "95");
  assert.equal(ui.elements["gif-options"].disabled, true);
  assert.deepEqual(messages.map(message => message.type), ["getGIFOptions", "checkConnection"]);
});

test("popup shows progress while saving and reveals only saved files in Finder", async () => {
  const messages = [];
  let finish, revealReply = { ok: true };

  const ui = popup(async message => {
    messages.push(message);
    if (message.type === "getGIFOptions") return {
      ok: true,
      gifOptions: { quality: 95, maximumFrameRate: 20, scale: 1 }
    };
    if (message.type === "checkConnection") return { ok: true, instance: "background" };
    if (message.type === "getProgress") return {
      ok: true,
      progress: { index: 1, count: 1, phase: "converting", encodedFrames: 1, totalFrames: 4 }
    };
    if (message.type === "revealFiles") return revealReply;
    return new Promise(resolve => { finish = resolve; });
  });

  await settle();
  const saving = ui.submit();
  await settle();

  assert.equal(ui.elements.reveal.hidden, true);
  assert.match(ui.elements.status.textContent, /投稿情報を取得中…\n完了までこの画面/);

  // Fire the 1-second progress poll.
  const [timer, poll] = [...ui.timers.entries()].find(([, entry]) => entry.milliseconds === 1000);
  ui.timers.delete(timer);
  poll.callback();
  await settle();

  assert.match(ui.elements.status.textContent, /GIFに変換中（25%）/);

  finish({ ok: true, saved: ["example-123-1.gif", "../not-ours.gif"] });
  await saving;

  assert.equal(ui.elements.reveal.hidden, false);

  const result = ui.elements.status.textContent;
  await ui.elements.reveal.listeners.click();
  assert.equal(JSON.stringify(messages.at(-1)), JSON.stringify({ type: "revealFiles", filenames: ["example-123-1.gif"] }));
  assert.equal(ui.elements.status.textContent, result);

  revealReply = { ok: false, error: "見つかりません" };
  await ui.elements.reveal.listeners.click();
  assert.equal(ui.elements.status.textContent, `${result}\n見つかりません`);
  assert.equal(ui.elements.reveal.disabled, false);
});

test("popup re-enables the Finder button and shows an error when the reveal reply is lost", async () => {
  const messages = [];

  const ui = popup(async message => {
    messages.push(message);
    if (message.type === "getGIFOptions") return {
      ok: true,
      gifOptions: { quality: 95, maximumFrameRate: 20, scale: 1 }
    };
    if (message.type === "checkConnection") return { ok: true, instance: "background" };
    if (message.type === "revealFiles") return new Promise(() => {});
    return { ok: true, saved: ["example-123-1.gif"] };
  });

  await settle();
  await ui.submit();
  assert.equal(ui.elements.reveal.hidden, false);

  const result = ui.elements.status.textContent;
  const revealing = ui.elements.reveal.listeners.click();
  await settle();

  assert.equal(ui.elements.reveal.disabled, true);
  assert.equal(JSON.stringify(messages.at(-1)), JSON.stringify({ type: "revealFiles", filenames: ["example-123-1.gif"] }));

  const entry = [...ui.timers.entries()].find(([, timer]) => timer.milliseconds === 20000);
  assert.ok(entry, "a pending reveal request must have a 20-second deadline");

  ui.timers.delete(entry[0]);
  entry[1].callback();
  await revealing;

  assert.equal(ui.elements.reveal.disabled, false);
  assert.equal(ui.elements.status.textContent, `${result}\nFinderで表示できませんでした。`);
  assert.equal(ui.timers.size, 0);
});

test("a previous Finder timeout cannot change a new result or unlock its pending Finder request", async () => {
  const reveals = [];

  const ui = popup(message => {
    if (message.type === "getGIFOptions") return {
      ok: true,
      gifOptions: { quality: 95, maximumFrameRate: 20, scale: 1 }
    };
    if (message.type === "checkConnection") return { ok: true, instance: "background" };
    if (message.type === "revealFiles") return new Promise(resolve => {
      reveals.push({ file: message.filenames[0], resolve });
    });
    return { ok: true, saved: [`example-${message.postId}-1.mp4`] };
  });

  await ui.submit();
  const first = ui.elements.reveal.listeners.click();
  await settle();
  const [timer, deadline] = [...ui.timers].find(([, value]) => value.milliseconds === 20000);

  ui.elements["post-url"].value = "https://x.com/example/status/456";
  await ui.submit();

  const result = ui.elements.status.textContent;
  assert.match(result, /example-456-1\.mp4/);
  assert.equal(ui.elements.reveal.disabled, false);

  const second = ui.elements.reveal.listeners.click();
  await settle();
  assert.deepEqual(reveals.map(r => r.file), ["example-123-1.mp4", "example-456-1.mp4"]);

  ui.timers.delete(timer);
  deadline.callback();
  await first;

  assert.equal(ui.elements.status.textContent, result);
  assert.equal(ui.elements.reveal.disabled, true);

  reveals[1].resolve({ ok: true });
  await second;

  assert.equal(ui.elements.reveal.disabled, false);
  assert.equal(ui.timers.size, 0);
});
