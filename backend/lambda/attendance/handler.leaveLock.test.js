process.env.USER_ACCESS_TABLE = "UserAccess";
process.env.ATTENDANCE_TABLE = "Attendance";
process.env.USER_PROFILE_TABLE = "UserProfile";
process.env.WORK_TABLE = "WorkTasks";
process.env.AWS_REGION = "ap-south-1";
process.env.COMPANY_TIMEZONE = "Asia/Kolkata";
process.env.COMPANY_TZ_OFFSET = "+05:30";

const assert = require("assert");
const {
  handler,
  setDocumentClientForTests,
  setNowMsForTests,
} = require("./handler");
const { applyTransactWrite, isTransactWrite } = require("../common/memoryTransact");

const EMAIL = "doer@mydgv.com";
const NOW = Date.parse("2026-09-25T10:59:00+05:30");
const TODAY = "2026-09-25";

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
      if (input.Item) {
        puts.push({ table, item: { ...input.Item } });
        const key = `${input.Item.PK}|${input.Item.SK}`;
        if (table === process.env.ATTENDANCE_TABLE) {
          attendanceStore[key] = { ...input.Item };
        } else {
          workStore[key] = { ...input.Item };
        }
        return {};
      }
      if (input.KeyConditionExpression) {
        const pk = input.ExpressionAttributeValues?.[":pk"];
        const skPrefix = input.ExpressionAttributeValues?.[":sk"];
        const items = Object.values(workStore).filter((row) => {
          if (row.PK !== pk) return false;
          if (!skPrefix) return true;
          return String(row.SK || "").startsWith(skPrefix);
        });
        return { Items: items };
      }
      if (input.Key) {
        const key = `${input.Key.PK}|${input.Key.SK}`;
        if (table === process.env.USER_ACCESS_TABLE) {
          return { Item: access[input.Key.PK] || null };
        }
        if (table === process.env.USER_PROFILE_TABLE) {
          return { Item: { name: "Pat", empId: "E1" } };
        }
        if (table === process.env.WORK_TABLE) {
          return { Item: workStore[key] || null };
        }
        return { Item: attendanceStore[key] || null };
      }
      return { Items: [] };
    },
  };
}

function postEvent(email, body, groups = []) {
  return {
    path: "/attendance",
    httpMethod: "POST",
    body: JSON.stringify(body),
    requestContext: {
      authorizer: {
        claims: { email, "cognito:groups": groups },
      },
    },
  };
}

function parse(res) {
  return { statusCode: res.statusCode, body: JSON.parse(res.body) };
}

function seedShift(db) {
  db.workStore[`USER#${EMAIL}|SHIFT#CURRENT`] = {
    PK: `USER#${EMAIL}`,
    SK: "SHIFT#CURRENT",
    shiftId: "morning",
    name: "Morning Shift",
    startTime: "11:00",
    endTime: "20:00",
    graceMinutes: 15,
    crossesMidnight: false,
  };
}

function seedBillableProject(db) {
  db.workStore[`USER#${EMAIL}|COST_RATES`] = {
    PK: `USER#${EMAIL}`,
    SK: "COST_RATES",
    status: "ACTIVE",
    internalHourlyRate: 10,
    externalHourlyRate: 25,
    designationId: null,
  };
  db.workStore["ENTITY#PROJECT|PROJECT#portal"] = {
    PK: "ENTITY#PROJECT",
    SK: "PROJECT#portal",
    projectId: "portal",
    name: "Portal",
    projectType: "INTERNAL",
    status: "ACTIVE",
    accessMode: "OPEN",
  };
}

const FULL_DAY_ALLOCATION = [{ projectId: "portal", hours: 9 }];

setNowMsForTests(() => NOW);

