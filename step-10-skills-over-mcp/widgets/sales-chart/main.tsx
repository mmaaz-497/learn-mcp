/**
 * SalesChart: the screen for get_sales_summary.
 *
 * A horizontal bar per group (month, product or customer), its length
 * proportional to revenue. Plain HTML bars, no chart library: a library would
 * add tens of kilobytes to every load of this widget for a picture this
 * simple, and HTML bars stay readable by screen readers and in any theme.
 *
 * Read-only: it shows the result and asks nothing of the user, so the model
 * can keep talking about the same numbers while it is on screen.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { useToolResult } from "../shared/useToolResult";
import "../shared/styles.css";

interface Row {
  group_key: string;
  orders: number;
  units: number;
  revenue: string;
}

interface Summary {
  by: "month" | "product" | "customer";
  rows: Row[];
}

const money = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });

function SalesChart() {
  const { data, error } = useToolResult<Summary>("Stockroom sales chart");

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading sales…</p>;

  // The server sends months newest first; a trend reads left to right in time,
  // so the chart shows them oldest first. Products and customers stay ranked.
  const rows = data.by === "month" ? [...data.rows].reverse() : data.rows;
  const max = Math.max(...rows.map((r) => Number(r.revenue)), 1);
  const total = rows.reduce((sum, r) => sum + Number(r.revenue), 0);

  return (
    <main>
      <h1>Sales by {data.by}</h1>
      <p className="muted">
        {rows.length} {data.by}
        {rows.length === 1 ? "" : "s"}, revenue {money.format(total)} in total
      </p>
      <ul className="bars" aria-label={`Revenue by ${data.by}`}>
        {rows.map((row) => {
          const revenue = Number(row.revenue);
          return (
            <li key={row.group_key}>
              <span className="label" title={row.group_key}>{row.group_key}</span>
              <span className="track" aria-hidden="true">
                <span className="bar" style={{ width: `${(revenue / max) * 100}%` }} />
              </span>
              <span className="value">
                {money.format(revenue)}
                <span className="muted"> · {row.orders} orders</span>
              </span>
            </li>
          );
        })}
      </ul>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
