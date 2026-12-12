import { Router } from "express";
import { db } from "@workspace/db";
import {
  servicesTable, attendanceRecordsTable, membersTable, firstTimersTable,
  activityLogTable, cellsTable, seniorCellsTable, pcfsTable,
  childrenTable, teensTable,
  serviceChildrenAttendanceTable, serviceTeensAttendanceTable,
  givingsTable,
} from "@workspace/db";
import { eq, and, ilike, or, sql, gte, lte, inArray, isNull, desc } from "drizzle-orm";
import { authenticateToken } from "../middlewares/auth";

const router = Router();
router.use(authenticateToken);

async function generateMembershipId(
  firstName: string,
  lastName: string,
  _type: "member" | "visitor" = "member",
  executor: any = db,
): Promise<string> {
  const initials = ((firstName[0] ?? "X") + (lastName[0] ?? "X")).toUpperCase();
  const prefix = `CEKSI-${initials}`;
  const [memberIds, teenIds, childIds] = await Promise.all([
    executor
      .select({ membershipId: membersTable.membershipId })
      .from(membersTable)
      .where(ilike(membersTable.membershipId, `${prefix}%`)),
    executor
      .select({ membershipId: teensTable.membershipId })
      .from(teensTable)
      .where(ilike(teensTable.membershipId, `${prefix}%`)),
    executor
      .select({ membershipId: childrenTable.membershipId })
      .from(childrenTable)
      .where(ilike(childrenTable.membershipId, `${prefix}%`)),
  ]);
  let max = 0;
  for (const row of [...memberIds, ...teenIds, ...childIds]) {
    if (!row.membershipId) continue;
    const num = parseInt(row.membershipId.slice(prefix.length), 10);
    if (!isNaN(num) && num > max) max = num;
  }
  return `${prefix}${String(max + 1).padStart(3, "0")}`;
}

const MEMBERSHIP_ID_LOCK_KEY = 746321;

