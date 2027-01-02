import { describe, it, expect } from 'vitest';
import { detectUsageLimit, parseRetryAfterMs } from '../detect-usage-limit.js';

describe('detectUsageLimit', () => {
  it('returns null for ordinary text', () => {
    expect(detectUsageLimit('Fixed the bug and pushed a commit.')).toBeNull();
  });

  it('returns null for empty/undefined input', () => {
    expect(detectUsageLimit('')).toBeNull();
    expect(detectUsageLimit(undefined)).toBeNull();
  });

  it('matches the literal CLI string "usage limit reached"', () => {
    const result = detectUsageLimit('Error: Claude AI usage limit reached — check plan');
    expect(result).not.toBeNull();
    expect(result.matchedText.toLowerCase()).toContain('usage limit reached');
  });

  it('matches "reached your specified ... usage limits"', () => {
    const result = detectUsageLimit('You have reached your specified weekly usage limits for this org.');
    expect(result).not.toBeNull();
  });

  it('matches session/weekly/5-hour limit phrasing', () => {
    expect(detectUsageLimit('Your session limit reached for this account.')).not.toBeNull();
    expect(detectUsageLimit('weekly limit reached, try again later')).not.toBeNull();
    expect(detectUsageLimit('5-hour limit reached')).not.toBeNull();
  });

  it('matches the internal usage_cap_reached error code leaking into text', () => {
    expect(detectUsageLimit('code: usage_cap_reached')).not.toBeNull();
  });

  it('matches the live CLI phrasing "You\'ve hit your session limit · resets ..." (job 30848127490) and parses the UTC reset time', () => {
    const now = Date.parse('2026-08-03T18:00:00Z'); // 2026-08-03 is a Monday.
    const result = detectUsageLimit("You've hit your session limit · resets 11:20pm (UTC)", now);
    expect(result).not.toBeNull();
    expect(result.matchedText.toLowerCase()).toContain("hit your session limit");
    expect(result.retryAfter).toBe('2026-08-03T23:20:00.000Z');
  });

  it('matches the live CLI weekly-limit phrasing and parses the weekday + UTC reset time', () => {
    const now = Date.parse('2026-08-05T12:00:00Z'); // Wednesday; next Monday is 2026-08-10.
    const result = detectUsageLimit("You've hit your weekly limit · resets Monday 9am (UTC)", now);
    expect(result).not.toBeNull();
    expect(result.retryAfter).toBe('2026-08-10T09:00:00.000Z');
  });

  it('matches Codex\'s literal usage-limit message (run 34002720228)', () => {
    const message =
      "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 2:00 AM.";
    const result = detectUsageLimit(message);
    expect(result).not.toBeNull();
    expect(result.matchedText.toLowerCase()).toBe("you've hit your usage limit");
  });

  it('matches Codex\'s live message with a curly apostrophe (run 53237150469)', () => {
    const message =
      'You\u2019ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 4:04 AM.';
    const now = new Date(2027, 0, 2, 3, 29).getTime();
    const result = detectUsageLimit(message, now);
    expect(result).not.toBeNull();
    expect(result.matchedText).toBe('You\u2019ve hit your usage limit');
    const retryAt = new Date(result.retryAfter);
    expect(retryAt.getHours()).toBe(4);
    expect(retryAt.getMinutes()).toBe(4);
    expect(retryAt.getDate()).toBe(2);
  });

  it('accepts a curly apostrophe in every contraction/possessive pattern', () => {
    expect(detectUsageLimit('You\u2019ve hit your session limit \u00b7 resets 6:20pm (UTC)')).not.toBeNull();
    expect(detectUsageLimit('Your org\u2019s monthly usage limit has been hit')).not.toBeNull();
    expect(detectUsageLimit('Your group\u2019s usage limit is set to $0')).not.toBeNull();
  });

  it('does not match a plain rate_limit_error (already retried by the SDK)', () => {
    expect(detectUsageLimit('API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}')).toBeNull();
  });

  it('does not match an unrelated GitHub API rate limit message', () => {
    expect(detectUsageLimit('API rate limit exceeded for installation')).toBeNull();
  });

  it('parses an explicit epoch timestamp after "reached|"', () => {
    const epochSeconds = Math.floor(Date.parse('2026-08-03T20:00:00Z') / 1000);
    const result = detectUsageLimit(`Claude AI usage limit reached|${epochSeconds}`, Date.parse('2026-08-03T18:00:00Z'));
    expect(result.retryAfter).toBe('2026-08-03T20:00:00.000Z');
  });

  it('parses an ISO-8601 reset timestamp', () => {
    const result = detectUsageLimit(
      'usage limit reached, resets at 2026-08-04T02:00:00Z',
      Date.parse('2026-08-03T18:00:00Z')
    );
    expect(result.retryAfter).toBe('2026-08-04T02:00:00.000Z');
  });

  it('parses a human clock-time reset, rolling to tomorrow if already past', () => {
    const now = new Date('2026-08-03T20:30:00Z').getTime();
    const ms = parseRetryAfterMs('usage limit reached, resets at 3pm', now);
    const resolved = new Date(ms);
    expect(resolved.getHours()).toBe(15);
    expect(resolved.getMinutes()).toBe(0);
    expect(ms).toBeGreaterThan(now);
  });

  it('parses a same-day human clock-time reset when still ahead', () => {
    const now = new Date('2026-08-03T10:00:00Z').getTime();
    const ms = parseRetryAfterMs('usage limit reached, resets at 3pm', now);
    const resolved = new Date(ms);
    expect(resolved.getHours()).toBe(15);
    // Same-day when 15:00 local is still ahead of `now`; rolls to tomorrow
    // otherwise — either way it's never more than a day out. Asserting the
    // calendar date directly is timezone-dependent (breaks at local offsets
    // where 15:00 has already passed for this `now`).
    expect(ms - now).toBeLessThan(24 * 60 * 60 * 1000);
  });

  it('parses Codex\'s "try again at 2:00 AM" clock-time reset (run 34002720228)', () => {
    const message =
      "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 2:00 AM.";
    const now = new Date('2026-08-03T20:30:00Z').getTime();
    const ms = parseRetryAfterMs(message, now);
    const resolved = new Date(ms);
    expect(resolved.getHours()).toBe(2);
    expect(resolved.getMinutes()).toBe(0);
    expect(ms).toBeGreaterThan(now);
  });

  it('parses explicit retry-after seconds', () => {
    const now = Date.parse('2026-08-03T18:00:00Z');
    const ms = parseRetryAfterMs('usage limit reached. retry after 3600 seconds', now);
    expect(ms).toBe(now + 3600 * 1000);
  });

  it('falls back to a default delay when no reset time is parseable', () => {
    const now = Date.parse('2026-08-03T18:00:00Z');
    const ms = parseRetryAfterMs('usage limit reached', now);
    expect(ms).toBe(now + 60 * 60 * 1000);
  });
});