(async () => {
{
  const db = createFakeDdb({
    access: { [EMAIL]: { role: "EMPLOYEE", status: "ACTIVE" } },
    attendance: {
      [`${EMAIL}|${TODAY}`]: {
        PK: EMAIL,
        SK: TODAY,
        email: EMAIL,
        date: TODAY,
        status: "Leave",
        submittedAt: "2026-09-25T03:00:00.000Z",
        leaveId: "leave-lock",
        attendanceId: "leave-row",
      },
    },
  });
  seedShift(db);
  setDocumentClientForTests(db);
  const res = parse(
    await handler(
      postEvent(EMAIL, [{ date: TODAY, status: "Working", workPeriod: "FULL_DAY" }])
    )
  );
  assert.strictEqual(res.statusCode, 409);
  assert.match(res.body.error || "", /approved leave/i);
  assert.strictEqual(db.attendanceStore[`${EMAIL}|${TODAY}`].status, "Leave");
}

{
  const db = createFakeDdb({
    access: { [EMAIL]: { role: "EMPLOYEE", status: "ACTIVE" } },
  });
  seedShift(db);
  db.workStore[`USER#${EMAIL}|LEAVE#missing-row`] = {
    PK: `USER#${EMAIL}`,
    SK: "LEAVE#missing-row",
    leaveId: "missing-row",
    email: EMAIL,
    category: "LEAVE",
    status: "APPROVED",
    fromDate: TODAY,
    toDate: TODAY,
  };
  setDocumentClientForTests(db);
  const res = parse(
    await handler(
      postEvent(EMAIL, [{ date: TODAY, status: "Working", workPeriod: "FULL_DAY" }])
    )
  );
  assert.strictEqual(res.statusCode, 409);
  assert.match(res.body.error || "", /approved leave/i);
  assert.strictEqual(db.attendanceStore[`${EMAIL}|${TODAY}`], undefined);
}

{
  const db = createFakeDdb({
    access: { [EMAIL]: { role: "EMPLOYEE", status: "ACTIVE" } },
  });
  seedShift(db);
  seedBillableProject(db);
  setDocumentClientForTests(db);
  const res = parse(
    await handler(
      postEvent(EMAIL, [
        {
          date: TODAY,
          status: "Working",
          workPeriod: "FULL_DAY",
          projectAllocations: FULL_DAY_ALLOCATION,
        },
      ])
    )
  );
  assert.strictEqual(res.statusCode, 200, res.body.error);
  assert.strictEqual(db.attendanceStore[`${EMAIL}|${TODAY}`].status, "Working");
  assert.ok(db.attendanceStore[`${EMAIL}|${TODAY}`].submittedAt);
  assert.strictEqual(db.attendanceStore[`${EMAIL}|${TODAY}`].hours, 9);
  const bills = Object.values(db.attendanceStore).filter(
    (item) => item.type === "PROJECT_BILLING"
  );
  assert.strictEqual(bills.length, 1);
  assert.strictEqual(bills[0].projectId, "portal");
  assert.strictEqual(bills[0].hours, 9);
}

{
  const db = createFakeDdb({
    access: { [EMAIL]: { role: "EMPLOYEE", status: "ACTIVE" } },
  });
  seedShift(db);
  seedBillableProject(db);
  setDocumentClientForTests(db);
  const res = parse(
    await handler(
      postEvent(EMAIL, [{ date: TODAY, status: "Working", workPeriod: "FULL_DAY" }])
    )
  );
  assert.strictEqual(res.statusCode, 400, res.body.error);
  assert.match(res.body.error, /allocate hours that equal the shift hours/);
  assert.strictEqual(db.attendanceStore[`${EMAIL}|${TODAY}`], undefined);
  assert.strictEqual(db.puts.length, 0);
  assert.strictEqual(
    Object.values(db.attendanceStore).some((item) => item.type === "PROJECT_BILLING"),
    false
  );
}

{
  const db = createFakeDdb({
    access: { [EMAIL]: { role: "EMPLOYEE", status: "ACTIVE" } },
  });
  setDocumentClientForTests(db);
  const res = parse(
    await handler(postEvent(EMAIL, [{ date: TODAY, status: "Holiday" }]))
  );
  assert.strictEqual(res.statusCode, 200, res.body.error);
  assert.strictEqual(db.attendanceStore[`${EMAIL}|${TODAY}`].status, "Holiday");
  assert.strictEqual(
    Object.values(db.attendanceStore).some((item) => item.type === "PROJECT_BILLING"),
    false
  );
}

{
  const db = createFakeDdb({
    access: { [EMAIL]: { role: "EMPLOYEE", status: "ACTIVE" } },
  });
  setDocumentClientForTests(db);
  const res = parse(
    await handler(
      postEvent(EMAIL, [
        {
          date: TODAY,
          status: "Holiday",
          projectAllocations: FULL_DAY_ALLOCATION,
        },
      ])
    )
  );
  assert.strictEqual(res.statusCode, 400, res.body.error);
  assert.match(res.body.error, /only available for Working/);
  assert.strictEqual(db.attendanceStore[`${EMAIL}|${TODAY}`], undefined);
  assert.strictEqual(db.puts.length, 0);
}

{
  const db = createFakeDdb({
    access: { [EMAIL]: { role: "EMPLOYEE", status: "ACTIVE" } },
  });
  setDocumentClientForTests(db);
  const res = parse(
    await handler(postEvent(EMAIL, [{ date: TODAY, status: "WeeklyOff" }]))
  );
  assert.strictEqual(res.statusCode, 200, res.body.error);
  assert.strictEqual(db.attendanceStore[`${EMAIL}|${TODAY}`].status, "WeeklyOff");
  assert.strictEqual(
    Object.values(db.attendanceStore).some((item) => item.type === "PROJECT_BILLING"),
    false
  );
}

{
  const db = createFakeDdb({
    access: { [EMAIL]: { role: "EMPLOYEE", status: "ACTIVE" } },
  });
  setDocumentClientForTests(db);
  const res = parse(
    await handler(
      postEvent(EMAIL, [
        {
          date: TODAY,
          status: "WeeklyOff",
          projectAllocations: FULL_DAY_ALLOCATION,
        },
      ])
    )
  );
  assert.strictEqual(res.statusCode, 400, res.body.error);
  assert.match(res.body.error, /only available for Working/);
  assert.strictEqual(db.attendanceStore[`${EMAIL}|${TODAY}`], undefined);
  assert.strictEqual(db.puts.length, 0);
}

setNowMsForTests(null);
console.log("attendance leave-lock tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
