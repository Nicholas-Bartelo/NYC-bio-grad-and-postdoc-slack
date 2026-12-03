/**
 * Live-check apply / listings links before posting.
 *
 * Detects:
 * - HTTP 404/410/451
 * - Greenhouse direct board URLs AND custom-domain ?gh_jid= embeds via Greenhouse Jobs API
 * - Greenhouse redirects to ?error=true / board homepage (expired JD)
 * - Ashby 404 closed postings
 * - Workday CXS search verification (with polite retry on 429)
 * - Body copy that says the job is closed
 *
 * Careers listing boards often rate-limit scrapers (403/429);
 * use checkListingsUrl for those so a board wall does not block a good JD.
 */

const CLOSED_JOB_RE =
  /no longer available|job not found|this job is closed|position has been filled|no longer accepting|opening is closed|job has expired|this posting has expired|requisition.{0,40}(closed|cancelled|canceled)|we are no longer accepting|page you requested.{0,40}(not found|doesn.?t exist|does not exist)|job unavailable|this position is no longer|opportunity has been filled|sorry.? this job|posted job is not available|job posting has been removed|this job is no longer posted|role is no longer open|vacancy has been filled|position is closed|job you are trying to view is not available|couldn.?t find that job|we can.?t find this job|this job posting is no longer|currently unavailable|no longer active|this job is no longer accepting applications/i;

const GH_CUSTOM_HOST_TO_BOARD = {
  "generatebiomedicines.com": "generatebiomedicines",
  "www.generatebiomedicines.com": "generatebiomedicines",
  "pathai.com": "pathai",
  "www.pathai.com": "pathai",
  "a16z.com": "a16z",
  "www.a16z.com": "a16z",
  "flatiron.com": "flatironhealth",
  "www.flatiron.com": "flatironhealth",
  "kymeratx.com": "kymeratherapeutics",
  "www.kymeratx.com": "kymeratherapeutics",
};

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const workdaySearchCache = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isGreenhouseHost(hostname) {
  return (
    hostname === "boards.greenhouse.io" ||
    hostname === "job-boards.greenhouse.io"
  );
}

function isWorkdayHost(hostname) {
  return hostname.endsWith("myworkdayjobs.com");
}

function parseGreenhouseJob(href) {
  try {
    const u = new URL(href);
    if (isGreenhouseHost(u.hostname)) {
      const m = u.pathname.match(/^\/([^/]+)\/jobs\/(\d+)/);
      if (m) return { board: m[1], jobId: m[2] };
      const jid = u.searchParams.get("gh_jid");
      const board = u.pathname.split("/").filter(Boolean)[0];
      if (board && jid && /^\d+$/.test(jid)) return { board, jobId: jid };
      return null;
    }
    const jid = u.searchParams.get("gh_jid");
    if (jid && /^\d+$/.test(jid)) {
      const board = GH_CUSTOM_HOST_TO_BOARD[u.hostname.toLowerCase()];
      if (board) return { board, jobId: jid };
    }
    return null;
  } catch {
    return null;
  }
}

