// CLK-1 (ReviewLab 2027-01-01): a deadline day ends at 24:00 in the BOARD's
// time zone. 1 minute before that midnight the deadline still reads "due
// today"; 1 minute after, it rolls a cycle.
import { describe, it, expect } from "vitest";
import { boardLocalAsOf, resolvedNextDeadlineComputed, type CpaRecord } from "../src/deadline";
import cpaData from "../src/cpa_deadlines.json";
import tz from "../src/board_timezones.json";

function rec(stateSlug: string): CpaRecord {
  return {
    id: `t-${stateSlug}`, state: stateSlug, state_slug: stateSlug,
    next_deadline_computed: "2026-12-31",
    computation: { type: "fixed_calendar_recurring_no_anchor", period_years: 1 },
  } as unknown as CpaRecord;
}

// [state, UTC instant of 2027-01-01 00:00 board-local]
const MIDNIGHTS: [string, string][] = [
  ["maryland", "2027-01-01T05:00:00Z"],          // Eastern
  ["minnesota", "2027-01-01T06:00:00Z"],         // Central
  ["utah", "2027-01-01T07:00:00Z"],              // Mountain
  ["nevada", "2027-01-01T08:00:00Z"],            // Pacific
  ["hawaii", "2027-01-01T10:00:00Z"],            // HST
  ["guam", "2026-12-31T14:00:00Z"],              // ChST, UTC+10
];

describe("CLK-1 board-local deadline day", () => {
  for (const [state, mid] of MIDNIGHTS) {
    it(`${state}: still due on the deadline day, rolls after board midnight`, () => {
      const m = new Date(mid).getTime();
      const before = new Date(m - 60_000);
      const after = new Date(m + 60_000);
      expect(resolvedNextDeadlineComputed(rec(state), before)).toBe("2026-12-31");
      expect(resolvedNextDeadlineComputed(rec(state), after)).toBe("2027-12-31");
    });
  }

  it("the 17:00 MST evening of the deadline day no longer rolls a Mountain board", () => {
    // 2027-01-01T00:30Z = 17:30 MST Dec 31 (the ReviewLab repro window)
    expect(resolvedNextDeadlineComputed(rec("utah"), new Date("2027-01-01T00:30:00Z"))).toBe("2026-12-31");
    expect(resolvedNextDeadlineComputed(rec("minnesota"), new Date("2027-01-01T03:00:00Z"))).toBe("2026-12-31");
  });

  it("every state in cpa_deadlines.json has a board zone, and every zone is a real IANA zone", () => {
    const zones = tz.zones as Record<string, string>;
    const slugs = new Set((cpaData.records as { state_slug: string }[]).map((r) => r.state_slug));
    for (const s of slugs) expect(zones[s], s).toBeTruthy();
    for (const z of Object.values(zones)) {
      expect(() => new Intl.DateTimeFormat("en-CA", { timeZone: z })).not.toThrow();
    }
    expect(boardLocalAsOf("guam", new Date("2026-12-31T14:00:00Z")).toISOString().slice(0, 10)).toBe("2027-01-01");
  });
});

// MOB-3: Indiana's 2027-01-01 date is a licensure-pathway change, not a mobility-statute change.
import { evaluateIndividualMobility, normalizeRuleRow } from "../src/mobility";
import rules from "../src/mobility_rules.json";
const IN = { homeStateSlug: "texas", targetStateSlug: "indiana", serviceType: "tax", licenseInGoodStanding: true, substantiallyEquivalent: true } as never;
describe("MOB-3 no 'rule changed on' claim when the mobility rule did not change", () => {
  const raw = ((rules as unknown as { records: Record<string, unknown>[] }).records).find((r) => r.state_slug === "indiana")!;
  it("Indiana row carries mobility_rule_change_enacted=false and the answer never says 'rule changed'", () => {
    const row = normalizeRuleRow(raw)!;
    expect(row.mobility_rule_change_enacted).toBe(false);
    const f = JSON.stringify(evaluateIndividualMobility(IN, row, null, new Date("2027-01-02T12:00:00Z")));
    expect(f).not.toMatch(/rule changed on/);
  });
  it("the same row WITHOUT the flag would still carry the suffix (so the test is live)", () => {
    const row = normalizeRuleRow({ ...raw, mobility_rule_change_enacted: null })!;
    const f = JSON.stringify(evaluateIndividualMobility(IN, row, null, new Date("2027-01-02T12:00:00Z")));
    expect(f).toMatch(/rule changed on/);
  });
});
