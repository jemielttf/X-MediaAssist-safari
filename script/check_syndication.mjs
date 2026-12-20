// Run via ./script/check_syndication.sh. The Swift process owns WebKit, and the
// extension's parser selects the MP4. Probe only its headers, never the body.
import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import "../Extension/i18n.js";
import "../Extension/core.js";

const POSTS = [
  { postId: "719944021058060289", mediaType: "video" },        // @CaptainAmerica
  { postId: "700090209761779713", mediaType: "animated_gif" }  // @XcorpJP
];

globalThis.browser = { i18n: { getMessage: () => "" } };
const core = globalThis.XMediaCore;

// Keep untrusted responses, URLs and process output out of Actions logs.
class Failure extends Error {
  constructor(stage, code, status) {
    super(`${stage} ${code}${status ? " HTTP " + status : ""}`);
  }
}

export function resolvePost(binary, postId, execute = execFileSync) {
  let reply;
  try {
    const output = execute(binary, [postId], {
      encoding: "utf8", stdio: "pipe", timeout: 30_000, killSignal: "SIGKILL"
    });
    reply = JSON.parse(output);
  } catch (error) {
    throw new Failure("resolvePost", error.code === "ETIMEDOUT" ? "resolver_timeout" : "resolver_failed");
  }

  if (reply?.ok === true) {
    if (reply.post?.id_str !== postId || !Array.isArray(reply.post.mediaDetails)) {
      throw new Failure("resolvePost", "post_response_invalid");
    }
    return reply.post;
  }

  const { errorCode, httpStatus } = reply ?? {};
  if (errorCode === "post_http" && Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599) {
    throw new Failure("resolvePost", errorCode, httpStatus);
  }
  const known = ["embed_failed", "post_timeout", "post_network_failed", "post_unavailable", "post_response_invalid"];
  throw new Failure("resolvePost", known.includes(errorCode) ? errorCode : "resolver_failed");
}

export async function checkMP4(url, request = fetch) {
  const signal = AbortSignal.timeout(20_000);
  for (let hops = 0; hops <= 3; hops++) {
    if (!core.isMP4URL(url)) throw new Failure("HEAD", "mp4_invalid_response");

    let response;
    try {
      response = await request(url, { method: "HEAD", redirect: "manual", credentials: "omit", signal });
    } catch {
      throw new Failure("HEAD", signal.aborted ? "mp4_timeout" : "mp4_network_failed");
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      try {
        if (!location) throw new Error();
        url = new URL(location, url).href;
      } catch {
        throw new Failure("HEAD", "mp4_invalid_response", response.status);
      }
      continue;
    }

    if (response.status !== 200) throw new Failure("HEAD", "mp4_http", response.status);
    const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (!["video/mp4", "application/octet-stream"].includes(type) || !core.isMP4URL(response.url)) {
      throw new Failure("HEAD", "mp4_invalid_response", response.status);
    }
    return type;
  }
  throw new Failure("HEAD", "mp4_redirect_limit");
}

export async function checkPost({ postId, mediaType }, resolve, request) {
  const post = resolve(postId);
  let media;
  try {
    media = core.extractMedia(post, postId);
  } catch (error) {
    const known = ["no_mp4_variant", "no_video", "unsupported_media", "no_downloadable_media"];
    throw new Failure("extractMedia", known.includes(error.message) ? error.message : "post_response_invalid");
  }

  const item = media.find(entry => entry.mediaType === mediaType);
  if (!item) throw new Failure("extractMedia", "media_type_mismatch");

  const type = await checkMP4(item.url, request);
  const variants = post.mediaDetails[item.mediaIndex - 1].video_info.variants;
  const bitrate = variants.find(v => v.url === item.url)?.bitrate;
  const size = new URL(item.url).pathname.match(/\/(\d{1,5}x\d{1,5})\//)?.[1];
  const rate = Number.isSafeInteger(bitrate) && bitrate > 0 ? `${bitrate} bps` : null;
  return [`MP4s=${variants.length}`, size, rate, `HEAD 200 ${type}`].filter(Boolean).join(" ");
}

export async function runCanary(check, wait = delay, log = console.log) {
  const results = [];
  for (const post of POSTS) {
    for (const attempt of [1, 2]) {
      const label = `${post.postId} ${post.mediaType} attempt=${attempt}`;
      try {
        const detail = await check(post);
        log(`PASS ${label} ${detail}`);
        results.push({ ...post, attempt, ok: true, detail });
        break;
      } catch (error) {
        const detail = error instanceof Failure ? error.message : "canary_internal_error";
        if (attempt === 1) {
          log(`RETRY ${label} ${detail}`);
          await wait(30_000);
        } else {
          log(`FAIL ${label} ${detail}`);
          results.push({ ...post, attempt, ok: false, detail });
        }
      }
    }
  }
  return results;
}

export function jobSummary(results) {
  return [
    "### Syndication Canary",
    "",
    "| Post ID | Media | Result | Attempts | Details |",
    "| --- | --- | --- | --- | --- |",
    ...results.map(row =>
      `| ${row.postId} | ${row.mediaType} | ${row.ok ? "PASS" : "FAIL"} | ${row.attempt} | ${row.detail} |`),
    ""
  ].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const binary = process.argv[2];
  if (!binary) {
    console.error("Run ./script/check_syndication.sh to build the resolver first.");
    process.exitCode = 1;
  } else {
    const results = await runCanary(post => checkPost(post, id => resolvePost(binary, id)));
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, jobSummary(results));
    const passed = results.filter(row => row.ok).length;
    console.log(`Result: ${passed}/${results.length} passed`);
    if (passed !== results.length) process.exitCode = 1;
  }
}
