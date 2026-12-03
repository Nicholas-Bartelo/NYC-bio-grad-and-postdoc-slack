#!/usr/bin/env node
/**
 * Post opportunities to each opportunities-* Slack channel.
 *
 * Each entry features one specific role (responsibilities + qualifications)
 * and also links a careers/listings page clearly labeled as a job board
 * (many roles — not a single job).
 *
 * Most channels post 1 role/day. The spatial channel posts 2/day.
 *
 * Flow per channel each day:
 * 1. Check curated bank (data/opportunities/<channel>.json) for unused live postings.
 * 2. When the curated bank runs out (or remaining links are closed), automatically
 *    search live public ATS career boards (Greenhouse / Ashby) for fresh unposted roles.
 * 3. If no new valid posting is found today across both sources, post a clear notice
 *    to that Slack channel stating nothing new was found today and that it will check
 *    again tomorrow — and automatically retry on the next day.
 *
 * Never re-posts an opportunity already in posted-history (keys ∪ entries).
 * Applies to cron-job.org (repository_dispatch), GitHub schedule, and manual
 * Run workflow. History: data/opportunities/posted-history.json
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  allowRepostToday,
  dayIndex,
  easternDateKey,
  shouldPostNow,
} from "./lib/eastern.mjs";
import { checkApplyUrl, checkListingsUrl } from "./lib/link-health.mjs";
import { discoverLiveOpportunities } from "./lib/live-discovery.mjs";
import {
  getChannelHistory,
  healChannelKeysFromEntries,
  historyHasOpportunity,
  loadPostedHistory,
  opportunityKey,
  recordEmptyNotice,
  recordPosted,
  resetChannelKeys,
  savePostedHistory,
} from "./lib/posted-history.mjs";
import { validateApplyUrl, validateHttpsUrl } from "./lib/safe-url.mjs";
import { postToSlack } from "./lib/slack-post.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const DATA_DIR = join(ROOT, "data", "opportunities");
const HISTORY_PATH = join(DATA_DIR, "posted-history.json");

export const CHANNELS = [
  {
    id: "biotech",
    label: "biotech",
    slackChannel: "opportunities-biotech",
    file: "biotech.json",
    webhookEnv: "SLACK_WEBHOOK_URL_OPPORTUNITIES_BIOTECH",
    channelIdEnv: "SLACK_CHANNEL_ID_OPPORTUNITIES_BIOTECH",
    postsPerDay: 1,
  },
  {
    id: "vc",
    label: "VC",
    slackChannel: "opportunities-vc",
    file: "vc.json",
    webhookEnv: "SLACK_WEBHOOK_URL_OPPORTUNITIES_VC",
    channelIdEnv: "SLACK_CHANNEL_ID_OPPORTUNITIES_VC",
    postsPerDay: 1,
  },
  {
    id: "pharma",
    label: "pharma",
    slackChannel: "opportunities-pharma",
    file: "pharma.json",
    webhookEnv: "SLACK_WEBHOOK_URL_OPPORTUNITIES_PHARMA",
    channelIdEnv: "SLACK_CHANNEL_ID_OPPORTUNITIES_PHARMA",
    postsPerDay: 1,
  },
  {
    id: "entrepreneurship",
    label: "entrepreneurship",
    slackChannel: "opportunities-entrepreneurship",
    file: "entrepreneurship.json",
    webhookEnv: "SLACK_WEBHOOK_URL_OPPORTUNITIES_ENTREPRENEURSHIP",
    channelIdEnv: "SLACK_CHANNEL_ID_OPPORTUNITIES_ENTREPRENEURSHIP",
    postsPerDay: 1,
  },
  {
    id: "spatial",
    label: "spatial omics",
    slackChannel: "opportunities-spatial",
    file: "spatial.json",
    webhookEnv: "SLACK_WEBHOOK_URL_OPPORTUNITIES_SPATIAL",
    channelIdEnv: "SLACK_CHANNEL_ID_OPPORTUNITIES_SPATIAL",
    postsPerDay: 2,
  },
];

function loadOpportunities(file) {
  const raw = JSON.parse(readFileSync(join(DATA_DIR, file), "utf8"));
  if (!Array.isArray(raw)) {
    throw new Error(`${file} must be a JSON array`);
  }
  return raw;
}

function asCleanText(val) {
  if (typeof val === "string") return val.trim();
  if (Array.isArray(val)) {
    return val
      .map((v) => String(v || "").trim())
      .filter(Boolean)
      .join("; ");
  }
  return "";
}

export function normalizeItem(item) {
  if (!item || typeof item !== "object") return null;
  const company = typeof item.company === "string" ? item.company.trim() : "";
  const companyType =
    typeof item.companyType === "string" ? item.companyType.trim() : "";
  const mission = typeof item.mission === "string" ? item.mission.trim() : "";
  if (!company || !companyType || !mission) return null;

  const featured =
    item.featured && typeof item.featured === "object" ? item.featured : null;
  const position = (
    typeof featured?.position === "string"
      ? featured.position
      : typeof item.position === "string"
        ? item.position
        : typeof item.title === "string"
          ? item.title
          : ""
  ).trim();
  const description = asCleanText(featured?.description ?? item.description);
  const responsibilities = asCleanText(
    featured?.responsibilities ?? item.responsibilities,
  );
  const qualifications = asCleanText(
    featured?.qualifications ?? item.qualifications,
  );
  const location =
    typeof item.location === "string"
      ? item.location.trim()
      : typeof featured?.location === "string"
        ? featured.location.trim()
        : "";
  const spatialFocus =
    typeof item.spatialFocus === "string"
      ? item.spatialFocus.trim()
      : typeof featured?.spatialFocus === "string"
        ? featured.spatialFocus.trim()
        : "";
  const featuredApplyRaw =
    typeof featured?.applyUrl === "string"
      ? featured.applyUrl
      : typeof item.applyUrl === "string"
        ? item.applyUrl
        : "";
  const listingsRaw =
    typeof item.listingsUrl === "string" ? item.listingsUrl : "";

  if (!position || !description || !responsibilities || !qualifications) {
    return null;
  }
  if (!featuredApplyRaw || !listingsRaw) return null;

  const featuredUrl = validateApplyUrl(featuredApplyRaw);
  // Listings hubs may be board homepages; applyUrl may not.
  const listingsUrl = validateHttpsUrl(listingsRaw);
  if (!featuredUrl.ok || !listingsUrl.ok) return null;

  // Featured JD must be a specific posting, not the same careers board URL.
  if (featuredUrl.href === listingsUrl.href) return null;

  const normalized = {
    company,
    companyType,
    mission,
    position,
    description,
    responsibilities,
    qualifications,
    location,
    spatialFocus,
    applyUrl: featuredUrl.href,
    listingsUrl: listingsUrl.href,
    postedBy: item.postedBy ?? null,
    discoveredLive: Boolean(item.discoveredLive),
  };
  return { ...normalized, key: opportunityKey(normalized) };
}

async function verifyAndPickFromPool(
  pool,
  date,
  channelId,
  { startSeed, useOrder = false, checkApply = checkApplyUrl, checkListings = checkListingsUrl } = {},
) {
  if (!pool.length) return { picked: null, skipped: [] };
  const start = useOrder ? 0 : dayIndex(date, pool.length, startSeed);
  const skipped = [];
  for (let offset = 0; offset < pool.length; offset++) {
    const candidate = pool[(start + offset) % pool.length];
    const featuredHealth = await checkApply(candidate.applyUrl);
    if (!featuredHealth.ok) {
      skipped.push({
        company: candidate.company,
        position: candidate.position,
        applyUrl: candidate.applyUrl,
        status: featuredHealth.status,
        reason: featuredHealth.reason,
      });
      continue;
    }

    const listingsHealth = await checkListings(candidate.listingsUrl);
    if (!listingsHealth.ok) {
      skipped.push({
        company: candidate.company,
        position: candidate.position,
        applyUrl: candidate.listingsUrl,
        status: listingsHealth.status,
        reason: `listings_${listingsHealth.reason}`,
      });
      continue;
    }

    const applyUrl = featuredHealth.canonicalUrl || candidate.applyUrl;
    return {
      picked: {
        ...candidate,
        applyUrl,
        linkStatus: featuredHealth.status,
        listingsStatus: listingsHealth.status,
        skipped,
      },
      skipped,
    };
  }
  return { picked: null, skipped };
}

export async function pickHealthyOpportunity(
  items,
  date,
  channelId,
  history,
  {
    excludeKeys = [],
    excludeUrls = [],
    discover = discoverLiveOpportunities,
    checkApply = checkApplyUrl,
    checkListings = checkListingsUrl,
    disableLiveDiscovery = process.env.DISABLE_LIVE_DISCOVERY === "1",
  } = {},
) {
  const candidates = items
    .map(normalizeItem)
    .filter(Boolean)
    .filter((c) => !excludeKeys.includes(c.key));

  let channelHistory = getChannelHistory(history, channelId);
  let unused = candidates.filter(
    (c) =>
      !historyHasOpportunity(channelHistory.keys, {
        company: c.company,
        position: c.position,
        applyUrl: c.applyUrl,
      }),
  );
  let cycleReset = false;
  const allSkipped = [];

  // 1. Try unused items from the curated static bank first.
  if (unused.length > 0) {
    const bankAttempt = await verifyAndPickFromPool(unused, date, channelId, {
      startSeed: `${channelId}:unused:${excludeKeys.length}`,
      checkApply,
      checkListings,
    });
    allSkipped.push(...bankAttempt.skipped);
    if (bankAttempt.picked) {
      return {
        ...bankAttempt.picked,
        skipped: allSkipped,
        cycleReset,
        source: "bank",
      };
    }
  }

  // 2. Bank is exhausted or all remaining bank links are closed -> search live ATS boards.
  if (!disableLiveDiscovery) {
    const liveRaw = await discover(channelId, {
      history,
      excludeKeys: new Set(excludeKeys),
      excludeUrls: new Set(excludeUrls),
      date,
      limit: 12,
    });
    const liveCandidates = liveRaw
      .map(normalizeItem)
      .filter(Boolean)
      .filter((c) => !excludeKeys.includes(c.key))
      .filter(
        (c) =>
          !historyHasOpportunity(channelHistory.keys, {
            company: c.company,
            position: c.position,
            applyUrl: c.applyUrl,
          }),
      );

    if (liveCandidates.length > 0) {
      const liveAttempt = await verifyAndPickFromPool(
        liveCandidates,
        date,
        channelId,
        {
          useOrder: true,
          checkApply,
          checkListings,
        },
      );
      allSkipped.push(...liveAttempt.skipped);
      if (liveAttempt.picked) {
        return {
          ...liveAttempt.picked,
          skipped: allSkipped,
          cycleReset,
          source: "live_discovery",
        };
      }
    }
  }

  // 3. Optional explicit cycle reset (off by default).
  if (
    unused.length === 0 &&
    candidates.length > 0 &&
    process.env.ALLOW_OPPORTUNITY_CYCLE_RESET === "1"
  ) {
    console.warn(
      JSON.stringify({
        warning: "opportunity_cycle_reset",
        channelId,
        bankSize: candidates.length,
        note: "ALLOW_OPPORTUNITY_CYCLE_RESET=1 — clearing keys and recirculating bank items.",
      }),
    );
    resetChannelKeys(history, channelId);
    channelHistory = getChannelHistory(history, channelId);
    cycleReset = true;
    const resetAttempt = await verifyAndPickFromPool(
      candidates,
      date,
      channelId,
      {
        startSeed: `${channelId}:reset:${excludeKeys.length}`,
        checkApply,
        checkListings,
      },
    );
    allSkipped.push(...resetAttempt.skipped);
    if (resetAttempt.picked) {
      return {
        ...resetAttempt.picked,
        skipped: allSkipped,
        cycleReset,
        source: "bank_cycle_reset",
      };
    }
  }

  const code = unused.length === 0 ? "no_new_opportunities" : "unused_links_dead";
  const err = new Error(
    `${code}:${channelId}: no new live postings found across curated bank and live career boards.`,
  );
  err.code = code;
  err.channelId = channelId;
  err.skipped = allSkipped;
  throw err;
}

function formatPostedBy(postedBy) {
  if (!postedBy || typeof postedBy !== "object") return null;
  const name = typeof postedBy.name === "string" ? postedBy.name.trim() : "";
  const contact =
    typeof postedBy.contact === "string" ? postedBy.contact.trim() : "";
  if (!name && !contact) return null;
  if (name && contact) return `${name} (${contact})`;
  return name || contact;
}

export function formatMessage(picked, channel, date, { index, total } = {}) {
  const title =
    total && total > 1
      ? `*Opportunity of the Day (${index}/${total}) — ${channel.label} — ${date}*`
      : `*Opportunity of the Day — ${channel.label} — ${date}*`;

  const lines = [
    title,
    "",
    `*Company:* ${picked.company}`,
    `*Company type:* ${picked.companyType}`,
    `*Featured position:* ${picked.position}`,
  ];

  if (picked.location) {
    lines.push(`*Location:* ${picked.location}`);
  }
  if (picked.spatialFocus) {
    lines.push(`*Spatial focus:* ${picked.spatialFocus}`);
  }

  lines.push(
    "",
    `*About the company:* ${picked.companyType}. Scientific goal: ${picked.mission}`,
    "",
    `*What we’re sharing:* ${picked.description}`,
    "",
    `*Responsibilities (this role):* ${picked.responsibilities}`,
    "",
    `*Qualifications (this role):* ${picked.qualifications}`,
    "",
    `*Apply:* <${picked.applyUrl}|${picked.position}>`,
    `*All open roles at ${picked.company}:* <${picked.listingsUrl}|Careers board>`,
  );

  const by = formatPostedBy(picked.postedBy);
  if (by) {
    lines.push("", `*Posted by:* ${by}`);
  }
  lines.push(
    "",
    "_Links were checked before posting, but openings change — confirm this specific role is still active before you apply._",
  );
  return lines.join("\n");
}

export function formatNoNewOpportunitiesMessage(
  channel,
  date,
  { partialCount = 0, postsPerDay = 1 } = {},
) {
  if (partialCount > 0 && postsPerDay > 1) {
    return [
      `*Opportunity Update — ${channel.label} — ${date}*`,
      "",
      `We checked our curated bank and live career boards for a second new ${channel.label} role today, but no additional unposted openings were found beyond the ${partialCount} posted above.`,
      "",
      "We will automatically check again tomorrow.",
    ].join("\n");
  }
  return [
    `*Opportunity of the Day — ${channel.label} — ${date}*`,
    "",
    `No new ${channel.label} postings were found today after checking our curated bank and live company career boards.`,
    "",
    "We will automatically check again tomorrow and share any new openings as soon as they appear.",
  ].join("\n");
}

export async function postChannel(
  channel,
  date,
  history,
  {
    items: injectedItems = null,
    deliver = postToSlack,
    discover = discoverLiveOpportunities,
    checkApply = checkApplyUrl,
    checkListings = checkListingsUrl,
    credentials = null,
    sharedExcludeUrls = null,
  } = {},
) {
  // Prefer SLACK_USER_TOKEN so posts appear as you (editable). Webhooks are
  // fallback only. For private channels (e.g. #opportunities-spatial) you must
  // be a member and have groups:read, or set SLACK_CHANNEL_ID_OPPORTUNITIES_*.
  // Set SLACK_PREFER_WEBHOOK=1 to force app/webhook delivery instead.
  const preferWebhook = process.env.SLACK_PREFER_WEBHOOK === "1";
  const userToken =
    credentials?.userToken !== undefined
      ? credentials.userToken
      : preferWebhook
        ? undefined
        : process.env.SLACK_USER_TOKEN?.trim();
  const webhook =
    credentials?.webhook !== undefined
      ? credentials.webhook
      : process.env[channel.webhookEnv]?.trim();
  if (!userToken && !webhook) {
    return {
      channel: channel.slackChannel,
      posted: false,
      reason: `missing_secret:SLACK_USER_TOKEN_or_${channel.webhookEnv}`,
    };
  }

  const channelHistory = getChannelHistory(history, channel.id);
  if (!allowRepostToday()) {
    if (channelHistory.lastPostedDate === date) {
      return {
        channel: channel.slackChannel,
        posted: false,
        reason: "already_posted_today",
        lastPostedDate: date,
      };
    }
    if (channelHistory.lastEmptyNoticeDate === date) {
      return {
        channel: channel.slackChannel,
        posted: false,
        reason: "already_notified_empty_today",
        lastEmptyNoticeDate: date,
      };
    }
  }

  const postsPerDay =
    Number(channel.postsPerDay) > 0 ? Number(channel.postsPerDay) : 1;
  const items = injectedItems ?? loadOpportunities(channel.file);
  const posted = [];
  const excludeKeys = [];
  const excludeUrls = sharedExcludeUrls ? [...sharedExcludeUrls] : [];
  let cycleReset = false;
  let skippedDeadLinks = 0;
  let emptyNoticeSent = false;

  try {
    for (let i = 0; i < postsPerDay; i++) {
      const picked = await pickHealthyOpportunity(
        items,
        date,
        channel.id,
        history,
        {
          excludeKeys,
          excludeUrls,
          discover,
          checkApply,
          checkListings,
        },
      );
      const text = formatMessage(picked, channel, date, {
        index: i + 1,
        total: postsPerDay,
      });

      const delivery = await deliver(text, {
        userToken,
        webhookUrl: webhook,
        channelId: process.env[channel.channelIdEnv]?.trim(),
        channelName: channel.slackChannel,
      });
      recordPosted(history, channel.id, {
        key: picked.key,
        company: picked.company,
        position: picked.position,
        applyUrl: picked.applyUrl,
        date,
      });

      excludeKeys.push(picked.key);
      excludeUrls.push(picked.applyUrl);
      if (sharedExcludeUrls) sharedExcludeUrls.add(picked.applyUrl);
      cycleReset = cycleReset || picked.cycleReset;
      skippedDeadLinks += picked.skipped.length;
      posted.push({
        company: picked.company,
        position: picked.position,
        applyUrl: picked.applyUrl,
        listingsUrl: picked.listingsUrl,
        location: picked.location || null,
        spatialFocus: picked.spatialFocus || null,
        linkStatus: picked.linkStatus,
        source: picked.source,
        mode: delivery?.mode ?? null,
      });
    }
  } catch (error) {
    if (
      error &&
      (error.code === "no_new_opportunities" ||
        error.code === "bank_exhausted" ||
        error.code === "unused_links_dead")
    ) {
      const deadCount = Array.isArray(error.skipped)
        ? error.skipped.length
        : skippedDeadLinks;

      // Send a clear statement in the Slack channel when nothing new is found
      // (or when a multi-post channel found fewer than its daily target).
      const noticeText = formatNoNewOpportunitiesMessage(channel, date, {
        partialCount: posted.length,
        postsPerDay,
      });
      const delivery = await deliver(noticeText, {
        userToken,
        webhookUrl: webhook,
        channelId: process.env[channel.channelIdEnv]?.trim(),
        channelName: channel.slackChannel,
      });
      recordEmptyNotice(history, channel.id, { date });
      emptyNoticeSent = true;

      if (posted.length === 0) {
        return {
          channel: channel.slackChannel,
          posted: false,
          emptyNoticeSent: true,
          reason: error.code,
          detail: error.message,
          skippedDeadLinks: deadCount,
          mode: delivery?.mode ?? null,
        };
      }
      // Partial success (e.g. spatial 1/2 + notice that no 2nd new role was found today).
    } else {
      throw error;
    }
  }

  return {
    channel: channel.slackChannel,
    posted: true,
    emptyNoticeSent,
    postsPerDay,
    opportunities: posted,
    skippedDeadLinks,
    cycleReset,
  };
}

async function main() {
  if (!shouldPostNow()) {
    console.log(
      JSON.stringify({
        posted: false,
        reason: "outside_morning_window",
        easternDate: easternDateKey(),
      }),
    );
    return;
  }

  const present = new Set(readdirSync(DATA_DIR));
  for (const channel of CHANNELS) {
    if (!present.has(channel.file)) {
      throw new Error(`Missing data file: data/opportunities/${channel.file}`);
    }
  }

  const date = easternDateKey();
  const history = loadPostedHistory(HISTORY_PATH);
  // Rebuild durable no-repeat memory from the audit log (clears stale
  // cycleReset markers while preserving lastEmptyNoticeDate).
  for (const channel of CHANNELS) {
    healChannelKeysFromEntries(history, channel.id);
  }
  const results = [];
  const errors = [];
  const sharedExcludeUrls = new Set();

  for (const channel of CHANNELS) {
    try {
      results.push(
        await postChannel(channel, date, history, { sharedExcludeUrls }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push({ channel: channel.slackChannel, error: message });
      results.push({
        channel: channel.slackChannel,
        posted: false,
        reason: "error",
        error: message,
      });
    }
  }

  const anyPosted = results.some((r) => r.posted);
  const anyEmptyNotice = results.some((r) => r.emptyNoticeSent);
  if (anyPosted || anyEmptyNotice) {
    // Always persist before exiting so the workflow commit step saves history.
    savePostedHistory(HISTORY_PATH, history);
  }

  console.log(JSON.stringify({ date, results }, null, 2));

  const isSoftSkip = (r) =>
    r.emptyNoticeSent ||
    r.reason === "already_posted_today" ||
    r.reason === "already_notified_empty_today" ||
    r.reason === "no_new_opportunities" ||
    r.reason === "bank_exhausted" ||
    r.reason === "unused_links_dead" ||
    String(r.reason || "").startsWith("missing_secret");

  const missingOnly =
    errors.length === 0 &&
    results.every(
      (r) => !r.posted && !r.emptyNoticeSent && String(r.reason).startsWith("missing_secret"),
    );

  if (missingOnly) {
    throw new Error(
      "No Slack credentials for opportunities. Set SLACK_USER_TOKEN (recommended) or SLACK_WEBHOOK_URL_OPPORTUNITIES_* secrets. See docs/USER_TOKEN_POSTING.md",
    );
  }

  if (anyPosted || anyEmptyNotice) {
    if (errors.length > 0) {
      console.error(
        JSON.stringify({
          warning: "some_channels_failed_after_partial_post",
          failed: errors,
        }),
      );
    }
    return;
  }

  if (results.every(isSoftSkip)) {
    return;
  }

  if (errors.length > 0) {
    throw new Error(
      `${errors.length} channel(s) failed: ${errors.map((e) => e.channel).join(", ")}`,
    );
  }

  throw new Error("No opportunities were posted. See results above.");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
