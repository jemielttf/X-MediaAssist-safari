/* Shared by the isolated content script, background, popup, and Node tests. */
(() => {
  "use strict";

  const t = (...args) => globalThis.XMediaI18n.text(...args);

  // --- Native messaging protocol -------------------------------------------

  // Must match protocolVersion in SafariWebExtensionHandler.swift.
  const NATIVE_PROTOCOL = 4;
  const NATIVE_APP = "com.jemielttf.XMediaAssist";

  // Native error codes (MediaDownloadError.messageCode) -> localized message keys.
  const NATIVE_ERRORS = Object.freeze({
    invalid_request: "native_invalid_request",
    invalid_response: "native_invalid_response",
    too_large: "native_too_large",
    invalid_mp4: "native_invalid_mp4",
    busy: "save_busy",
    write_failed: "native_write_failed",
    network: "native_network",
    not_found: "native_not_found"
  });

  // Native GIF fallback codes (GIFConversionError.warningCode); each is also a message key.
  const GIF_WARNINGS = new Set([
    "gif_unsupported", "gif_limit", "gif_encoding", "gif_timeout", "gif_busy", "gif_failed"
  ]);

  // Prefer a localized message for known codes; fall back to the native text for unknown ones.
  function nativeError(reply) {
    if (Object.hasOwn(NATIVE_ERRORS, reply?.errorCode)) return t(NATIVE_ERRORS[reply.errorCode]);

    const status = reply?.httpStatus;
    if (reply?.errorCode === "http" && Number.isInteger(status) && status >= 100 && status <= 599) {
      return t("native_http", [status]);
    }

    return typeof reply?.error === "string" && reply.error ? reply.error : t("result_missing");
  }

  // --- GIF options ---------------------------------------------------------

  const GIF_DEFAULTS = Object.freeze({ quality: 95, maximumFrameRate: 20, scale: 1 });

  // Only allowlisted values may reach the native converter (mirrors GIFConversionOptions).
  function validateGIFOptions(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).length !== 3 || ![95, 85, 70].includes(value.quality) ||
        ![30, 25, 20, 15].includes(value.maximumFrameRate) || ![1, 0.75, 0.5].includes(value.scale)) {
      throw new Error(t("invalid_gif_options"));
    }

    return { quality: value.quality, maximumFrameRate: value.maximumFrameRate, scale: value.scale };
  }

  // --- URL validation ------------------------------------------------------

  // Post IDs stay strings: they can exceed Number.MAX_SAFE_INTEGER.
  const POST_ID = /^[1-9][0-9]{0,19}$/;
  const HOSTS = new Set(["x.com", "www.x.com", "twitter.com", "www.twitter.com"]);
  const POST_PATH = /^\/(?:[A-Za-z0-9_]{1,15}|i\/web)\/status\/([1-9][0-9]{0,19})(?:\/(?:video|photo)\/[1-4])?\/?$/;

  function isPostId(value) { return typeof value === "string" && POST_ID.test(value); }

  // Returns the post ID of an X post permalink, or null for anything else.
  function parsePostURL(value) {
    try {
      const url = new URL(value);

      if (url.protocol !== "https:" || !HOSTS.has(url.hostname) || url.username || url.password || url.port) {
        return null;
      }

      return url.pathname.match(POST_PATH)?.[1] ?? null;
    } catch {
      return null;
    }
  }

  function isXPage(value) {
    try {
      const u = new URL(value);

      return u.protocol === "https:" && HOSTS.has(u.hostname) && !u.port && !u.username && !u.password;
    } catch {
      return false;
    }
  }

  // Same boundary as MediaDownloadRequest.isAllowedURL on the native side.
  function isMP4URL(value) {
    try {
      const u = new URL(value);

      return u.protocol === "https:" && u.hostname === "video.twimg.com" &&
        !u.port && !u.username && !u.password && !u.hash && u.pathname.endsWith(".mp4");
    } catch {
      return false;
    }
  }

  // Same names as MediaFile.savedFiles on the native side: "author-postID-index[ N].mp4|gif".
  const SAVED_FILENAME = /^[A-Za-z0-9_]{1,15}-[1-9][0-9]{0,19}-[1-4]( [1-9][0-9]{0,3})?\.(mp4|gif)$/;

  function isSavedFilename(value) { return typeof value === "string" && SAVED_FILENAME.test(value); }

  // --- Post metadata -------------------------------------------------------

  // Only the legacy Node canary still contacts this endpoint directly.
  function syndicationURL(id) {
    if (!isPostId(id)) throw new Error(t("invalid_post_id"));

    // Public embed token, derived from the ID; no account credentials are used.
    const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");

    return `https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=ja&token=${token}`;
  }

  // Pixel count from a ".../1280x720/..." variant path; 0 when absent.
  function resolution(url) {
    const m = new URL(url).pathname.match(/\/(\d+)x(\d+)\//);
    return m ? Number(m[1]) * Number(m[2]) : 0;
  }

  // Picks the best MP4 for each video/GIF of this exact post (never a quoted post).
  // mediaIndex keeps the position among all media, photos included.
  function extractMedia(data, postId) {
    if (!isPostId(postId) || !data || data.id_str !== postId) throw new Error(t("post_unavailable"));
    if (!Array.isArray(data.mediaDetails)) throw new Error(t("no_downloadable_media"));

    const author = /^[A-Za-z0-9_]{1,15}$/.test(data.user?.screen_name ?? "") ? data.user.screen_name : "x";
    const result = [];

    for (const [index, media] of data.mediaDetails.entries()) {
      if (!["video", "animated_gif"].includes(media.type)) continue;

      // Highest bitrate first; resolution breaks ties (or ranks variants without a bitrate).
      const variants = (Array.isArray(media.video_info?.variants) ? media.video_info.variants : [])
        .filter(v => v?.content_type === "video/mp4" && isMP4URL(v.url))
        .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0) ||
          resolution(b.url) - resolution(a.url));

      if (!variants.length) throw new Error(t("no_mp4_variant", [index + 1]));
      result.push({ postId, author, mediaIndex: index + 1, mediaType: media.type, url: variants[0].url });
    }

    if (!result.length) throw new Error(t("no_video"));
    if (result.length > 4) throw new Error(t("unsupported_media"));

    return result;
  }

  // --- Messaging helpers ---------------------------------------------------

  // Longer than the background's 15-second native-call limit so its ordinary error response arrives first.
  const REVEAL_TIMEOUT_MS = 20000;

  // A rejected/timed-out message does not cancel native work. Never retry automatically.
  async function withTimeout(operation, milliseconds, message) {
    let timer;

    try {
      return await Promise.race([
        Promise.resolve().then(operation),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(message)), milliseconds);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Returns the native base GIF options (unvalidated). Any failure throws `message`.
  async function pingNative(sendNative, timeout, message) {
    let reply;

    try {
      reply = await withTimeout(() => sendNative({ type: "ping" }), timeout, message);
    } catch {
      throw new Error(message);
    }

    if (reply?.ok !== true || reply.protocolVersion !== NATIVE_PROTOCOL) throw new Error(message);

    return reply.gifOptions ?? GIF_DEFAULTS;
  }

  // --- Page/popup side: ask the background to save a post -----------------

  // Return an empty string on success. The caller decides whether the result
  // still belongs to the save currently shown on screen.
  async function revealError(filenames, sendMessage) {
    const failure = t("reveal_failed");

    try {
      const reply = await withTimeout(
        () => sendMessage({ type: "revealFiles", filenames }),
        REVEAL_TIMEOUT_MS,
        failure
      );

      return reply?.ok ? "" : reply?.error || failure;
    } catch {
      return failure;
    }
  }

  // `onProgress` receives the background's progress (or null) about once per `progressInterval`.
  async function requestDownload(
    postId,
    sendMessage,
    format = "auto",
    gifOptions,
    { connectionTimeout = 15000, checkInterval = 15000, onProgress, progressInterval = 1000 } = {}
  ) {
    const options = gifOptions === undefined ? {} : { gifOptions: validateGIFOptions(gifOptions) };
    const connectionError = t("extension_disconnected");

    // The background replies with an ID for its lifetime; a different ID means it restarted.
    async function checkConnection() {
      const reply = await withTimeout(
        () => sendMessage({ type: "checkConnection" }),
        connectionTimeout,
        connectionError
      );

      if (reply?.ok !== true || typeof reply.instance !== "string") throw new Error(connectionError);
      return reply.instance;
    }

    const instance = await checkConnection();

    // Rejects once the background is lost or restarted while the save is pending.
    let timer, stopped = false;
    const disconnected = new Promise((_, reject) => {
      async function check() {
        try {
          if (await checkConnection() !== instance) throw new Error(connectionError);
          if (!stopped) timer = setTimeout(check, checkInterval);
        } catch {
          if (!stopped) reject(new Error(connectionError));
        }
      }

      timer = setTimeout(check, checkInterval);
    });

    // Progress is best effort: a failed or late poll is skipped. Only the connection
    // check above decides that the background was lost.
    let progressTimer;

    async function pollProgress() {
      try {
        const reply = await withTimeout(
          () => sendMessage({ type: "getProgress", postId }),
          connectionTimeout,
          connectionError
        );

        if (!stopped && reply?.ok === true) onProgress(reply.progress ?? null);
      } catch { /* skipped */ }

      if (!stopped) progressTimer = setTimeout(pollProgress, progressInterval);
    }

    if (onProgress) progressTimer = setTimeout(pollProgress, progressInterval);

    try {
      // Keep the transfer budget, but detect a lost/restarted background separately.
      // Checks never start another download or cancel native work.
      const download = () => Promise.race([
        disconnected,
        Promise.resolve().then(() => sendMessage({ type: "downloadPost", postId, format, ...options }))
      ]);

      return await withTimeout(download, 45 * 60 * 1000, t("extension_result_timeout"));
    } finally {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(progressTimer);
    }
  }

  // Status text while saving, from getProgress. Missing or malformed fields fall back
  // to a less specific text rather than showing wrong numbers.
  function progressMessage(progress) {
    const number = key => Number.isSafeInteger(progress?.[key]) && progress[key] >= 0 ? progress[key] : -1;
    const index = number("index"), count = number("count");
    if (index < 1) return t("progress_fetching");

    const prefix = count > 1 && index <= count ? `(${index}/${count}) ` : "";
    const megabytes = bytes => (bytes / 1e6).toFixed(1);
    const percent = (done, total) => String(Math.min(100, Math.floor(done / total * 100)));

    if (progress.phase === "converting") {
      const encoded = number("encodedFrames"), total = number("totalFrames");

      return prefix + (encoded >= 0 && total > 0
        ? t("progress_converting_percent", [percent(encoded, total)])
        : t("progress_converting"));
    }

    if (progress.phase === "downloading") {
      const received = number("receivedBytes"), expected = number("expectedBytes");
      if (received < 0) return prefix + t("progress_downloading");

      return prefix + (expected > 0
        ? t("progress_downloading_total", [megabytes(received), megabytes(expected), percent(received, expected)])
        : t("progress_downloading_bytes", [megabytes(received)]));
    }

    return prefix + t("progress_preparing");
  }

  // --- Background side: resolve metadata and save each media item natively --

  async function resolvePost(postId, sendNative, timeout) {
    if (!isPostId(postId)) throw new Error(t("invalid_post_id"));

    const reply = await withTimeout(async () => {
      try {
        return await sendNative({ type: "resolvePost", postId });
      } catch {
        throw new Error(t("native_unavailable"));
      }
    }, timeout, t("post_timeout"));

    if (!reply) throw new Error(t("native_unavailable"));
    if (reply.ok === true) {
      if (reply.post?.id_str !== postId || !Array.isArray(reply.post.mediaDetails)) {
        throw new Error(t("post_response_invalid"));
      }
      return reply.post;
    }

    // Metadata and video transfers can both fail with 403. Keep their diagnostics separate.
    const status = reply.httpStatus;
    switch (reply.errorCode) {
      case "busy": throw new Error(t("save_busy"));
      case "embed_failed": throw new Error(t("embed_failed"));
      case "post_timeout": throw new Error(t("post_timeout"));
      case "post_network_failed": throw new Error(t("post_network_failed"));
      case "post_unavailable": throw new Error(t("post_unavailable"));
      case "post_http":
        if (status === 403) throw new Error(t("post_forbidden"));
        if (status === 429) throw new Error(t("rate_limited"));
        if (Number.isInteger(status) && status >= 400 && status <= 599) {
          throw new Error(t("post_http_failed", [status]));
        }
    }
    throw new Error(t("post_response_invalid"));
  }

  // Never throws: returns { ok, saved, warnings, error? } so partial saves stay visible.
  // `onItem` is told which media item ({ index, count, basename }) is being saved.
  async function downloadPost(postId, {
    sendNative,
    connectionTimeout = 15000,
    resolveTimeout = 25000, // Native lookup expires after 20 seconds.
    downloadTimeout = 650000,
    format = "auto",
    gifOptions,
    onItem
  }) {
    const saved = [];
    const warnings = [];

    try {
      // Check the native extension before fetching or starting any file writes.
      const baseGIFOptions = await pingNative(sendNative, connectionTimeout, t("native_unavailable"));
      const resolvedGIFOptions = validateGIFOptions(gifOptions === undefined ? baseGIFOptions : gifOptions);

      const data = await resolvePost(postId, sendNative, resolveTimeout);

      // Save sequentially; stop at the first failure and keep what was already saved.
      const media = extractMedia(data, postId);

      for (const [position, item] of media.entries()) {
        // Same as MediaDownloadRequest.basename, the key of native progress.
        onItem?.({
          index: position + 1,
          count: media.length,
          basename: `${item.author}-${postId}-${item.mediaIndex}`
        });

        let reply;
        try {
          const request = { type: "download", ...item, format, gifOptions: resolvedGIFOptions };
          reply = await withTimeout(() => sendNative(request), downloadTimeout, "native timeout");
        } catch {
          throw new Error(t("native_disconnected"));
        }

        if (!reply?.ok || typeof reply.filename !== "string") throw new Error(nativeError(reply));
        saved.push(reply.filename);

        // A GIF that fell back to MP4 is saved, but the result is reported as not fully ok.
        if (typeof reply.warning === "string") {
          const warning = GIF_WARNINGS.has(reply.warningCode) ? t(reply.warningCode) : reply.warning;
          warnings.push(`${reply.filename}: ${warning}`);
        }
      }

      return { ok: warnings.length === 0, saved, warnings };
    } catch (error) {
      return { ok: false, saved, warnings, error: error.message || t("save_failed") };
    }
  }

  // Status text for a downloadPost result. Saved files are always listed first.
  function resultMessage(result) {
    if (!result || typeof result.ok !== "boolean") return t("result_unknown");

    const saved = Array.isArray(result.saved) ? result.saved : [];
    const count = [saved.length];

    if (result.ok) return `${t(saved.length === 1 ? "saved_one" : "saved_many", count)}\n${saved.join("\n")}`;

    const savedPart = saved.length
      ? `${t(saved.length === 1 ? "saved_partial_one" : "saved_partial_many", count)}\n${saved.join("\n")}\n`
      : "";
    const warning = Array.isArray(result.warnings) ? result.warnings.join("\n") : "";
    const problems = [warning, result.error].filter(Boolean).join("\n") || t("save_failed");

    return savedPart + problems;
  }

  // Notification for a finished save. A GIF that fell back to MP4 still counts as saved;
  // the reason is in the body. The body stays within SaveNotification's 2,000 characters.
  // Saved files add a "Show in Finder" button (filenames + revealTitle).
  function notificationContent(result) {
    const saved = Array.isArray(result?.saved) ? result.saved : [];
    const failed = result?.ok !== true && (typeof result?.error === "string" || !saved.length);
    const title = t(!failed ? "notify_saved" : saved.length ? "notify_partial" : "notify_failed");
    const body = result?.ok === true ? saved.join("\n") : resultMessage(result);

    const content = { title, body: body.slice(0, 2000) };
    const filenames = saved.filter(isSavedFilename);

    return filenames.length ? { ...content, filenames, revealTitle: t("show_in_finder") } : content;
  }

  globalThis.XMediaCore = Object.freeze({
    t, NATIVE_APP, GIF_DEFAULTS, REVEAL_TIMEOUT_MS,
    validateGIFOptions, isPostId, parsePostURL, isXPage, isMP4URL, isSavedFilename,
    syndicationURL, extractMedia,
    withTimeout, pingNative, revealError, requestDownload, downloadPost,
    nativeError, progressMessage, resultMessage, notificationContent
  });
})();
