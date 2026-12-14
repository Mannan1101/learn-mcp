import { Client } from "pg";
import type { TenantContext } from "./tenant";

export const DEMO_ORG_ID = "org_stockroom_demo";

export function sanitizeDbError(err: unknown): Error {
  if (err && typeof err === "object") {
    const pgErr = err as { code?: string };
    const code = typeof pgErr.code === "string" ? pgErr.code : undefined;
    if (code === "42501") {
      return new Error("Database permission or row-level security check denied the operation.");
    }
    if (code === "23505") {
      return new Error("Duplicate record conflict prevented the write.");
    }
    if (code === "23503") {
      return new Error("Referenced customer or product does not exist for this company.");
    }
    if (code === "23514") {
      return new Error("Input violated a database value constraint.");
    }
    if (err instanceof Error) {
      return new Error(
        err.message.replace(/postgres(ql)?:\/\/[^\s]+/gi, "[redacted-db-url]")
      );
    }
  }
  return new Error("Database operation failed.");
}

/**
 * Tenant router: maps the resolved TenantContext to the appropriate Hyperdrive
 * binding (`HYPERDRIVE` for shared tier, `ENTERPRISE_HYPERDRIVE` for dedicated).
 * Tools never branch on tier or choose a connection string themselves.
 */
export function resolveTenantConnectionString(
  env: Env,
  ctx: Pick<TenantContext, "dbBinding" | "tier">
): string {
  const conn =
    ctx.dbBinding === "ENTERPRISE_HYPERDRIVE"
      ? env.ENTERPRISE_HYPERDRIVE?.connectionString
      : env.HYPERDRIVE?.connectionString;

  if (!conn) {
    throw new Error(
      `Hyperdrive binding "${ctx.dbBinding}" is missing or has no connectionString.`
    );
  }
  return conn;
}

export async function withPgClient<T>(
  connectionString: string,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  if (!connectionString || connectionString.includes("ep-example")) {
    throw new Error(
      "Hyperdrive connection string is not configured. Check wrangler.jsonc or .dev.vars."
    );
  }

  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres client error:", err.message);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch((err: unknown) => {
      console.error(
        "Postgres client close error:",
        err instanceof Error ? err.message : "unknown"
      );
    });
  }
}

/**
 * Execute queries for one company inside a transaction with transaction-local
 * `set_config('app.tenant_id', $1, true)` so pooled connections never leak tenant
 * state across requests.
 */