async function lockMembershipIdGeneration(tx: any) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${MEMBERSHIP_ID_LOCK_KEY})`);
}

function fmt(m: { title?: string | null; firstName: string; lastName: string }): string {
  return m.title ? `${m.title} ${m.firstName} ${m.lastName}` : `${m.firstName} ${m.lastName}`;
}

function todayStr() {
  return new Date().toISOString().split("T")[0];
}

async function ensureFirstTimerServiceEnded(firstTimer: any): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const service = await db
    .select({ status: servicesTable.status })
    .from(servicesTable)
    .where(eq(servicesTable.id, firstTimer.serviceId))
    .limit(1);

  if (!service.length) {
    return { ok: false, status: 404, error: "Associated service not found" };
  }
  if (service[0].status === "open") {
    return {
      ok: false,
      status: 409,
      error: "This first timer can only be converted after the associated service has ended",
    };
  }
  return { ok: true };
}

// ─── SERVICES ────────────────────────────────────────────────────────────────

router.get("/services", async (req, res) => {
  const { page = "1", limit = "25" } = req.query as any;
  const pageNum = parseInt(page);
  const limitNum = Math.min(parseInt(limit), 100);
  const offset = (pageNum - 1) * limitNum;
  const services = await db.select().from(servicesTable).orderBy(servicesTable.id).limit(limitNum).offset(offset);
  const total = await db.select({ count: sql<number>`count(*)` }).from(servicesTable);
  const enriched = await Promise.all(services.map(async (s) => {
    const cnt = await db.select({ count: sql<number>`count(*)` }).from(attendanceRecordsTable).where(eq(attendanceRecordsTable.serviceId, s.id));
    return { ...s, totalCheckins: Number(cnt[0].count) };
  }));
  res.json({ data: enriched, total: Number(total[0].count), page: pageNum, limit: limitNum });
});

router.post("/services", async (req, res) => {
  const user = (req as any).user;
  if (user.roleLevel === 3 && user.roleSubtype === "children") {
    return res.status(403).json({ error: "Not authorized" });
  }
  const { name, date, time, force } = req.body;
  if (!name || !date) return res.status(400).json({ error: "Name and date are required" });

  const open = await db.select().from(servicesTable).where(eq(servicesTable.status, "open")).limit(1);

  if (open.length && !force) {
    return res.status(409).json({
      error: "conflict",
      existingService: { id: open[0].id, name: open[0].name, date: open[0].date },
    });
  }
  if (open.length && force) {
    await db.update(servicesTable).set({ status: "closed", closedAt: new Date() }).where(eq(servicesTable.id, open[0].id));
  }

  const created = await db.insert(servicesTable)
    .values({ name, date, time: time || null, type: "onsite", status: "open" })
    .returning();

  res.status(201).json({ ...created[0], memberCount: 0, childrenCount: 0, teensCount: 0, firstTimerCount: 0, totalCount: 0 });
});

router.patch("/services/:id", async (req, res) => {
  const id = parseInt(req.params.id);
  const user = (req as any).user;
  if (user.roleLevel > 3) return res.status(403).json({ error: "Not authorized" });
  if (user.roleLevel === 3 && user.roleSubtype === "children") return res.status(403).json({ error: "Not authorized" });

  const { name, date, time } = req.body;
  const updates: Record<string, any> = {};
  if (name !== undefined) updates.name = name;
  if (date !== undefined) updates.date = date;
  if (time !== undefined) updates.time = time || null;
  if (!Object.keys(updates).length) return res.status(400).json({ error: "No fields to update" });

  const updated = await db.update(servicesTable).set(updates).where(eq(servicesTable.id, id)).returning();
  if (!updated.length) return res.status(404).json({ error: "Service not found" });

  const cnt = await db.select({ count: sql<number>`count(*)` }).from(attendanceRecordsTable).where(eq(attendanceRecordsTable.serviceId, id));
  res.json({ ...updated[0], totalCheckins: Number(cnt[0].count) });
});

router.get("/services/active", async (req, res) => {
  const open = await db.select().from(servicesTable).where(eq(servicesTable.status, "open")).limit(1);
  if (!open.length) return res.json({ service: null });

  const svc = open[0];

  const [memberCnt, childrenCnt, teensCnt, firstTimerCnt, returningCnt] = await Promise.all([
    db.select({ count: sql<number>`count(*)` }).from(attendanceRecordsTable).where(eq(attendanceRecordsTable.serviceId, svc.id)),
    db.select({ count: sql<number>`count(*)` }).from(serviceChildrenAttendanceTable).where(eq(serviceChildrenAttendanceTable.serviceId, svc.id)),
    db.select({ count: sql<number>`count(*)` }).from(serviceTeensAttendanceTable).where(eq(serviceTeensAttendanceTable.serviceId, svc.id)),
    db.select({ count: sql<number>`count(*)` }).from(firstTimersTable).where(and(eq(firstTimersTable.serviceId, svc.id), eq(firstTimersTable.isArchived, false), eq(firstTimersTable.isReturning, false))),
    db.select({ count: sql<number>`count(*)` }).from(firstTimersTable).where(and(eq(firstTimersTable.serviceId, svc.id), eq(firstTimersTable.isArchived, false), eq(firstTimersTable.isReturning, true))),
  ]);

  const memberCount = Number(memberCnt[0].count) + Number(returningCnt[0].count);
  const childrenCount = Number(childrenCnt[0].count);
  const teensCount = Number(teensCnt[0].count);
  const firstTimerCount = Number(firstTimerCnt[0].count);

  res.json({
    service: {
      ...svc,
      memberCount,
      childrenCount,
      teensCount,
      firstTimerCount,
      totalCount: memberCount + childrenCount + teensCount + firstTimerCount,
    },
  });
});

router.get("/services/:id", async (req, res) => {
  const id = parseInt(req.params.id);
  const service = await db.select().from(servicesTable).where(eq(servicesTable.id, id)).limit(1);
  if (!service.length) return res.status(404).json({ error: "Service not found" });
  const cnt = await db.select({ count: sql<number>`count(*)` }).from(attendanceRecordsTable).where(eq(attendanceRecordsTable.serviceId, id));
  res.json({ ...service[0], totalCheckins: Number(cnt[0].count) });
});

router.post("/services/:id/close", async (req, res) => {
  const user = (req as any).user;
  if (user.roleLevel === 3 && user.roleSubtype === "children") {
    return res.status(403).json({ error: "Not authorized" });
  }
  const id = parseInt(req.params.id);
  await db.update(servicesTable).set({ status: "closed", closedAt: new Date() }).where(eq(servicesTable.id, id));
  res.json({ success: true });
});

router.post("/services/:id/checkin", async (req, res) => {
  const serviceId = parseInt(req.params.id);
  const { memberId, membershipId, method = "manual" } = req.body;

  let member: any = null;
  if (memberId) {
    const m = await db.select().from(membersTable).where(and(eq(membersTable.id, memberId), eq(membersTable.isArchived, false))).limit(1);
    if (m.length) member = m[0];
  } else if (membershipId) {
    const m = await db.select().from(membersTable).where(and(eq(membersTable.membershipId, membershipId), eq(membersTable.isArchived, false))).limit(1);
    if (m.length) member = m[0];
  }

  if (!member) return res.status(404).json({ error: "Member not found" });

  let cellName: string | null = null;
  if (member.cellId) {
    const cell = await db.select().from(cellsTable).where(eq(cellsTable.id, member.cellId)).limit(1);
    if (cell.length) cellName = cell[0].name;
  }

  const existing = await db.select().from(attendanceRecordsTable)
    .where(and(eq(attendanceRecordsTable.serviceId, serviceId), eq(attendanceRecordsTable.memberId, member.id)))
    .limit(1);

  if (existing.length) {
    return res.json({ success: true, member: { ...member, cellName, leadershipRoles: [] }, alreadyCheckedIn: true });
  }

  await db.insert(attendanceRecordsTable).values({ serviceId, memberId: member.id, cellId: member.cellId ?? null, method });
  const checkinActor = (req as any).user;
  await db.insert(activityLogTable).values({
    type: "checkin",
    description: `${fmt(member)} checked in`,
    memberId: member.id,
    memberName: fmt(member),
    performedByUserId: checkinActor?.id ?? null,
    performedByName: checkinActor?.username ?? null,
  });

  res.json({ success: true, member: { ...member, cellName, leadershipRoles: [] }, alreadyCheckedIn: false });
});

router.delete("/services/:id/checkin/:memberId", async (req, res) => {
  const serviceId = parseInt(req.params.id);
  const memberId  = parseInt(req.params.memberId);
  await db.delete(attendanceRecordsTable)
    .where(and(eq(attendanceRecordsTable.serviceId, serviceId), eq(attendanceRecordsTable.memberId, memberId)));
  res.json({ success: true });
});

// Smart checkin: looks up membershipId in members → teens → children and registers accordingly
router.post("/services/:id/smart-checkin", async (req, res) => {
  const serviceId = parseInt(req.params.id);
  const { membershipId, method = "qr" } = req.body;
  if (!membershipId) return res.status(400).json({ error: "membershipId required" });

  // 1. Try member
  const memberRows = await db.select().from(membersTable)
    .where(and(eq(membersTable.membershipId, membershipId), eq(membersTable.isArchived, false)))
    .limit(1);
  if (memberRows.length) {
    const m = memberRows[0];
    let cellName: string | null = null;
    if (m.cellId) {
      const cell = await db.select().from(cellsTable).where(eq(cellsTable.id, m.cellId)).limit(1);
      if (cell.length) cellName = cell[0].name;
    }
    const existing = await db.select().from(attendanceRecordsTable)
      .where(and(eq(attendanceRecordsTable.serviceId, serviceId), eq(attendanceRecordsTable.memberId, m.id)))
      .limit(1);
    if (existing.length) {
      return res.json({ success: true, type: "member", person: { ...m, cellName }, alreadyRegistered: true });
    }
    await db.insert(attendanceRecordsTable).values({ serviceId, memberId: m.id, cellId: m.cellId ?? null, method });
    const actor = (req as any).user;
    await db.insert(activityLogTable).values({
      type: "checkin", description: `${fmt(m)} checked in`,
      memberId: m.id, memberName: fmt(m),
      performedByUserId: actor?.id ?? null, performedByName: actor?.username ?? null,
    });
    return res.json({ success: true, type: "member", person: { ...m, cellName }, alreadyRegistered: false });
  }

  // 2. Try teen
  const teenRows = await db.select().from(teensTable)
    .where(and(eq(teensTable.membershipId, membershipId), eq(teensTable.isArchived, false)))
    .limit(1);
  if (teenRows.length) {
    const t = teenRows[0];
    const existing = await db.select().from(serviceTeensAttendanceTable)
      .where(and(eq(serviceTeensAttendanceTable.serviceId, serviceId), eq(serviceTeensAttendanceTable.teenId, t.id)))
      .limit(1);
    if (existing.length) {
      return res.json({ success: true, type: "teen", person: t, alreadyRegistered: true });
    }
    await db.insert(serviceTeensAttendanceTable).values({ serviceId, teenId: t.id });
    return res.json({ success: true, type: "teen", person: t, alreadyRegistered: false });
  }

  // 3. Try child
  const childRows = await db.select().from(childrenTable)
    .where(and(eq(childrenTable.membershipId, membershipId), eq(childrenTable.isArchived, false)))
    .limit(1);
  if (childRows.length) {
    const c = childRows[0];
    const existing = await db.select().from(serviceChildrenAttendanceTable)
      .where(and(eq(serviceChildrenAttendanceTable.serviceId, serviceId), eq(serviceChildrenAttendanceTable.childId, c.id)))
      .limit(1);
    if (existing.length) {
      return res.json({ success: true, type: "child", person: c, alreadyRegistered: true });
    }
    await db.insert(serviceChildrenAttendanceTable).values({ serviceId, childId: c.id });
    return res.json({ success: true, type: "child", person: c, alreadyRegistered: false });
  }

  return res.status(404).json({ error: "No member, teen, or child found with that ID" });
});

router.post("/services/:id/register-child", async (req, res) => {
  const serviceId = parseInt(req.params.id);
  const { childId } = req.body;
  if (!childId) return res.status(400).json({ error: "childId required" });

  const child = await db.select().from(childrenTable).where(eq(childrenTable.id, childId)).limit(1);
  if (!child.length) return res.status(404).json({ error: "Child not found" });

  const existing = await db.select().from(serviceChildrenAttendanceTable)
    .where(and(eq(serviceChildrenAttendanceTable.serviceId, serviceId), eq(serviceChildrenAttendanceTable.childId, childId)))
    .limit(1);

  if (existing.length) return res.json({ success: true, child: child[0], alreadyRegistered: true });

  await db.insert(serviceChildrenAttendanceTable).values({ serviceId, childId });
  res.json({ success: true, child: child[0], alreadyRegistered: false });
});

router.post("/services/:id/register-teen", async (req, res) => {
  const serviceId = parseInt(req.params.id);
  const { teenId } = req.body;
  if (!teenId) return res.status(400).json({ error: "teenId required" });

  const teen = await db.select().from(teensTable).where(eq(teensTable.id, teenId)).limit(1);
  if (!teen.length) return res.status(404).json({ error: "Teen not found" });

  const existing = await db.select().from(serviceTeensAttendanceTable)
    .where(and(eq(serviceTeensAttendanceTable.serviceId, serviceId), eq(serviceTeensAttendanceTable.teenId, teenId)))
    .limit(1);

  if (existing.length) return res.json({ success: true, teen: teen[0], alreadyRegistered: true });

  await db.insert(serviceTeensAttendanceTable).values({ serviceId, teenId });
  res.json({ success: true, teen: teen[0], alreadyRegistered: false });
});

// ─── REMOVE CHILD/TEEN FROM SERVICE ───────────────────────────────────────────

router.delete("/services/:serviceId/register-child/:childId", async (req, res) => {
  const serviceId = parseInt(req.params.serviceId);
  const childId = parseInt(req.params.childId);
  await db.delete(serviceChildrenAttendanceTable)
    .where(and(eq(serviceChildrenAttendanceTable.serviceId, serviceId), eq(serviceChildrenAttendanceTable.childId, childId)));
  res.json({ success: true });
});

router.delete("/services/:serviceId/register-teen/:teenId", async (req, res) => {
  const serviceId = parseInt(req.params.serviceId);
  const teenId = parseInt(req.params.teenId);
  await db.delete(serviceTeensAttendanceTable)
    .where(and(eq(serviceTeensAttendanceTable.serviceId, serviceId), eq(serviceTeensAttendanceTable.teenId, teenId)));
  res.json({ success: true });
});

// \u2500\u2500 Register Visitor: create member record + check into service \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
router.post("/services/:id/register-visitor", async (req, res) => {
  const serviceId = parseInt(req.params.id);
  if (isNaN(serviceId)) return res.status(400).json({ error: "Invalid service ID" });

  const { title, firstName, lastName, gender, phone } = req.body;
  if (!firstName?.trim() || !lastName?.trim() || !gender) {
    return res.status(400).json({ error: "First name, last name, and gender are required" });
  }

  const service = await db.select().from(servicesTable).where(eq(servicesTable.id, serviceId)).limit(1);
  if (!service.length) return res.status(404).json({ error: "Service not found" });

  const phone1 = phone?.trim() || "N/A";

  // Phone uniqueness \u2014 only enforce when a real number was provided
  if (phone?.trim()) {
    const phoneConflict = await db.select({
      id: membersTable.id, firstName: membersTable.firstName, lastName: membersTable.lastName,
    }).from(membersTable).where(
      and(eq(membersTable.phone1, phone.trim()), eq(membersTable.isArchived, false))
    ).limit(1);
    if (phoneConflict.length) {
      return res.status(409).json({
        error: `Phone number already registered to ${phoneConflict[0].firstName} ${phoneConflict[0].lastName}`,
        existingMember: phoneConflict[0],
      });
    }
  }

  const pin = String(Math.floor(1000 + Math.random() * 9000));
  const membershipId = await generateMembershipId(firstName.trim(), lastName.trim(), "visitor");

  const created = await db.insert(membersTable).values({
    membershipId,
    firstName: firstName.trim(),
    lastName: lastName.trim(),
    gender,
    title: title?.trim() || null,
    phone1,
    memberType: "visitor",
    pin,
    emergencyContact: "",
    occupation: "",
    residentialAddress: "",
  } as any).returning();

  const visitor = created[0];

  // Check into service (idempotent)
  const alreadyIn = await db.select().from(attendanceRecordsTable)
    .where(and(eq(attendanceRecordsTable.serviceId, serviceId), eq(attendanceRecordsTable.memberId, visitor.id)))
    .limit(1);

  if (!alreadyIn.length) {
    await db.insert(attendanceRecordsTable).values({
      serviceId, memberId: visitor.id, cellId: null as any, method: "manual",
    });
  }

  const actor = (req as any).user;
  await db.insert(activityLogTable).values({
    type: "new_visitor",
    description: `Visitor ${firstName.trim()} ${lastName.trim()} added (${membershipId})`,
    memberId: visitor.id,
    memberName: `${firstName.trim()} ${lastName.trim()}`,
    performedByUserId: actor?.id ?? null,
    performedByName: actor?.username ?? null,
  } as any);

  res.status(201).json({ member: visitor, alreadyCheckedIn: alreadyIn.length > 0 });
});

router.get("/services/:id/attendance", async (req, res) => {
  const serviceId = parseInt(req.params.id);

  const checkins = await db.select().from(attendanceRecordsTable).where(eq(attendanceRecordsTable.serviceId, serviceId));
  const checkedInIds = new Set(checkins.map(c => c.memberId));
  const checkinMap = new Map(checkins.map(c => [c.memberId, c]));

  // Count check-ins per cell using the cellId snapshotted at check-in time.
  // This ensures deleted or transferred members still count toward the cell they
  // belonged to when they actually attended.
  const checkinsByCellId = new Map<number, number>();
  for (const ci of checkins) {
    if (ci.cellId != null) {
      checkinsByCellId.set(ci.cellId, (checkinsByCellId.get(ci.cellId) ?? 0) + 1);
    }
  }

  // Active (non-archived) members only for the live roster display
  const allMembers = await db.select({
    id: membersTable.id,
    firstName: membersTable.firstName,
    lastName: membersTable.lastName,
    title: membersTable.title,
    cellId: membersTable.cellId,
  }).from(membersTable).where(and(eq(membersTable.isArchived, false), eq(membersTable.memberType, "member")));
  const memberMap = new Map(allMembers.map(m => [m.id, m]));
  const membersByCellId = new Map<number, typeof allMembers>();
  const noFellowshipMembers: typeof allMembers = [];
  for (const member of allMembers) {
    if (member.cellId == null) {
      noFellowshipMembers.push(member);
      continue;
    }
    const cellMembers = membersByCellId.get(member.cellId);
    if (cellMembers) {
      cellMembers.push(member);
    } else {
      membersByCellId.set(member.cellId, [member]);
    }
  }

  // Fetch first-timers for this service — include archived ones (they still attended);
  // only exclude registration errors (genuine mistakes)
  const firstTimers = await db.select().from(firstTimersTable)
    .where(and(eq(firstTimersTable.serviceId, serviceId), eq(firstTimersTable.isRegistrationError, false)));

  // Build hierarchy: PCF → Senior Cell → Cell
  const pcfs = await db.select().from(pcfsTable).where(eq(pcfsTable.isArchived, false));
  const activeSeniorCells = await db.select().from(seniorCellsTable)
    .where(eq(seniorCellsTable.isArchived, false));
  const activeCells = await db.select().from(cellsTable)
    .where(eq(cellsTable.isArchived, false));
  const seniorCellsByPcfId = new Map<number, typeof activeSeniorCells>();
  const cellsBySeniorCellId = new Map<number, typeof activeCells>();
  const standaloneSeniorCells: typeof activeSeniorCells = [];
  const standaloneCells = activeCells.filter(cell => cell.seniorCellId == null);
  for (const seniorCell of activeSeniorCells) {
    if (seniorCell.pcfId == null) {
      standaloneSeniorCells.push(seniorCell);
      continue;
    }
    const pcfSeniorCells = seniorCellsByPcfId.get(seniorCell.pcfId);
    if (pcfSeniorCells) {
      pcfSeniorCells.push(seniorCell);
    } else {
      seniorCellsByPcfId.set(seniorCell.pcfId, [seniorCell]);
    }
  }
  for (const cell of activeCells) {
    if (cell.seniorCellId == null) continue;
    const seniorCellCells = cellsBySeniorCellId.get(cell.seniorCellId);
    if (seniorCellCells) {
      seniorCellCells.push(cell);
    } else {
      cellsBySeniorCellId.set(cell.seniorCellId, [cell]);
    }
  }
  const hierarchy: any[] = [];
  const attendeeList: any[] = [];
  const processedCellIds = new Set<number>();

  for (const pcf of pcfs) {
    const scs = seniorCellsByPcfId.get(pcf.id) ?? [];
    let pcfCheckedIn = 0, pcfTotal = 0;
    const scNodes: any[] = [];

    for (const sc of scs) {
      const cells = cellsBySeniorCellId.get(sc.id) ?? [];
      let scCheckedIn = 0, scTotal = 0;
      const cellNodes: any[] = [];

      for (const cell of cells) {
        processedCellIds.add(cell.id);
        const cellMembers = membersByCellId.get(cell.id) ?? [];
        // Use snapshot-based count so deleted/transferred members are included
        const snapshotCheckedIn = checkinsByCellId.get(cell.id) ?? 0;
        scCheckedIn += snapshotCheckedIn;
        scTotal += cellMembers.length;

        const members = cellMembers.map(m => {
          const checkin = checkinMap.get(m.id);
          return {
            memberId: m.id,
            memberName: fmt(m),
            checkedIn: checkedInIds.has(m.id),
            checkInTime: checkin?.checkInTime?.toISOString() || null,
            isLeader: m.id === cell.leaderId,
          };
        });
        members.sort((a, b) => (b.isLeader ? 1 : 0) - (a.isLeader ? 1 : 0));
        cellNodes.push({ id: cell.id, name: cell.name, checkedIn: snapshotCheckedIn, total: cellMembers.length, members });

        for (const m of cellMembers) {
          if (!checkedInIds.has(m.id)) continue;
          const ci = checkinMap.get(m.id);
          attendeeList.push({
            type: "member", memberId: m.id, name: fmt(m),
            fellowship: cell.name, scName: sc.name, pcfName: pcf.name,
            checkInTime: ci?.checkInTime?.toISOString() || null,
          });
        }
      }

      pcfCheckedIn += scCheckedIn; pcfTotal += scTotal;
      scNodes.push({ id: sc.id, name: sc.name, checkedIn: scCheckedIn, total: scTotal, cells: cellNodes });
    }
    hierarchy.push({ id: pcf.id, name: pcf.name, checkedIn: pcfCheckedIn, total: pcfTotal, seniorCells: scNodes });
  }

  // Standalone cells (not in any SC/PCF)
  const standaloneNodes: any[] = [];
  for (const cell of standaloneCells) {
    if (processedCellIds.has(cell.id)) continue;
    processedCellIds.add(cell.id);
    const cellMembers = membersByCellId.get(cell.id) ?? [];
    const snapshotCheckedIn = checkinsByCellId.get(cell.id) ?? 0;
    const members = cellMembers.map(m => {
      const checkin = checkinMap.get(m.id);
      return {
        memberId: m.id, memberName: fmt(m),
        checkedIn: checkedInIds.has(m.id),
        checkInTime: checkin?.checkInTime?.toISOString() || null,
        isLeader: m.id === cell.leaderId,
      };
    });
    standaloneNodes.push({ id: cell.id, name: cell.name, checkedIn: snapshotCheckedIn, total: cellMembers.length, members });
    for (const m of cellMembers) {
      if (!checkedInIds.has(m.id)) continue;
      const ci = checkinMap.get(m.id);
      attendeeList.push({
        type: "member", memberId: m.id, name: fmt(m),
        fellowship: cell.name, scName: null, pcfName: null,
        checkInTime: ci?.checkInTime?.toISOString() || null,
      });
    }
  }

  // Standalone senior cells (no PCF)
  const standaloneSCNodes: any[] = [];
  for (const sc of standaloneSeniorCells) {
    const scCells = cellsBySeniorCellId.get(sc.id) ?? [];
    let scCheckedIn = 0, scTotal = 0;
    const cellNodes: any[] = [];
    for (const cell of scCells) {
      if (processedCellIds.has(cell.id)) continue;
      processedCellIds.add(cell.id);
      const cellMembers = membersByCellId.get(cell.id) ?? [];
      const snapshotCheckedIn = checkinsByCellId.get(cell.id) ?? 0;
      scCheckedIn += snapshotCheckedIn;
      scTotal += cellMembers.length;
      const members = cellMembers.map(m => {
        const checkin = checkinMap.get(m.id);
        return {
          memberId: m.id, memberName: fmt(m),
          checkedIn: checkedInIds.has(m.id),
          checkInTime: checkin?.checkInTime?.toISOString() || null,
          isLeader: m.id === cell.leaderId,
        };
      });
      cellNodes.push({ id: cell.id, name: cell.name, checkedIn: snapshotCheckedIn, total: cellMembers.length, members });
      for (const m of cellMembers) {
        if (!checkedInIds.has(m.id)) continue;
        const ci = checkinMap.get(m.id);
        attendeeList.push({
          type: "member", memberId: m.id, name: fmt(m),
          fellowship: cell.name, scName: sc.name, pcfName: null,
          checkInTime: ci?.checkInTime?.toISOString() || null,
        });
      }
    }
    if (cellNodes.length > 0) {
      standaloneSCNodes.push({ id: sc.id, name: sc.name, checkedIn: scCheckedIn, total: scTotal, cells: cellNodes });
    }
  }

  // Members with no fellowship (cellId IS NULL) — counted separately as "No Fellowship"
  const noFellowshipMemberNodes = noFellowshipMembers.map(m => ({
    memberId: m.id,
    memberName: fmt(m),
    checkedIn: checkedInIds.has(m.id),
    checkInTime: checkinMap.get(m.id)?.checkInTime?.toISOString() || null,
  }));
  for (const m of noFellowshipMembers.filter(m => checkedInIds.has(m.id))) {
    const ci = checkinMap.get(m.id);
    attendeeList.push({
      type: "member",
      memberId: m.id,
      name: fmt(m),
      fellowship: "No Fellowship",
      scName: null,
      pcfName: null,
      checkInTime: ci?.checkInTime?.toISOString() || null,
    });
  }
  const noFellowshipGroup = {
    checkedIn: noFellowshipMembers.filter(m => checkedInIds.has(m.id)).length,
    total: noFellowshipMembers.length,
    members: noFellowshipMemberNodes,
  };

  // Add first-timers to attendeeList with invited-by fellowship
  const cellNameMap = new Map(activeCells.map(c => [c.id, c.name]));

  // Pre-fetch child and teen inviters in bulk
  const childInviterIds = firstTimers.map(ft => ft.invitedByChildId).filter((id): id is number => !!id);
  const teenInviterIds = firstTimers.map(ft => ft.invitedByTeenId).filter((id): id is number => !!id);
  const childInviterMap = new Map<number, any>();
  const teenInviterMap = new Map<number, any>();
  if (childInviterIds.length > 0) {
    const childRows = await db.select().from(childrenTable).where(inArray(childrenTable.id, childInviterIds));
    childRows.forEach(c => childInviterMap.set(c.id, c));
  }
  if (teenInviterIds.length > 0) {
    const teenRows = await db.select().from(teensTable).where(inArray(teensTable.id, teenInviterIds));
    teenRows.forEach(t => teenInviterMap.set(t.id, t));
  }

  for (const ft of firstTimers) {
    let fellowshipName: string | null = null;
    let invitedByName: string | null = null;

    if (ft.invitedById) {
      const inviter = memberMap.get(ft.invitedById);
      if (inviter?.cellId) fellowshipName = cellNameMap.get(inviter.cellId) || null;
      if (inviter) invitedByName = fmt(inviter);
    } else if (ft.invitedByChildId) {
      fellowshipName = "Children's";
      const child = childInviterMap.get(ft.invitedByChildId);
      if (child) invitedByName = `${child.firstName} ${child.lastName}`;
    } else if (ft.invitedByTeenId) {
      fellowshipName = "Teens";
      const teen = teenInviterMap.get(ft.invitedByTeenId);
      if (teen) invitedByName = `${teen.firstName} ${teen.lastName}`;
    }

    attendeeList.push({
      type: ft.isReturning ? "returning_first_timer" : "first_timer",
      ftId: ft.id,
      name: `${ft.firstName} ${ft.lastName}`,
      fellowship: fellowshipName,
      pcfName: null, scName: null,
      checkInTime: ft.createdAt?.toISOString() || null,
      invitedByName,
    });
  }

  // Add children registered for this service
  const childrenRecs = await db.select().from(serviceChildrenAttendanceTable)
    .where(eq(serviceChildrenAttendanceTable.serviceId, serviceId));
  const childrenList: any[] = [];
  if (childrenRecs.length > 0) {
    const childRows = await db.select().from(childrenTable)
      .where(inArray(childrenTable.id, childrenRecs.map(r => r.childId)));
    for (const child of childRows) {
      const rec = childrenRecs.find(r => r.childId === child.id);
      const entry = {
        type: "child", childId: child.id,
        name: `${child.firstName} ${child.lastName}`,
        fellowship: null, pcfName: null, scName: null,
        checkInTime: rec?.registeredAt?.toISOString() || null,
        class: child.class,
      };
      attendeeList.push(entry);
      childrenList.push(entry);
    }
  }

  // Add teens registered for this service
  const teensRecs = await db.select().from(serviceTeensAttendanceTable)
    .where(eq(serviceTeensAttendanceTable.serviceId, serviceId));
  const teensList: any[] = [];
  if (teensRecs.length > 0) {
    const teenRows = await db.select().from(teensTable)
      .where(inArray(teensTable.id, teensRecs.map(r => r.teenId)));
    for (const teen of teenRows) {
      const rec = teensRecs.find(r => r.teenId === teen.id);
      const entry = {
        type: "teen", teenId: teen.id,
        name: `${teen.firstName} ${teen.lastName}`,
        fellowship: null, pcfName: null, scName: null,
        checkInTime: rec?.registeredAt?.toISOString() || null,
      };
      attendeeList.push(entry);
      teensList.push(entry);
    }
  }

  // Add visitor-type members who checked in (no fellowship, counted under "No Fellowship")
  const visitorMembers = await db.select({
    id: membersTable.id,
    firstName: membersTable.firstName,
    lastName: membersTable.lastName,
    title: membersTable.title,
  }).from(membersTable)
    .where(and(eq(membersTable.isArchived, false), eq(membersTable.memberType, "visitor")));
  for (const v of visitorMembers) {
    if (checkedInIds.has(v.id)) {
      const ci = checkinMap.get(v.id);
      attendeeList.push({
        type: "visitor",
        memberId: v.id,
        name: fmt(v),
        fellowship: null, scName: null, pcfName: null,
        checkInTime: ci?.checkInTime?.toISOString() || null,
      });
    }
  }

  // Sort attendee list by check-in time
  attendeeList.sort((a, b) => {
    if (!a.checkInTime && !b.checkInTime) return 0;
    if (!a.checkInTime) return 1;
    if (!b.checkInTime) return -1;
    return new Date(a.checkInTime).getTime() - new Date(b.checkInTime).getTime();
  });

  // Backward-compat byFellowship (flat cells)
  const byFellowship = [
    ...hierarchy.flatMap(pcf => pcf.seniorCells.flatMap((sc: any) => sc.cells.map((c: any) => ({ ...c, pcfName: pcf.name, scName: sc.name })))),
    ...standaloneNodes,
  ];

  res.json({
    serviceId,
    totalCheckins: checkins.length,
    totalMembers: allMembers.length,
    hierarchy,
    standaloneGroups: standaloneNodes,
    standaloneSeniorCells: standaloneSCNodes,
    byFellowship,
    attendeeList,
    childrenList,
    teensList,
    noFellowshipGroup,
  });
});

// ─── FIRST TIMERS ─────────────────────────────────────────────────────────────

function firstTimerNameMatches(rawSearch: string) {
  const search = rawSearch.trim().replace(/\s+/g, " ");
  const pattern = `%${search}%`;
  const tokens = search.split(" ").filter(Boolean);
  const tokenMatch = and(...tokens.map((token) => {
    const p = `%${token}%`;
    return or(
      ilike(firstTimersTable.firstName, p),
      ilike(firstTimersTable.lastName, p),
    );
  }));
  return or(
    ilike(firstTimersTable.firstName, pattern),
    ilike(firstTimersTable.lastName, pattern),
    ilike(sql`concat_ws(' ', ${firstTimersTable.firstName}, ${firstTimersTable.lastName})`, pattern),
    ilike(sql`concat_ws(' ', ${firstTimersTable.lastName}, ${firstTimersTable.firstName})`, pattern),
    tokenMatch,
    ilike(firstTimersTable.contact, pattern),
  );
}

router.get("/first-timers", async (req, res) => {
  const { search, serviceId, startDate, endDate, page = "1", limit = "25" } = req.query as any;
  const searchText = typeof search === "string" ? search.trim().replace(/\s+/g, " ") : "";
  const pageNum = parseInt(page);
  const limitNum = Math.min(parseInt(limit), 100);
  const offset = (pageNum - 1) * limitNum;

  // Always exclude returning-visit rows — they are attendance tracking records,
  // not distinct people. Showing them would cause duplicate names everywhere.
  let conditions: any[] = [eq(firstTimersTable.isArchived, false), eq(firstTimersTable.isReturning, false)];
  if (serviceId) conditions.push(eq(firstTimersTable.serviceId, parseInt(serviceId)));
  if (searchText) conditions.push(firstTimerNameMatches(searchText));
  if (startDate || endDate) {
    const svcConditions: any[] = [];
    if (startDate) svcConditions.push(gte(servicesTable.date, startDate));
    if (endDate) svcConditions.push(lte(servicesTable.date, endDate));
    const matchingServices = await db.select({ id: servicesTable.id }).from(servicesTable).where(and(...svcConditions));
    const matchingIds = matchingServices.map(s => s.id);
    if (matchingIds.length === 0) {
      return res.json({ data: [], total: 0, page: pageNum, limit: limitNum });
    }
    conditions.push(inArray(firstTimersTable.serviceId, matchingIds));
  }

  const fts = await db.select().from(firstTimersTable).where(and(...conditions)).orderBy(firstTimersTable.createdAt, firstTimersTable.id).limit(limitNum).offset(offset);
  const total = await db.select({ count: sql<number>`count(*)` }).from(firstTimersTable).where(and(...conditions));

  const allCells = await db.select().from(cellsTable).where(eq(cellsTable.isArchived, false));
  const cellNameMap = new Map(allCells.map(c => [c.id, c.name]));

  const enriched = await Promise.all(fts.map(async (ft) => {
    const svc = await db.select().from(servicesTable).where(eq(servicesTable.id, ft.serviceId)).limit(1);
    let invitedByName = null;
    let invitedByFellowship = null;
    if (ft.invitedById) {
      const m = await db.select().from(membersTable).where(eq(membersTable.id, ft.invitedById)).limit(1);
      if (m.length) {
        invitedByName = fmt(m[0]);
        if (m[0].cellId) invitedByFellowship = cellNameMap.get(m[0].cellId) || null;
      }
    } else if (ft.invitedByChildId) {
      const c = await db.select().from(childrenTable).where(eq(childrenTable.id, ft.invitedByChildId)).limit(1);
      if (c.length) invitedByName = `${c[0].firstName} ${c[0].lastName} (Children's)`;
    } else if (ft.invitedByTeenId) {
      const t = await db.select().from(teensTable).where(eq(teensTable.id, ft.invitedByTeenId)).limit(1);
      if (t.length) invitedByName = `${t[0].firstName} ${t[0].lastName} (Teens)`;
    }
    return {
      ...ft,
      serviceName: svc.length ? svc[0].name : "Unknown",
      serviceDate: svc.length ? svc[0].date : null,
      serviceStatus: svc.length ? svc[0].status : null,
      invitedByName,
      invitedByFellowship,
    };
  }));

  res.json({ data: enriched, total: Number(total[0].count), page: pageNum, limit: limitNum });
});