async function checkGreenhouseApi(board, jobId, { timeoutMs = 12000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const api = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs/${encodeURIComponent(jobId)}`;
    const res = await fetch(api, {
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      signal: controller.signal,
    });
    if (res.status === 200) {
      const json = await res.json();
      if (json && json.id) {
        return { ok: true, status: 200, title: json.title || null };
      }
      return { ok: false, status: 200, reason: "greenhouse_api_empty" };
    }
    if (res.status === 404 || res.status === 410) {
      return { ok: false, status: res.status, reason: "greenhouse_job_closed" };
    }
    return { ok: null, status: res.status, reason: `greenhouse_api_http_${res.status}` };
  } catch (error) {
    return {
      ok: null,
      status: 0,
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

function greenhouseLostJob(originalUrl, finalUrl) {
  try {
    const a = new URL(originalUrl);
    const b = new URL(finalUrl);
    if (!isGreenhouseHost(a.hostname)) return false;
    if (/[?&]error=true\b/i.test(b.search)) return true;
    const hadId = /\/jobs\/\d+/.test(a.pathname);
    const stillHasId = /\/jobs\/\d+/.test(b.pathname);
    return hadId && !stillHasId;
  } catch {
    return false;
  }
}

/** Parse Workday external career URL -> tenant/site/slug/req id. */
export function parseWorkdayJobUrl(href) {
  try {
    const u = new URL(href);
    if (!isWorkdayHost(u.hostname)) return null;
    const parts = u.pathname.split("/").filter(Boolean);
    const jobIdx = parts.findIndex((p) => p.toLowerCase() === "job");
    if (jobIdx < 1 || !parts[jobIdx + 1]) return null;
    const site = parts[jobIdx - 1];
    let slug = parts[jobIdx + 1];
    if (
      parts[jobIdx + 2] &&
      !parts[jobIdx + 1].includes("_") &&
      parts[jobIdx + 2].includes("_")
    ) {
      slug = parts[jobIdx + 2];
    }
    const idMatch = slug.match(/_((?:JR|R-?)?[A-Z]?\d[\w-]*)$/i);
    return {
      host: u.hostname,
      tenant: u.hostname.split(".")[0],
      site,
      slug,
      reqId: idMatch ? idMatch[1] : null,
      origin: u.origin,
    };
  } catch {
    return null;
  }
}

/**
 * Workday SPA shells often return HTTP 200 for closed jobs.
 * Confirm the requisition still appears in the public CXS jobs search.
 */
export async function checkWorkdayJobLive(href) {
  const parsed = parseWorkdayJobUrl(href);
  if (!parsed) return null;

  const tryIds = [];
  if (parsed.reqId) {
    tryIds.push(parsed.reqId);
    if (/-1$/i.test(parsed.reqId)) tryIds.push(parsed.reqId.replace(/-1$/i, ""));
  }
  const num = parsed.slug.match(/(\d{5,})/);
  if (num && !tryIds.includes(num[1])) tryIds.push(num[1]);

  if (!tryIds.length) {
    return { ok: null, status: 0, reason: "workday_no_req_id" };
  }

  const api = `https://${parsed.host}/wday/cxs/${parsed.tenant}/${parsed.site}/jobs`;
  for (const id of tryIds) {
    const cacheKey = `${api}::${id}`;
    if (workdaySearchCache.has(cacheKey)) {
      const cached = workdaySearchCache.get(cacheKey);
      if (cached.ok !== false) return cached;
      continue;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(api, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            "user-agent": USER_AGENT,
          },
          body: JSON.stringify({
            appliedFacets: {},
            limit: 20,
            offset: 0,
            searchText: id,
          }),
          signal: AbortSignal.timeout(12000),
        });
        if (res.status === 429 && attempt === 0) {
          await sleep(1200);
          continue;
        }
        if (res.status === 401 || res.status === 403 || res.status === 429) {
          const r = { ok: null, status: res.status, reason: "workday_search_blocked" };
          workdaySearchCache.set(cacheKey, r);
          return r;
        }
        if (res.status === 404 || res.status === 410) {
          const r = { ok: false, status: res.status, reason: "workday_search_dead" };
          workdaySearchCache.set(cacheKey, r);
          return r;
        }
        if (res.status < 200 || res.status >= 400) {
          return { ok: null, status: res.status, reason: `workday_search_http_${res.status}` };
        }
        const json = await res.json();
        const hit = (json.jobPostings || []).find((j) =>
          String(j.externalPath || "").includes(id),
        );
        if (hit) {
          const path = hit.externalPath.startsWith("/")
            ? hit.externalPath
            : `/${hit.externalPath}`;
          const canonical = `${parsed.origin}/en-US/${parsed.site}${path}`;
          const r = {
            ok: true,
            status: res.status,
            reason: null,
            title: hit.title || null,
            canonicalUrl: canonical,
          };
          workdaySearchCache.set(cacheKey, r);
          return r;
        }
        workdaySearchCache.set(cacheKey, { ok: false, status: 200, reason: "workday_req_not_listed" });
        break;
      } catch (error) {
        return {
          ok: null,
          status: 0,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }
  }
  return { ok: false, status: 200, reason: "workday_req_not_listed" };
}

