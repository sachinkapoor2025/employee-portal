const crypto = require("crypto");
const { QueryCommand } = require("@aws-sdk/lib-dynamodb");
const { normalizeProjectType } = require("../projects/projectCode");
const {
  PROJECT_ENTITY_PK,
  getProject,
  isActiveProject,
  listActiveProjects,
} = require("../projects/projectManage");
const { isProjectDeleting } = require("../projects/projectAccess");
const { requireEligiblePortalAdmin } = require("../projects/portalAdminAuth");
const {
  resolveHourlyRatesAt,
  isValidPositiveRate,
} = require("../projects/costRates");
const { calculateAmountUsd } = require("../projects/taskCosting");

const TYPE_PROJECT_BILLING = "PROJECT_BILLING";
const BILLING_GSI_PK = "BILLING";
const MAX_ALLOCATIONS = 20;
const MAX_RANGE_DAYS = 366;

const ALLOCATION_WORKING_ONLY =
  "Project allocation is only available for Working attendance.";
const ALLOCATION_REQUIRED =
  "Add each project once and allocate hours that equal the shift hours.";
const ALLOCATION_DUPLICATE = "Each project can be selected only once.";
const ALLOCATION_LIMIT = `A submission can include at most ${MAX_ALLOCATIONS} projects.`;
const PROJECT_UNAVAILABLE =
  "Choose an active Internal or External project.";
const HOURS_INVALID = "Enter allocated hours as a positive number with at most two decimal places.";
const RANGE_INVALID = "startDate and endDate are required.";
const RANGE_ORDER = "startDate must be on or before endDate.";
const RANGE_TOO_LONG = "Date range cannot exceed 366 days.";
const PROJECT_ID_REQUIRED = "projectId is required.";
const PROJECT_ID_INVALID = "Invalid projectId.";
const PROJECT_NOT_FOUND = "Project not found.";

let createAllocationId = () => crypto.randomUUID();

function setAllocationIdForTests(fn) {
  createAllocationId = typeof fn === "function" ? fn : () => crypto.randomUUID();
}

function hoursCents(value) {
  return Math.round(Number(value) * 100);
}

function parseAllocationHours(raw) {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const cents = raw * 100;
    if (Math.abs(cents - Math.round(cents)) > 1e-6) return null;
    const rounded = Math.round(cents);
    return rounded > 0 ? rounded : null;
  }
  const text = String(raw ?? "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const cents = Math.round(Number(text) * 100);
  return cents > 0 ? cents : null;
}

function eligibleProject(project) {
  if (!isActiveProject(project)) return null;
  const projectType = normalizeProjectType(project.projectType);
  if (!projectType) return null;
  const projectId = String(project.projectId || "").trim();
  const name = String(project.name || "").trim();
  if (!projectId || !name) return null;
  return { projectId, name, projectType };
}

function publicAllocation(row) {
  if (!row || typeof row !== "object") return null;
  const projectId = String(row.projectId || "").trim();
  const projectType = normalizeProjectType(row.projectType);
  const cents = parseAllocationHours(row.hours);
  if (!projectId || !projectType || cents == null) return null;
  return {
    projectId,
    projectName: String(row.projectName || "").trim() || null,
    projectType,
    hours: cents / 100,
  };
}

function visibleAllocations(item) {
  if (!Array.isArray(item?.projectAllocations)) return [];
  return item.projectAllocations.map(publicAllocation).filter(Boolean);
}

function missingRateMessage(projectName, projectType) {
  const side = projectType === "EXTERNAL" ? "external" : "internal";
  const name = projectName || "this project";
  return `Working attendance cannot be submitted because no ${side} hourly rate is configured for ${name}. Ask an administrator to set Cost Rates.`;
}

function hoursMismatchMessage(expectedHours) {
  return `Allocated hours must equal the shift hours (${expectedHours}).`;
}

async function listBillableProjects(ddb, tableName) {
  const active = await listActiveProjects(ddb, tableName);
  return active
    .map(eligibleProject)
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name) || a.projectId.localeCompare(b.projectId));
}

/**
 * Resolve each allocation against the project catalog and the rate effective
 * at submission. Returns public day-row fields and separate billing items.
 * Does not write.
 */
