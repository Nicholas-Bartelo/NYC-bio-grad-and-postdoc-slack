/** America/New_York date/hour helpers for scheduled posts. */

export function easternDateKey(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function easternHour(now = new Date()) {
  const hour = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    hour12: false,
  })
    .formatToParts(now)
    .find((part) => part.type === "hour")?.value;
  return Number(hour) % 24;
}

/**
 * Post eligibility for a run. Dedup (already-posted-today) is separate.
 * - FORCE_POST=1, repository_dispatch (external cron), workflow_dispatch: always attempt
 * - schedule (GitHub backup cron): only attempt at/after 9am Eastern so a
 *   severely delayed prior-day GitHub schedule tick cannot fire at 12am–7am
 * - local ad-hoc: Eastern hour 8–10 unless FORCE_POST
 */
export function shouldPostNow(now = new Date()) {
  if (process.env.FORCE_POST === "1") {
    return true;
  }
  const event = process.env.GITHUB_EVENT_NAME || "";
  if (event === "workflow_dispatch" || event === "repository_dispatch") {
    return true;
  }
  const hour = easternHour(now);
  if (event === "schedule") {
    return hour >= 9;
  }
  if (process.env.GITHUB_ACTIONS === "true" || process.env.CI === "true") {
    return hour >= 9;
  }
  return hour >= 8 && hour <= 10;
}

/** Only explicit force flags may repost the same Eastern day. */
export function allowRepostToday() {
  if (process.env.FORCE_POST === "1") {
    return true;
  }
  const force = (process.env.FORCE_REPOST || "").toLowerCase();
  return force === "true" || force === "1";
}

/** FNV-1a + Murmur finalizer so sequential dates do not collide mod small N. */
export function dayIndex(dateKey, modulo, salt = "") {
  const input = `${salt}:${dateKey}`;
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 2246822507);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 3266489909);
  hash ^= hash >>> 16;
  return (hash >>> 0) % modulo;
}