router.get("/first-timers/voided", async (req, res) => {
  const { search } = req.query as any;
  const searchText = typeof search === "string" ? search.trim().replace(/\s+/g, " ") : "";
  let conditions: any[] = [eq(firstTimersTable.isRegistrationError, true)];
  if (searchText) conditions.push(firstTimerNameMatches(searchText));

  const fts = await db.select().from(firstTimersTable)
    .where(and(...conditions))
    .orderBy(desc(firstTimersTable.archivedAt))
    .limit(100);

  const allCells = await db.select().from(cellsTable).where(eq(cellsTable.isArchived, false));
  const cellNameMap = new Map(allCells.map(c => [c.id, c.name]));

  const enriched = await Promise.all(fts.map(async (ft) => {
    const svc = await db.select().from(servicesTable).where(eq(servicesTable.id, ft.serviceId)).limit(1);
    let invitedByName = null;
    if (ft.invitedById) {
      const m = await db.select().from(membersTable).where(eq(membersTable.id, ft.invitedById)).limit(1);
      if (m.length) invitedByName = fmt(m[0]);
    }
    return { ...ft, serviceName: svc.length ? svc[0].name : "Unknown", serviceDate: svc.length ? svc[0].date : null, invitedByName };
  }));

  res.json({ data: enriched });
});

router.post("/first-timers/:id/restore", async (req, res) => {
  const id = parseInt(req.params.id);
  const ft = await db.select().from(firstTimersTable).where(eq(firstTimersTable.id, id)).limit(1);
  if (!ft.length) return res.status(404).json({ error: "Record not found" });
  await db.update(firstTimersTable).set({
    isArchived: false,
    isRegistrationError: false,
    archiveReason: null,
    archivedAt: null,
    archivedBy: null,
  }).where(eq(firstTimersTable.id, id));
  res.json({ success: true });
});

router.get("/first-timers/check-name", async (req, res) => {
  const { firstName, lastName } = req.query as any;
  if (!firstName || !lastName) return res.json({ matches: [] });
  const matches = await db.select({
    id: firstTimersTable.id,
    firstName: firstTimersTable.firstName,
    lastName: firstTimersTable.lastName,
    contact: firstTimersTable.contact,
    serviceId: firstTimersTable.serviceId,
  })
    .from(firstTimersTable)
    .where(and(
      ilike(firstTimersTable.firstName, firstName.trim()),
      ilike(firstTimersTable.lastName, lastName.trim()),
      eq(firstTimersTable.isArchived, false),
      eq(firstTimersTable.isReturning, false),
      eq(firstTimersTable.isRegistrationError, false),
    ));
  res.json({ matches });
});