async function prepareWorkingAllocations({
  ddb,
  tableName,
  email,
  allocations,
  expectedHours,
  date,
  nowIso,
  employeeName,
  employeeId,
} = {}) {
  if (!Array.isArray(allocations) || allocations.length === 0) {
    return { ok: false, error: ALLOCATION_REQUIRED };
  }
  if (allocations.length > MAX_ALLOCATIONS) {
    return { ok: false, error: ALLOCATION_LIMIT };
  }
  const expectedCents = hoursCents(expectedHours);
  if (!Number.isFinite(expectedCents) || expectedCents <= 0) {
    return { ok: false, error: "Assigned shift times are invalid." };
  }

  const seen = new Set();
  const parsed = [];
  for (const row of allocations) {
    const projectId = String(row?.projectId || "").trim();
    if (!projectId) return { ok: false, error: PROJECT_UNAVAILABLE };
    if (seen.has(projectId)) return { ok: false, error: ALLOCATION_DUPLICATE };
    seen.add(projectId);
    const cents = parseAllocationHours(row?.hours);
    if (cents == null) return { ok: false, error: HOURS_INVALID };
    parsed.push({ projectId, cents });
  }
  const allocated = parsed.reduce((sum, row) => sum + row.cents, 0);
  if (allocated !== expectedCents) {
    return { ok: false, error: hoursMismatchMessage(expectedCents / 100) };
  }

  const publicAllocations = [];
  const billingItems = [];
  for (const row of parsed) {
    const project = await getProject(ddb, tableName, row.projectId);
    const eligible = eligibleProject(project);
    if (!eligible) return { ok: false, error: PROJECT_UNAVAILABLE };
    const resolved = await resolveHourlyRatesAt({
      ddb,
      tableName,
      email,
      projectType: eligible.projectType,
      atIso: nowIso,
    });
    const rate = resolved?.project?.rate;
    if (!resolved?.project?.applies || !isValidPositiveRate(rate)) {
      return {
        ok: false,
        error: missingRateMessage(eligible.name, eligible.projectType),
      };
    }
    const hours = row.cents / 100;
    const allocationId = createAllocationId();
    publicAllocations.push({
      projectId: eligible.projectId,
      projectName: eligible.name,
      projectType: eligible.projectType,
      hours,
    });
    billingItems.push({
      PK: email,
      SK: `BILL#${date}#${allocationId}`,
      type: TYPE_PROJECT_BILLING,
      GSI1PK: BILLING_GSI_PK,
      GSI1SK: `${date}#${email}#${allocationId}`,
      email,
      date,
      allocationId,
      projectId: eligible.projectId,
      projectName: eligible.name,
      projectType: eligible.projectType,
      hours,
      hourlyRateUsd: rate,
      amountUsd: calculateAmountUsd(hours, rate),
      currency: "USD",
      rateSource: resolved.project.source,
      rateVersionId: resolved.rateVersionId || null,
      designationId: resolved.designationId || null,
      submittedAt: nowIso,
      employeeName: employeeName || null,
      employeeId: employeeId || null,
    });
  }
  return { ok: true, publicAllocations, billingItems };
}

function parseProjectId(raw) {
  if (raw == null || String(raw).trim() === "") {
    return { ok: false, statusCode: 400, error: PROJECT_ID_REQUIRED };
  }
  const projectId = String(raw).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(projectId)) {
    return { ok: false, statusCode: 400, error: PROJECT_ID_INVALID };
  }
  return { ok: true, projectId };
}

function reportProjectOption(project) {
  if (!project || isProjectDeleting(project)) return null;
  const projectId = String(project.projectId || "").trim();
  const name = String(project.name || "").trim();
  if (!projectId || !name) return null;
  const status =
    String(project.status || "").trim().toUpperCase() === "ARCHIVED"
      ? "ARCHIVED"
      : "ACTIVE";
  return {
    projectId,
    name,
    projectType: normalizeProjectType(project.projectType) || null,
    status,
  };
}

function parseBillingRange(startDate, endDate) {
  const start = String(startDate || "").trim();
  const end = String(endDate || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    return { ok: false, error: RANGE_INVALID };
  }
  if (start > end) return { ok: false, error: RANGE_ORDER };
  const startMs = Date.parse(`${start}T00:00:00Z`);
  const endMs = Date.parse(`${end}T00:00:00Z`);
  const days = Math.round((endMs - startMs) / 86400000) + 1;
  if (days > MAX_RANGE_DAYS) return { ok: false, error: RANGE_TOO_LONG };
  return { ok: true, startDate: start, endDate: end };
}

async function queryBillingItems(ddb, tableName, startDate, endDate) {
  const items = [];
  let lastKey;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: "DateIndex",
        KeyConditionExpression: "GSI1PK = :pk AND GSI1SK BETWEEN :start AND :end",
        ExpressionAttributeValues: {
          ":pk": BILLING_GSI_PK,
          ":start": startDate,
          ":end": `${endDate}\uffff`,
        },
        ExclusiveStartKey: lastKey,
      })
    );
    items.push(...(res.Items || []));
    lastKey = res.LastEvaluatedKey;
  } while (lastKey);
  return items.filter((item) => item?.type === TYPE_PROJECT_BILLING);
}

function roundUsd(amount) {
  return Math.round(Number(amount) * 100) / 100;
}

