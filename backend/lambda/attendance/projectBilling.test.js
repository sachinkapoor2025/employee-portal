process.env.USER_ACCESS_TABLE = "UserAccess";
process.env.ATTENDANCE_TABLE = "Attendance";
process.env.USER_PROFILE_TABLE = "UserProfile";
process.env.WORK_TABLE = "WorkTasks";
process.env.AWS_REGION = "ap-south-1";
process.env.COMPANY_TIMEZONE = "Asia/Kolkata";
process.env.COMPANY_TZ_OFFSET = "+05:30";

const assert = require("assert");
const { handler, setDocumentClientForTests, setNowMsForTests } = require("./handler");
const { setAllocationIdForTests } = require("./projectBilling");
const { applyTransactWrite, queryStore, isTransactWrite } = require("../common/memoryTransact");

function createFakeDdb({ access = {}, attendance = {}, work = {} } = {}) {
  const puts = [];
  const attendanceStore = { ...attendance };
  const workStore = { ...work };
  return {
    puts,
    attendanceStore,
    workStore,
    send: async (cmd) => {
      const input = cmd.input || {};
      const table = input.TableName;
      if (isTransactWrite(cmd, input)) {
        const written = applyTransactWrite(input, {
          [process.env.ATTENDANCE_TABLE]: attendanceStore,
          [process.env.WORK_TABLE]: workStore,
        });
        puts.push(...written);
        return {};
      }
      if (input.KeyConditionExpression) {
        const store = table === process.env.WORK_TABLE ? workStore : attendanceStore;
        return { Items: queryStore(store, input) };
      }
      if (input.Key) {
        if (table === process.env.USER_ACCESS_TABLE) {
          return { Item: access[input.Key.PK] || null };
        }
        if (table === process.env.WORK_TABLE) {
          return { Item: workStore[`${input.Key.PK}|${input.Key.SK}`] || null };
        }
        return { Item: attendanceStore[`${input.Key.PK}|${input.Key.SK}`] || null };
      }
      return { Items: [] };
    },
  };
}

function eventFor(email, { method = "POST", path = "/attendance", body, query, role }) {
  return {
    path,
    httpMethod: method,
    body: body === undefined ? null : JSON.stringify(body),
    queryStringParameters: query || null,
    requestContext: {
      authorizer: {
        claims: {
          email,
          "cognito:groups": role === "EMPLOYEE" ? ["Employee"] : ["Admin"],
        },
      },
    },
  };
}

function parse(res) {
  return { statusCode: res.statusCode, body: JSON.parse(res.body) };
}

function catalog(email, { internal = 10, external = 25, status = "ACTIVE" } = {}) {
  return {
    [`USER#${email}|SHIFT#CURRENT`]: {
      PK: `USER#${email}`,
      SK: "SHIFT#CURRENT",
      shiftId: "morning",
      name: "Morning Shift",
      startTime: "11:00",
      endTime: "20:00",
      graceMinutes: 15,
      crossesMidnight: false,
    },
    [`USER#${email}|COST_RATES`]: {
      PK: `USER#${email}`,
      SK: "COST_RATES",
      status,
      internalHourlyRate: internal,
      externalHourlyRate: external,
      designationId: null,
    },
    "ENTITY#PROJECT|PROJECT#portal": {
      PK: "ENTITY#PROJECT",
      SK: "PROJECT#portal",
      projectId: "portal",
      name: "Portal",
      projectType: "INTERNAL",
      status: "ACTIVE",
      accessMode: "OPEN",
    },
    "ENTITY#PROJECT|PROJECT#client": {
      PK: "ENTITY#PROJECT",
      SK: "PROJECT#client",
      projectId: "client",
      name: "Client Site",
      projectType: "EXTERNAL",
      status: "ACTIVE",
      accessMode: "RESTRICTED",
    },
    "ENTITY#PROJECT|PROJECT#old": {
      PK: "ENTITY#PROJECT",
      SK: "PROJECT#old",
      projectId: "old",
      name: "Old",
      projectType: null,
      status: "ACTIVE",
    },
    "ENTITY#PROJECT|PROJECT#archived": {
      PK: "ENTITY#PROJECT",
      SK: "PROJECT#archived",
      projectId: "archived",
      name: "Archived",
      projectType: "INTERNAL",
      status: "ARCHIVED",
    },
  };
}