async function probeHtml(href, { timeoutMs = 18000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(href, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "user-agent": USER_AGENT,
        accept: "text/html,application/xhtml+xml",
      },
    });
    const body = await res.text();
    return {
      status: res.status,
      error: null,
      body,
      finalUrl: res.url,
    };
  } catch (error) {
    return {
      status: 0,
      error: error instanceof Error ? error.message : String(error),
      body: "",
      finalUrl: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkApplyUrl(href, { timeoutMs = 18000 } = {}) {
  // 1. Greenhouse Jobs API (authoritative for both direct GH boards and ?gh_jid= embeds).
  const gh = parseGreenhouseJob(href);
  if (gh) {
    const ghRes = await checkGreenhouseApi(gh.board, gh.jobId, { timeoutMs: Math.min(timeoutMs, 12000) });
    if (ghRes.ok === true) {
      return { ok: true, status: ghRes.status };
    }
    if (ghRes.ok === false) {
      return { ok: false, status: ghRes.status, reason: ghRes.reason };
    }
  }

  // 2. Workday: CXS search is authoritative (HTML is often an empty SPA shell).
  try {
    if (href && isWorkdayHost(new URL(href).hostname)) {
      const wd = await checkWorkdayJobLive(href);
      if (wd && wd.ok === true) {
        return { ok: true, status: wd.status, canonicalUrl: wd.canonicalUrl || null };
      }
      if (wd && wd.ok === false) {
        return { ok: false, status: wd.status, reason: wd.reason };
      }
      if (wd && wd.reason === "workday_search_blocked") {
        // Rate-limited (429) or blocked by Workday WAF; do not post unverified Workday URL.
        return { ok: false, status: wd.status, reason: wd.reason };
      }
    }
  } catch {
    // Fall through to HTML check if URL parsing failed.
  }

  const { status, error, body, finalUrl } = await probeHtml(href, { timeoutMs });
  if (error) {
    return { ok: false, status: 0, reason: error };
  }
  if (status === 404 || status === 410 || status === 451) {
    return { ok: false, status, reason: "dead_link" };
  }
  if (finalUrl && greenhouseLostJob(href, finalUrl)) {
    return { ok: false, status, reason: "greenhouse_expired_redirect" };
  }
  if (body && CLOSED_JOB_RE.test(body.slice(0, 150000))) {
    return { ok: false, status, reason: "closed_job_page" };
  }
  if (status >= 200 && status < 400) {
    return { ok: true, status };
  }
  if (status === 401 || status === 403 || status === 429) {
    return { ok: false, status, reason: "blocked_or_uncertain" };
  }
  return { ok: false, status, reason: `http_${status}` };
}

/** Listings boards: allow common bot walls / rate limits. */
export async function checkListingsUrl(href, { timeoutMs = 15000 } = {}) {
  const { status, error } = await probeHtml(href, { timeoutMs });
  if (error) {
    return { ok: true, status: 0, reason: `network_uncertain:${error}` };
  }
  if (status === 404 || status === 410 || status === 451) {
    return { ok: false, status, reason: "dead_link" };
  }
  if (status >= 200 && status < 400) {
    return { ok: true, status };
  }
  if (status === 401 || status === 403 || status === 429) {
    return { ok: true, status, reason: "board_bot_wall_allowed" };
  }
  return { ok: false, status, reason: `http_${status}` };
}