// \u2500\u2500 Visitor duplicate check \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
router.get("/visitors/check-duplicate", async (req, res) => {
  const fn = String((req.query as any).firstName ?? "").trim();
  const ln = String((req.query as any).lastName ?? "").trim();
  const ph = String((req.query as any).phone ?? "").trim();
  const matches: any[] = [];

  if (fn.length >= 2 || ln.length >= 2) {
    const nameWhere: any[] = [eq(membersTable.isArchived, false)];
    if (fn) nameWhere.push(ilike(membersTable.firstName, `%${fn}%`));
    if (ln) nameWhere.push(ilike(membersTable.lastName, `%${ln}%`));

    const memberRows = await db.select({
      id: membersTable.id, firstName: membersTable.firstName, lastName: membersTable.lastName,
      phone1: membersTable.phone1, memberType: membersTable.memberType, membershipId: membersTable.membershipId,
    }).from(membersTable).where(and(...nameWhere)).limit(6);

    for (const m of memberRows) {
      matches.push({ source: m.memberType === "visitor" ? "visitor" : "member", id: m.id, firstName: m.firstName, lastName: m.lastName, phone: m.phone1, membershipId: m.membershipId });
    }

    const ftWhere: any[] = [eq(firstTimersTable.isArchived, false)];
    if (fn) ftWhere.push(ilike(firstTimersTable.firstName, `%${fn}%`));
    if (ln) ftWhere.push(ilike(firstTimersTable.lastName, `%${ln}%`));

    const ftRows = await db.select({
      id: firstTimersTable.id, firstName: firstTimersTable.firstName,
      lastName: firstTimersTable.lastName, contact: firstTimersTable.contact,
    }).from(firstTimersTable).where(and(...ftWhere)).limit(5);

    for (const ft of ftRows) {
      matches.push({ source: "first_timer", id: ft.id, firstName: ft.firstName, lastName: ft.lastName, phone: ft.contact });
    }
  }

  if (ph.length >= 5) {
    const phoneRows = await db.select({
      id: membersTable.id, firstName: membersTable.firstName, lastName: membersTable.lastName,
      phone1: membersTable.phone1, memberType: membersTable.memberType, membershipId: membersTable.membershipId,
    }).from(membersTable).where(and(eq(membersTable.phone1, ph), eq(membersTable.isArchived, false))).limit(3);

    for (const m of phoneRows) {
      if (!matches.find(x => x.source !== "first_timer" && x.id === m.id)) {
        matches.push({ source: m.memberType === "visitor" ? "visitor" : "member", id: m.id, firstName: m.firstName, lastName: m.lastName, phone: m.phone1, membershipId: m.membershipId });
      }
    }
  }

  res.json({ matches: matches.slice(0, 8) });
});

router.post("/first-timers", async (req, res) => {
  const { firstName, lastName, gender, contact, invitedById, invitedByChildId, invitedByTeenId, serviceId } = req.body;
  if (!firstName || !lastName || !gender || !serviceId) return res.status(400).json({ error: "First name, last name, gender, and service required" });

  if (contact) {
    const existing = await db.select().from(firstTimersTable).where(
      and(eq(firstTimersTable.contact, contact), eq(firstTimersTable.isArchived, false))
    ).limit(1);
    if (existing.length) {
      const ft = existing[0];
      return res.status(409).json({
        error: `This phone number is already registered to first timer ${ft.firstName} ${ft.lastName}. Two people cannot share the same phone number.`,
      });
    }
  }

  const created = await db.insert(firstTimersTable)
    .values({
      firstName, lastName, gender, contact,
      invitedById: invitedById || null,
      invitedByChildId: invitedByChildId || null,
      invitedByTeenId: invitedByTeenId || null,
      serviceId,
    })
    .returning();

  const svc = await db.select().from(servicesTable).where(eq(servicesTable.id, serviceId)).limit(1);
  const ftActor = (req as any).user;
  await db.insert(activityLogTable).values({ type: "first_timer", description: `First timer ${firstName} ${lastName} registered`, performedByUserId: ftActor?.id ?? null, performedByName: ftActor?.username ?? null });

  let invitedByFellowship = null;
  let invitedByName = null;
  if (invitedById) {
    const m = await db.select().from(membersTable).where(eq(membersTable.id, invitedById)).limit(1);
    if (m.length) {
      invitedByName = `${m[0].firstName} ${m[0].lastName}`;
      if (m[0].cellId) {
        const cell = await db.select().from(cellsTable).where(eq(cellsTable.id, m[0].cellId)).limit(1);
        if (cell.length) invitedByFellowship = cell[0].name;
      }
    }
  } else if (invitedByChildId) {
    const c = await db.select().from(childrenTable).where(eq(childrenTable.id, invitedByChildId)).limit(1);
    if (c.length) invitedByName = `${c[0].firstName} ${c[0].lastName} (Children's)`;
  } else if (invitedByTeenId) {
    const t = await db.select().from(teensTable).where(eq(teensTable.id, invitedByTeenId)).limit(1);
    if (t.length) invitedByName = `${t[0].firstName} ${t[0].lastName} (Teens)`;
  }

  res.status(201).json({
    ...created[0],
    serviceName: svc.length ? svc[0].name : "",
    serviceDate: svc.length ? svc[0].date : "",
    invitedByName,
    invitedByFellowship,
  });
});

router.delete("/first-timers/:id", async (req, res) => {
  const id = parseInt(req.params.id);
  const { reason } = req.body;
  const permanent = req.query.permanent === "true";
  const user = (req as any).user;
  if (!reason && !permanent) return res.status(400).json({ error: "Reason required" });
  if (permanent) {
    const deleted = await db.transaction(async (tx) => {
      const existing = await tx.select({ id: firstTimersTable.id })
        .from(firstTimersTable)
        .where(eq(firstTimersTable.id, id))
        .limit(1);
      if (!existing.length) return false;

      // Keep financial records intact while removing their link to this deleted person.
      await tx.update(givingsTable)
        .set({ firstTimerId: null })
        .where(eq(givingsTable.firstTimerId, id));
      await tx.update(membersTable)
        .set({ firstTimerId: null })
        .where(eq(membersTable.firstTimerId, id));
      await tx.delete(firstTimersTable).where(eq(firstTimersTable.id, id));
      return true;
    });
    if (!deleted) return res.status(404).json({ error: "First timer not found" });
  } else {
    // Normal archive with reason: stays visible in reports as "Removed"
    const archived = await db.update(firstTimersTable).set({
      isArchived: true,
      isRegistrationError: false,
      archiveReason: reason,
      archivedAt: new Date(),
      archivedBy: user.id,
    }).where(eq(firstTimersTable.id, id)).returning({ id: firstTimersTable.id });
    if (!archived.length) return res.status(404).json({ error: "First timer not found" });
  }
  res.json({ success: true, permanentlyDeleted: permanent });
});

router.put("/first-timers/:id", async (req, res) => {
  const id = parseInt(req.params.id);
  const { firstName, lastName, gender, contact, residence, bornAgain, maritalStatus, prayerRequest } = req.body;
  const ft = await db.select().from(firstTimersTable).where(eq(firstTimersTable.id, id)).limit(1);
  if (!ft.length) return res.status(404).json({ error: "First timer not found" });
  const updated = await db.update(firstTimersTable).set({
    ...(firstName && { firstName }),
    ...(lastName && { lastName }),
    ...(gender && { gender }),
    contact: contact ?? null,
    residence: residence ?? null,
    ...(bornAgain !== undefined && bornAgain !== null && { bornAgain }),
    maritalStatus: maritalStatus ?? null,
    prayerRequest: prayerRequest ?? null,
  }).where(eq(firstTimersTable.id, id)).returning();
  res.json(updated[0]);
});

router.post("/first-timers/:id/send-to-teens", async (req, res) => {
  const id = parseInt(req.params.id);
  const ft = await db.select().from(firstTimersTable).where(eq(firstTimersTable.id, id)).limit(1);
  if (!ft.length) return res.status(404).json({ error: "First timer not found" });
  const serviceCheck = await ensureFirstTimerServiceEnded(ft[0]);
  if (!serviceCheck.ok) return res.status(serviceCheck.status).json({ error: serviceCheck.error });
  const teen = await db.transaction(async (tx) => {
    await lockMembershipIdGeneration(tx);
    const membershipId = await generateMembershipId(ft[0].firstName, ft[0].lastName, "member", tx);
    const created = await tx.insert(teensTable).values({
      membershipId,
      firstName: ft[0].firstName, lastName: ft[0].lastName,
      gender: ft[0].gender ?? undefined,
      phone1: ft[0].contact ?? undefined,
      residentialAddress: ft[0].residence ?? undefined,
      dateJoined: new Date().toISOString().split("T")[0],
    }).returning();
    await tx.update(firstTimersTable).set({ isArchived: true, archiveReason: "Sent to Teens Church" }).where(eq(firstTimersTable.id, id));
    return created[0];
  });
  res.json(teen);
});

router.post("/first-timers/:id/send-to-children", async (req, res) => {
  const id = parseInt(req.params.id);
  const { class: childClass } = req.body;
  if (!childClass) return res.status(400).json({ error: "Class required" });
  const ft = await db.select().from(firstTimersTable).where(eq(firstTimersTable.id, id)).limit(1);
  if (!ft.length) return res.status(404).json({ error: "First timer not found" });
  const serviceCheck = await ensureFirstTimerServiceEnded(ft[0]);
  if (!serviceCheck.ok) return res.status(serviceCheck.status).json({ error: serviceCheck.error });
  const child = await db.transaction(async (tx) => {
    await lockMembershipIdGeneration(tx);
    const membershipId = await generateMembershipId(ft[0].firstName, ft[0].lastName, "member", tx);
    const created = await tx.insert(childrenTable).values({
      membershipId,
      firstName: ft[0].firstName, lastName: ft[0].lastName,
      gender: ft[0].gender ?? undefined,
      class: childClass,
    }).returning();
    await tx.update(firstTimersTable).set({ isArchived: true, archiveReason: "Sent to Children's Church" }).where(eq(firstTimersTable.id, id));
    return created[0];
  });
  res.json(child);
});

router.post("/first-timers/:id/convert", async (req, res) => {
  const id = parseInt(req.params.id);
  const { cellId, force } = req.body;
  if (!cellId) return res.status(400).json({ error: "Cell ID required" });
  const ft = await db.select().from(firstTimersTable).where(eq(firstTimersTable.id, id)).limit(1);
  if (!ft.length) return res.status(404).json({ error: "First timer not found" });
  const serviceCheck = await ensureFirstTimerServiceEnded(ft[0]);
  if (!serviceCheck.ok) return res.status(serviceCheck.status).json({ error: serviceCheck.error });

  // Duplicate check: warn if a member with the same full name AND phone already exists
  if (!force) {
    const ftPhone = ft[0].contact?.trim();
    if (ftPhone) {
      const duplicate = await db.select({
        id: membersTable.id, firstName: membersTable.firstName, lastName: membersTable.lastName, phone1: membersTable.phone1,
      })
        .from(membersTable)
        .where(and(
          ilike(membersTable.firstName, ft[0].firstName),
          ilike(membersTable.lastName, ft[0].lastName),
          eq(membersTable.phone1, ftPhone),
          eq(membersTable.isArchived, false),
        ))
        .limit(1);
      if (duplicate.length) {
        return res.status(409).json({
          warning: true,
          message: `A member named ${duplicate[0].firstName} ${duplicate[0].lastName} with the same phone number (${ftPhone}) already exists.`,
          existingMember: duplicate[0],
        });
      }
    }
  }

  const pin = String(Math.floor(1000 + Math.random() * 9000));
  const membershipId = await generateMembershipId(ft[0].firstName, ft[0].lastName, "member");
  const member = await db.insert(membersTable).values({
    membershipId, firstName: ft[0].firstName, lastName: ft[0].lastName, gender: ft[0].gender,
    phone1: ft[0].contact || "N/A", memberType: "member", cellId, pin,
    emergencyContact: "", occupation: "", residentialAddress: ft[0].residence || "",
  }).returning();

  await db.update(firstTimersTable).set({ isArchived: true, archiveReason: "Converted to member" }).where(eq(firstTimersTable.id, id));
  await (db as any).update(givingsTable).set({ memberId: member[0].id, firstTimerId: null }).where(eq((givingsTable as any).firstTimerId, id));
  res.json({ ...member[0], leadershipRoles: [] });
});

router.post("/first-timers/:id/convert-to-visitor", async (req, res) => {
  const id = parseInt(req.params.id);
  const ft = await db.select().from(firstTimersTable).where(eq(firstTimersTable.id, id)).limit(1);
  if (!ft.length) return res.status(404).json({ error: "First timer not found" });
  const serviceCheck = await ensureFirstTimerServiceEnded(ft[0]);
  if (!serviceCheck.ok) return res.status(serviceCheck.status).json({ error: serviceCheck.error });

  const pin = String(Math.floor(1000 + Math.random() * 9000));
  const membershipId = await generateMembershipId(ft[0].firstName, ft[0].lastName, "visitor");
  const member = await db.insert(membersTable).values({
    membershipId, firstName: ft[0].firstName, lastName: ft[0].lastName, gender: ft[0].gender,
    phone1: ft[0].contact || "N/A", memberType: "visitor", cellId: null as any, pin,
    emergencyContact: "", occupation: "", residentialAddress: ft[0].residence || "",
    firstTimerId: id,
  }).returning();

  await db.update(firstTimersTable).set({ isArchived: true, archiveReason: "Converted to visitor" }).where(eq(firstTimersTable.id, id));
  await (db as any).update(givingsTable).set({ memberId: member[0].id, firstTimerId: null }).where(eq((givingsTable as any).firstTimerId, id));
  res.json({ ...member[0], leadershipRoles: [] });
});

router.post("/first-timers/:id/returning", async (req, res) => {
  const id = parseInt(req.params.id);
  const { serviceId } = req.body;
  if (!serviceId) return res.status(400).json({ error: "Service ID required" });

  const ft = await db.select().from(firstTimersTable).where(eq(firstTimersTable.id, id)).limit(1);
  if (!ft.length) return res.status(404).json({ error: "First timer not found" });

  // Block if they were originally registered for this SAME service (not a returning visit)
  if (ft[0].serviceId === serviceId) {
    return res.json({ success: true, alreadyRegistered: true });
  }

  // Block if they already have ANY registration (original or returning) for this service
  const alreadyForService = await db.select({ id: firstTimersTable.id })
    .from(firstTimersTable)
    .where(and(
      eq(firstTimersTable.firstName, ft[0].firstName),
      eq(firstTimersTable.lastName, ft[0].lastName),
      eq(firstTimersTable.serviceId, serviceId),
      eq(firstTimersTable.isArchived, false),
    ))
    .limit(1);

  if (alreadyForService.length) {
    return res.json({ success: true, alreadyRegistered: true });
  }

  // Insert a returning-visit row (isReturning: true) so this service's attendance counts it
  await db.insert(firstTimersTable).values({
    firstName: ft[0].firstName,
    lastName: ft[0].lastName,
    gender: ft[0].gender,
    contact: ft[0].contact,
    serviceId,
    invitedById: ft[0].invitedById,
    invitedByChildId: ft[0].invitedByChildId,
    invitedByTeenId: ft[0].invitedByTeenId,
    isReturning: true,
  });

  res.json({ success: true, alreadyRegistered: false });
});