(async () => {
  const email = "doer@mydgv.com";
  const date = "2026-11-28";
  setNowMsForTests(() => Date.parse(`${date}T11:20:00+05:30`));

  {
    const db = createFakeDdb({ work: catalog(email) });
    setDocumentClientForTests(db);
    const listed = parse(
      await handler(
        eventFor(email, {
          method: "GET",
          path: "/attendance/billable-projects",
          query: { workPeriod: "FULL_DAY" },
          role: "EMPLOYEE",
        })
      )
    );
    assert.strictEqual(listed.statusCode, 200);
    assert.deepStrictEqual(
      listed.body.projects.map((project) => project.projectId),
      ["client", "portal"]
    );
    assert.strictEqual(listed.body.requiredHours, 9);
    assert.strictEqual(JSON.stringify(listed.body).includes("hourlyRateUsd"), false);
    assert.strictEqual(JSON.stringify(listed.body).includes("internalHourly"), false);
  }

  {
    const db = createFakeDdb({ work: catalog(email) });
    setDocumentClientForTests(db);
    const saved = parse(
      await handler(
        eventFor(email, {
          body: [
            {
              date,
              status: "Working",
              workPeriod: "FULL_DAY",
              projectAllocations: [
                { projectId: "portal", hours: 6 },
                { projectId: "client", hours: 3 },
              ],
            },
          ],
          role: "EMPLOYEE",
        })
      )
    );
    assert.strictEqual(saved.statusCode, 200, JSON.stringify(saved.body));
    assert.strictEqual(saved.body.attendance.hours, 9);
    assert.strictEqual(saved.body.attendance.projectAllocations.length, 2);
    assert.strictEqual(JSON.stringify(saved.body.attendance).includes("hourlyRateUsd"), false);
    assert.strictEqual(JSON.stringify(saved.body.attendance).includes("amountUsd"), false);
    const bills = Object.values(db.attendanceStore).filter(
      (item) => item.type === "PROJECT_BILLING"
    );
    assert.strictEqual(bills.length, 2);
    const portal = bills.find((item) => item.projectId === "portal");
    const client = bills.find((item) => item.projectId === "client");
    assert.strictEqual(portal.hourlyRateUsd, 10);
    assert.strictEqual(portal.amountUsd, 60);
    assert.strictEqual(portal.projectType, "INTERNAL");
    assert.strictEqual(client.hourlyRateUsd, 25);
    assert.strictEqual(client.amountUsd, 75);
    assert.strictEqual(client.projectType, "EXTERNAL");
    db.workStore[`USER#${email}|COST_RATES`].internalHourlyRate = 99;
    const admin = parse(
      await handler(
        eventFor("admin@mydgv.com", {
          method: "GET",
          path: "/admin/project-billing",
          query: { startDate: "2026-11-01", endDate: "2026-11-30" },
        })
      )
    );
    assert.strictEqual(admin.statusCode, 403);
  }

  {
    const db = createFakeDdb({
      access: { "admin@mydgv.com": { role: "ADMIN", status: "ACTIVE" } },
      attendance: {
        "doer@mydgv.com|BILL#2026-11-02#a": {
          PK: "doer@mydgv.com",
          SK: "BILL#2026-11-02#a",
          type: "PROJECT_BILLING",
          GSI1PK: "BILLING",
          GSI1SK: "2026-11-02#doer@mydgv.com#a",
          email: "doer@mydgv.com",
          employeeName: "Doer",
          date: "2026-11-02",
          projectId: "portal",
          projectName: "Portal",
          projectType: "INTERNAL",
          hours: 9,
          hourlyRateUsd: 10,
          amountUsd: 90,
        },
        "doer@mydgv.com|BILL#2026-10-31#b": {
          PK: "doer@mydgv.com",
          SK: "BILL#2026-10-31#b",
          type: "PROJECT_BILLING",
          GSI1PK: "BILLING",
          GSI1SK: "2026-10-31#doer@mydgv.com#b",
          email: "doer@mydgv.com",
          employeeName: "Doer",
          date: "2026-10-31",
          projectId: "portal",
          projectName: "Portal",
          projectType: "INTERNAL",
          hours: 9,
          hourlyRateUsd: 4,
          amountUsd: 36,
        },
      },
      work: catalog(email, { internal: 99 }),
    });
    setDocumentClientForTests(db);
    const report = parse(
      await handler(
        eventFor("admin@mydgv.com", {
          method: "GET",
          path: "/admin/project-billing",
          query: {
            projectId: "portal",
            startDate: "2026-11-01",
            endDate: "2026-11-30",
          },
        })
      )
    );
    assert.strictEqual(report.statusCode, 200, JSON.stringify(report.body));
    assert.strictEqual(report.body.totals.hours, 9);
    assert.strictEqual(report.body.totals.costUsd, 90);
    assert.strictEqual(report.body.projects[0].costUsd, 90);
    assert.strictEqual(report.body.employees[0].costUsd, 90);
    const manager = parse(
      await handler(
        eventFor("manager@mydgv.com", {
          method: "GET",
          path: "/admin/project-billing",
          query: { startDate: "2026-11-01", endDate: "2026-11-30" },
        })
      )
    );
    assert.strictEqual(manager.statusCode, 403);
  }

  {
    const db = createFakeDdb({
      work: catalog(email, { internal: null, external: null }),
    });
    setDocumentClientForTests(db);
    const missing = parse(
      await handler(
        eventFor(email, {
          body: [
            {
              date,
              status: "Working",
              workPeriod: "FULL_DAY",
              projectAllocations: [{ projectId: "portal", hours: 9 }],
            },
          ],
          role: "EMPLOYEE",
        })
      )
    );
    assert.strictEqual(missing.statusCode, 400);
    assert.match(missing.body.error, /no internal hourly rate is configured for Portal/);
    assert.strictEqual(db.puts.length, 0);
  }

  {
    const db = createFakeDdb({ work: catalog(email) });
    setDocumentClientForTests(db);
    const mismatch = parse(
      await handler(
        eventFor(email, {
          body: [
            {
              date,
              status: "Working",
              workPeriod: "FULL_DAY",
              projectAllocations: [{ projectId: "portal", hours: 8 }],
            },
          ],
          role: "EMPLOYEE",
        })
      )
    );
    assert.strictEqual(mismatch.statusCode, 400);
    assert.match(mismatch.body.error, /equal the shift hours \(9\)/);
    const duplicate = parse(
      await handler(
        eventFor(email, {
          body: [
            {
              date,
              status: "Working",
              workPeriod: "FULL_DAY",
              projectAllocations: [
                { projectId: "portal", hours: 4 },
                { projectId: "portal", hours: 5 },
              ],
            },
          ],
          role: "EMPLOYEE",
        })
      )
    );
    assert.strictEqual(duplicate.statusCode, 400);
    assert.match(duplicate.body.error, /only once/);
    const leave = parse(
      await handler(
        eventFor(email, {
          body: [
            {
              date,
              status: "Leave",
              projectAllocations: [{ projectId: "portal", hours: 9 }],
            },
          ],
          role: "EMPLOYEE",
        })
      )
    );
    assert.strictEqual(leave.statusCode, 400);
    assert.match(leave.body.error, /only available for Working/);
    assert.strictEqual(db.puts.length, 0);
  }

  {
    const db = createFakeDdb({
      access: {
        "admin@mydgv.com": { role: "ADMIN", status: "ACTIVE" },
        "root@mydgv.com": { role: "SUPER_ADMIN", status: "ACTIVE" },
        "manager@mydgv.com": { role: "MANAGER", status: "ACTIVE" },
        "emp@mydgv.com": { role: "EMPLOYEE", status: "ACTIVE" },
      },
      attendance: {
        "doer@mydgv.com|BILL#2026-11-02#a": {
          PK: "doer@mydgv.com",
          SK: "BILL#2026-11-02#a",
          type: "PROJECT_BILLING",
          GSI1PK: "BILLING",
          GSI1SK: "2026-11-02#doer@mydgv.com#a",
          email: "doer@mydgv.com",
          employeeName: "Doer",
          date: "2026-11-02",
          projectId: "portal",
          projectName: "Portal",
          projectType: "INTERNAL",
          hours: 6,
          hourlyRateUsd: 10,
          amountUsd: 60,
        },
        "other@mydgv.com|BILL#2026-11-03#b": {
          PK: "other@mydgv.com",
          SK: "BILL#2026-11-03#b",
          type: "PROJECT_BILLING",
          GSI1PK: "BILLING",
          GSI1SK: "2026-11-03#other@mydgv.com#b",
          email: "other@mydgv.com",
          employeeName: "Other",
          date: "2026-11-03",
          projectId: "client",
          projectName: "Client Site",
          projectType: "EXTERNAL",
          hours: 8,
          hourlyRateUsd: 25,
          amountUsd: 200,
        },
      },
      work: catalog(email),
    });
    setDocumentClientForTests(db);
    const report = parse(
      await handler(
        eventFor("admin@mydgv.com", {
          method: "GET",
          path: "/admin/project-billing",
          query: {
            projectId: "portal",
            startDate: "2026-11-01",
            endDate: "2026-11-30",
          },
        })
      )
    );
    assert.strictEqual(report.statusCode, 200, JSON.stringify(report.body));
    assert.strictEqual(report.body.projectId, "portal");
    const serialized = JSON.stringify(report.body);
    assert.strictEqual(serialized.includes("Client Site"), false);
    assert.strictEqual(serialized.includes("other@mydgv.com"), false);
    assert.strictEqual(serialized.includes("200"), false);
    assert.strictEqual(report.body.totals.hours, 6);
    assert.strictEqual(report.body.totals.costUsd, 60);
    assert.strictEqual(report.body.projects.length, 1);
    assert.strictEqual(report.body.projects[0].projectId, "portal");
    assert.strictEqual(report.body.projects[0].costUsd, 60);
    assert.strictEqual(report.body.employees.length, 1);
    assert.strictEqual(report.body.employees[0].email, "doer@mydgv.com");
    assert.strictEqual(report.body.employees[0].costUsd, 60);
    assert.deepStrictEqual(
      report.body.employees[0].projects.map((row) => row.projectId),
      ["portal"]
    );

    const missing = parse(
      await handler(
        eventFor("admin@mydgv.com", {
          method: "GET",
          path: "/admin/project-billing",
          query: { startDate: "2026-11-01", endDate: "2026-11-30" },
        })
      )
    );
    assert.strictEqual(missing.statusCode, 400);
    assert.strictEqual(missing.body.error, "projectId is required.");

    const invalid = parse(
      await handler(
        eventFor("admin@mydgv.com", {
          method: "GET",
          path: "/admin/project-billing",
          query: {
            projectId: "not a project",
            startDate: "2026-11-01",
            endDate: "2026-11-30",
          },
        })
      )
    );
    assert.strictEqual(invalid.statusCode, 400);
    assert.strictEqual(invalid.body.error, "Invalid projectId.");

    const unknown = parse(
      await handler(
        eventFor("admin@mydgv.com", {
          method: "GET",
          path: "/admin/project-billing",
          query: {
            projectId: "missing-project",
            startDate: "2026-11-01",
            endDate: "2026-11-30",
          },
        })
      )
    );
    assert.strictEqual(unknown.statusCode, 404);
    assert.strictEqual(unknown.body.error, "Project not found.");

    const superAdmin = parse(
      await handler(
        eventFor("root@mydgv.com", {
          method: "GET",
          path: "/admin/project-billing",
          query: {
            projectId: "portal",
            startDate: "2026-11-01",
            endDate: "2026-11-30",
          },
        })
      )
    );
    assert.strictEqual(superAdmin.statusCode, 200, JSON.stringify(superAdmin.body));
    assert.strictEqual(superAdmin.body.totals.costUsd, 60);

    for (const caller of [
      ["manager@mydgv.com", undefined],
      ["emp@mydgv.com", "EMPLOYEE"],
    ]) {
      const denied = parse(
        await handler(
          eventFor(caller[0], {
            method: "GET",
            path: "/admin/project-billing",
            query: {
              projectId: "portal",
              startDate: "2026-11-01",
              endDate: "2026-11-30",
            },
            role: caller[1],
          })
        )
      );
      assert.strictEqual(denied.statusCode, 403, caller[0]);
      assert.strictEqual(denied.body.error, "Admin required");
    }
  }

  {
    const fixedId = "fixed-bill-id";
    setAllocationIdForTests(() => fixedId);
    try {
      const seededKey = `${email}|BILL#${date}#${fixedId}`;
      const db = createFakeDdb({
        work: catalog(email),
        attendance: {
          [seededKey]: {
            PK: email,
            SK: `BILL#${date}#${fixedId}`,
            type: "PROJECT_BILLING",
            allocationId: "seed",
            projectId: "portal",
            hours: 1,
            amountUsd: 10,
          },
        },
      });
      setDocumentClientForTests(db);
      const failed = parse(
        await handler(
          eventFor(email, {
            body: [
              {
                date,
                status: "Working",
                workPeriod: "FULL_DAY",
                projectAllocations: [{ projectId: "portal", hours: 9 }],
              },
            ],
            role: "EMPLOYEE",
          })
        )
      );
      assert.strictEqual(failed.statusCode, 409, JSON.stringify(failed.body));
      assert.strictEqual(db.puts.length, 0);
      assert.strictEqual(db.attendanceStore[`${email}|${date}`], undefined);
      const bills = Object.values(db.attendanceStore).filter(
        (item) => item.type === "PROJECT_BILLING"
      );
      assert.strictEqual(bills.length, 1);
      assert.strictEqual(bills[0].allocationId, "seed");
    } finally {
      setAllocationIdForTests(null);
    }
  }

  {
    const db = createFakeDdb({
      work: catalog(email),
      attendance: {
        [`${email}|${date}`]: {
          PK: email,
          SK: date,
          email,
          date,
          status: "Working",
          submittedAt: "2026-11-28T05:50:00.000Z",
        },
      },
    });
    setDocumentClientForTests(db);
    const duplicate = parse(
      await handler(
        eventFor(email, {
          body: [
            {
              date,
              status: "Working",
              workPeriod: "FULL_DAY",
              projectAllocations: [{ projectId: "portal", hours: 9 }],
            },
          ],
          role: "EMPLOYEE",
        })
      )
    );
    assert.strictEqual(duplicate.statusCode, 409, JSON.stringify(duplicate.body));
    assert.match(duplicate.body.error, /already been submitted/);
    assert.strictEqual(db.puts.length, 0);
    assert.strictEqual(
      Object.values(db.attendanceStore).some((item) => item.type === "PROJECT_BILLING"),
      false
    );
  }

  console.log("project billing tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
