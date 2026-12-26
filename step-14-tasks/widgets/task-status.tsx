import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { extractResultData, useMcpApp, type ToolResultPayload } from "./useMcpApp";

interface TaskStatusData {
  organizationId: string;
  taskId: string;
  runId?: string;
  reportYear: number;
  startDate?: string | null;
  endDate?: string | null;
  taskStatus: "working" | "input_required" | "completed" | "failed" | "cancelled";
  dbStatus: string;
  currentStep: string;
  progressPct: number;
  statusMessage?: string | null;
  requiresConfirmation?: boolean;
  totalOrders?: number;
  totalUnits?: number;
  totalRevenue?: number;
  approvedByUserId?: string | null;
  failureReason?: string | null;
}

function statusBadgeClass(taskStatus: string, dbStatus: string): string {
  if (taskStatus === "completed" || dbStatus === "published") return "fulfilled";
  if (taskStatus === "cancelled" || taskStatus === "failed") return "cancelled";
  return "pending";
}

function TaskStatusApp() {
  const { app, data, setData } =
    useMcpApp<TaskStatusData>("StockroomTaskStatus");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const taskId = data?.taskId ?? data?.runId ?? "";

  async function refreshStatus() {
    if (!app || !taskId) return;
    setBusy(true);
    setError(null);
    try {
      const res = (await app.callServerTool({
        name: "get_report_status",
        arguments: { runId: taskId },
      })) as ToolResultPayload;
      if (res.isError) {
        setError(res.content?.[0]?.text ?? "Failed to refresh task status.");
      } else {
        const parsed = extractResultData<TaskStatusData & { status?: string }>(res);
        if (parsed) {
          setData({
            organizationId: parsed.organizationId,
            taskId: parsed.taskId ?? taskId,
            runId: parsed.runId ?? taskId,
            reportYear: parsed.reportYear,
            startDate: parsed.startDate,
            endDate: parsed.endDate,
            taskStatus:
              parsed.taskStatus ??
              (parsed.status === "published"
                ? "completed"
                : parsed.status === "input_required"
                  ? "input_required"
                  : parsed.status === "cancelled"
                    ? "cancelled"
                    : parsed.status === "failed" || parsed.status === "refused"
                      ? "failed"
                      : "working"),
            dbStatus: parsed.dbStatus ?? parsed.status ?? "running",
            currentStep: parsed.currentStep,
            progressPct: parsed.progressPct ?? data?.progressPct ?? 10,
            statusMessage: parsed.statusMessage ?? data?.statusMessage ?? null,
            requiresConfirmation:
              (parsed.dbStatus ?? parsed.status) === "input_required",
            totalOrders: parsed.totalOrders,
            totalUnits: parsed.totalUnits,
            totalRevenue: parsed.totalRevenue,
            approvedByUserId: parsed.approvedByUserId,
            failureReason: parsed.failureReason,
          });
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Refresh failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirm(confirmed: boolean) {
    if (!app || !taskId) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const res = (await app.callServerTool({
        name: "confirm_report_task",
        arguments: { taskId, confirmed },
      })) as ToolResultPayload;
      if (res.isError) {
        setError(res.content?.[0]?.text ?? "Confirmation failed.");
      } else {
        setNote(
          confirmed
            ? "Multi-year confirmation accepted. Resuming aggregation..."
            : "Task cancelled."
        );
        await refreshStatus();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Confirmation failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleCancel() {
    if (!app || !taskId) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const res = (await app.callServerTool({
        name: "cancel_report_task",
        arguments: { taskId },
      })) as ToolResultPayload;
      if (res.isError) {
        setError(res.content?.[0]?.text ?? "Cancellation failed.");
      } else {
        setNote("Task terminated and cancelled.");
        await refreshStatus();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Cancellation failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleApprove(approved: boolean) {
    if (!app || !taskId) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const res = (await app.callServerTool({
        name: "approve_report",
        arguments: { runId: taskId, approved },
      })) as ToolResultPayload;
      if (res.isError) {
        setError(res.content?.[0]?.text ?? "Approval failed.");
      } else {
        setNote(approved ? "Approval sent. Refreshing..." : "Rejection sent.");
        await refreshStatus();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Approval failed.");
    } finally {
      setBusy(false);
    }
  }

  if (!data) {
    return <div className="panel">Waiting for Stockroom report task status...</div>;
  }

  const pct = Math.max(0, Math.min(100, data.progressPct ?? 0));
  const isTerminal =
    data.taskStatus === "completed" ||
    data.taskStatus === "failed" ||
    data.taskStatus === "cancelled";

  return (
    <div className="panel">
      <div className="header">
        <div>
          <h2 className="title">Sales Report Task: {taskId}</h2>
          <p className="sub">
            Company {data.organizationId} · Range:{" "}
            {data.startDate ?? `${data.reportYear}-01-01`} to{" "}
            {data.endDate ?? `${data.reportYear}-12-31`}
          </p>
        </div>
        <span className={`badge ${statusBadgeClass(data.taskStatus, data.dbStatus)}`}>
          {data.taskStatus} ({data.dbStatus})
        </span>
      </div>

      {error && <div className="alert error">{error}</div>}
      {note && <div className="alert ok">{note}</div>}

      <div style={{ marginBottom: 12 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            fontSize: 12,
            marginBottom: 4,
          }}
        >
          <span>Step: {data.currentStep}</span>
          <strong>{pct}%</strong>
        </div>
        <div className="bar-track">
          <div className="bar-fill" style={{ width: `${pct}%` }} />
        </div>
      </div>

      {data.statusMessage && (
        <p className="sub" style={{ marginBottom: 12 }}>
          {data.statusMessage}
        </p>
      )}

      {data.taskStatus === "input_required" && (
        <div className="alert error" style={{ background: "var(--warn-bg)", color: "var(--warn-fg)" }}>
          <strong>Input Required:</strong> Date range exceeds 1 year. Confirm to
          continue aggregating or cancel this task.
        </div>
      )}

      <div className="kpi-grid">
        <div className="kpi">
          <div className="kpi-label">Orders</div>
          <div className="kpi-value">{data.totalOrders ?? 0}</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Units</div>
          <div className="kpi-value">{data.totalUnits ?? 0}</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Revenue (PKR)</div>
          <div className="kpi-value">
            {(data.totalRevenue ?? 0).toLocaleString()}
          </div>
        </div>
      </div>

      <div className="controls">
        <button type="button" onClick={refreshStatus} disabled={busy}>
          Refresh
        </button>

        {data.taskStatus === "input_required" && (
          <>
            <button
              type="button"
              className="primary"
              onClick={() => handleConfirm(true)}
              disabled={busy}
            >
              Confirm &amp; Continue
            </button>
            <button
              type="button"
              onClick={() => handleConfirm(false)}
              disabled={busy}
            >
              Decline
            </button>
          </>
        )}

        {data.dbStatus === "awaiting_approval" && (
          <button
            type="button"
            className="primary"
            onClick={() => handleApprove(true)}
            disabled={busy}
          >
            Approve &amp; Publish
          </button>
        )}

        {!isTerminal && (
          <button type="button" onClick={handleCancel} disabled={busy}>
            Cancel Task
          </button>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatusApp />);
