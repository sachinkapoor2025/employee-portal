jest.mock("../../components/Layout", () => {
  return function Layout({ children }) {
    return <div>{children}</div>;
  };
});

jest.mock("../../services/api", () => ({
  fetchBillingProjects: jest.fn(),
  fetchProjectBilling: jest.fn(),
}));

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ProjectBilling from "./ProjectBilling";
import { fetchBillingProjects, fetchProjectBilling } from "../../services/api";

const PROJECTS = {
  projects: [
    {
      projectId: "portal",
      name: "Portal",
      projectType: "INTERNAL",
      status: "ACTIVE",
    },
    {
      projectId: "client",
      name: "Client Site",
      projectType: "EXTERNAL",
      status: "ACTIVE",
    },
  ],
};

const PORTAL_REPORT = {
  projectId: "portal",
  projectName: "Portal",
  projectType: "INTERNAL",
  startDate: "2026-11-01",
  endDate: "2026-11-30",
  totals: { hours: 9, costUsd: 90, projectCount: 1, employeeCount: 1 },
  projects: [
    {
      projectId: "portal",
      projectName: "Portal",
      projectType: "INTERNAL",
      hours: 9,
      costUsd: 90,
    },
  ],
  employees: [
    {
      email: "doer@mydgv.com",
      employeeName: "Doer",
      hours: 9,
      costUsd: 90,
      projects: [
        {
          date: "2026-11-02",
          projectName: "Portal",
          hours: 9,
          costUsd: 90,
        },
      ],
    },
  ],
};

const CLIENT_REPORT = {
  projectId: "client",
  projectName: "Client Site",
  projectType: "EXTERNAL",
  startDate: "2026-11-01",
  endDate: "2026-11-30",
  totals: { hours: 3, costUsd: 75, projectCount: 1, employeeCount: 1 },
  projects: [
    {
      projectId: "client",
      projectName: "Client Site",
      projectType: "EXTERNAL",
      hours: 3,
      costUsd: 75,
    },
  ],
  employees: [
    {
      email: "other@mydgv.com",
      employeeName: "Other",
      hours: 3,
      costUsd: 75,
      projects: [
        {
          date: "2026-11-03",
          projectName: "Client Site",
          hours: 3,
          costUsd: 75,
        },
      ],
    },
  ],
};

beforeEach(() => {
  fetchBillingProjects.mockReset();
  fetchProjectBilling.mockReset();
  fetchBillingProjects.mockResolvedValue(PROJECTS);
  fetchProjectBilling.mockImplementation((projectId) =>
    Promise.resolve(projectId === "client" ? CLIENT_REPORT : PORTAL_REPORT)
  );
});

test("requires a project and then loads that project's current month", async () => {
  render(<ProjectBilling />);
  expect(await screen.findByRole("option", { name: "Portal (Internal)" })).toBeInTheDocument();
  expect(fetchProjectBilling).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Project")).toBeRequired();
  fireEvent.change(screen.getByLabelText("Project"), {
    target: { value: "portal" },
  });
  expect((await screen.findAllByText("$90.00")).length).toBeGreaterThan(0);
  const [projectId, startDate, endDate] = fetchProjectBilling.mock.calls[0];
  expect(projectId).toBe("portal");
  expect(startDate.endsWith("-01")).toBe(true);
  expect(startDate.slice(0, 7)).toBe(endDate.slice(0, 7));
  expect(screen.getByLabelText("Hours by project")).toHaveTextContent("Portal");
  expect(screen.getByLabelText("Cost by project")).toHaveTextContent("Portal");
  expect(screen.getByRole("cell", { name: "Doer" })).toBeInTheDocument();
});

test("changing the project keeps the date range and replaces totals and charts", async () => {
  render(<ProjectBilling />);
  await screen.findByRole("option", { name: "Portal (Internal)" });
  fireEvent.change(screen.getByLabelText("Project"), {
    target: { value: "portal" },
  });
  await screen.findAllByText("$90.00");
  const [, startDate, endDate] = fetchProjectBilling.mock.calls[0];
  fireEvent.change(screen.getByLabelText("Project"), {
    target: { value: "client" },
  });
  expect((await screen.findAllByText("$75.00")).length).toBeGreaterThan(0);
  expect(fetchProjectBilling).toHaveBeenLastCalledWith("client", startDate, endDate);
  expect(screen.getByLabelText("Start date")).toHaveValue(startDate);
  expect(screen.getByLabelText("End date")).toHaveValue(endDate);
  expect(screen.getByLabelText("Hours by project")).toHaveTextContent("Client Site");
  expect(screen.getByLabelText("Hours by project")).not.toHaveTextContent("Portal");
  expect(screen.getByLabelText("Cost by project")).toHaveTextContent("Client Site");
  expect(screen.getByRole("cell", { name: "Other" })).toBeInTheDocument();
  expect(screen.queryByRole("cell", { name: "Doer" })).not.toBeInTheDocument();
});

test("changing the date range reloads the selected project", async () => {
  render(<ProjectBilling />);
  await screen.findByRole("option", { name: "Portal (Internal)" });
  fireEvent.change(screen.getByLabelText("Project"), {
    target: { value: "portal" },
  });
  await screen.findAllByText("$90.00");
  fireEvent.change(screen.getByLabelText("Start date"), {
    target: { value: "2026-10-01" },
  });
  await waitFor(() =>
    expect(fetchProjectBilling).toHaveBeenCalledWith(
      "portal",
      "2026-10-01",
      expect.any(String)
    )
  );
});
