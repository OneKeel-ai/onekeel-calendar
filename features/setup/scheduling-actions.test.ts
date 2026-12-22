import { beforeEach, describe, expect, it, vi } from "vitest";

const teamAvailability = vi.fn();
const listMyTeams = vi.fn();
vi.mock("@/lib/auth/session", () => ({ requireUser: async () => ({ id: "julie", timeZone: "America/Chicago" }) }));
vi.mock("@/db/client", () => ({ getDb: () => ({}) }));
vi.mock("@/features/calendars/server/runtime", () => ({ cachedExternalBusyFor: () => async () => [] }));
vi.mock("@/features/teams/server/availability", () => ({ MAX_VIEW_DAYS: 7, teamAvailability: (...a: unknown[]) => teamAvailability(...a) }));
vi.mock("@/features/teams/server/service", () => ({ listMyTeams: (...a: unknown[]) => listMyTeams(...a) }));

import { loadScheduleAvailability } from "./server/scheduling-actions";

const DAY = 86_400_000;
const T = 1_800_000_000_000;

beforeEach(() => {
  teamAvailability.mockReset();
  listMyTeams.mockReset().mockResolvedValue([{ id: "team1" }]);
});

describe("loadScheduleAvailability", () => {
  it("reads the caller's own teams and returns only sanitized busy data", async () => {
    teamAvailability.mockResolvedValue([
      { userId: "charlie", name: "Charlie", email: "c@x.com", timeZone: "UTC", working: [{ start: T, end: T + 1 }], busy: [{ start: T, end: T + 2, title: "Secret", ref: "evt" }] },
    ]);
    const out = await loadScheduleAvailability(T, T + 7 * DAY);
    expect(teamAvailability.mock.calls[0].slice(1, 4)).toEqual(["julie", "team1", { start: T, end: T + 7 * DAY }]);
    expect(out).toEqual({ members: [{ userId: "charlie", name: "Charlie", timeZone: "UTC", working: [{ start: T, end: T + 1 }], busy: [{ start: T, end: T + 2 }] }] });
  });

  it("refuses windows over 7 days or reversed, without reading anything", async () => {
    expect((await loadScheduleAvailability(T, T + 8 * DAY)).error).toBeTruthy();
    expect((await loadScheduleAvailability(T, T)).error).toBeTruthy();
    expect(teamAvailability).not.toHaveBeenCalled();
  });

  it("shows everyone from every team the caller is in, once each, by name", async () => {
    const m = (userId: string, name: string) => ({ userId, name, timeZone: "UTC", working: [], busy: [] });
    listMyTeams.mockResolvedValue([{ id: "team1" }, { id: "team2" }]);
    teamAvailability.mockImplementation(async (_db: unknown, _actor: string, teamId: string) =>
      teamId === "team1" ? [m("charlie", "Charlie"), m("julie", "Julie")] : [m("andrew", "Andrew"), m("charlie", "Charlie"), m("joe", "Joe")],
    );
    expect((await loadScheduleAvailability(T, T + DAY)).members.map((x) => x.name)).toEqual(["Andrew", "Charlie", "Joe", "Julie"]);
  });

  it("does not expose unexpected provider diagnostics", async () => {
    teamAvailability.mockRejectedValue(new Error("db password=hunter2"));
    const out = await loadScheduleAvailability(T, T + DAY);
    expect(out.members).toEqual([]);
    expect(out.error).not.toContain("hunter2");
  });
});
