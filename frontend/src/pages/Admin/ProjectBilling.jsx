import { useEffect, useState } from "react";
import Layout from "../../components/Layout";
import { fetchBillingProjects, fetchProjectBilling } from "../../services/api";
import { colors, pageCard, pageSubtitle, pageTitle } from "../../theme";
import { hoursLabel, moneyUsd } from "../../utils/costingReports";
import { projectTypeLabel } from "../../utils/workProjectManage";

function companyMonthRange(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const last = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  return {
    startDate: `${year}-${month}-01`,
    endDate: `${year}-${month}-${String(last).padStart(2, "0")}`,
  };
}

function BarChart({ title, rows, valueKey, format }) {
  const max = rows.reduce(
    (highest, row) => Math.max(highest, Number(row[valueKey]) || 0),
    0
  );
  return (
    <section className="dgv-billing-chart" aria-label={title}>
      <h2 style={{ ...pageSubtitle, marginBottom: 8 }}>{title}</h2>
      {rows.length === 0 ? (
        <p style={{ color: colors.textMuted }}>
          No billing for this project in this date range.
        </p>
      ) : (
        rows.map((row) => {
          const value = Number(row[valueKey]) || 0;
          const width = max > 0 ? `${(value / max) * 100}%` : "0%";
          return (
            <div className="dgv-billing-chart__row" key={row.projectId}>
              <span>
                {row.projectName} ({projectTypeLabel(row.projectType)})
              </span>
              <div className="dgv-billing-chart__bar" aria-hidden="true">
                <span style={{ width }} />
              </div>
              <span>{format(value)}</span>
            </div>
          );
        })
      )}
    </section>
  );
}

function projectOptionLabel(project) {
  const type = projectTypeLabel(project.projectType);
  const archived = project.status === "ARCHIVED" ? " — archived" : "";
  return `${project.name} (${type})${archived}`;
}

export default function ProjectBilling() {
  const initial = companyMonthRange();
  const [projectId, setProjectId] = useState("");
  const [projectOptions, setProjectOptions] = useState([]);
  const [startDate, setStartDate] = useState(initial.startDate);
  const [endDate, setEndDate] = useState(initial.endDate);
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    fetchBillingProjects()
      .then((body) => {
        if (!cancelled) {
          setProjectOptions(Array.isArray(body?.projects) ? body.projects : []);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err?.message || "Unable to load projects.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!projectId) {
      setLoading(false);
      setReport(null);
      return undefined;
    }
    if (!startDate || !endDate || startDate > endDate) {
      setLoading(false);
      setReport(null);
      setError("Choose a start date on or before the end date.");
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setReport(null);
    setError("");
    fetchProjectBilling(projectId, startDate, endDate)
      .then((body) => {
        if (!cancelled) setReport(body);
      })
      .catch((err) => {
        if (!cancelled) {
          setReport(null);
          setError(err?.message || "Unable to load project billing.");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, startDate, endDate]);

  const totals = report?.totals || {};
  const projects = Array.isArray(report?.projects) ? report.projects : [];
  const employees = Array.isArray(report?.employees) ? report.employees : [];

  return (
    <Layout>
      <div style={pageCard}>
        <h1 style={pageTitle}>Project Billing</h1>
        <p style={{ color: colors.textMuted, marginTop: 0 }}>
          Attendance allocations for the selected project and dates. Amounts are
          the rate snapshots stored at submission.
        </p>
        <div className="dgv-billing-range">
          <label className="dgv-billing-project">
            <span className="dgv-attendance-taker__label">Project</span>
            <select
              className="dgv-input"
              aria-label="Project"
              required
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
            >
              <option value="">Select a project</option>
              {projectOptions.map((project) => (
                <option key={project.projectId} value={project.projectId}>
                  {projectOptionLabel(project)}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="dgv-attendance-taker__label">Start date</span>
            <input
              className="dgv-input"
              type="date"
              aria-label="Start date"
              value={startDate}
              onChange={(event) => setStartDate(event.target.value)}
            />
          </label>
          <label>
            <span className="dgv-attendance-taker__label">End date</span>
            <input
              className="dgv-input"
              type="date"
              aria-label="End date"
              value={endDate}
              onChange={(event) => setEndDate(event.target.value)}
            />
          </label>
        </div>
        {error ? (
          <p role="alert" style={{ color: colors.danger || "#b91c1c" }}>
            {error}
          </p>
        ) : null}
        {!projectId && !error ? (
          <p style={{ color: colors.textMuted }}>Select a project to view billing.</p>
        ) : null}
        {loading ? <p>Loading project billing…</p> : null}
        {!loading && report ? (
          <>
            <div className="dgv-billing-metrics">
              <div className="dgv-billing-metric">
                <span>Hours</span>
                <strong>{hoursLabel(totals.hours)}</strong>
              </div>
              <div className="dgv-billing-metric">
                <span>Cost</span>
                <strong>{moneyUsd(totals.costUsd)}</strong>
              </div>
              <div className="dgv-billing-metric">
                <span>Projects</span>
                <strong>{totals.projectCount || 0}</strong>
              </div>
              <div className="dgv-billing-metric">
                <span>Employees</span>
                <strong>{totals.employeeCount || 0}</strong>
              </div>
            </div>
            <BarChart
              title="Hours by project"
              rows={projects}
              valueKey="hours"
              format={hoursLabel}
            />
            <BarChart
              title="Cost by project"
              rows={projects}
              valueKey="costUsd"
              format={moneyUsd}
            />
            <h2 style={pageSubtitle}>Employee breakdown</h2>
            <div className="dgv-table-wrap">
              <table className="dgv-table">
                <thead>
                  <tr>
                    <th>Employee</th>
                    <th>Hours</th>
                    <th>Cost</th>
                    <th>Projects</th>
                  </tr>
                </thead>
                <tbody>
                  {employees.length === 0 ? (
                    <tr>
                      <td colSpan={4}>No billing for this project in this date range.</td>
                    </tr>
                  ) : (
                    employees.map((employee) => (
                      <tr key={employee.email}>
                        <td>{employee.employeeName || employee.email}</td>
                        <td>{hoursLabel(employee.hours)}</td>
                        <td>{moneyUsd(employee.costUsd)}</td>
                        <td>
                          {(employee.projects || [])
                            .map(
                              (project) =>
                                `${project.date} ${project.projectName} ${hoursLabel(project.hours)} ${moneyUsd(project.costUsd)}`
                            )
                            .join("; ")}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </div>
    </Layout>
  );
}
