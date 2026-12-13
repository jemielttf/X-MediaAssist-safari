import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { createI18n } from "./i18n-fixture.mjs";

const sources = await Promise.all(["i18n", "core", "content"].map(name =>
  readFile(new URL(`../Extension/${name}.js`, import.meta.url), "utf8")));

// Keep the original controls mounted while the post underneath them changes.
// The browser fixture separately exercises real DOM mutations and reinjection.
function post(sendMessage) {
  const link = { href: "https://x.com/example/status/123" };
  const time = { closest: selector => selector === "a" ? link : article };
  const video = { closest: () => article };

  const article = {
    querySelectorAll(selector) {
      if (selector.includes("time")) return [time];
      if (selector.includes("video")) return [video];
      return [];
    },
    append() {}
  };

  const elements = [];
  const document = {
    body: {},
    querySelectorAll: () => [article],
    createElement() {
      const element = {
        dataset: {},
        closest: () => article,
        append() {},
        setAttribute() {},
        addEventListener(type, listener) { this[type] = listener; }
      };

      elements.push(element);
      return element;
    }
  };

  const context = vm.createContext({
    URL,
    setTimeout,
    clearTimeout,
    document,
    MutationObserver: class { observe() {} },
    browser: {
      i18n: createI18n("ja"),
      runtime: { sendMessage }
    }
  });

  sources.forEach(source => vm.runInContext(source, context));

  const find = name => elements.find(element => element.className === name);
  const click = (button, isTrusted = true) => button.click({ isTrusted, preventDefault() {} });

  return {
    link,
    video,
    status: find("xma-status"),
    reveal: find("xma-save xma-reveal"),
    save: trusted => click(find("xma-save"), trusted),
    show: () => click(find("xma-save xma-reveal"))
  };
}

test("a recycled post cannot save or reveal the previous post before the next DOM refresh", async () => {
  const messages = [];

  const ui = post(message => {
    messages.push(message);
    if (message.type === "checkConnection") return { ok: true, instance: "fixture" };
    return { ok: true, saved: ["example-123-1.mp4"] };
  });

  await ui.save(false);
  assert.equal(messages.length, 0);

  await ui.save();
  assert.equal(messages.at(-1).postId, "123");
  assert.equal(ui.reveal.hidden, false);

  messages.length = 0;
  ui.link.href = "https://x.com/example/status/456";
  await ui.save();
  await ui.show();

  ui.link.href = "https://x.com/example/status/123";
  ui.video.closest = () => ({}); // Only a nested post still has video.
  await ui.save();

  assert.equal(messages.length, 0);
});

test("a late Finder error cannot replace the result of saving the same post again", async () => {
  let finishReveal, saves = 0;

  const ui = post(message => {
    if (message.type === "checkConnection") return { ok: true, instance: "fixture" };
    if (message.type === "revealFiles") return new Promise(resolve => { finishReveal = resolve; });
    return { ok: true, saved: [++saves === 1 ? "example-123-1.mp4" : "example-123-1 2.mp4"] };
  });

  await ui.save();
  const pending = ui.show();
  await ui.save();

  assert.equal(ui.reveal.disabled, false);
  const result = ui.status.textContent;
  assert.match(result, /example-123-1 2\.mp4/);

  finishReveal({ ok: false, error: "Previous file missing" });
  await pending;

  assert.equal(ui.status.textContent, result);
});