function summarizeBilling(items) {
  const projects = new Map();
  const employees = new Map();
  let hoursCentsTotal = 0;
  let costCents = 0;
  for (const item of items) {
    const hours = Number(item.hours) || 0;
    const amount = Number(item.amountUsd) || 0;
    hoursCentsTotal += hoursCents(hours);
    costCents += hoursCents(amount);
    const projectKey = item.projectId || item.projectName;
    const project = projects.get(projectKey) || {
      projectId: item.projectId,
      projectName: item.projectName,
      projectType: item.projectType,
      hours: 0,
      costUsd: 0,
    };
    project.hours = roundUsd(project.hours + hours);
    project.costUsd = roundUsd(project.costUsd + amount);
    projects.set(projectKey, project);

    const employee = employees.get(item.email) || {
      email: item.email,
      employeeName: item.employeeName || null,
      hours: 0,
      costUsd: 0,
      projects: [],
    };
    if (!employee.employeeName && item.employeeName) {
      employee.employeeName = item.employeeName;
    }
    employee.hours = roundUsd(employee.hours + hours);
    employee.costUsd = roundUsd(employee.costUsd + amount);
    employee.projects.push({
      projectId: item.projectId,
      projectName: item.projectName,
      projectType: item.projectType,
      date: item.date,
      hours,
      costUsd: amount,
    });
    employees.set(item.email, employee);
  }
  const projectRows = [...projects.values()].sort(
    (a, b) => b.costUsd - a.costUsd || a.projectName.localeCompare(b.projectName)
  );
  const employeeRows = [...employees.values()].sort((a, b) =>
    String(a.employeeName || a.email).localeCompare(String(b.employeeName || b.email))
  );
  return {
    totals: {
      hours: hoursCentsTotal / 100,
      costUsd: costCents / 100,
      allocationCount: items.length,
      employeeCount: employeeRows.length,
      projectCount: projectRows.length,
    },
    projects: projectRows,
    employees: employeeRows,
  };
}

async function listBillingProjects(ddb, tableName) {
  const items = [];
  let lastKey;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": PROJECT_ENTITY_PK },
        ExclusiveStartKey: lastKey,
      })
    );
    items.push(...(res.Items || []));
    lastKey = res.LastEvaluatedKey;
  } while (lastKey);
  return items
    .map(reportProjectOption)
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name) || a.projectId.localeCompare(b.projectId));
}

async function handleListBillingProjects({
  user,
  ddb,
  workTable,
  accessTable,
} = {}) {
  const auth = await requireEligiblePortalAdmin({ user, ddb, accessTable });
  if (!auth.ok) return { statusCode: auth.statusCode, body: auth.body };
  if (!workTable) return { statusCode: 500, body: { error: "Internal server error" } };
  const projects = await listBillingProjects(ddb, workTable);
  return { statusCode: 200, body: { projects } };
}

async function handleGetProjectBilling({
  user,
  ddb,
  tableName,
  workTable,
  accessTable,
  query,
} = {}) {
  const auth = await requireEligiblePortalAdmin({ user, ddb, accessTable });
  if (!auth.ok) return { statusCode: auth.statusCode, body: auth.body };
  const parsedId = parseProjectId(query?.projectId);
  if (!parsedId.ok) {
    return { statusCode: parsedId.statusCode, body: { error: parsedId.error } };
  }
  const range = parseBillingRange(query?.startDate, query?.endDate);
  if (!range.ok) return { statusCode: 400, body: { error: range.error } };
  if (!workTable) return { statusCode: 500, body: { error: "Internal server error" } };
  const project = await getProject(ddb, workTable, parsedId.projectId);
  if (!project || isProjectDeleting(project)) {
    return { statusCode: 404, body: { error: PROJECT_NOT_FOUND } };
  }
  const projectId = String(project.projectId || parsedId.projectId).trim();
  const items = await queryBillingItems(
    ddb,
    tableName,
    range.startDate,
    range.endDate
  );
  const selected = items.filter((item) => String(item.projectId || "") === projectId);
  return {
    statusCode: 200,
    body: {
      projectId,
      projectName: String(project.name || "").trim() || null,
      projectType: normalizeProjectType(project.projectType) || null,
      startDate: range.startDate,
      endDate: range.endDate,
      ...summarizeBilling(selected),
    },
  };
}

module.exports = {
  TYPE_PROJECT_BILLING,
  BILLING_GSI_PK,
  ALLOCATION_WORKING_ONLY,
  ALLOCATION_REQUIRED,
  visibleAllocations,
  listBillableProjects,
  prepareWorkingAllocations,
  handleListBillingProjects,
  handleGetProjectBilling,
  parseBillingRange,
  summarizeBilling,
  setAllocationIdForTests,
};
