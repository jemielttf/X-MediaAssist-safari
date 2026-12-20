import test from "node:test";
import assert from "node:assert/strict";
import { checkMP4, checkPost, jobSummary, resolvePost, runCanary } from "../script/check_syndication.mjs";

const post = { postId: "1693506675150668145", mediaType: "video" };
const url = "https://video.twimg.com/1280x720/clip.mp4?private=test";
const variant = { url, bitrate: 2000, content_type: "video/mp4" };
const data = {
  id_str: post.postId,
  mediaDetails: [
    { type: "photo" },
    { type: "video", video_info: { variants: [{ ...variant, bitrate: 500, url: url.replace("clip", "low") }, variant] } }
  ]
};
const response = (status, headers, address = url) => ({ status, headers: new Headers(headers), url: address });

test("canary runs the resolver for one string ID, selects the best MP4 and checks headers only", async () => {
  const resolve = id => resolvePost("resolver", id, (file, args, options) => {
    assert.equal(file, "resolver");
    assert.deepEqual(args, [post.postId]);
    assert.equal(options.timeout, 30000);
    assert.equal(options.killSignal, "SIGKILL");
    return JSON.stringify({ ok: true, post: data });
  });
  const detail = await checkPost(post, resolve, async (address, options) => {
    assert.equal(address, url);
    assert.equal(options.method, "HEAD");
    assert.equal(options.redirect, "manual");
    assert.equal(options.credentials, "omit");
    return response(200, { "content-type": "video/mp4; charset=binary" });
  });
  assert.match(detail, /MP4s=2 1280x720 2000 bps HEAD 200/);
  assert.doesNotMatch(detail, /private|clip/);
});

test("resolver errors are bounded and do not disclose raw output", () => {
  for (const [value, expected] of [
    ["not JSON", "resolver_failed"], [null, "resolver_failed"],
    [{ errorCode: "private" }, "resolver_failed"],
    [{ ok: true, post: { ...data, id_str: "1" } }, "post_response_invalid"],
    [{ errorCode: "post_http", httpStatus: 403 }, "post_http HTTP 403"],
    [{ errorCode: "post_timeout" }, "post_timeout"],
    [{ errorCode: "embed_failed" }, "embed_failed"]
  ]) {
    assert.throws(() => resolvePost("resolver", post.postId, () => typeof value === "string" ? value : JSON.stringify(value)),
      { message: "resolvePost " + expected });
  }
  for (const code of ["ETIMEDOUT", "ENOENT"]) {
    assert.throws(() => resolvePost("resolver", post.postId, () => { throw Object.assign(Error(url), { code }); }),
      { message: code === "ETIMEDOUT" ? "resolvePost resolver_timeout" : "resolvePost resolver_failed" });
  }
});

test("missing variants and wrong media types stop before HEAD", async () => {
  const never = () => assert.fail("unexpected network request");
  await assert.rejects(checkPost({ ...post, mediaType: "animated_gif" }, () => data, never), /media_type_mismatch/);
  await assert.rejects(checkPost(post, () => ({ ...data, mediaDetails: [{ type: "video" }] }), never), /no_mp4_variant/);
});

test("HEAD validates each destination before contacting it and follows up to three redirects", async () => {
  for (const location of ["https://evil.test/clip.mp4", "http://video.twimg.com/a.mp4", "/a.m3u8", "https://[", ""]) {
    const calls = [];
    await assert.rejects(checkMP4(url, async address => {
      calls.push(address);
      return response(302, { location });
    }), /mp4_invalid_response/);
    assert.deepEqual(calls, [url]);
  }
  for (const count of [3, 4]) {
    let calls = 0;
    const result = checkMP4(url, async address => ++calls <= count
      ? response(307, { location: "/next.mp4" })
      : response(200, { "content-type": "application/octet-stream" }, address));
    if (count === 3) assert.equal(await result, "application/octet-stream");
    else await assert.rejects(result, /mp4_redirect_limit/);
    assert.equal(calls, 4);
  }
});

test("HEAD distinguishes forbidden, unexpected content and network errors", async () => {
  await assert.rejects(checkMP4(url, async () => response(403)), /HEAD mp4_http HTTP 403/);
  await assert.rejects(checkMP4(url, async () => response(200, { "content-type": "text/html" })), /mp4_invalid_response/);
  await assert.rejects(checkMP4(url, async () => { throw Error(url); }), { message: "HEAD mp4_network_failed" });
});

test("each post gets one retry and a failure does not prevent checking the next post", async () => {
  const waits = [], logs = [];
  let calls = 0;
  const results = await runCanary(async () => {
    if (++calls < 4) throw Error(url);
    return "ok";
  }, ms => waits.push(ms), line => logs.push(line));
  assert.deepEqual(waits, [30000, 30000]);
  assert.deepEqual(results.map(r => [r.mediaType, r.ok, r.attempt]), [["video", false, 2], ["animated_gif", true, 2]]);
  const summary = jobSummary(results);
  assert.match(summary, /video \| FAIL \| 2/);
  assert.match(summary, /animated_gif \| PASS \| 2/);
  assert.doesNotMatch(logs.join(" ") + summary, /private/);
});
