/**
 * OrdersTable: the screen for list_orders.
 *
 * The host renders this when the model calls list_orders, and hands it the
 * tool's structuredContent: one page of orders and a nextCursor.
 *
 * "Show more" is the widget calling a tool back through the host
 * (app.callServerTool). The call goes to the same /mcp endpoint with the same
 * signed-in user's token, so the server resolves the company from the token
 * again, exactly as for a call the model makes. The widget never sends a
 * company id: it has none to send.
 */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { textOf, useToolResult } from "../shared/useToolResult";
import "../shared/styles.css";

interface Order {
  order_ref: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  total: string;
}

interface OrdersPage {
  orders: Order[];
  nextCursor: string | null;
}

const money = new Intl.NumberFormat("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function OrdersTable() {
  const { app, input, data, error } = useToolResult<OrdersPage>("Stockroom orders table");
  // Rows already shown. Page 1 comes from the host; later pages from our own calls.
  const [orders, setOrders] = useState<Order[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  // A new result from the host (the model called list_orders again) replaces
  // the table instead of being appended to the old one.
  useEffect(() => {
    if (!data) return;
    setOrders(data.orders);
    setCursor(data.nextCursor);
    setMoreError(null);
  }, [data]);

  async function showMore() {
    if (!app || !cursor) return;
    setLoading(true);
    setMoreError(null);
    try {
      // Same filters the model chose, plus the cursor for the next page.
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: { ...input, cursor },
      });
      if (result.isError) {
        setMoreError(textOf(result) || "Could not load more orders.");
        return;
      }
      const page = result.structuredContent as unknown as OrdersPage;
      setOrders((shown) => [...shown, ...page.orders]);
      setCursor(page.nextCursor);
    } catch {
      setMoreError("Could not reach the server. Try again in a moment.");
    } finally {
      setLoading(false);
    }
  }

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading orders…</p>;

  return (
    <main>
      <h1>Orders</h1>
      <p className="muted">
        {orders.length} order{orders.length === 1 ? "" : "s"} shown, newest first
      </p>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Date</th>
              <th scope="col">Customer</th>
              <th scope="col">City</th>
              <th scope="col" className="num">Lines</th>
              <th scope="col" className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <tr key={order.order_ref}>
                <td className="mono">{order.order_ref}</td>
                <td>{order.order_date}</td>
                <td>{order.customer}</td>
                <td>{order.city}</td>
                <td className="num">{order.lines}</td>
                <td className="num">{money.format(Number(order.total))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {moreError && <p className="error" role="alert">{moreError}</p>}
      {cursor && (
        <p>
          <button onClick={showMore} disabled={loading}>
            {loading ? "Loading…" : "Show more"}
          </button>
        </p>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
