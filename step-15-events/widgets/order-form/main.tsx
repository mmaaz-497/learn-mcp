/**
 * OrderForm: the screen for open_order_form.
 *
 * open_order_form gives this widget the company's customers and catalogue.
 * The user fills in the order and presses Save, and the widget calls
 * create_order back through the host (app.callServerTool). That is the
 * two-way part of MCP Apps: the widget is not only a display, it can act.
 *
 * Why it is still safe:
 * - The call goes through the host to our /mcp endpoint with the signed-in
 *   user's token. create_order resolves the company from that token, as it
 *   does for the model, and row-level security confines the write. The form
 *   sends no company id and could not choose one if it tried.
 * - create_order validates everything again (customer exists, exact product
 *   names, quantities). The checks here are only for quick feedback.
 * - Save is disabled while a save is running and after it succeeds, so a
 *   double click cannot record the same order twice (create_order is not
 *   idempotent).
 */
import { StrictMode, useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { textOf, useToolResult } from "../shared/useToolResult";
import "../shared/styles.css";

interface FormData {
  customers: { name: string; email: string }[];
  products: { name: string; list_price: string }[];
  preselectedCustomer: string | null;
  today: string;
}

interface Line {
  product: string;
  quantity: number;
}

interface Saved {
  orderRef: string;
  customer: string;
  lines: number;
  total: number;
}

const money = new Intl.NumberFormat("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function OrderForm() {
  const { app, data, error } = useToolResult<FormData>("Stockroom order form");
  const [customer, setCustomer] = useState("");
  const [orderDate, setOrderDate] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState<Saved | null>(null);

  // Fill the defaults once the lists arrive.
  useEffect(() => {
    if (!data) return;
    setCustomer(data.preselectedCustomer ?? "");
    setOrderDate(data.today);
  }, [data]);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading the order form…</p>;

  const price = (name: string) => Number(data.products.find((p) => p.name === name)?.list_price ?? 0);
  const estimate = lines.reduce((sum, l) => sum + price(l.product) * l.quantity, 0);
  const chosen = lines.map((l) => l.product).filter(Boolean);
  const hasDuplicate = new Set(chosen).size !== chosen.length;
  const complete = customer !== "" && orderDate !== "" && lines.every((l) => l.product !== "" && l.quantity >= 1);

  function updateLine(index: number, change: Partial<Line>) {
    setLines((all) => all.map((line, i) => (i === index ? { ...line, ...change } : line)));
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!app || !complete || hasDuplicate || saving || saved) return;
    setSaving(true);
    setSaveError(null);
    try {
      const result = await app.callServerTool({
        name: "create_order",
        arguments: { customer, orderDate, lines },
      });
      if (result.isError) {
        // create_order's own message, written to be acted on.
        setSaveError(textOf(result) || "The order was not saved.");
        return;
      }
      const order = result.structuredContent as unknown as Saved;
      setSaved(order);
      // Tell the model quietly what happened, so if the user asks about it
      // next, the model knows the order exists without a visible chat message.
      await app
        .updateModelContext({
          content: [
            {
              type: "text",
              text: `The user saved order ${order.orderRef} for ${order.customer} from the order form: ${order.lines} line(s), total ${order.total}.`,
            },
          ],
        })
        .catch(() => undefined); // A host without this feature still saved the order.
    } catch {
      setSaveError("Could not reach the server. Nothing was saved; try again.");
    } finally {
      setSaving(false);
    }
  }

  function startAnother() {
    setSaved(null);
    setSaveError(null);
    setLines([{ product: "", quantity: 1 }]);
  }

  if (saved) {
    return (
      <main>
        <h1>Order saved</h1>
        <p className="success" role="status">
          {saved.orderRef} for {saved.customer}: {saved.lines} line{saved.lines === 1 ? "" : "s"}, total{" "}
          {money.format(saved.total)}
        </p>
        <button onClick={startAnother}>Enter another order</button>
      </main>
    );
  }

  return (
    <main>
      <h1>New order</h1>
      <form onSubmit={save} className="form">
        <label>
          Customer
          <select value={customer} onChange={(e) => setCustomer(e.target.value)} required>
            <option value="">Choose a customer…</option>
            {data.customers.map((c) => (
              <option key={c.email} value={c.email}>
                {c.name}
              </option>
            ))}
          </select>
        </label>

        <label>
          Order date
          <input type="date" value={orderDate} onChange={(e) => setOrderDate(e.target.value)} required />
        </label>

        <fieldset>
          <legend>Products</legend>
          {lines.map((line, index) => (
            <div className="line" key={index}>
              <select
                aria-label={`Product, line ${index + 1}`}
                value={line.product}
                onChange={(e) => updateLine(index, { product: e.target.value })}
                required
              >
                <option value="">Choose a product…</option>
                {data.products.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name} ({money.format(Number(p.list_price))})
                  </option>
                ))}
              </select>
              <input
                aria-label={`Quantity, line ${index + 1}`}
                type="number"
                min={1}
                max={10000}
                value={line.quantity}
                onChange={(e) => updateLine(index, { quantity: Math.max(1, Math.floor(Number(e.target.value) || 1)) })}
              />
              <button
                type="button"
                aria-label={`Remove line ${index + 1}`}
                onClick={() => setLines((all) => all.filter((_, i) => i !== index))}
                disabled={lines.length === 1}
              >
                ✕
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() => setLines((all) => [...all, { product: "", quantity: 1 }])}
            disabled={lines.length >= 50}
          >
            Add a product
          </button>
        </fieldset>

        {hasDuplicate && <p className="error">Each product may appear only once. Add the quantities together instead.</p>}
        {saveError && <p className="error" role="alert">{saveError}</p>}

        <div className="actions">
          <span className="muted">About {money.format(estimate)} at today's list prices</span>
          <button type="submit" className="primary" disabled={!complete || hasDuplicate || saving}>
            {saving ? "Saving…" : "Save order"}
          </button>
        </div>
      </form>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