// ─── REPORTS ──────────────────────────────────────────────────────────────────

router.get("/reports/monthly", async (req, res) => {
  const { year, month } = req.query as any;
  if (!year || !month) return res.status(400).json({ error: "Year and month required" });
  const y = parseInt(year);
  const m = parseInt(month);
  const startDate = `${y}-${String(m).padStart(2, "0")}-01`;
  const endDate = `${y}-${String(m).padStart(2, "0")}-31`;

  const services = await db.select().from(servicesTable).where(and(gte(servicesTable.date, startDate), lte(servicesTable.date, endDate)));
  const pcfs = await db.select().from(pcfsTable).where(eq(pcfsTable.isArchived, false));
  const pcfReports: any[] = [];

  for (const pcf of pcfs) {
    const scs = await db.select().from(seniorCellsTable).where(and(eq(seniorCellsTable.pcfId, pcf.id), eq(seniorCellsTable.isArchived, false)));
    const rows: any[] = [];
    for (const sc of scs) {
      const cells = await db.select().from(cellsTable).where(and(eq(cellsTable.seniorCellId, sc.id), eq(cellsTable.isArchived, false)));
      for (const cell of cells) {
        const cellMembers = await db.select().from(membersTable).where(and(eq(membersTable.cellId, cell.id), eq(membersTable.isArchived, false)));
        for (const member of cellMembers) {
          const serviceCounts = await Promise.all(services.map(async (svc) => {
            const attended = await db.select().from(attendanceRecordsTable).where(and(eq(attendanceRecordsTable.serviceId, svc.id), eq(attendanceRecordsTable.memberId, member.id))).limit(1);
            return attended.length > 0;
          }));
          rows.push({ memberId: member.id, memberName: fmt(member), isLeader: member.id === cell.leaderId, serviceCounts, total: serviceCounts.filter(Boolean).length });
        }
      }
    }
    pcfReports.push({ pcfId: pcf.id, pcfName: pcf.name, rows, subtotal: rows.reduce((a, r) => a + r.total, 0) });
  }

  res.json({ year: y, month: m, services, pcfReports });
});

router.get("/reports/overall", async (req, res) => {
  const { startDate, endDate } = req.query as any;
  if (!startDate || !endDate) return res.status(400).json({ error: "Start and end dates required" });
  const services = await db.select().from(servicesTable).where(and(gte(servicesTable.date, startDate), lte(servicesTable.date, endDate)));
  const cells = await db.select().from(cellsTable).where(eq(cellsTable.isArchived, false));
  const fellowshipRows: any[] = [];

  for (const cell of cells) {
    const serviceCounts = await Promise.all(services.map(async (svc) => {
      const cellMembers = await db.select().from(membersTable).where(and(eq(membersTable.cellId, cell.id), eq(membersTable.isArchived, false)));
      const memberIds = cellMembers.map(m => m.id);
      if (!memberIds.length) return 0;
      const attended = await db.select({ count: sql<number>`count(*)` }).from(attendanceRecordsTable)
        .where(and(eq(attendanceRecordsTable.serviceId, svc.id), sql`member_id = ANY(${memberIds})`));
      return Number(attended[0].count);
    }));
    fellowshipRows.push({ id: cell.id, name: cell.name, type: "cell", serviceCounts, total: serviceCounts.reduce((a, b) => a + b, 0) });
  }

  res.json({ startDate, endDate, services, fellowshipRows });
});

// ─── MEMBER ATTENDANCE REPORT (P/A grid) ─────────────────────────────────────

router.get("/reports/members-attendance", async (req, res) => {
  const { month, serviceId, cellId, seniorCellId, pcfId, noFellowship, search, page = "1", limit = "20" } = req.query as any;
  const pageNum = parseInt(page);
  const limitNum = Math.min(parseInt(limit), 50);
  const offset = (pageNum - 1) * limitNum;

  let services: any[] = [];
  if (serviceId) {
    const svc = await db.select().from(servicesTable).where(eq(servicesTable.id, parseInt(serviceId))).limit(1);
    if (svc.length) services = svc;
  } else if (month) {
    const [y, m] = month.split("-");
    const startDate = `${y}-${m}-01`;
    const endDate = `${y}-${m}-31`;
    services = await db.select().from(servicesTable)
      .where(and(gte(servicesTable.date, startDate), lte(servicesTable.date, endDate)))
      .orderBy(servicesTable.date);
  } else {
    services = await db.select().from(servicesTable).orderBy(servicesTable.id).limit(4);
  }

  const memberConditions: any[] = [eq(membersTable.isArchived, false), eq(membersTable.memberType, "member")];
  if (noFellowship === "true") memberConditions.push(isNull(membersTable.cellId));
  if (cellId) memberConditions.push(eq(membersTable.cellId, parseInt(cellId)));
  if (seniorCellId) {
    const cellsInSC = await db.select({ id: cellsTable.id }).from(cellsTable)
      .where(and(eq(cellsTable.seniorCellId, parseInt(seniorCellId)), eq(cellsTable.isArchived, false)));
    const scCellIds = cellsInSC.map((c) => c.id);
    memberConditions.push(scCellIds.length > 0 ? inArray(membersTable.cellId, scCellIds) : sql`false`);
  }
  if (pcfId) {
    const scsInPCF = await db.select({ id: seniorCellsTable.id }).from(seniorCellsTable)
      .where(and(eq(seniorCellsTable.pcfId, parseInt(pcfId)), eq(seniorCellsTable.isArchived, false)));
    const pcfScIds = scsInPCF.map((sc) => sc.id);
    if (pcfScIds.length > 0) {
      const cellsInPCF = await db.select({ id: cellsTable.id }).from(cellsTable)
        .where(and(inArray(cellsTable.seniorCellId, pcfScIds), eq(cellsTable.isArchived, false)));
      const pcfCellIds = cellsInPCF.map((c) => c.id);
      memberConditions.push(pcfCellIds.length > 0 ? inArray(membersTable.cellId, pcfCellIds) : sql`false`);
    } else {
      memberConditions.push(sql`false`);
    }
  }
  if (search) {
    memberConditions.push(or(
      ilike(membersTable.firstName, `%${search}%`),
      ilike(membersTable.lastName, `%${search}%`),
    ));
  }

  const totalCount = await db.select({ count: sql<number>`count(*)` }).from(membersTable).where(and(...memberConditions));
  const members = await db.select().from(membersTable)
    .where(and(...memberConditions))
    .orderBy(membersTable.firstName)
    .limit(limitNum).offset(offset);

  // Enrich with cell/fellowship info and attendance
  const allCells = await db.select().from(cellsTable).where(eq(cellsTable.isArchived, false));
  const allSCs = await db.select().from(seniorCellsTable).where(eq(seniorCellsTable.isArchived, false));
  const allPCFs = await db.select().from(pcfsTable).where(eq(pcfsTable.isArchived, false));
  const cellMap = new Map(allCells.map(c => [c.id, c]));
  const scMap = new Map(allSCs.map(sc => [sc.id, sc]));
  const pcfMap = new Map(allPCFs.map(p => [p.id, p]));

  const memberRows = await Promise.all(members.map(async (m) => {
    const cell = m.cellId ? cellMap.get(m.cellId) : null;
    const sc = cell?.seniorCellId ? scMap.get(cell.seniorCellId) : null;
    const pcf = sc?.pcfId ? pcfMap.get(sc.pcfId) : null;

    const cellLabel = [pcf?.name, sc?.name, cell?.name].filter(Boolean).join(" › ");

    const attendance: Record<number, boolean> = {};
    for (const svc of services) {
      const rec = await db.select({ id: attendanceRecordsTable.id })
        .from(attendanceRecordsTable)
        .where(and(eq(attendanceRecordsTable.serviceId, svc.id), eq(attendanceRecordsTable.memberId, m.id)))
        .limit(1);
      attendance[svc.id] = rec.length > 0;
    }

    const attended = Object.values(attendance).filter(Boolean).length;
    return {
      id: m.id,
      firstName: m.firstName,
      lastName: m.lastName,
      cellLabel,
      attendance,
      attended,
      total: services.length,
    };
  }));

  res.json({
    services: services.map(s => ({ id: s.id, name: s.name, date: s.date })),
    members: memberRows,
    total: Number(totalCount[0].count),
    page: pageNum,
    limit: limitNum,
  });
});

// ─── FELLOWSHIP ATTENDANCE REPORT ────────────────────────────────────────────