export async function forTenantConnection<T>(
  connectionString: string,
  orgId: string,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const cleanOrgId = orgId.trim();
  if (!cleanOrgId) {
    throw new Error("Tenant context missing orgId; failing closed.");
  }

  return withPgClient(connectionString, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        cleanOrgId,
      ]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

/**
 * Primary data-layer entrypoint used by every MCP tool and resource. Routes via
 * `resolveTenantConnectionString(env, ctx)` and scopes the transaction via `set_config`.
 */
export async function forTenant<T>(
  env: Env,
  ctx: Pick<TenantContext, "orgId" | "tier" | "dbBinding">,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const connectionString = resolveTenantConnectionString(env, ctx);
  return forTenantConnection(connectionString, ctx.orgId, fn);
}

interface DemoSnapshot {
  flatSales: Array<{
    order_id: string;
    order_date: string;
    order_status: string;
    customer_id: string;
    customer_name: string;
    customer_email: string;
    customer_city: string;
    product_codes: string;
    product_names: string;
    category_name: string;
    category_tax_rate: string;
    unit_price: string;
    quantity: number;
  }>;
  categories: Array<{ category_id: string; name: string; tax_rate: string }>;
  customers: Array<{ customer_id: string; name: string; email: string; city: string }>;
  products: Array<{
    product_id: string;
    category_id: string;
    sku: string;
    name: string;
    catalog_price: string;
  }>;
  orders: Array<{
    order_id: string;
    customer_id: string;
    order_date: string;
    status: string;
  }>;
  orderItems: Array<{
    order_id: string;
    product_id: string;
    quantity: number;
    unit_price: string;
  }>;
}

async function loadDemoSnapshot(connectionString: string): Promise<DemoSnapshot> {
  return forTenantConnection(connectionString, DEMO_ORG_ID, async (client) => {
    const [flatSales, categories, customers, products, orders, orderItems] =
      await Promise.all([
        client.query<DemoSnapshot["flatSales"][number]>(
          `SELECT order_id, order_date::text AS order_date, order_status,
                  customer_id, customer_name, customer_email, customer_city,
                  product_codes, product_names, category_name, category_tax_rate::text,
                  unit_price::text, quantity
           FROM staging.flat_sales
           WHERE org_id = $1`,
          [DEMO_ORG_ID]
        ),
        client.query<DemoSnapshot["categories"][number]>(
          `SELECT category_id, name, tax_rate::text
           FROM categories
           WHERE org_id = $1`,
          [DEMO_ORG_ID]
        ),
        client.query<DemoSnapshot["customers"][number]>(
          `SELECT customer_id, name, email, city
           FROM customers
           WHERE org_id = $1`,
          [DEMO_ORG_ID]
        ),
        client.query<DemoSnapshot["products"][number]>(
          `SELECT product_id, category_id, sku, name, catalog_price::text
           FROM products
           WHERE org_id = $1`,
          [DEMO_ORG_ID]
        ),
        client.query<DemoSnapshot["orders"][number]>(
          `SELECT order_id, customer_id, order_date::text AS order_date, status
           FROM orders
           WHERE org_id = $1`,
          [DEMO_ORG_ID]
        ),
        client.query<DemoSnapshot["orderItems"][number]>(
          `SELECT order_id, product_id, quantity, unit_price::text
           FROM order_items
           WHERE org_id = $1`,
          [DEMO_ORG_ID]
        ),
      ]);

    return {
      flatSales: flatSales.rows,
      categories: categories.rows,
      customers: customers.rows,
      products: products.rows,
      orders: orders.rows,
      orderItems: orderItems.rows,
    };
  });
}

export async function copyDemoSalesToOrg(
  connectionString: string,
  targetOrgId: string
): Promise<void> {
  if (!targetOrgId || targetOrgId === DEMO_ORG_ID) return;

  const alreadySeeded = await forTenantConnection(
    connectionString,
    targetOrgId,
    async (client) => {
      const existing = await client.query<{ cnt: number }>(
        "SELECT COUNT(*)::int AS cnt FROM orders WHERE org_id = $1",
        [targetOrgId]
      );
      return (existing.rows[0]?.cnt ?? 0) > 0;
    }
  );
  if (alreadySeeded) return;

  const snapshot = await loadDemoSnapshot(connectionString);

  await forTenantConnection(connectionString, targetOrgId, async (client) => {
    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, order_id, order_date, order_status,
         customer_id, customer_name, customer_email, customer_city,
         product_codes, product_names, category_name, category_tax_rate,
         unit_price, quantity
       )
       SELECT $1, order_id, order_date::date, order_status,
              customer_id, customer_name, customer_email, customer_city,
              product_codes, product_names, category_name, category_tax_rate::numeric(5, 2),
              unit_price::numeric(10, 2), quantity
       FROM jsonb_to_recordset($2::jsonb) AS r(
         order_id text, order_date text, order_status text,
         customer_id text, customer_name text, customer_email text, customer_city text,
         product_codes text, product_names text, category_name text, category_tax_rate text,
         unit_price text, quantity integer
       )`,
      [targetOrgId, JSON.stringify(snapshot.flatSales)]
    );

    await client.query(
      `INSERT INTO categories (org_id, category_id, name, tax_rate)
       SELECT $1, category_id, name, tax_rate::numeric(5, 2)
       FROM jsonb_to_recordset($2::jsonb) AS r(category_id text, name text, tax_rate text)
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [targetOrgId, JSON.stringify(snapshot.categories)]
    );

    await client.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM jsonb_to_recordset($2::jsonb) AS r(customer_id text, name text, email text, city text)
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [targetOrgId, JSON.stringify(snapshot.customers)]
    );

    await client.query(
      `INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price)
       SELECT $1, product_id, category_id, sku, name, catalog_price::numeric(10, 2)
       FROM jsonb_to_recordset($2::jsonb) AS r(
         product_id text, category_id text, sku text, name text, catalog_price text
       )
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [targetOrgId, JSON.stringify(snapshot.products)]
    );

    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date::date, status
       FROM jsonb_to_recordset($2::jsonb) AS r(
         order_id text, customer_id text, order_date text, status text
       )
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [targetOrgId, JSON.stringify(snapshot.orders)]
    );

    await client.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, order_id, product_id, quantity, unit_price::numeric(10, 2)
       FROM jsonb_to_recordset($2::jsonb) AS r(
         order_id text, product_id text, quantity integer, unit_price text
       )
       ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
      [targetOrgId, JSON.stringify(snapshot.orderItems)]
    );

    await client.query(
      `INSERT INTO company_settings (org_id) VALUES ($1)
       ON CONFLICT (org_id) DO NOTHING`,
      [targetOrgId]
    );
  });
}
