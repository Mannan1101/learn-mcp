import { Client } from "pg";

/**
 * Create a request-scoped node-postgres Client against Neon, attach an error
 * listener so dropped sockets are logged instead of crashing the isolate,
 * execute `fn`, and always close the connection cleanly.
 */
export async function withNeonClient<T>(
  databaseUrl: string,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  if (!databaseUrl || databaseUrl.includes("ep-example")) {
    throw new Error(
      "DATABASE_URL is not configured. Set your Neon connection string with `wrangler secret put DATABASE_URL` (or in `.dev.vars` locally)."
    );
  }

  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (err) => {
    console.error("Neon pg client error:", err.message);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch((err: unknown) => {
      console.error("Neon pg client close error:", err);
    });
  }
}

export const DEMO_ORG_ID = "org_stockroom_demo";

/**
 * Copy the seeded demo dataset (staging.flat_sales + 3NF sales tables) into a
 * target company ID idempotently so a newly signed-in user sees Stockroom's
 * sample sales history and anomalies under their own org_id.
 */
export async function copyDemoSalesToOrg(
  client: Client,
  targetOrgId: string
): Promise<void> {
  if (!targetOrgId || targetOrgId === DEMO_ORG_ID) return;

  await client.query("BEGIN");
  try {
    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, order_id, order_date, order_status,
         customer_id, customer_name, customer_email, customer_city,
         product_codes, product_names, category_name, category_tax_rate,
         unit_price, quantity
       )
       SELECT
         $1, order_id, order_date, order_status,
         customer_id, customer_name, customer_email, customer_city,
         product_codes, product_names, category_name, category_tax_rate,
         unit_price, quantity
       FROM staging.flat_sales
       WHERE org_id = $2
         AND NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1)`,
      [targetOrgId, DEMO_ORG_ID]
    );

    await client.query(
      `INSERT INTO categories (org_id, category_id, name, tax_rate)
       SELECT $1, category_id, name, tax_rate
       FROM categories WHERE org_id = $2
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

    await client.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM customers WHERE org_id = $2
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

    await client.query(
      `INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price)
       SELECT $1, product_id, category_id, sku, name, catalog_price
       FROM products WHERE org_id = $2
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date, status
       FROM orders WHERE org_id = $2
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

    await client.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, order_id, product_id, quantity, unit_price
       FROM order_items WHERE org_id = $2
       ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