router.get("/reports/fellowship-attendance", async (req, res) => {
  const { month } = req.query as any;
  if (!month) return res.status(400).json({ error: "Month required (YYYY-MM)" });

  const [y, m] = month.split("-");
  const startDate = `${y}-${m.padStart(2, "0")}-01`;
  const endDate = `${y}-${m.padStart(2, "0")}-31`;

  const services = await db.select().from(servicesTable)
    .where(and(gte(servicesTable.date, startDate), lte(servicesTable.date, endDate)))
    .orderBy(servicesTable.date);

  // ── Build inviter lookup maps (same logic as the live attendance page) ──
  const allMembersForFt = await db.select({ id: membersTable.id, cellId: membersTable.cellId })
    .from(membersTable).where(eq(membersTable.isArchived, false));
  const allCellsForFt = await db.select({ id: cellsTable.id, seniorCellId: cellsTable.seniorCellId })
    .from(cellsTable).where(eq(cellsTable.isArchived, false));
  const allSCsForFt = await db.select({ id: seniorCellsTable.id, pcfId: seniorCellsTable.pcfId })
    .from(seniorCellsTable).where(eq(seniorCellsTable.isArchived, false));

  const memberCellMap: Record<number, number | null> = {};
  for (const mm of allMembersForFt) memberCellMap[mm.id] = mm.cellId;
  const cellScMap: Record<number, number | null> = {};
  for (const c of allCellsForFt) cellScMap[c.id] = c.seniorCellId;
  const scPcfMap: Record<number, number | null> = {};
  for (const sc of allSCsForFt) scPcfMap[sc.id] = sc.pcfId;

  // ── Pre-compute FT attribution for all services (mirrors live attendance rules) ──
  // returningFtByCellId: returning first-timers count as members for inviter's cell
  // cellFtAtt: new FTs attributed to standalone cells (inviter's cell has no SC)
  const pcfFtAtt: Record<number, Record<number, number>> = {};
  const scFtAtt: Record<number, Record<number, number>> = {};
  const cellFtAtt: Record<number, Record<number, number>> = {};
  const returningFtByCellId: Record<number, Record<number, number>> = {};
  const ftNotInFellowshipCounts: Record<number, number> = {};
  const returningFtNoFellowshipCounts: Record<number, number> = {};
  const ftTotalCounts: Record<number, number> = {};
  const childrenFtCounts: Record<number, number> = {};
  const teensFtCounts: Record<number, number> = {};

  for (const svc of services) {
    const fts = await db.select({
      invitedById: firstTimersTable.invitedById,
      invitedByChildId: firstTimersTable.invitedByChildId,
      invitedByTeenId: firstTimersTable.invitedByTeenId,
      isReturning: firstTimersTable.isReturning,
    })
      .from(firstTimersTable)
      .where(and(eq(firstTimersTable.serviceId, svc.id), eq(firstTimersTable.isRegistrationError, false)));

    let newFtCount = 0;

    for (const ft of fts) {
      let pcfId: number | null = null;
      let scId: number | null = null;
      let inviterCellId: number | null = null;

      if (ft.invitedByChildId) {
        if (!ft.isReturning) childrenFtCounts[svc.id] = (childrenFtCounts[svc.id] || 0) + 1;
      } else if (ft.invitedByTeenId) {
        if (!ft.isReturning) teensFtCounts[svc.id] = (teensFtCounts[svc.id] || 0) + 1;
      } else if (ft.invitedById) {
        inviterCellId = memberCellMap[ft.invitedById] ?? null;
        if (inviterCellId) {
          scId = cellScMap[inviterCellId] ?? null;
          if (scId) pcfId = scPcfMap[scId] ?? null;
        }
      }

      if (ft.isReturning) {
        // Returning first-timers count as members for the inviter's cell (same rule as live attendance table)
        if (inviterCellId) {
          if (!returningFtByCellId[inviterCellId]) returningFtByCellId[inviterCellId] = {};
          returningFtByCellId[inviterCellId][svc.id] = (returningFtByCellId[inviterCellId][svc.id] || 0) + 1;
        } else if (!ft.invitedByChildId && !ft.invitedByTeenId) {
          // Returning FT with no fellowship attribution → counts as member under No Fellowship
          returningFtNoFellowshipCounts[svc.id] = (returningFtNoFellowshipCounts[svc.id] || 0) + 1;
        }
        continue;
      }

      // New first-timer attribution
      newFtCount++;

      if (pcfId) {
        if (!pcfFtAtt[pcfId]) pcfFtAtt[pcfId] = {};
        pcfFtAtt[pcfId][svc.id] = (pcfFtAtt[pcfId][svc.id] || 0) + 1;
      }
      if (scId) {
        if (!scFtAtt[scId]) scFtAtt[scId] = {};
        scFtAtt[scId][svc.id] = (scFtAtt[scId][svc.id] || 0) + 1;
      }
      // FT whose inviter is in a standalone cell (cell with no SC) — attribute to that cell
      if (!scId && inviterCellId) {
        if (!cellFtAtt[inviterCellId]) cellFtAtt[inviterCellId] = {};
        cellFtAtt[inviterCellId][svc.id] = (cellFtAtt[inviterCellId][svc.id] || 0) + 1;
      }
      // No attribution at any level and not from children/teens
      if (!pcfId && !scId && !inviterCellId && !ft.invitedByChildId && !ft.invitedByTeenId) {
        ftNotInFellowshipCounts[svc.id] = (ftNotInFellowshipCounts[svc.id] || 0) + 1;
      }
    }

    ftTotalCounts[svc.id] = newFtCount;
  }

  // ── Build PCF / SC / Cell nodes (members = checkedIn + returning FTs, same as live table) ──
  const pcfs = await db.select().from(pcfsTable).where(eq(pcfsTable.isArchived, false)).orderBy(pcfsTable.name);
  const result: any[] = [];

  for (const pcf of pcfs) {
    const scs = await db.select().from(seniorCellsTable)
      .where(and(eq(seniorCellsTable.pcfId, pcf.id), eq(seniorCellsTable.isArchived, false)))
      .orderBy(seniorCellsTable.name);

    const pcfAtt: Record<number, number> = {};
    const scNodes: any[] = [];

    for (const sc of scs) {
      const cells = await db.select().from(cellsTable)
        .where(and(eq(cellsTable.seniorCellId, sc.id), eq(cellsTable.isArchived, false)))
        .orderBy(cellsTable.name);

      const scAtt: Record<number, number> = {};
      const cellNodes: any[] = [];

      for (const cell of cells) {
        // Active member count (roster size — excludes archived/deleted members)
        const activeMemberCount = await db.select({ count: sql<number>`count(*)` })
          .from(membersTable)
          .where(and(eq(membersTable.cellId, cell.id), eq(membersTable.isArchived, false)));
        const memberCount = Number(activeMemberCount[0].count);

        const cellAtt: Record<number, number> = {};
        for (const svc of services) {
          // Count using cellId snapshot so deleted/transferred members are included
          const cnt = await db.select({ count: sql<number>`count(*)` })
            .from(attendanceRecordsTable)
            .where(and(eq(attendanceRecordsTable.serviceId, svc.id), eq(attendanceRecordsTable.cellId, cell.id)));
          let count = Number(cnt[0].count);
          // Add returning FTs as members (same rule as live attendance table)
          count += returningFtByCellId[cell.id]?.[svc.id] ?? 0;
          cellAtt[svc.id] = count;
          scAtt[svc.id] = (scAtt[svc.id] || 0) + count;
          pcfAtt[svc.id] = (pcfAtt[svc.id] || 0) + count;
        }
        cellNodes.push({ id: cell.id, name: cell.name, serviceAttendance: cellAtt, memberCount });
      }
      scNodes.push({ id: sc.id, name: sc.name, serviceAttendance: scAtt, cells: cellNodes });
    }
    result.push({ id: pcf.id, name: pcf.name, serviceAttendance: pcfAtt, seniorCells: scNodes });
  }

  const teensCounts: Record<number, number> = {};
  const childrenCounts: Record<number, number> = {};

  for (const svc of services) {
    const [teensCnt, childrenCnt] = await Promise.all([
      db.select({ count: sql<number>`count(*)` })
        .from(serviceTeensAttendanceTable)
        .where(eq(serviceTeensAttendanceTable.serviceId, svc.id)),
      db.select({ count: sql<number>`count(*)` })
        .from(serviceChildrenAttendanceTable)
        .where(eq(serviceChildrenAttendanceTable.serviceId, svc.id)),
    ]);
    teensCounts[svc.id] = Number(teensCnt[0].count);
    childrenCounts[svc.id] = Number(childrenCnt[0].count);
  }

  // Count visitors (members with memberType="visitor") who checked in for each service
  const visitorMemberIds = await db.select({ id: membersTable.id })
    .from(membersTable)
    .where(and(eq(membersTable.isArchived, false), eq(membersTable.memberType as any, "visitor")));
  const vIds = visitorMemberIds.map(m => m.id);
  const visitorCounts: Record<number, number> = {};
  for (const svc of services) {
    if (vIds.length) {
      const cnt = await db.select({ count: sql<number>`count(*)` })
        .from(attendanceRecordsTable)
        .where(and(eq(attendanceRecordsTable.serviceId, svc.id), inArray(attendanceRecordsTable.memberId, vIds)));
      visitorCounts[svc.id] = Number(cnt[0].count);
    } else {
      visitorCounts[svc.id] = 0;
    }
  }

  // Count regular members with no cell (memberType="member", cellId IS NULL) who checked in
  const noFellowshipMemberIds = await db.select({ id: membersTable.id })
    .from(membersTable)
    .where(and(eq(membersTable.isArchived, false), eq(membersTable.memberType, "member"), isNull(membersTable.cellId)));
  const nfIds = noFellowshipMemberIds.map(m => m.id);
  const noFellowshipMemberCounts: Record<number, number> = {};
  for (const svc of services) {
    if (nfIds.length) {
      const cnt = await db.select({ count: sql<number>`count(*)` })
        .from(attendanceRecordsTable)
        .where(and(eq(attendanceRecordsTable.serviceId, svc.id), inArray(attendanceRecordsTable.memberId, nfIds)));
      noFellowshipMemberCounts[svc.id] = Number(cnt[0].count);
    } else {
      noFellowshipMemberCounts[svc.id] = 0;
    }
  }

  // Attach ftServiceAttendance to each PCF/SC in result
  for (const pcf of result) {
    pcf.ftServiceAttendance = pcfFtAtt[pcf.id] ?? {};
    for (const sc of pcf.seniorCells ?? []) {
      sc.ftServiceAttendance = scFtAtt[sc.id] ?? {};
    }
  }

  // ── Standalone Senior Cells (no PCF) ──
  const standaloneSCsRaw = await db.select().from(seniorCellsTable)
    .where(and(isNull(seniorCellsTable.pcfId), eq(seniorCellsTable.isArchived, false)))
    .orderBy(seniorCellsTable.name);
  const standaloneSCNodes: any[] = [];
  for (const sc of standaloneSCsRaw) {
    const scCells = await db.select().from(cellsTable)
      .where(and(eq(cellsTable.seniorCellId, sc.id), eq(cellsTable.isArchived, false)))
      .orderBy(cellsTable.name);
    const scAtt: Record<number, number> = {};
    const scCellNodes: any[] = [];
    for (const cell of scCells) {
      const activeMems = await db.select({ count: sql<number>`count(*)` }).from(membersTable)
        .where(and(eq(membersTable.cellId, cell.id), eq(membersTable.isArchived, false)));
      const memberCount = Number(activeMems[0].count);
      const cAtt: Record<number, number> = {};
      for (const svc of services) {
        const r = await db.select({ count: sql<number>`count(*)` }).from(attendanceRecordsTable)
          .where(and(eq(attendanceRecordsTable.serviceId, svc.id), eq(attendanceRecordsTable.cellId, cell.id)));
        let cnt = Number(r[0].count);
        cnt += returningFtByCellId[cell.id]?.[svc.id] ?? 0;
        cAtt[svc.id] = cnt;
        scAtt[svc.id] = (scAtt[svc.id] || 0) + cnt;
      }
      scCellNodes.push({ id: cell.id, name: cell.name, serviceAttendance: cAtt, memberCount });
    }
    standaloneSCNodes.push({ id: sc.id, name: sc.name, serviceAttendance: scAtt, ftServiceAttendance: scFtAtt[sc.id] ?? {}, cells: scCellNodes });
  }

  // ── Standalone Cells (no SC) ──
  const standaloneCellsRaw = await db.select().from(cellsTable)
    .where(and(isNull(cellsTable.seniorCellId), eq(cellsTable.isArchived, false)))
    .orderBy(cellsTable.name);
  const standaloneCellNodes: any[] = [];
  for (const cell of standaloneCellsRaw) {
    const activeMems = await db.select({ count: sql<number>`count(*)` }).from(membersTable)
      .where(and(eq(membersTable.cellId, cell.id), eq(membersTable.isArchived, false)));
    const memberCount = Number(activeMems[0].count);
    const cAtt: Record<number, number> = {};
    for (const svc of services) {
      const r = await db.select({ count: sql<number>`count(*)` }).from(attendanceRecordsTable)
        .where(and(eq(attendanceRecordsTable.serviceId, svc.id), eq(attendanceRecordsTable.cellId, cell.id)));
      let cnt = Number(r[0].count);
      cnt += returningFtByCellId[cell.id]?.[svc.id] ?? 0;
      cAtt[svc.id] = cnt;
    }
    // Standalone cells can also have FT attribution (inviter in this cell, no SC above it)
    standaloneCellNodes.push({ id: cell.id, name: cell.name, serviceAttendance: cAtt, ftServiceAttendance: cellFtAtt[cell.id] ?? {}, memberCount });
  }

  res.json({
    month,
    services: services.map(s => ({
      id: s.id,
      name: s.name,
      date: s.date,
      firstTimerCount: ftTotalCounts[s.id] || 0,
      ftNotInFellowshipCount: ftNotInFellowshipCounts[s.id] || 0,
      returningFtNoFellowshipCount: returningFtNoFellowshipCounts[s.id] || 0,
      noFellowshipMemberCount: noFellowshipMemberCounts[s.id] || 0,
      teensCount: teensCounts[s.id] || 0,
      childrenCount: childrenCounts[s.id] || 0,
      childrenFtCount: childrenFtCounts[s.id] || 0,
      teensFtCount: teensFtCounts[s.id] || 0,
      visitorCount: visitorCounts[s.id] || 0,
    })),
    pcfs: result,
    standaloneSeniorCells: standaloneSCNodes,
    standaloneCells: standaloneCellNodes,
  });
});

// ─── FIRST-TIMERS STATUS REPORT ────────────────────────────────────────────────

