"use strict";

/**
 * 轻量级 GitHub Release 新版本检测器（零侵入、不自动下载执行、纯只读检查）。
 */

const REPO_SLUG = "QingMU-9917/ChromeDeck";
const LATEST_RELEASE_API = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`;
const CACHE_TTL_MS = 30 * 60 * 1000;

let cachedCheck = null;
let cachedAt = 0;

function parseSemver(raw) {
  const m = String(raw || "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

async function checkLatestRelease({ currentVersion, force = false, fetchImpl = null } = {}) {
  const cur = String(currentVersion || "0.0.0").replace(/^v/i, "");
  if (!force && cachedCheck && Date.now() - cachedAt < CACHE_TTL_MS) {
    return cachedCheck;
  }
  const doFetch = fetchImpl || fetch;
  try {
    const res = await doFetch(LATEST_RELEASE_API, {
      method: "GET",
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": `ChromeDeck/${cur}`,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return {
        ok: false,
        currentVersion: cur,
        latestVersion: cur,
        hasUpdate: false,
        releaseUrl: `https://github.com/${REPO_SLUG}/releases`,
        error: `GitHub API HTTP ${res.status}`,
      };
    }
    const data = await res.json();
    const latestTag = String(data?.tag_name || data?.name || "").trim();
    const latestVersion = latestTag.replace(/^v/i, "") || cur;
    const hasUpdate = compareSemver(latestVersion, cur) > 0;
    const result = {
      ok: true,
      currentVersion: cur,
      latestVersion,
      hasUpdate,
      releaseName: String(data?.name || latestTag || ""),
      releaseUrl: String(data?.html_url || `https://github.com/${REPO_SLUG}/releases`),
      publishedAt: String(data?.published_at || ""),
      notesPreview: String(data?.body || "").slice(0, 600),
    };
    cachedCheck = result;
    cachedAt = Date.now();
    return result;
  } catch (err) {
    return {
      ok: false,
      currentVersion: cur,
      latestVersion: cur,
      hasUpdate: false,
      releaseUrl: `https://github.com/${REPO_SLUG}/releases`,
      error: String(err?.message || err),
    };
  }
}

module.exports = {
  REPO_SLUG,
  parseSemver,
  compareSemver,
  checkLatestRelease,
};
