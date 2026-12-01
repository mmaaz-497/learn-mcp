/**
 * TaskStatus: the screen for generate_sales_report and get_report_status.
 *
 * While the report is being built it shows the status and a progress bar
 * (orders read of orders counted); once it is built it shows the totals.
 *
 * It keeps itself up to date by calling get_report_status every few seconds
 * through the host (app.callServerTool), with the same signed-in user's
 * token, so the server checks the company and the user again on every call.
 * That works the same in a client with Tasks, where the host also polls
 * tasks/get, and in one without, where this widget is the only thing polling.
 * The widget never sends a company id: it has none to send.
 */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { textOf, useToolResult } from "../shared/useToolResult";
import "../shared/styles.css";

interface Summary {
  orders: number;
  revenue: number;
  byMonth: { month: string; orders: number; revenue: number }[];
  topProducts: { product: string; quantity: number; revenue: number }[];
}

/** get_report_status's structuredContent, or the first answer of generate_sales_report. */
interface Report {
  reportId?: string;
  from: string;
  to: string;
  status: string;
  currentStep?: string;
  orderCount?: number | null;
  ordersRead?: number;
  refusedReason?: string | null;
  cancelReason?: string | null;
  error?: string | null;
  summary?: Summary | null;
  /** Only in the fallback's first answer, before the user has confirmed. */
  needsConfirmation?: boolean;
  months?: number;
}

/** Statuses that will still change on their own. */
const MOVING = new Set(["running", "awaiting_confirmation"]);
const POLL_MS = 3000;
/** Stop after about five minutes; the model can always check again. */
const MAX_POLLS = 100;

const money = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });

function TaskStatus() {
  const { app, data, error } = useToolResult<Report>("Stockroom report status");
  const [report, setReport] = useState<Report | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);

  // A new tool result replaces whatever the widget was showing.
  useEffect(() => setReport(data), [data]);

  const reportId = report?.reportId;
  const moving = report ? MOVING.has(report.status) : false;

  useEffect(() => {
    if (!app || !reportId || !moving) return;
    let polls = 0;
    const timer = setInterval(async () => {
      polls += 1;
      if (polls > MAX_POLLS) return clearInterval(timer);
      try {
        const result = await app.callServerTool({ name: "get_report_status", arguments: { reportId } });
        if (result.isError) {
          setPollError(textOf(result));
          clearInterval(timer);
          return;
        }
        setReport(result.structuredContent as unknown as Report);
      } catch {
        // A dropped poll is not worth showing; the next one will try again.
      }
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [app, reportId, moving]);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!report) return <p className="muted">Starting the report…</p>;

  if (report.needsConfirmation) {
    return (
      <main>
        <h1>Sales report {report.from} to {report.to}</h1>
        <p>This report covers {report.months} months. Nothing has started yet: confirm in the chat to build it.</p>
      </main>
    );
  }

  const total = report.orderCount ?? 0;
  const read = report.ordersRead ?? 0;
  const percent = total > 0 ? Math.min(100, Math.round((read / total) * 100)) : report.status === "running" ? 5 : 100;
  const summary = report.summary ?? null;
  const stopped = report.refusedReason ?? report.cancelReason ?? report.error ?? null;

  return (
    <main>
      <h1>Sales report {report.from} to {report.to}</h1>
      <p className="muted">
        {report.status.replaceAll("_", " ")}
        {report.currentStep ? ` · ${report.currentStep}` : ""}
      </p>

      {MOVING.has(report.status) && (
        <>
          <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <span style={{ width: `${percent}%` }} />
          </div>
          {total > 0 && <p className="muted">{read} of {total} orders read</p>}
          {report.status === "awaiting_confirmation" && <p>Waiting for you to confirm this large report.</p>}
        </>
      )}

      {stopped && <p className="error" role="alert">{stopped}</p>}
      {pollError && <p className="error" role="alert">{pollError}</p>}

      {summary && (
        <>
          <p>
            <strong>{money.format(summary.revenue)}</strong> revenue from <strong>{summary.orders}</strong> orders
          </p>
          <ul className="bars" aria-label="Revenue by month">
            {summary.byMonth.map((m) => {
              const max = Math.max(...summary.byMonth.map((x) => x.revenue), 1);
              return (
                <li key={m.month}>
                  <span className="label">{m.month}</span>
                  <span className="track" aria-hidden="true">
                    <span className="bar" style={{ width: `${(m.revenue / max) * 100}%` }} />
                  </span>
                  <span className="value">{money.format(m.revenue)}</span>
                </li>
              );
            })}
          </ul>
          <h1>Top products</h1>
          <ul className="bars">
            {summary.topProducts.map((p) => (
              <li key={p.product}>
                <span className="label" title={p.product}>{p.product}</span>
                <span className="muted">{p.quantity} sold</span>
                <span className="value">{money.format(p.revenue)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
