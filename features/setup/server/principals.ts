import { createHash } from "node:crypto";
import type { Database } from "@/db/client";
import { eventTypeTarget, teamEventTypeTarget } from "@/features/embed/targets";
import { durationsOf } from "@/features/event-types/server/service";
import { copiesOf, listTeamEventTypes, type TeamEventTypeView } from "@/features/teams/server/event-types";
import { TeamError } from "@/features/teams/server/access";
import { memberLabel } from "@/features/teams/server/availability";
import { listMyTeams, membersOf } from "@/features/teams/server/service";
import { hiddenFromViewer } from "@/features/privacy/server/guard";
import type { ScheduleType, SchedulingPrincipal } from "../types";

/**
 * Team groups for /schedule: the user's teams' enabled, single-host collective/round-robin event
 * types, grouped by team + host. A managed type counts as one type per member copy, hosted by that
 * member. Multi-host types are left out (their host is not one known person). Teammates without a
 * type of their own come last, with no types, so the page can say why they can't be picked. Uses only the user's own memberships; host emails never leave the server.
 */

export const SELF_PRINCIPAL_ID = "self";

/** Opaque, stable group id for one team + host (doesn't expose either id). */
export const principalId = (teamId: string, hostId: string) => `t_${createHash("sha256").update(`${teamId}\u0000${hostId}`).digest("hex").slice(0, 24)}`;

type TeamInfo = { id: string; name: string; slug: string };
type Member = { userId: string; name: string; username?: string | null };

/** Pure grouping step (tested): which team event types become which principals. */
export function groupTeamTypes(teams: readonly { team: TeamInfo; members: readonly Member[]; types: readonly TeamEventTypeView[] }[]): SchedulingPrincipal[] {
  const groups = new Map<string, SchedulingPrincipal & { hostName: string; teamName: string }>();
  for (const { team, members, types } of teams) {
    const byId = new Map(members.map((m) => [m.userId, m]));
    for (const et of types) {
      if (!et.enabled || et.linkOnly || (!et.parentId && et.schedulingType !== "collective" && et.schedulingType !== "round_robin")) continue;
      if (et.hosts.length !== 1) continue;
      const host = et.hosts[0];
      // A host who left the team can't be booked through it.
      const member = byId.get(host.userId);
      if (!member) continue;
      const page = { slug: et.slug, title: et.title, durations: durationsOf(et), schedulingType: et.schedulingType };
      // A member's copy is booked on that member's own page.
      const target = et.parentId ? eventTypeTarget(member.username, page) : teamEventTypeTarget(team.slug, page);
      if (!target) continue;
      const id = principalId(team.id, host.userId);
      const hostName = host.name?.trim() || member.name;
      const group = groups.get(id) ?? { id, label: hostName, teamId: team.id, types: [], hostName, teamName: team.name };
      group.types.push({ id: et.id, title: et.title, hidden: et.hidden, target } satisfies ScheduleType);
      groups.set(id, group);
    }
  }
  const list = [...groups.values()];
  // Same host name in two teams (or two hosts with one name): add the team so labels stay distinct.
  const counts = new Map<string, number>();
  for (const g of list) counts.set(g.hostName, (counts.get(g.hostName) ?? 0) + 1);
  return list
    .map(({ hostName, teamName, ...g }) => ({ ...g, label: (counts.get(hostName) ?? 0) > 1 ? `${hostName} (${teamName})` : hostName }))
    .toSorted((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

export async function loadTeamPrincipals(db: Database, userId: string): Promise<SchedulingPrincipal[]> {
  return (await loadTeamPrincipalsWithHosts(db, userId)).principals;
}

/**
 * The team groups plus, server-side only, the host of each listed event type (for the conflict
 * notes). Host ids never go to the browser.
 */
export async function loadTeamPrincipalsWithHosts(db: Database, userId: string): Promise<{ principals: SchedulingPrincipal[]; hostOf: Map<string, string> }> {
  const teams = await listMyTeams(db, userId);
  const loaded = await Promise.all(
    teams.map(async (t) => ({
      team: { id: t.id, name: t.name, slug: t.slug },
      members: (await membersOf(db, t.id)).map((m) => ({ userId: m.userId, name: memberLabel(m.name, m.email), username: m.username })),
      // Membership-checked by the service itself; a membership removed mid-load just drops the team.
      types: await listTeamEventTypes(db, userId, t.id).catch((error: unknown): TeamEventTypeView[] => {
        if (error instanceof TeamError) return [];
        throw error;
      }),
    })),
  );
  // Managed types: one entry per teammate's copy (the user's own copies are already under "You").
  for (const t of loaded) {
    const copies = await copiesOf(db, t.types.filter((et) => et.enabled && et.schedulingType === "managed"));
    t.types.push(...copies.filter((c) => c.ownerUserId !== userId));
  }
  // Private calendars: people the user isn't allowed for are left out, with the event types they host.
  const people = loaded.flatMap((t) => [...t.members.map((m) => m.userId), ...t.types.flatMap((et) => et.hosts.map((h) => h.userId))]);
  const hidden = await hiddenFromViewer(db, userId, people);
  if (hidden.size) for (const t of loaded) t.types = t.types.filter((et) => !et.hosts.some((h) => hidden.has(h.userId)));
  const principals = groupTeamTypes(loaded);
  // Every listed team type has exactly one host (groupTeamTypes skips the others).
  const hostOf = new Map(loaded.flatMap((t) => t.types.flatMap((et) => (et.hosts.length === 1 ? [[et.id, et.hosts[0].userId] as const] : []))));
  // Teammates nobody can be booked with yet: listed once, without types.
  const seen = new Set([userId, ...hidden, ...principals.flatMap((p) => p.types.map((t) => hostOf.get(t.id)!))]);
  const waiting: SchedulingPrincipal[] = [];
  for (const { team, members } of loaded)
    for (const m of members) {
      if (seen.has(m.userId)) continue;
      seen.add(m.userId);
      waiting.push({ id: principalId(team.id, m.userId), label: m.name, teamId: team.id, types: [], needs: m.username ? "a meeting type" : "a username" });
    }
  return { principals: [...principals, ...waiting.toSorted((a, b) => a.label.localeCompare(b.label))], hostOf };
}
