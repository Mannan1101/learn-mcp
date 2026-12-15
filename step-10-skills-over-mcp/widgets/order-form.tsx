import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { extractResultData, useMcpApp, type ToolResultPayload } from "./useMcpApp";

interface CustomerOption {
  customerId: string;
  name: string;
  city: string;
}

interface ProductOption {
  productId: string;
  sku: string;
  name: string;
  catalogPrice: number;
}

interface OrderFormInitData {
  organizationId: string;
  customers?: CustomerOption[];
  products?: ProductOption[];
  orderId?: string;
  customerName?: string;
  orderDate?: string;
  status?: string;
  orderTotal?: number;
}

interface CreatedOrderResult {
  orderId: string;
  customerName: string;
  orderDate: string;
  status: string;
  orderTotal: number;
}

function OrderFormApp() {
  const { app, data, setData } = useMcpApp<OrderFormInitData>("StockroomOrderForm");
  const [customerId, setCustomerId] = useState("");
  const [status, setStatus] = useState<"pending" | "fulfilled">("pending");
  const [lines, setLines] = useState<Array<{ productId: string; quantity: number }>>([
    { productId: "", quantity: 1 },
  ]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrderResult | null>(null);

  if (!data) {
    return (
      <div className="panel">
        <p className="sub">Loading Stockroom order form...</p>
      </div>
    );
  }

  const customers = data.customers ?? [];
  const products = data.products ?? [];

  if (data.orderId && customers.length === 0) {
    return (
      <div className="panel">
        <div className="header">
          <div>
            <h2 className="title">Order Created</h2>
            <p className="sub">Company: {data.organizationId}</p>
          </div>
          <span className="badge fulfilled">{data.status ?? "pending"}</span>
        </div>
        <div className="alert ok">
          Created order <code>{data.orderId}</code> for {data.customerName ?? "customer"} (
          {data.orderDate ?? ""}) — Total: <strong>{Number(data.orderTotal ?? 0).toFixed(2)}</strong>
        </div>
        <div className="footer">
          <button
            type="button"
            className="primary"
            onClick={async () => {
              if (!app) return;
              const res = (await app.callServerTool({
                name: "open_order_form",
                arguments: {},
              })) as ToolResultPayload;
              const parsed = extractResultData<OrderFormInitData>(res);
              if (parsed) setData(parsed);
            }}
          >
            Create Another Order
          </button>
        </div>
      </div>
    );
  }

  const activeCustomerId = customerId || customers[0]?.customerId || "";
  const resolvedLines = lines.map((l) => ({
    productId: l.productId || products[0]?.productId || "",
    quantity: l.quantity,
  }));

  const priceMap = new Map(products.map((p) => [p.productId, p.catalogPrice]));
  const estimatedTotal = resolvedLines.reduce(
    (sum, item) => sum + (priceMap.get(item.productId) ?? 0) * item.quantity,
    0
  );

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!app) return;
    setSubmitting(true);
    setError(null);
    setCreated(null);
    try {
      const res = (await app.callServerTool({
        name: "create_order",
        arguments: {
          customerId: activeCustomerId,
          status,
          items: resolvedLines,
        },
      })) as ToolResultPayload;

      if (res.isError) {
        setError(res.content?.[0]?.text ?? "Order validation failed.");
      } else {
        const order = extractResultData<CreatedOrderResult>(res);
        if (order) {
          setCreated(order);
          app.updateModelContext?.({
            content: [
              {
                type: "text",
                text: `User submitted order ${order.orderId} via OrderForm widget for ${order.customerName} (total ${order.orderTotal}).`,
              },
            ],
          });
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit order.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="panel">
      <div className="header">
        <div>
          <h2 className="title">Create New Order</h2>
          <p className="sub">Company: {data.organizationId}</p>
        </div>
        <span className="badge pending">Transactional</span>
      </div>

      {error && <div className="alert error">{error}</div>}
      {created && (
        <div className="alert ok">
          Created order <code>{created.orderId}</code> for {created.customerName} (
          {created.status}) — Total: <strong>{created.orderTotal.toFixed(2)}</strong>
        </div>
      )}

      <form onSubmit={handleSubmit} className="form-grid">
        <div>
          <label className="sub" htmlFor="cust-select">
            Customer
          </label>
          <select
            id="cust-select"
            style={{ width: "100%", marginTop: 4 }}
            value={activeCustomerId}
            onChange={(e) => setCustomerId(e.target.value)}
          >
            {customers.map((c) => (
              <option key={c.customerId} value={c.customerId}>
                {c.name} ({c.city})
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="sub" htmlFor="status-select">
            Status
          </label>
          <select
            id="status-select"
            style={{ width: "100%", marginTop: 4 }}
            value={status}
            onChange={(e) => setStatus(e.target.value as "pending" | "fulfilled")}
          >
            <option value="pending">pending</option>
            <option value="fulfilled">fulfilled</option>
          </select>
        </div>

        <div>
          <div className="header" style={{ marginBottom: 4 }}>
            <span className="sub">Line Items</span>
            <button
              type="button"
              onClick={() =>
                setLines((prev) => [
                  ...prev,
                  { productId: products[0]?.productId ?? "", quantity: 1 },
                ])
              }
            >
              + Add Line
            </button>
          </div>
          {resolvedLines.map((line, idx) => (
            <div key={idx} className="item-row" style={{ marginBottom: 6 }}>
              <select
                value={line.productId}
                onChange={(e) =>
                  setLines((prev) =>
                    prev.map((p, i) =>
                      i === idx ? { ...p, productId: e.target.value } : p
                    )
                  )
                }
              >
                {products.map((p) => (
                  <option key={p.productId} value={p.productId}>
                    {p.sku} — {p.name} ({p.catalogPrice.toFixed(2)})
                  </option>
                ))}
              </select>
              <input
                type="number"
                min={1}
                max={10000}
                value={line.quantity}
                onChange={(e) =>
                  setLines((prev) =>
                    prev.map((p, i) =>
                      i === idx
                        ? { ...p, quantity: Math.max(1, Number(e.target.value) || 1) }
                        : p
                    )
                  )
                }
              />
              <button
                type="button"
                disabled={resolvedLines.length <= 1}
                onClick={() =>
                  setLines((prev) => prev.filter((_, i) => i !== idx))
                }
              >
                ×
              </button>
            </div>
          ))}
        </div>

        <div className="footer">
          <strong>Estimated Total: {estimatedTotal.toFixed(2)}</strong>
          <button type="submit" className="primary" disabled={submitting}>
            {submitting ? "Submitting..." : "Create Order"}
          </button>
        </div>
      </form>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrderFormApp />);