router.get("/reports/first-timers-status", async (req, res) => {
  const { search, page = "1", limit = "20", startDate, endDate } = req.query as any;
  const pageNum = parseInt(page);
  const limitNum = Math.min(parseInt(limit), 50);
  const offset = (pageNum - 1) * limitNum;

  // Exclude returning visits, registration errors, and archived records deleted as wrong entries
  const notWrongEntryArchive = or(
    eq(firstTimersTable.isArchived, false),
    isNull(firstTimersTable.archiveReason),
    sql`lower(trim(${firstTimersTable.archiveReason})) !~ 'wrong\\s+entr(y|ies)'`,
  );
  const conditions: any[] = [
    eq(firstTimersTable.isReturning, false),
    eq(firstTimersTable.isRegistrationError, false),
    notWrongEntryArchive,
  ];
  const searchText = typeof search === "string" ? search.trim().replace(/\s+/g, " ") : "";
  if (searchText) {
    conditions.push(firstTimerNameMatches(searchText));
  }

  // If date range provided, filter by service date
  if (startDate || endDate) {
    const serviceConditions: any[] = [];
    if (startDate) serviceConditions.push(gte(servicesTable.date, startDate));
    if (endDate) serviceConditions.push(lte(servicesTable.date, endDate));
    const servicesInRange = await db.select({ id: servicesTable.id })
      .from(servicesTable)
      .where(and(...serviceConditions));
    const serviceIds = servicesInRange.map(s => s.id);
    if (serviceIds.length === 0) {
      return res.json({ data: [], total: 0, page: pageNum, limit: limitNum });
    }
    conditions.push(inArray(firstTimersTable.serviceId, serviceIds));
  }

  const totalRows = await db.select({ count: sql<number>`count(*)` }).from(firstTimersTable).where(and(...conditions));
  const fts = await db.select().from(firstTimersTable).where(and(...conditions))
    .orderBy(firstTimersTable.createdAt)
    .limit(limitNum).offset(offset);

  // Pre-load members (including archived so we can check converted ones)
  const allMembers = await db.select({
    id: membersTable.id, phone1: membersTable.phone1,
    firstName: membersTable.firstName, lastName: membersTable.lastName,
    cellId: membersTable.cellId,
    memberType: membersTable.memberType,
    isArchived: membersTable.isArchived,
    firstTimerId: membersTable.firstTimerId,
  }).from(membersTable);
  const allTeens = await db.select({ id: teensTable.id, phone1: teensTable.phone1, firstName: teensTable.firstName, lastName: teensTable.lastName }).from(teensTable).where(eq(teensTable.isArchived, false));
  const allCells = await db.select({ id: cellsTable.id, name: cellsTable.name }).from(cellsTable);
  const cellMap = new Map(allCells.map(c => [c.id, c.name]));

  // Pre-load all services for visit date lookup
  const allServicesForStatus = await db.select({ id: servicesTable.id, name: servicesTable.name, date: servicesTable.date }).from(servicesTable);
  const svcMapForStatus = new Map(allServicesForStatus.map(s => [s.id, s]));

  // Pre-load returning visits once so both table rows and summary stats share exact visit counts
  const allReturningVisits = await db.select({
    id: firstTimersTable.id,
    serviceId: firstTimersTable.serviceId,
    contact: firstTimersTable.contact,
    firstName: firstTimersTable.firstName,
    lastName: firstTimersTable.lastName,
  })
    .from(firstTimersTable)
    .where(and(
      eq(firstTimersTable.isReturning, true),
      eq(firstTimersTable.isRegistrationError, false),
    ))
    .orderBy(firstTimersTable.createdAt);

  const returningByContact = new Map<string, typeof allReturningVisits>();
  const returningByName = new Map<string, typeof allReturningVisits>();
  for (const rv of allReturningVisits) {
    if (rv.contact) {
      const list = returningByContact.get(rv.contact) ?? [];
      list.push(rv);
      returningByContact.set(rv.contact, list);
    }
    const nameKey = `${rv.firstName.toLowerCase()}::${rv.lastName.toLowerCase()}`;
    const nameList = returningByName.get(nameKey) ?? [];
    nameList.push(rv);
    returningByName.set(nameKey, nameList);
  }

  const getReturningVisits = (ft: { contact?: string | null; firstName: string; lastName: string }) => {
    if (ft.contact) return returningByContact.get(ft.contact) ?? [];
    return returningByName.get(`${ft.firstName.toLowerCase()}::${ft.lastName.toLowerCase()}`) ?? [];
  };

  const findMemberForFirstTimer = (ft: any) => {
    const linked = allMembers.find(mm => mm.firstTimerId === ft.id);
    if (linked) return linked;

    // Legacy visitor conversions happened before first_timer_id existed.
    // Use phone when available, otherwise fall back to the full name.
    const contact = ft.contact?.trim();
    if (contact && contact !== "N/A") {
      const byPhone = allMembers.find(mm => mm.phone1 === contact);
      if (byPhone) return byPhone;
    }
    const sameName = allMembers.filter(mm =>
      mm.firstName.toLowerCase() === ft.firstName.toLowerCase() &&
      mm.lastName.toLowerCase() === ft.lastName.toLowerCase()
    );
    return sameName.length === 1 ? sameName[0] : null;
  };

  const enriched = await Promise.all(fts.map(async (ft) => {
    // Count all visits (original + returning) — include serviceId for timeline
    const returningVisits = getReturningVisits(ft);
    const visitCount = 1 + returningVisits.length;

    // Determine status
    let status = "Active First-Timer";
    let convertedTo: string | null = null;
    let movedToDetail: string | null = null;

    // Check archive reason (most reliable)
    const archivedVersion = ft.isArchived ? ft : await db.select({ id: firstTimersTable.id, archiveReason: firstTimersTable.archiveReason })
      .from(firstTimersTable)
      .where(and(
        eq(firstTimersTable.isArchived, true),
        ft.contact
          ? eq(firstTimersTable.contact, ft.contact)
          : and(ilike(firstTimersTable.firstName, ft.firstName), ilike(firstTimersTable.lastName, ft.lastName)),
      )).limit(1).then(r => r[0] ?? null);

    const archiveReason = (archivedVersion as any)?.archiveReason ?? "";

    if (archiveReason) {
      if (archiveReason.toLowerCase().includes("member")) {
        status = "Added as Member";
        convertedTo = "member";
        // Find the member record to get cell name
        const matchingMember = ft.contact
          ? allMembers.find(mm => mm.phone1 === ft.contact)
          : allMembers.find(mm => mm.firstName.toLowerCase() === ft.firstName.toLowerCase() && mm.lastName.toLowerCase() === ft.lastName.toLowerCase());
        if (matchingMember?.cellId) {
          const cellName = cellMap.get(matchingMember.cellId);
          movedToDetail = cellName ? `Member → ${cellName}` : "Member";
        } else {
          movedToDetail = "Member";
        }
      } else if (archiveReason.toLowerCase().includes("teen")) {
        status = "Added to Teens Church";
        convertedTo = "teen";
        movedToDetail = "Teens Church";
      } else if (archiveReason.toLowerCase().includes("children")) {
        status = "Added to Children's Church";
        convertedTo = "child";
        movedToDetail = "Children's Church";
      } else if (archiveReason.toLowerCase().includes("visitor")) {
        const visitorRecord = findMemberForFirstTimer(ft);
        if (visitorRecord?.memberType === "member") {
          status = "Added as Member";
          convertedTo = "member";
          const cellName = visitorRecord.cellId ? cellMap.get(visitorRecord.cellId) : null;
          movedToDetail = cellName ? `Member → ${cellName}` : "Member";
        } else {
          // A visitor is still part of the first-timer follow-up pipeline.
          // Keep the original record visible until they become established.
          status = "Active First-Timer";
          movedToDetail = visitCount > 1 ? "Visitor · Still Coming" : "Visitor";
        }
      } else {
        status = "Removed";
        movedToDetail = null;
      }
    } else if (!ft.isArchived && ft.contact) {
      // Fallback: match by phone
      const matchingMember = allMembers.find(mm => mm.phone1 === ft.contact && !mm.isArchived);
      if (matchingMember) {
        if (matchingMember.memberType === "member") {
          status = "Added as Member";
          convertedTo = "member";
          const cellName = matchingMember.cellId ? cellMap.get(matchingMember.cellId) : null;
          movedToDetail = cellName ? `Member → ${cellName}` : "Member";
        } else {
          status = "Active First-Timer";
          movedToDetail = visitCount > 1 ? "Visitor · Still Coming" : "Visitor";
        }
      } else {
        const matchingTeen = allTeens.find(t => t.phone1 === ft.contact);
        if (matchingTeen) { status = "Added to Teens Church"; convertedTo = "teen"; movedToDetail = "Teens Church"; }
      }
    }

    const firstSvc = svcMapForStatus.get(ft.serviceId);

    // Build visit timeline using pre-loaded services map
    const visitDates = [
      { visit: 1, isReturning: false, date: firstSvc?.date ?? null, serviceName: firstSvc?.name ?? null },
      ...returningVisits.map((rv, i) => {
        const rvSvc = svcMapForStatus.get(rv.serviceId);
        return { visit: i + 2, isReturning: true, date: rvSvc?.date ?? null, serviceName: rvSvc?.name ?? null };
      }),
    ];

    return {
      id: ft.id,
      firstName: ft.firstName,
      lastName: ft.lastName,
      gender: ft.gender,
      contact: ft.contact,
      visitCount,
      status,
      convertedTo,
      movedToDetail,
      archiveReason: status === "Removed" ? archiveReason : null,
      visitDates,
      firstVisitDate: firstSvc?.date ?? null,
      firstVisitService: firstSvc?.name ?? null,
      createdAt: ft.createdAt,
    };
  }));

  // Compute summary stats from the same live relationships used by each row.
  const statsConditions = [
    eq(firstTimersTable.isReturning, false),
    eq(firstTimersTable.isRegistrationError, false),
    notWrongEntryArchive,
  ];
  if (startDate || endDate) {
    const serviceConditions2: any[] = [];
    if (startDate) serviceConditions2.push(gte(servicesTable.date, startDate));
    if (endDate) serviceConditions2.push(lte(servicesTable.date, endDate));
    const svcIds = await db.select({ id: servicesTable.id }).from(servicesTable).where(and(...serviceConditions2));
    if (svcIds.length) statsConditions.push(inArray(firstTimersTable.serviceId, svcIds.map(s => s.id)));
  }
  if (searchText) {
    statsConditions.push(firstTimerNameMatches(searchText));
  }

  const allFtsForStats = await db.select().from(firstTimersTable).where(and(...statsConditions));
  let mc = 0;
  let tc = 0;
  let cc = 0;
  let vc = 0;
  let sc = 0;
  let removedCount = 0;

  for (const ft of allFtsForStats) {
    const reason = (ft.archiveReason ?? "").toLowerCase();
    const linkedMember = findMemberForFirstTimer(ft);
    const visitCount = 1 + getReturningVisits(ft).length;
    const isEstablishedMember =
      reason.includes("member") ||
      (reason.includes("visitor") && linkedMember?.memberType === "member") ||
      (!ft.isArchived && linkedMember?.memberType === "member");

    if (isEstablishedMember) {
      mc++;
    } else if (reason.includes("teen")) {
      tc++;
    } else if (reason.includes("children")) {
      cc++;
    } else if (reason.includes("visitor")) {
      vc++;
      if (visitCount > 1) sc++;
    } else if (!ft.isArchived) {
      if (visitCount > 1) sc++;
    } else {
      removedCount++;
    }
  }

  const establishedCount = mc + tc + cc;
  const grandTotal = Number(totalRows[0].count);

  res.json({
    data: enriched,
    total: grandTotal,
    established: establishedCount,
    asMember: mc,
    asTeens: tc,
    asChildren: cc,
    asVisitor: vc,
    removed: removedCount,
    stillActive: sc,
    page: pageNum,
    limit: limitNum,
  });
});

// ─── ATTENDANCE TREND (graph data) ───────────────────────────────────────────

router.get("/reports/attendance-trend", async (req, res) => {
  const { view = "month", month, year, pcfId, seniorCellId, cellId, group } = req.query as any;

  // Special group: teens or children (matches report table TOTAL = attendance + group FTs)
  if (group === "teens" || group === "children") {
    const tbl = group === "teens" ? serviceTeensAttendanceTable : serviceChildrenAttendanceTable;

    async function countGroupTotal(serviceIds: number[]): Promise<number> {
      if (!serviceIds.length) return 0;
      const [attCnt, ftCnt] = await Promise.all([
        db.select({ count: sql<number>`count(*)` }).from(tbl)
          .where(inArray((tbl as any).serviceId, serviceIds)),
        db.select({ count: sql<number>`count(*)` }).from(firstTimersTable)
          .where(and(
            inArray(firstTimersTable.serviceId, serviceIds),
            eq(firstTimersTable.isReturning, false),
            eq(firstTimersTable.isRegistrationError, false),
            group === "children"
              ? sql`${firstTimersTable.invitedByChildId} IS NOT NULL`
              : and(isNull(firstTimersTable.invitedByChildId), sql`${firstTimersTable.invitedByTeenId} IS NOT NULL`)
          )),
      ]);
      return Number(attCnt[0].count) + Number(ftCnt[0].count);
    }

    if (view === "month") {
      const m = month || new Date().toISOString().slice(0, 7);
      const [y, mo] = m.split("-");
      const startDate = `${y}-${mo.padStart(2, "0")}-01`;
      const endDate = `${y}-${mo.padStart(2, "0")}-31`;
      const services = await db.select().from(servicesTable)
        .where(and(gte(servicesTable.date, startDate), lte(servicesTable.date, endDate)))
        .orderBy(servicesTable.date);
      const dataPoints = await Promise.all(services.map(async (svc) => ({
        label: svc.date ? new Date(svc.date + "T00:00:00").toLocaleDateString("en-GH", { weekday: "short", day: "numeric", month: "short" }) : svc.name,
        serviceName: svc.name, date: svc.date, total: await countGroupTotal([svc.id]),
      })));
      return res.json({ view: "month", month: m, dataPoints });
    }
    const y = year || String(new Date().getFullYear());
    const maxMonth = parseInt(y) === new Date().getFullYear() ? new Date().getMonth() + 1 : 12;
    const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    const dataPoints = await Promise.all(Array.from({ length: maxMonth }, (_, i) => i + 1).map(async (mo) => {
      const startDate = `${y}-${String(mo).padStart(2, "0")}-01`;
      const endDate = `${y}-${String(mo).padStart(2, "0")}-31`;
      const svcs = await db.select({ id: servicesTable.id }).from(servicesTable)
        .where(and(gte(servicesTable.date, startDate), lte(servicesTable.date, endDate)));
      const count = await countGroupTotal(svcs.map(s => s.id));
      const avg = svcs.length > 0 ? Math.round(count / svcs.length) : 0;
      return { label: MONTHS[mo - 1], month: `${y}-${String(mo).padStart(2, "0")}`, total: avg };
    }));
    return res.json({ view: "year", year: y, dataPoints });
  }

  // Build hierarchy lookup maps matching /reports/fellowship-attendance exactly
  const [allMembersForFt, allCellsForFt, allSCsForFt, allPcfsForFt] = await Promise.all([
    db.select({ id: membersTable.id, cellId: membersTable.cellId, memberType: membersTable.memberType })
      .from(membersTable).where(eq(membersTable.isArchived, false)),
    db.select({ id: cellsTable.id, seniorCellId: cellsTable.seniorCellId })
      .from(cellsTable).where(eq(cellsTable.isArchived, false)),
    db.select({ id: seniorCellsTable.id, pcfId: seniorCellsTable.pcfId })
      .from(seniorCellsTable).where(eq(seniorCellsTable.isArchived, false)),
    db.select({ id: pcfsTable.id })
      .from(pcfsTable).where(eq(pcfsTable.isArchived, false)),
  ]);

  const memberCellMap: Record<number, number | null> = {};
  const noFellowshipMemberIds: number[] = [];
  const visitorMemberIds: number[] = [];
  for (const mm of allMembersForFt) {
    memberCellMap[mm.id] = mm.cellId;
    if ((mm.memberType as any) === "visitor") visitorMemberIds.push(mm.id);
    else if (mm.memberType === "member" && mm.cellId === null) noFellowshipMemberIds.push(mm.id);
  }
  const activePcfIds = new Set(allPcfsForFt.map(p => p.id));
  const scPcfMap: Record<number, number | null> = {};
  const activeStandaloneScIds = new Set<number>();
  const activeScIds = new Set<number>();
  for (const sc of allSCsForFt) {
    scPcfMap[sc.id] = sc.pcfId;
    if (sc.pcfId === null) {
      activeStandaloneScIds.add(sc.id);
      activeScIds.add(sc.id);
    } else if (activePcfIds.has(sc.pcfId)) {
      activeScIds.add(sc.id);
    }
  }
  const cellScMap: Record<number, number | null> = {};
  const activeStandaloneCellIds = new Set<number>();
  const activeHierarchyCellIds = new Set<number>();
  for (const c of allCellsForFt) {
    cellScMap[c.id] = c.seniorCellId;
    if (c.seniorCellId === null) {
      activeStandaloneCellIds.add(c.id);
      activeHierarchyCellIds.add(c.id);
    } else if (activeScIds.has(c.seniorCellId)) {
      activeHierarchyCellIds.add(c.id);
    }
  }

  // Resolve target fellowship filter (using cellId snapshot + FT attribution, same as report table)
  const parsedCellId = cellId ? parseInt(cellId) : null;
  const parsedScId = !parsedCellId && seniorCellId ? parseInt(seniorCellId) : null;
  const parsedPcfId = !parsedCellId && !parsedScId && pcfId ? parseInt(pcfId) : null;

  let targetCellIds: number[] | null = null;
  if (parsedCellId !== null) {
    targetCellIds = [parsedCellId];
  } else if (parsedScId !== null) {
    targetCellIds = allCellsForFt.filter(c => c.seniorCellId === parsedScId).map(c => c.id);
  } else if (parsedPcfId !== null) {
    const scIds = new Set(allSCsForFt.filter(sc => sc.pcfId === parsedPcfId).map(sc => sc.id));
    targetCellIds = allCellsForFt.filter(c => c.seniorCellId !== null && scIds.has(c.seniorCellId)).map(c => c.id);
  }
  const targetCellIdSet = targetCellIds ? new Set(targetCellIds) : null;

  async function countFullAttendance(serviceIds: number[]): Promise<number> {
    if (!serviceIds.length) return 0;

    const fts = await db.select({
      invitedById: firstTimersTable.invitedById,
      invitedByChildId: firstTimersTable.invitedByChildId,
      invitedByTeenId: firstTimersTable.invitedByTeenId,
      isReturning: firstTimersTable.isReturning,
    })
      .from(firstTimersTable)
      .where(and(
        inArray(firstTimersTable.serviceId, serviceIds),
        eq(firstTimersTable.isRegistrationError, false)
      ));

    if (targetCellIds !== null && targetCellIdSet !== null) {
      let memberTotal = 0;
      if (targetCellIds.length) {
        const cnt = await db.select({ count: sql<number>`count(*)` })
          .from(attendanceRecordsTable)
          .where(and(
            inArray(attendanceRecordsTable.serviceId, serviceIds),
            inArray(attendanceRecordsTable.cellId, targetCellIds)
          ));
        memberTotal = Number(cnt[0].count);
      }

      let ftAndReturningTotal = 0;
      for (const ft of fts) {
        if (ft.invitedByChildId || ft.invitedByTeenId || !ft.invitedById) continue;
        const inviterCellId = memberCellMap[ft.invitedById] ?? null;
        if (!inviterCellId) continue;
        const scId = cellScMap[inviterCellId] ?? null;
        const pId = scId ? (scPcfMap[scId] ?? null) : null;

        if (ft.isReturning) {
          if (targetCellIdSet.has(inviterCellId)) ftAndReturningTotal++;
        } else {
          if (parsedPcfId !== null && pId === parsedPcfId) ftAndReturningTotal++;
          else if (parsedScId !== null && scId === parsedScId) ftAndReturningTotal++;
          else if (parsedCellId !== null && inviterCellId === parsedCellId && !scId) ftAndReturningTotal++;
        }
      }
      return memberTotal + ftAndReturningTotal;
    }

    // All Fellowships: mirror Grand Total (grandMbrs + grandFt) from /reports/fellowship-attendance
    const hierarchyIds = Array.from(activeHierarchyCellIds);
    const [hierarchyCnt, noFelCnt, visitorCnt, teensCnt, childrenCnt] = await Promise.all([
      hierarchyIds.length
        ? db.select({ count: sql<number>`count(*)` }).from(attendanceRecordsTable)
            .where(and(inArray(attendanceRecordsTable.serviceId, serviceIds), inArray(attendanceRecordsTable.cellId, hierarchyIds)))
        : Promise.resolve([{ count: 0 }]),
      noFellowshipMemberIds.length
        ? db.select({ count: sql<number>`count(*)` }).from(attendanceRecordsTable)
            .where(and(inArray(attendanceRecordsTable.serviceId, serviceIds), inArray(attendanceRecordsTable.memberId, noFellowshipMemberIds)))
        : Promise.resolve([{ count: 0 }]),
      visitorMemberIds.length
        ? db.select({ count: sql<number>`count(*)` }).from(attendanceRecordsTable)
            .where(and(inArray(attendanceRecordsTable.serviceId, serviceIds), inArray(attendanceRecordsTable.memberId, visitorMemberIds)))
        : Promise.resolve([{ count: 0 }]),
      db.select({ count: sql<number>`count(*)` }).from(serviceTeensAttendanceTable)
        .where(inArray(serviceTeensAttendanceTable.serviceId, serviceIds)),
      db.select({ count: sql<number>`count(*)` }).from(serviceChildrenAttendanceTable)
        .where(inArray(serviceChildrenAttendanceTable.serviceId, serviceIds)),
    ]);

    let ftAndReturningTotal = 0;
    for (const ft of fts) {
      let pId: number | null = null;
      let scId: number | null = null;
      let inviterCellId: number | null = null;
      if (!ft.invitedByChildId && !ft.invitedByTeenId && ft.invitedById) {
        inviterCellId = memberCellMap[ft.invitedById] ?? null;
        if (inviterCellId) {
          scId = cellScMap[inviterCellId] ?? null;
          if (scId) pId = scPcfMap[scId] ?? null;
        }
      }

      if (ft.isReturning) {
        if (inviterCellId && activeHierarchyCellIds.has(inviterCellId)) ftAndReturningTotal++;
        else if (!inviterCellId && !ft.invitedByChildId && !ft.invitedByTeenId) ftAndReturningTotal++;
      } else {
        if (ft.invitedByChildId || ft.invitedByTeenId) ftAndReturningTotal++;
        else if (pId && activePcfIds.has(pId)) ftAndReturningTotal++;
        else if (scId && activeStandaloneScIds.has(scId)) ftAndReturningTotal++;
        else if (!scId && inviterCellId && activeStandaloneCellIds.has(inviterCellId)) ftAndReturningTotal++;
        else if (!pId && !scId && !inviterCellId) ftAndReturningTotal++;
      }
    }

    return Number(hierarchyCnt[0].count)
      + Number(noFelCnt[0].count)
      + Number(visitorCnt[0].count)
      + Number(teensCnt[0].count)
      + Number(childrenCnt[0].count)
      + ftAndReturningTotal;
  }

  if (view === "month") {
    const m = month || new Date().toISOString().slice(0, 7);
    const [y, mo] = m.split("-");
    const startDate = `${y}-${mo.padStart(2, "0")}-01`;
    const endDate = `${y}-${mo.padStart(2, "0")}-31`;

    const services = await db.select().from(servicesTable)
      .where(and(gte(servicesTable.date, startDate), lte(servicesTable.date, endDate)))
      .orderBy(servicesTable.date);

    const dataPoints = await Promise.all(services.map(async (svc) => {
      const total = await countFullAttendance([svc.id]);
      return {
        label: svc.date
          ? new Date(svc.date + "T00:00:00").toLocaleDateString("en-GH", { weekday: "short", day: "numeric", month: "short" })
          : svc.name,
        serviceName: svc.name,
        date: svc.date,
        total,
      };
    }));

    return res.json({ view: "month", month: m, dataPoints });
  }

  // Year view — one point per month up to current
  const y = year || String(new Date().getFullYear());
  const currentYear = new Date().getFullYear();
  const maxMonth = parseInt(y) === currentYear ? new Date().getMonth() + 1 : 12;
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const dataPoints = await Promise.all(
    Array.from({ length: maxMonth }, (_, i) => i + 1).map(async (mo) => {
      const startDate = `${y}-${String(mo).padStart(2, "0")}-01`;
      const endDate = `${y}-${String(mo).padStart(2, "0")}-31`;
      const svcs = await db.select({ id: servicesTable.id }).from(servicesTable)
        .where(and(gte(servicesTable.date, startDate), lte(servicesTable.date, endDate)));
      const total = await countFullAttendance(svcs.map(s => s.id));
      const avg = svcs.length > 0 ? Math.round(total / svcs.length) : 0;
      return { label: MONTHS[mo - 1], month: `${y}-${String(mo).padStart(2, "0")}`, total: avg };
    })
  );

  res.json({ view: "year", year: y, dataPoints });
});

