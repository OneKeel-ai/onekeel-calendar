import { and, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { calendarGuard, eventType, membership, user } from "@/db/schema";
import { saveOffer } from "@/features/offers/server/service";
import { loadSetup } from "@/features/setup/server/load";
import { createTeamEventType, setManaged, setTeamEventTypeEnabled } from "@/features/teams/server/event-types";
import { createTeam } from "@/features/teams/server/service";
import { testDatabase } from "./helpers";
import { form, NOW, person, world } from "./team-fixtures";

const { db, close } = testDatabase();
afterAll(close);

/** Email times: a managed type assigned to a teammate can be scheduled for them, like a single-host team type. */
let teamId: string;
let template: string;
let copy: string;
beforeEach(async () => {
  teamId = await world(db);
  template = await createTeamEventType(db, "ada", teamId, "managed", form({ slug: "cy-intro", title: "Cy intro" }));
  await setManaged(db, "ada", teamId, template, { lockedFields: [], assignees: ["cy"], now: NOW });
  const [row] = await db.select({ id: eventType.id }).from(eventType).where(eq(eventType.parentId, template));
  copy = row!.id;
});

const list = async (viewer: string) => (await loadSetup(db, { id: viewer, name: viewer, username: viewer })).principals;
const names = async (viewer: string) => (await list(viewer)).map((p) => `${p.label}:${p.types.length}`);
const offer = (userId: string) => saveOffer(db, userId, { eventTypeId: copy, title: "Review", guests: [] }, NOW);
const DENIED = { ok: false, message: "This event type isn't available." };

describe("scheduling for teammates", () => {
  it("lists the assigned teammate with their copy, then everyone else as not ready", async () => {
    expect(await names("bob")).toEqual(["You:0", "Cy:1", "Ada:0", "Dee:0"]);
    expect((await list("bob"))[1]!.types[0]).toMatchObject({ id: copy, target: { calLink: "cy/cy-intro" } });
    // The assignee sees their own copy under "You" only.
    expect(await names("cy")).toEqual(["You:1", "Ada:0", "Bob:0", "Dee:0"]);
  });

  it("covers every team the user is in, once per person", async () => {
    await person(db, "joe", "Joe");
    const sales = await createTeam(db, "bob", { name: "Sales", slug: "sales", logoUrl: null, brandColor: null });
    await db.insert(membership).values([{ teamId: sales, userId: "joe", role: "member" }, { teamId: sales, userId: "cy", role: "member" }]);
    expect(await names("bob")).toEqual(["You:0", "Cy:1", "Ada:0", "Dee:0", "Joe:0"]);
  });

  it("says a username is missing when that is what keeps the copy from being booked", async () => {
    await db.update(user).set({ username: null }).where(eq(user.id, "cy"));
    expect((await list("bob")).slice(1).map((p) => [p.label, p.needs])).toEqual([["Ada", "a meeting type"], ["Cy", "a username"], ["Dee", "a meeting type"]]);
  });

  it("lets teammates send times for the copy, and nobody else", async () => {
    for (const id of ["cy", "bob", "dee"]) expect(await offer(id)).toMatchObject({ ok: true });
    expect(await offer("eve")).toEqual(DENIED);
    await db.delete(membership).where(and(eq(membership.teamId, teamId), eq(membership.userId, "dee")));
    expect(await offer("dee")).toEqual(DENIED);
  });

  it("drops the copy when the template is off or the assignment ends", async () => {
    await setTeamEventTypeEnabled(db, "ada", teamId, template, false);
    expect(await names("bob")).toEqual(["You:0", "Ada:0", "Cy:0", "Dee:0"]);
    await setManaged(db, "ada", teamId, template, { lockedFields: [], assignees: ["dee"], now: NOW });
    expect(await offer("bob")).toEqual(DENIED);
  });

  it("never names or schedules a private person for someone who isn't allowed", async () => {
    await db.insert(calendarGuard).values({ email: "cy@example.com", delegates: ["bob@example.com"], calendarAddresses: [], createdBy: "ada" } as never);
    expect(await names("dee")).toEqual(["You:0", "Ada:0", "Bob:0"]);
    expect(await offer("dee")).toEqual(DENIED);
    expect(await names("bob")).toEqual(["You:0", "Cy:1", "Ada:0", "Dee:0"]);
    expect(await offer("bob")).toMatchObject({ ok: true });
  });
});
