import type { BadgeCondition, GamificationConfig } from './types';

export interface ConfigValidation {
  /** Problems that make the config unusable. The engine throws on any of these. */
  errors: string[];
  /** Things that are legal but probably a mistake or a scaling risk. */
  warnings: string[];
}

/** Does any node in a (possibly nested) condition satisfy `pred`? */
function condSome(cond: BadgeCondition | undefined, pred: (c: BadgeCondition) => boolean): boolean {
  if (!cond) return false;
  if (pred(cond)) return true;
  if (cond.kind === 'all' || cond.kind === 'any') return (cond.of ?? []).some((c) => condSome(c, pred));
  return false;
}

/** A value for an error message; strings are quoted so "5" and 5 read differently. */
function show(v: unknown): string {
  return typeof v === 'string' ? `"${v}"` : String(v);
}

function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Statically check a config for the mistakes that otherwise fail silently at
 * runtime: dangling references, duplicate ids, unreachable badges, bad numbers and
 * timezones, and misuse of the rate-limit and once features. Call it in CI/tests to see `warnings` too;
 * the engine runs it at construction and throws on any `errors`.
 */
export function validateConfig(config: GamificationConfig): ConfigValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  const trackers = config.trackers ?? [];
  const badges = config.badges ?? [];
  const events = config.events ?? [];

  const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  /** Report each named field that is set but isn't a finite number. */
  const checkNumbers = (label: string, fields: Record<string, unknown>): void => {
    for (const [name, v] of Object.entries(fields)) {
      if (v != null && !isFiniteNumber(v)) errors.push(`${label} has a ${name} that is not a finite number (got ${show(v)})`);
    }
  };

  if (config.timezone != null && !isValidTimezone(config.timezone)) {
    errors.push(`config "timezone" is not a valid IANA timezone (got "${config.timezone}")`);
  }
  checkNumbers('config', { idempotencyTtlMs: config.idempotencyTtlMs });

  // ---- Trackers: unique ids, non-empty & unique steps ----------------------
  const trackerIds = new Set<string>();
  const trackerSteps = new Map<string, Set<string>>();
  for (const t of trackers) {
    if (!t.id) {
      errors.push('a tracker is missing an "id"');
      continue;
    }
    if (trackerIds.has(t.id)) errors.push(`duplicate tracker id "${t.id}"`);
    trackerIds.add(t.id);
    if (!t.steps || t.steps.length === 0) errors.push(`tracker "${t.id}" has no steps`);
    const steps = new Set<string>();
    for (const s of t.steps ?? []) {
      if (steps.has(s)) errors.push(`tracker "${t.id}" has a duplicate step "${s}"`);
      steps.add(s);
    }
    trackerSteps.set(t.id, steps);
    checkNumbers(`tracker "${t.id}"`, { points: t.points, xp: t.xp });
  }

  // ---- Event rules: collect produced counters/grant-keys, validate refs ----
  const producedCounters = new Set<string>();
  const producedGrantKeys = new Set<string>();
  const ruleIds = new Set<string>();
  const onceKeys = new Map<string, { label: string; on: string }[]>();
  for (const [i, r] of events.entries()) {
    const label = r.id ? `event rule "${r.id}"` : `event rule #${i} (on "${r.on}")`;
    if (!r.on) errors.push(`${label} has an empty "on"`);
    if (r.id) {
      if (ruleIds.has(r.id)) errors.push(`duplicate event rule id "${r.id}"`);
      ruleIds.add(r.id);
    }
    if (r.counter) producedCounters.add(r.counter);
    checkNumbers(label, { points: r.points, xp: r.xp, counterBy: r.counterBy });

    if (r.once) {
      const key = r.onceKey ?? r.on;
      const sharing = onceKeys.get(key) ?? [];
      onceKeys.set(key, [...sharing, { label, on: r.on }]);
      const sameEvent = sharing.find((other) => other.on === r.on);
      if (sameEvent) {
        errors.push(`${label} has the same onceKey ("${key}") as ${sameEvent.label}, so it can never award — give each its own onceKey`);
      } else if (sharing.length > 0 && key.includes('{subjectId}')) {
        errors.push(`${label} has the same onceKey ("${key}") as ${sharing[0].label}: awarding one blocks the other for that subject — use a distinct key such as "${r.on}:{subjectId}"`);
      } else if (sharing.length > 0) {
        warnings.push(`${label} has the same onceKey ("${key}") as ${sharing[0].label}: only whichever fires first will ever award`);
      }
      if (key === '') errors.push(`${label} is "once" but its onceKey resolves to an empty string`);
      else if (key.includes('{subjectId}')) {
        warnings.push(
          `${label} uses a per-subject onceKey ("${key}"): grantLog grows one permanent entry per distinct subject, which can eventually exceed a single-document size limit (e.g. Firestore's 1MB). For high-cardinality events, dedupe at the domain level instead.`,
        );
      } else {
        producedGrantKeys.add(key);
      }
    }

    if (r.completesStep) {
      const { tracker, step } = r.completesStep;
      if (!trackerIds.has(tracker)) errors.push(`${label} completesStep references unknown tracker "${tracker}"`);
      else if (!trackerSteps.get(tracker)!.has(step)) {
        errors.push(`${label} completesStep references step "${step}" not declared in tracker "${tracker}"`);
      }
    }

    if (r.maxPerDay != null) {
      if (!r.id) errors.push(`${label} sets maxPerDay but has no "id" (the id keys the per-day counter)`);
      if (!Number.isInteger(r.maxPerDay) || r.maxPerDay <= 0) errors.push(`${label} needs a positive whole number for maxPerDay (got ${r.maxPerDay})`);
    }
    if (r.addFreezes != null) {
      if (!Number.isInteger(r.addFreezes) || r.addFreezes < 0) errors.push(`${label} needs a whole number of 0 or more for addFreezes (got ${r.addFreezes})`);
      if (!config.streak) warnings.push(`${label} grants freezes but no streak is configured, so they are unused`);
    }
  }

  // ---- Streak ---------------------------------------------------------------
  const usesStreakCond = badges.some((b) => condSome(b.when, (c) => c.kind === 'streak'));
  if (usesStreakCond && !config.streak) errors.push('a badge uses a "streak" condition but no streak is configured');
  if (config.streak) {
    if (!config.streak.on) errors.push('streak config has an empty "on"');
    if (!config.streak.timezone) errors.push('streak config has an empty "timezone"');
    else if (!isValidTimezone(config.streak.timezone)) errors.push(`streak "timezone" is not a valid IANA timezone (got "${config.streak.timezone}")`);
    const { maxFreezes, pointsPerDay, xpPerDay } = config.streak;
    if (maxFreezes != null && (!Number.isInteger(maxFreezes) || maxFreezes < 0)) errors.push(`streak "maxFreezes" needs a whole number of 0 or more (got ${maxFreezes})`);
    checkNumbers('streak config', { pointsPerDay, xpPerDay });
  }

  // ---- Badges: unique ids + condition references ---------------------------
  const checkThreshold = (gte: unknown, label: string): void => {
    if (!isFiniteNumber(gte)) errors.push(`${label} has a "gte" that is not a finite number (got ${show(gte)})`);
  };
  const validateCondition = (cond: BadgeCondition | undefined, label: string): void => {
    if (!cond) {
      errors.push(`${label} has a missing condition`);
      return;
    }
    switch (cond.kind) {
      case 'points':
      case 'xp':
      case 'level':
      case 'streak':
        checkThreshold(cond.gte, label);
        break;
      case 'counter':
        checkThreshold(cond.gte, label);
        if (!producedCounters.has(cond.counter)) {
          warnings.push(`${label} depends on counter "${cond.counter}", which no event rule increments — it can never be earned`);
        }
        break;
      case 'tracker':
        if (!trackerIds.has(cond.tracker)) errors.push(`${label} references unknown tracker "${cond.tracker}"`);
        break;
      case 'grant':
        if (!producedGrantKeys.has(cond.key)) {
          warnings.push(`${label} depends on grant key "${cond.key}", which no constant "once" rule produces — it may never be earned`);
        }
        break;
      case 'all':
      case 'any':
        if (!cond.of || cond.of.length === 0) errors.push(`${label} has an empty "${cond.kind}" condition`);
        (cond.of ?? []).forEach((c) => validateCondition(c, label));
        break;
    }
  };

  const badgeIds = new Set<string>();
  for (const [i, b] of badges.entries()) {
    const label = b.id ? `badge "${b.id}"` : `badge #${i}`;
    if (!b.id) errors.push(`badge #${i} is missing an "id"`);
    else {
      if (badgeIds.has(b.id)) errors.push(`duplicate badge id "${b.id}"`);
      badgeIds.add(b.id);
    }
    validateCondition(b.when, label);
    checkNumbers(label, { points: b.points, xp: b.xp });
  }

  // ---- Levels: positive, strictly increasing -------------------------------
  const thresholds = config.levels?.thresholds ?? [];
  for (let i = 0; i < thresholds.length; i++) {
    if (!isFiniteNumber(thresholds[i]) || thresholds[i] <= 0) errors.push(`level threshold #${i} must be positive (got ${thresholds[i]})`);
    if (i > 0 && thresholds[i] <= thresholds[i - 1]) errors.push(`level thresholds must strictly increase (index ${i}: ${thresholds[i - 1]} -> ${thresholds[i]})`);
  }

  return { errors, warnings };
}