// ─── CHILDREN / TEENS MONTHLY ATTENDANCE REPORT ──────────────────────────────

router.get("/reports/ct-attendance", async (req, res) => {
  const { month, group } = req.query as { month?: string; group?: string };
  if (!month || !group || (group !== "children" && group !== "teens")) {
    return res.status(400).json({ error: "month and group (children|teens) required" });
  }
  const [y, m] = month.split("-").map(Number);
  if (!y || !m) return res.status(400).json({ error: "Invalid month format (YYYY-MM)" });

  // Build date range for the month (text comparison works because dates are YYYY-MM-DD)
  const startDate = `${y}-${String(m).padStart(2, "0")}-01`;
  const endDate = `${y}-${String(m).padStart(2, "0")}-31`;

  // Get all services in this month in chronological order
  const services = await db
    .select({ id: servicesTable.id, name: servicesTable.name, date: servicesTable.date })
    .from(servicesTable)
    .where(and(gte(servicesTable.date, startDate), lte(servicesTable.date, endDate)))
    .orderBy(servicesTable.date);

  if (services.length === 0) return res.json({ services: [], members: [] });

  const serviceIds = services.map(s => s.id);

  // Use Drizzle ORM joins (postgres-js driver returns rows directly, not result.rows)
  type AttendRow = { serviceId: number; entityId: number; name: string; gender: string | null };

  // Seed entityMap with all active children/teens so absent members still appear in the grid
  const entityMap = new Map<number, { name: string; gender: string | null; attendance: Record<number, boolean>; attended: number; total: number }>();

  let attendRows: AttendRow[] = [];
  if (group === "children") {
    const [allChildren, rows] = await Promise.all([
      db.select({
        id: childrenTable.id,
        firstName: childrenTable.firstName,
        lastName: childrenTable.lastName,
        gender: childrenTable.gender,
      })
        .from(childrenTable)
        .where(eq(childrenTable.isArchived, false)),
      db.select({
        serviceId: serviceChildrenAttendanceTable.serviceId,
        entityId: serviceChildrenAttendanceTable.childId,
        firstName: childrenTable.firstName,
        lastName: childrenTable.lastName,
        gender: childrenTable.gender,
      })
        .from(serviceChildrenAttendanceTable)
        .innerJoin(childrenTable, eq(serviceChildrenAttendanceTable.childId, childrenTable.id))
        .where(inArray(serviceChildrenAttendanceTable.serviceId, serviceIds)),
    ]);
    for (const c of allChildren) {
      entityMap.set(c.id, {
        name: `${c.firstName} ${c.lastName}`,
        gender: c.gender ?? null,
        attendance: {},
        attended: 0,
        total: services.length,
      });
    }
    attendRows = rows.map(r => ({
      serviceId: r.serviceId,
      entityId: r.entityId,
      name: `${r.firstName} ${r.lastName}`,
      gender: r.gender ?? null,
    }));
  } else {
    const [allTeens, rows] = await Promise.all([
      db.select({
        id: teensTable.id,
        firstName: teensTable.firstName,
        lastName: teensTable.lastName,
        gender: teensTable.gender,
      })
        .from(teensTable)
        .where(eq(teensTable.isArchived, false)),
      db.select({
        serviceId: serviceTeensAttendanceTable.serviceId,
        entityId: serviceTeensAttendanceTable.teenId,
        firstName: teensTable.firstName,
        lastName: teensTable.lastName,
        gender: teensTable.gender,
      })
        .from(serviceTeensAttendanceTable)
        .innerJoin(teensTable, eq(serviceTeensAttendanceTable.teenId, teensTable.id))
        .where(inArray(serviceTeensAttendanceTable.serviceId, serviceIds)),
    ]);
    for (const t of allTeens) {
      entityMap.set(t.id, {
        name: `${t.firstName} ${t.lastName}`,
        gender: t.gender ?? null,
        attendance: {},
        attended: 0,
        total: services.length,
      });
    }
    attendRows = rows.map(r => ({
      serviceId: r.serviceId,
      entityId: r.entityId,
      name: `${r.firstName} ${r.lastName}`,
      gender: r.gender ?? null,
    }));
  }

  for (const row of attendRows) {
    if (!entityMap.has(row.entityId)) {
      entityMap.set(row.entityId, { name: row.name, gender: row.gender, attendance: {}, attended: 0, total: services.length });
    }
    const entry = entityMap.get(row.entityId)!;
    if (!entry.attendance[row.serviceId]) {
      entry.attendance[row.serviceId] = true;
      entry.attended++;
    }
  }

  const members = Array.from(entityMap.values()).sort((a, b) => a.name.localeCompare(b.name));
  return res.json({ services, members });
});

// ─── MEMBER / TEEN SELF CHECK-IN VIA QR ──────────────────────────────────────
// Members and teens scan the service QR and hit this endpoint to register themselves.
// The QR value format is: CEKSI-SVC-{serviceId}
router.post("/services/self-checkin", async (req, res) => {
  const user = (req as any).user;
  const memberId: number | undefined = user?.memberId;
  const teenId: number | undefined = user?.teenId;

  if (!memberId && !teenId) return res.status(403).json({ error: "Member or teen account required to self check-in" });

  // Accept: { serviceId: number } OR { qrData: "CEKSI-SVC-{id}" } OR { qrData: "https://…/checkin?svc={id}" }
  const { qrData, serviceId: directId } = req.body;

  let serviceId: number | null = null;

  if (directId !== undefined && directId !== null) {
    serviceId = parseInt(String(directId));
  } else if (qrData && typeof qrData === "string") {
    // Legacy format: CEKSI-SVC-123
    const legacyMatch = qrData.trim().match(/^CEKSI-SVC-(\d+)$/);
    if (legacyMatch) {
      serviceId = parseInt(legacyMatch[1]);
    } else {
      // URL format: …/checkin?svc=123
      const urlMatch = qrData.match(/[?&]svc=(\d+)/);
      if (urlMatch) serviceId = parseInt(urlMatch[1]);
    }
  }

  if (!serviceId || isNaN(serviceId)) {
    return res.status(400).json({ error: "Invalid QR code — please scan the correct service QR." });
  }

  const [service] = await db.select().from(servicesTable).where(eq(servicesTable.id, serviceId)).limit(1);
  if (!service || service.status !== "open") {
    return res.status(400).json({ error: "Service is not active. Registration is closed." });
  }

  // Teen self-checkin path
  if (teenId && !memberId) {
    const [teen] = await db.select().from(teensTable)
      .where(and(eq(teensTable.id, teenId), eq(teensTable.isArchived, false))).limit(1);
    if (!teen) return res.status(404).json({ error: "Teen record not found" });

    const [existing] = await db.select().from(serviceTeensAttendanceTable)
      .where(and(eq(serviceTeensAttendanceTable.serviceId, serviceId), eq(serviceTeensAttendanceTable.teenId, teenId)))
      .limit(1);

    if (existing) return res.json({ success: true, alreadyCheckedIn: true, serviceName: service.name });

    await db.insert(serviceTeensAttendanceTable).values({ serviceId, teenId });
    return res.json({ success: true, alreadyCheckedIn: false, serviceName: service.name });
  }

  // Member self-checkin path
  const [member] = await db.select().from(membersTable)
    .where(and(eq(membersTable.id, memberId!), eq(membersTable.isArchived, false))).limit(1);
  if (!member) return res.status(404).json({ error: "Member record not found" });

  const [existing] = await db.select().from(attendanceRecordsTable)
    .where(and(eq(attendanceRecordsTable.serviceId, serviceId), eq(attendanceRecordsTable.memberId, memberId!)))
    .limit(1);

  if (existing) return res.json({ success: true, alreadyCheckedIn: true, serviceName: service.name });

  await db.insert(attendanceRecordsTable).values({
    serviceId,
    memberId: memberId!,
    cellId: member.cellId ?? null,
    method: "qr",
  });

  res.json({ success: true, alreadyCheckedIn: false, serviceName: service.name });
});

export default router;
