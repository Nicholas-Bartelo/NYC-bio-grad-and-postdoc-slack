import { existsSync, readFileSync, writeFileSync } from "node:fs";

/**
 * Persistent "already posted" memory for opportunities.
 * Stored in-repo so GitHub Actions can commit updates after each run.
 *
 * Used by schedule, workflow_dispatch, and repository_dispatch (cron-job.org)
 * — the trigger does not change memory rules.
 */

export function opportunityKey({ company, position, applyUrl }) {
  return `${company.trim()}||${position.trim()}||${applyUrl.trim()}`;
}

/** Stable identity when apply URLs are rewritten (e.g. Workday location segment). */
export function opportunityRoleKey({ company, position }) {
  return `${company.trim()}||${position.trim()}`;
}

function normalizeUrlForCompare(url) {
  return String(url || "")
    .trim()
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function historyHasOpportunity(keys, { company, position, applyUrl }) {
  if (!Array.isArray(keys) || keys.length === 0) return false;
  const full = opportunityKey({ company, position, applyUrl });
  if (keys.includes(full)) return true;
  const role = opportunityRoleKey({ company, position }).toLowerCase();
  const normUrl = normalizeUrlForCompare(applyUrl);
  return keys.some((k) => {
    if (typeof k !== "string") return false;
    const lower = k.toLowerCase();
    if (lower.startsWith(`${role}||`)) return true;
    const parts = k.split("||");
    if (parts.length >= 3 && normUrl) {
      return normalizeUrlForCompare(parts[2]) === normUrl;
    }
    return false;
  });
}

export function loadPostedHistory(path) {
  if (!existsSync(path)) {
    return { version: 1, channels: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (!raw || typeof raw !== "object") {
      return { version: 1, channels: {} };
    }
    const channels =
      raw.channels && typeof raw.channels === "object" ? raw.channels : {};
    return { version: 1, channels };
  } catch {
    return { version: 1, channels: {} };
  }
}

export function getChannelHistory(history, channelId) {
  const entry = history.channels[channelId];
  if (!entry || typeof entry !== "object") {
    return {
      keys: [],
      lastPostedDate: null,
      lastEmptyNoticeDate: null,
      entries: [],
      cycleResetAt: null,
    };
  }

  const entries = Array.isArray(entry.entries) ? entry.entries : [];
  const keysFromField = Array.isArray(entry.keys)
    ? entry.keys.filter((k) => typeof k === "string")
    : [];
  const cycleResetAt =
    typeof entry.cycleResetAt === "string" ? entry.cycleResetAt : null;
  const uniqueEntryKeys = [
    ...new Set(
      entries
        .map((e) => (typeof e?.key === "string" ? e.key : null))
        .filter(Boolean),
    ),
  ];

  // Always treat the audit log as durable memory so previously sent roles do not repeat.
  const keys = [...new Set([...keysFromField, ...uniqueEntryKeys])];

  const lastPostedDate =
    typeof entry.lastPostedDate === "string" ? entry.lastPostedDate : null;
  const lastEmptyNoticeDate =
    typeof entry.lastEmptyNoticeDate === "string"
      ? entry.lastEmptyNoticeDate
      : null;
  return { keys, lastPostedDate, lastEmptyNoticeDate, entries, cycleResetAt };
}

export function recordPosted(
  history,
  channelId,
  { key, company, position, applyUrl, date },
) {
  const stored = history.channels[channelId] || {};
  const storedKeys = Array.isArray(stored.keys)
    ? stored.keys.filter((k) => typeof k === "string")
    : [];
  const storedEntries = Array.isArray(stored.entries) ? stored.entries : [];
  const keys = storedKeys.includes(key) ? storedKeys : [...storedKeys, key];
  const entries = [
    ...storedEntries,
    {
      key,
      company,
      position,
      applyUrl,
      postedAt: new Date().toISOString(),
      date,
    },
  ].slice(-400);

  history.channels[channelId] = {
    keys,
    lastPostedDate: date,
    lastEmptyNoticeDate:
      typeof stored.lastEmptyNoticeDate === "string"
        ? stored.lastEmptyNoticeDate
        : null,
    entries,
    cycleResetAt:
      typeof stored.cycleResetAt === "string" ? stored.cycleResetAt : null,
  };
  return history;
}

/**
 * Record that we checked this channel on `date`, found no new postings,
 * and sent the "nothing new found today" notice in Slack.
 * Keeps `lastPostedDate`, `keys`, and `entries` intact so the next day
 * retries automatically while same-day backup triggers do not double-notify.
 */
export function recordEmptyNotice(history, channelId, { date }) {
  const stored = history.channels[channelId] || {};
  const current = getChannelHistory(history, channelId);
  history.channels[channelId] = {
    keys: current.keys,
    lastPostedDate: current.lastPostedDate,
    lastEmptyNoticeDate: date,
    entries: current.entries,
    cycleResetAt:
      typeof stored.cycleResetAt === "string" ? stored.cycleResetAt : null,
  };
  return history;
}

export function resetChannelKeys(history, channelId) {
  const stored = history.channels[channelId] || {};
  const entries = Array.isArray(stored.entries) ? stored.entries : [];
  const lastPostedDate =
    typeof stored.lastPostedDate === "string" ? stored.lastPostedDate : null;
  const lastEmptyNoticeDate =
    typeof stored.lastEmptyNoticeDate === "string"
      ? stored.lastEmptyNoticeDate
      : null;
  history.channels[channelId] = {
    keys: [],
    lastPostedDate,
    lastEmptyNoticeDate,
    entries,
    cycleResetAt: new Date().toISOString(),
  };
  return history;
}

/** Rebuild keys from the full audit log (blocks all previously sent roles). */
export function healChannelKeysFromEntries(history, channelId) {
  const stored = history.channels[channelId] || {};
  const entries = Array.isArray(stored.entries) ? stored.entries : [];
  const keys = [
    ...new Set(
      entries
        .map((e) => (typeof e?.key === "string" ? e.key : null))
        .filter(Boolean),
    ),
  ];
  history.channels[channelId] = {
    keys,
    lastPostedDate:
      typeof stored.lastPostedDate === "string" ? stored.lastPostedDate : null,
    lastEmptyNoticeDate:
      typeof stored.lastEmptyNoticeDate === "string"
        ? stored.lastEmptyNoticeDate
        : null,
    entries,
    cycleResetAt: null,
  };
  return history;
}

export function savePostedHistory(path, history) {
  const payload = `${JSON.stringify(history, null, 2)}\n`;
  writeFileSync(path, payload, "utf8");
}
