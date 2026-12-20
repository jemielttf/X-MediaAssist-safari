"use strict";
// Toolbar popup: save a post by URL, optionally overriding GIF settings for this save only.
const t = globalThis.XMediaI18n.text;
globalThis.XMediaI18n.localize(document);

const version = document.querySelector("h1 .version");
const appVersion = browser.runtime.getManifest().version;
if (version && appVersion) {
  version.textContent = `Ver. ${appVersion}`;
  version.hidden = false;
}

const input = document.getElementById("post-url");
const button = document.getElementById("save");
const status = document.getElementById("status");
const reveal = document.getElementById("reveal");
const gifFields = document.getElementById("gif-options");
const formats = document.querySelectorAll('input[name="format"]');

const sendMessage = message => browser.runtime.sendMessage(message);

let gifOptionsReady = false;
let downloading = false;
let saveGeneration = 0;
// Files of the last save, for "Show in Finder", and the result text shown with them.
let saved = [];
let resultText = "";

const checkedValue = name => document.querySelector(`input[name="${name}"]:checked`).value;
const check = (name, value) => {
  document.querySelector(`input[name="${name}"][value="${value}"]`).checked = true;
};

// GIF controls are usable only after the base settings load, and not while saving or in MP4 mode.
function updateGIFControls() {
  gifFields.disabled = !gifOptionsReady || downloading || checkedValue("format") === "mp4";
}

formats.forEach(control => control.addEventListener("change", updateGIFControls));

function setDownloading(active) {
  downloading = active;
  button.disabled = active;
  input.disabled = active;
  formats.forEach(control => { control.disabled = active; });
  updateGIFControls();
}

// Preselect the base GIF settings. On failure, saves omit gifOptions so the background
// re-reads the base settings itself.
const loadGIFOptions = XMediaCore.withTimeout(
  () => sendMessage({ type: "getGIFOptions" }),
  15000,
  t("gif_options_load_failed")
).then(reply => {
  if (!reply?.ok) throw new Error(reply?.error || t("gif_options_load_failed"));

  const options = XMediaCore.validateGIFOptions(reply.gifOptions);

  check("gif-quality", options.quality);
  check("gif-fps", options.maximumFrameRate);
  check("gif-scale", options.scale);
  gifOptionsReady = true;
}).catch(error => {
  status.textContent = t("gif_options_retry", [error.message || t("gif_options_load_failed")]);
}).finally(updateGIFControls);

// Prefill the URL when the active tab is an X post.
browser.tabs.query({ active: true, currentWindow: true })
  .then(tabs => {
    if (!input.value && XMediaCore.parsePostURL(tabs[0]?.url)) input.value = tabs[0].url;
  })
  .catch(() => {});

document.getElementById("download-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (downloading) return;

  saveGeneration++;
  reveal.hidden = true;
  reveal.disabled = false;

  const postId = XMediaCore.parsePostURL(input.value.trim());
  if (!postId) {
    status.textContent = t("invalid_post_url");
    return;
  }

  // Capture the format together with the URL, before waiting for the base settings.
  const format = checkedValue("format");
  setDownloading(true);

  const showProgress = progress => {
    status.textContent = `${XMediaCore.progressMessage(progress)}\n${t("keep_popup_open")}`;
  };
  showProgress(null);

  try {
    await loadGIFOptions;

    const gifOptions = gifOptionsReady ? {
      quality: Number(checkedValue("gif-quality")),
      maximumFrameRate: Number(checkedValue("gif-fps")),
      scale: Number(checkedValue("gif-scale"))
    } : undefined;

    const result = await XMediaCore.requestDownload(
      postId,
      sendMessage,
      format,
      gifOptions,
      { onProgress: showProgress }
    );

    resultText = XMediaCore.resultMessage(result);
    saved = Array.isArray(result?.saved) ? result.saved.filter(XMediaCore.isSavedFilename) : [];
  } catch (error) {
    resultText = error.message || t("popup_disconnected");
    saved = [];
  } finally {
    status.textContent = resultText;
    reveal.hidden = saved.length === 0;
    setDownloading(false);
  }
});

reveal.addEventListener("click", async () => {
  if (reveal.hidden || reveal.disabled) return;

  const generation = saveGeneration;
  reveal.disabled = true;

  const error = await XMediaCore.revealError(saved, sendMessage);
  if (generation !== saveGeneration) return;

  status.textContent = error ? `${resultText}\n${error}` : resultText;
  reveal.disabled = false;
});
