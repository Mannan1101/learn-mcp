import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { extractResultData, useMcpApp, type ToolResultPayload } from "./useMcpApp";

interface OrderRow {
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  customerCity: string;
  itemCount: number;
  orderTotal: number;
}

interface OrdersTableData {
  organizationId: string;
  orders: OrderRow[];
  hasMore: boolean;
  nextCursor: string | null;
}

interface OrderDetailData {
  orderId: string;
  customerName: string;
  orderTotal: number;
  items: Array<{
    sku: string;
    productName: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
  }>;
}

function OrdersTableApp() {
  const { app, data, setData, toolInput } =
    useMcpApp<OrdersTableData>("StockroomOrdersTable");
  const [statusFilter, setStatusFilter] = useState<string>(
    typeof toolInput?.status === "string" ? toolInput.status : "all"
  );
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [currentCursor, setCurrentCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedOrder, setSelectedOrder] = useState<OrderDetailData | null>(null);

  async function fetchPage(nextStatus: string, cursor: string | null) {
    if (!app) return;
    setLoading(true);
    setError(null);
    try {
      const args: Record<string, unknown> = { limit: 10 };
      if (nextStatus !== "all") args.status = nextStatus;
      if (cursor) args.cursor = cursor;
      const res = (await app.callServerTool({
        name: "list_orders",
        arguments: args,
      })) as ToolResultPayload;
      if (res.isError) {
        setError(res.content?.[0]?.text ?? "Failed to load orders.");
      } else {
        const parsed = extractResultData<OrdersTableData>(res);
        if (parsed) setData(parsed);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Tool call failed.");
    } finally {
      setLoading(false);
    }
  }

  async function handleFilter(nextStatus: string) {
    setStatusFilter(nextStatus);
    setCursorStack([]);
    setCurrentCursor(null);
    setSelectedOrder(null);
    await fetchPage(nextStatus, null);
  }

  async function handleNext() {
    if (!data?.nextCursor) return;
    setCursorStack((prev) => [...prev, currentCursor ?? ""]);
    setCurrentCursor(data.nextCursor);
    await fetchPage(statusFilter, data.nextCursor);
  }

  async function handlePrev() {
    if (cursorStack.length === 0) return;
    const prevStack = cursorStack.slice(0, -1);
    const prevCursor = cursorStack[cursorStack.length - 1] || null;
    setCursorStack(prevStack);
    setCurrentCursor(prevCursor);
    await fetchPage(statusFilter, prevCursor);
  }

  async function inspectOrder(orderId: string) {
    if (!app) return;
    setError(null);
    const res = (await app.callServerTool({
      name: "get_order",
      arguments: { orderId },
    })) as ToolResultPayload;
    if (res.isError) {
      setError(res.content?.[0]?.text ?? "Could not load order details.");
      return;
    }
    const detail = extractResultData<OrderDetailData>(res);
    if (detail) setSelectedOrder(detail);
  }

  if (!data) {
    return (
      <div className="panel">
        <p className="sub">Loading Stockroom orders...</p>
      </div>
    );
  }

  return (
    <div className="panel">
      <div className="header">
        <div>
          <h2 className="title">Sales Orders</h2>
          <p className="sub">Company: {data.organizationId}</p>
        </div>
        <div className="controls">
          {["all", "fulfilled", "pending", "cancelled"].map((st) => (
            <button
              key={st}
              type="button"
              className={`pill ${statusFilter === st ? "active" : ""}`}
              disabled={loading}
              onClick={() => handleFilter(st)}
            >
              {st}
            </button>
          ))}
        </div>
      </div>

      {error && <div className="alert error">{error}</div>}

      <table>
        <thead>
          <tr>
            <th>Order</th>
            <th>Date</th>
            <th>Customer</th>
            <th>Status</th>
            <th className="num">Items</th>
            <th className="num">Total</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {data.orders.length === 0 ? (
            <tr>
              <td colSpan={7} className="sub">
                No orders found for this filter.
              </td>
            </tr>
          ) : (
            data.orders.map((o) => (
              <tr key={o.orderId}>
                <td>
                  <code>{o.orderId}</code>
                </td>
                <td>{o.orderDate}</td>
                <td>
                  {o.customerName}
                  <div className="sub">{o.customerCity}</div>
                </td>
                <td>
                  <span className={`badge ${o.status}`}>{o.status}</span>
                </td>
                <td className="num">{o.itemCount}</td>
                <td className="num">{o.orderTotal.toFixed(2)}</td>
                <td className="num">
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => inspectOrder(o.orderId)}
                  >
                    Details
                  </button>
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>

      {selectedOrder && (
        <div className="panel" style={{ marginTop: 12 }}>
          <div className="header" style={{ marginBottom: 6 }}>
            <strong>
              {selectedOrder.orderId} — {selectedOrder.customerName}
            </strong>
            <button type="button" onClick={() => setSelectedOrder(null)}>
              Close
            </button>
          </div>
          {selectedOrder.items.map((item) => (
            <div key={item.sku} className="sub" style={{ marginBottom: 4 }}>
              <code>{item.sku}</code> {item.productName}: {item.quantity} x{" "}
              {item.unitPrice.toFixed(2)} = <strong>{item.lineTotal.toFixed(2)}</strong>
            </div>
          ))}
        </div>
      )}

      <div className="footer">
        <span className="sub">Page {cursorStack.length + 1}</span>
        <div className="controls">
          <button
            type="button"
            disabled={loading || cursorStack.length === 0}
            onClick={handlePrev}
          >
            Previous
          </button>
          <button
            type="button"
            disabled={loading || !data.hasMore}
            onClick={handleNext}
          >
            Next
          </button>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTableApp />);
