import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { extractResultData, useMcpApp, type ToolResultPayload } from "./useMcpApp";

interface SalesSummaryData {
  organizationId: string;
  groupBy: "month" | "product" | "customer";
  status: string;
  totals: {
    orderCount: number;
    unitsSold: number;
    revenue: number;
  };
  groups: Array<Record<string, unknown>>;
}

function groupLabel(row: Record<string, unknown>, groupBy: string): string {
  if (groupBy === "month") return String(row.month ?? "Unknown");
  if (groupBy === "product") return String(row.product_name ?? row.sku ?? "Product");
  return String(row.customer_name ?? row.customer_id ?? "Customer");
}

function SalesChartApp() {
  const { app, data, setData } = useMcpApp<SalesSummaryData>("StockroomSalesChart");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function switchGroup(nextGroup: "month" | "product" | "customer") {
    if (!app || !data) return;
    setLoading(true);
    setError(null);
    try {
      const res = (await app.callServerTool({
        name: "get_sales_summary",
        arguments: { groupBy: nextGroup, status: data.status ?? "fulfilled", limit: 10 },
      })) as ToolResultPayload;
      if (res.isError) {
        setError(res.content?.[0]?.text ?? "Failed to update chart.");
      } else {
        const parsed = extractResultData<SalesSummaryData>(res);
        if (parsed) setData(parsed);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Tool call failed.");
    } finally {
      setLoading(false);
    }
  }

  if (!data) {
    return (
      <div className="panel">
        <p className="sub">Loading sales summary chart...</p>
      </div>
    );
  }

  const maxRev = Math.max(
    1,
    ...data.groups.map((g) => Number(g.revenue ?? 0))
  );

  return (
    <div className="panel">
      <div className="header">
        <div>
          <h2 className="title">Sales Revenue ({data.groupBy})</h2>
          <p className="sub">
            Company: {data.organizationId} · Status: {data.status}
          </p>
        </div>
        <div className="controls">
          {(["month", "product", "customer"] as const).map((g) => (
            <button
              key={g}
              type="button"
              className={`pill ${data.groupBy === g ? "active" : ""}`}
              disabled={loading}
              onClick={() => switchGroup(g)}
            >
              By {g}
            </button>
          ))}
        </div>
      </div>

      {error && <div className="alert error">{error}</div>}

      <div className="kpi-grid">
        <div className="kpi">
          <div className="kpi-label">Orders</div>
          <div className="kpi-value">{data.totals.orderCount}</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Units Sold</div>
          <div className="kpi-value">{data.totals.unitsSold}</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Total Revenue</div>
          <div className="kpi-value">{data.totals.revenue.toLocaleString()}</div>
        </div>
      </div>

      {data.groups.length === 0 ? (
        <p className="sub">No sales rows for this filter.</p>
      ) : (
        data.groups.map((row, idx) => {
          const rev = Number(row.revenue ?? 0);
          const pct = Math.max(2, Math.round((rev / maxRev) * 100));
          const label = groupLabel(row, data.groupBy);
          return (
            <div key={`${label}-${idx}`} className="bar-row">
              <div className="bar-label" title={label}>
                {label}
              </div>
              <div className="bar-track" aria-label={`${label}: ${rev}`}>
                <div className="bar-fill" style={{ width: `${pct}%` }} />
              </div>
              <div className="num">{rev.toFixed(2)}</div>
            </div>
          );
        })
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChartApp />);
