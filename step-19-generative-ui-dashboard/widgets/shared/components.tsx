/**
 * Step 19: THE WIDGET LIBRARY.
 *
 * Small, plain components that every screen is built from: the sales chart,
 * the orders table and the dashboard all draw with these, so they look and
 * behave the same everywhere. Each takes simple props (rows of plain values),
 * never a tool result, so a component does not care which tool fed it.
 *
 *   KpiCards     headline numbers, with the change against the period before
 *   BarChart     horizontal bars, one per label (months, products, customers)
 *   DataTable    columns + rows, scrolls sideways inside the widget
 *   StatusPanel  a background job's progress (an import, a report)
 *   Panel        the frame around one part of the dashboard
 *
 * UNTRUSTED TEXT (book lesson 20.7). Customer names, product names, order notes
 * and the dashboard title are text other people wrote. Every one is rendered
 * as a React text child, which React escapes, so a customer called
 * "<img onerror=...>" shows as those characters and never runs.
 * dangerouslySetInnerHTML is not used anywhere in the widgets: keep it that way.
 */
import type { ReactNode } from "react";

export const money = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
export const money2 = new Intl.NumberFormat("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function Panel({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className="panel" aria-label={title}>
      <h2>{title}</h2>
      {note && <p className="muted">{note}</p>}
      {children}
    </section>
  );
}

export interface Kpi {
  label: string;
  value: string;
  /** Percent change against the previous period; null when there is nothing to compare with. */
  change: number | null;
}

export function KpiCards({ items }: { items: Kpi[] }) {
  return (
    <div className="kpis">
      {items.map((k) => (
        <div className="kpi" key={k.label}>
          <span className="muted">{k.label}</span>
          <strong>{k.value}</strong>
          {k.change !== null && (
            <span className={k.change >= 0 ? "success" : "error"}>
              {k.change >= 0 ? "▲" : "▼"} {Math.abs(k.change).toFixed(1)}%
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

export interface Bar {
  label: string;
  value: number;
  /** Shown after the value, e.g. "12 orders". */
  detail?: string;
  /** Drawn hatched: a projected value, not a measured one. */
  estimate?: boolean;
}

export function BarChart({ bars, label }: { bars: Bar[]; label: string }) {
  const max = Math.max(...bars.map((b) => b.value), 1);
  return (
    <ul className="bars" aria-label={label}>
      {bars.map((b) => (
        <li key={b.label}>
          <span className="label" title={b.label}>{b.label}</span>
          <span className="track" aria-hidden="true">
            <span className={b.estimate ? "bar estimate" : "bar"} style={{ width: `${(b.value / max) * 100}%` }} />
          </span>
          <span className="value">
            {money.format(b.value)}
            {b.estimate && <span className="muted"> · estimate</span>}
            {b.detail && <span className="muted"> · {b.detail}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

export interface Column<Row> {
  header: string;
  cell: (row: Row) => ReactNode;
  numeric?: boolean;
  mono?: boolean;
}

export function DataTable<Row>({ columns, rows, rowKey }: { columns: Column<Row>[]; rows: Row[]; rowKey: (row: Row) => string }) {
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            {columns.map((c) => (
              <th scope="col" key={c.header} className={c.numeric ? "num" : undefined}>{c.header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={rowKey(row)}>
              {columns.map((c) => (
                <td key={c.header} className={[c.numeric ? "num" : "", c.mono ? "mono" : ""].join(" ").trim() || undefined}>
                  {c.cell(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function StatusPanel({ status, done, total, lines }: { status: string; done: number; total: number | null; lines: string[] }) {
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  return (
    <div>
      <p>
        <span className="pill">{status}</span>
        {total !== null && <span className="muted"> {done} of {total}</span>}
      </p>
      {total !== null && (
        <div className="progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ width: `${pct}%` }} />
        </div>
      )}
      {lines.map((line) => (
        <p className="muted" key={line}>{line}</p>
      ))}
    </div>
  );
}
