export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "order_status_breakdown",
  "average_order_value",
  "repeat_customers",
  "price_changes_preserved",
  "recent_orders",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const DESIGN_COMPARISONS = [
  "customer_cities",
  "product_prices",
  "total_revenue",
  "order_line_count",
] as const;

export type DesignComparison = (typeof DESIGN_COMPARISONS)[number];

export const ORDER_STATUSES = ["pending", "fulfilled", "cancelled"] as const;
export const SUMMARY_GROUP_BY = ["month", "product", "customer"] as const;
export const CURRENCY_CODES = ["PKR", "USD", "AED", "EUR", "GBP"] as const;

export const BUSINESS_SQL: Record<BusinessQuestion, { sql: string; usesLimit: boolean }> = {
  monthly_revenue: {
    usesLimit: true,
    sql: `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
                 COUNT(DISTINCT o.order_id)::int AS order_count,
                 ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
          FROM orders o
          JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE o.org_id = $1 AND o.status = 'fulfilled'
          GROUP BY 1
          ORDER BY 1 DESC
          LIMIT $2`,
  },
  top_products: {
    usesLimit: true,
    sql: `SELECT p.sku, p.name AS product_name, c.name AS category,
                 SUM(oi.quantity)::int AS units_sold,
                 ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
          FROM order_items oi
          JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
          JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE o.org_id = $1 AND o.status = 'fulfilled'
          GROUP BY p.sku, p.name, c.name
          ORDER BY revenue DESC
          LIMIT $2`,
  },
  best_customers: {
    usesLimit: true,
    sql: `SELECT cu.customer_id, cu.name AS customer_name, cu.city,
                 COUNT(DISTINCT o.order_id)::int AS order_count,
                 ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS total_spent
          FROM customers cu
          JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
          JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE cu.org_id = $1 AND o.status = 'fulfilled'
          GROUP BY cu.customer_id, cu.name, cu.city
          ORDER BY total_spent DESC
          LIMIT $2`,
  },
  revenue_by_category: {
    usesLimit: true,
    sql: `SELECT c.name AS category, c.tax_rate::float8 AS tax_rate,
                 SUM(oi.quantity)::int AS units_sold,
                 ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
          FROM categories c
          JOIN products p ON p.org_id = c.org_id AND p.category_id = c.category_id
          JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
          JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
          WHERE c.org_id = $1 AND o.status = 'fulfilled'
          GROUP BY c.name, c.tax_rate
          ORDER BY revenue DESC
          LIMIT $2`,
  },
  revenue_by_city: {
    usesLimit: true,
    sql: `SELECT cu.city,
                 COUNT(DISTINCT cu.customer_id)::int AS customers,
                 COUNT(DISTINCT o.order_id)::int AS orders,
                 ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
          FROM customers cu
          JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
          JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE cu.org_id = $1 AND o.status = 'fulfilled'
          GROUP BY cu.city
          ORDER BY revenue DESC
          LIMIT $2`,
  },
  order_status_breakdown: {
    usesLimit: false,
    sql: `SELECT o.status,
                 COUNT(DISTINCT o.order_id)::int AS order_count,
                 ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS gross_value
          FROM orders o
          JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE o.org_id = $1
          GROUP BY o.status
          ORDER BY order_count DESC`,
  },
  average_order_value: {
    usesLimit: false,
    sql: `SELECT COUNT(*)::int AS fulfilled_orders,
                 ROUND(AVG(order_total), 2)::float8 AS avg_order_value,
                 ROUND(MIN(order_total), 2)::float8 AS min_order_value,
                 ROUND(MAX(order_total), 2)::float8 AS max_order_value
          FROM (
            SELECT o.order_id, SUM(oi.quantity * oi.unit_price) AS order_total
            FROM orders o
            JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
            WHERE o.org_id = $1 AND o.status = 'fulfilled'
            GROUP BY o.order_id
          ) totals`,
  },
  repeat_customers: {
    usesLimit: true,
    sql: `SELECT cu.customer_id, cu.name, cu.city,
                 COUNT(DISTINCT o.order_id)::int AS fulfilled_orders
          FROM customers cu
          JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
          WHERE cu.org_id = $1 AND o.status = 'fulfilled'
          GROUP BY cu.customer_id, cu.name, cu.city
          HAVING COUNT(DISTINCT o.order_id) > 1
          ORDER BY fulfilled_orders DESC, cu.name ASC
          LIMIT $2`,
  },
  price_changes_preserved: {
    usesLimit: true,
    sql: `SELECT p.sku, p.name AS product_name,
                 p.catalog_price::float8 AS current_catalog_price,
                 oi.unit_price::float8 AS historical_sale_price,
                 o.order_id, o.order_date::text AS order_date
          FROM order_items oi
          JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
          JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          WHERE oi.org_id = $1 AND oi.unit_price <> p.catalog_price
          ORDER BY o.order_date ASC
          LIMIT $2`,
  },
  recent_orders: {
    usesLimit: true,
    sql: `SELECT o.order_id, o.order_date::text AS order_date, o.status,
                 cu.name AS customer_name, cu.city,
                 ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS order_total
          FROM orders o
          JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE o.org_id = $1
          GROUP BY o.order_id, o.order_date, o.status, cu.name, cu.city
          ORDER BY o.order_date DESC, o.order_id DESC
          LIMIT $2`,
  },
};

export const LIST_ORDERS_SQL = `
  SELECT o.order_id,
         o.order_date::text AS order_date,
         o.status,
         cu.customer_id,
         cu.name AS customer_name,
         cu.city AS customer_city,
         COUNT(oi.product_id)::int AS item_count,
         ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS order_total
  FROM orders o
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::text IS NULL OR o.status = $2)
    AND ($3::text IS NULL OR o.customer_id = $3)
    AND ($4::text IS NULL OR EXISTS (
          SELECT 1 FROM order_items f
          WHERE f.org_id = o.org_id AND f.order_id = o.order_id AND f.product_id = $4
        ))
    AND ($5::date IS NULL OR o.order_date >= $5::date)
    AND ($6::date IS NULL OR o.order_date <= $6::date)
    AND (
      $7::date IS NULL
      OR o.order_date < $7::date
      OR (o.order_date = $7::date AND o.order_id < $8::text)
    )
  GROUP BY o.order_id, o.order_date, o.status, cu.customer_id, cu.name, cu.city
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $9
`;

export const GET_ORDER_SQL = `
  SELECT o.order_id,
         o.order_date::text AS order_date,
         o.status,
         cu.customer_id,
         cu.name AS customer_name,
         cu.city AS customer_city
  FROM orders o
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  WHERE o.org_id = $1 AND o.order_id = $2
`;

export const GET_ORDER_ITEMS_SQL = `
  SELECT oi.product_id,
         p.sku,
         p.name AS product_name,
         oi.quantity,
         oi.unit_price::float8 AS unit_price,
         ROUND(oi.quantity * oi.unit_price, 2)::float8 AS line_total
  FROM order_items oi
  JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
  WHERE oi.org_id = $1 AND oi.order_id = $2
  ORDER BY oi.product_id ASC
`;

export const SUMMARY_TOTALS_SQL = `
  SELECT COUNT(DISTINCT o.order_id)::int AS order_count,
         COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
         ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS revenue
  FROM orders o
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::text = 'all' OR o.status = $2)
    AND ($3::date IS NULL OR o.order_date >= $3::date)
    AND ($4::date IS NULL OR o.order_date <= $4::date)
`;

export const SUMMARY_BY_GROUP_SQL: Record<(typeof SUMMARY_GROUP_BY)[number], string> = {
  month: `
    SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           SUM(oi.quantity)::int AS units_sold,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
    FROM orders o
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = $1
      AND ($2::text = 'all' OR o.status = $2)
      AND ($3::date IS NULL OR o.order_date >= $3::date)
      AND ($4::date IS NULL OR o.order_date <= $4::date)
    GROUP BY 1
    ORDER BY 1 DESC
    LIMIT $5
  `,
  product: `
    SELECT p.product_id,
           p.sku,
           p.name AS product_name,
           c.name AS category,
           SUM(oi.quantity)::int AS units_sold,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
    FROM orders o
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE o.org_id = $1
      AND ($2::text = 'all' OR o.status = $2)
      AND ($3::date IS NULL OR o.order_date >= $3::date)
      AND ($4::date IS NULL OR o.order_date <= $4::date)
    GROUP BY p.product_id, p.sku, p.name, c.name
    ORDER BY revenue DESC, p.product_id ASC
    LIMIT $5
  `,
  customer: `
    SELECT cu.customer_id,
           cu.name AS customer_name,
           cu.city,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           SUM(oi.quantity)::int AS units_sold,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
    FROM orders o
    JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = $1
      AND ($2::text = 'all' OR o.status = $2)
      AND ($3::date IS NULL OR o.order_date >= $3::date)
      AND ($4::date IS NULL OR o.order_date <= $4::date)
    GROUP BY cu.customer_id, cu.name, cu.city
    ORDER BY revenue DESC, cu.customer_id ASC
    LIMIT $5
  `,
};

export const COMPARE_SQL = {
  customer_cities_flat: `SELECT customer_id, customer_name,
            array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities_in_flat_table,
            COUNT(*)::int AS spreadsheet_rows
     FROM staging.flat_sales
     WHERE org_id = $1
     GROUP BY customer_id, customer_name
     HAVING COUNT(DISTINCT customer_city) > 1`,
  customer_cities_norm: `SELECT customer_id, name AS customer_name, city AS single_canonical_city
     FROM customers
     WHERE org_id = $1 AND customer_id = 'cust_kf'`,
  product_prices_flat: `SELECT product_codes, product_names,
            array_agg(DISTINCT unit_price::float8 ORDER BY unit_price::float8) AS prices_found
     FROM staging.flat_sales
     WHERE org_id = $1 AND product_codes = 'SKU-RICE5'
     GROUP BY product_codes, product_names`,
  product_prices_norm: `SELECT p.sku, p.name, p.catalog_price::float8 AS current_catalog_price,
            array_agg(DISTINCT oi.unit_price::float8 ORDER BY oi.unit_price::float8) AS historical_order_prices
     FROM products p
     JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
     WHERE p.org_id = $1 AND p.sku = 'SKU-RICE5'
     GROUP BY p.sku, p.name, p.catalog_price`,
  total_revenue_flat: `SELECT ROUND(SUM(unit_price * quantity), 2)::float8 AS flat_fulfilled_revenue,
            COUNT(*)::int AS flat_rows
     FROM staging.flat_sales
     WHERE org_id = $1 AND order_status = 'fulfilled'`,
  total_revenue_norm: `SELECT ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS normalized_fulfilled_revenue,
            COUNT(*)::int AS normalized_line_items
     FROM orders o
     JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND o.status = 'fulfilled'`,
  order_line_count_flat: `SELECT COUNT(*)::int AS flat_row_count,
          COUNT(*) FILTER (WHERE product_codes LIKE '%,%')::int AS multi_product_rows
     FROM staging.flat_sales
     WHERE org_id = $1`,
  order_line_count_norm: `SELECT COUNT(*)::int AS normalized_order_item_count
     FROM order_items
     WHERE org_id = $1`,
} as const;

export const CREATE_ORDER_CHECK_CUSTOMER_SQL =
  "SELECT customer_id, name FROM customers WHERE org_id = $1 AND customer_id = $2";
export const CREATE_ORDER_CHECK_PRODUCTS_SQL =
  "SELECT product_id, sku, name, catalog_price::float8 AS catalog_price FROM products WHERE org_id = $1 AND product_id = ANY($2)";
export const CREATE_ORDER_CHECK_DRAFT_SQL =
  "SELECT order_id, order_date::text AS order_date, status, customer_id FROM orders WHERE org_id = $1 AND draft_id = $2 LIMIT 1";
export const CREATE_ORDER_INSERT_ORDER_SQL =
  "INSERT INTO orders (org_id, order_id, customer_id, order_date, status, draft_id) VALUES ($1, $2, $3, $4::date, $5, $6)";
export const CREATE_ORDER_INSERT_ITEM_SQL =
  "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5)";

export const GET_COMPANY_SETTINGS_SQL = `
  SELECT org_id, currency, fiscal_year_start_month,
         high_value_order_threshold::float8 AS high_value_order_threshold
  FROM company_settings
  WHERE org_id = $1
`;

export const UPSERT_COMPANY_SETTINGS_SQL = `
  INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, high_value_order_threshold, updated_at)
  VALUES ($1, $2, $3, $4, now())
  ON CONFLICT (org_id) DO UPDATE SET
    currency = excluded.currency,
    fiscal_year_start_month = excluded.fiscal_year_start_month,
    high_value_order_threshold = excluded.high_value_order_threshold,
    updated_at = now()
  RETURNING org_id, currency, fiscal_year_start_month,
            high_value_order_threshold::float8 AS high_value_order_threshold
`;

export const SEARCH_SALES_POLICY_SQL = `
  SELECT pp.document_id,
         pd.title AS document_title,
         pd.source_name,
         pp.line_number,
         pp.passage_id,
         pp.content,
         ROUND((1 - (pp.embedding <=> $2::vector))::numeric, 4)::float8 AS similarity
  FROM policy_passages pp
  JOIN policy_documents pd
    ON pd.org_id = pp.org_id AND pd.document_id = pp.document_id
  WHERE pp.org_id = $1
  ORDER BY pp.embedding <=> $2::vector ASC
  LIMIT $3
`;

export const FIND_PRODUCTS_HYBRID_SQL = `
  SELECT p.product_id,
         p.sku,
         p.name,
         c.name AS category,
         p.description,
         p.catalog_price::float8 AS catalog_price,
         ROUND(
           GREATEST(
             COALESCE(1 - (p.description_embedding <=> $2::vector), 0),
             CASE WHEN upper(p.sku) = ANY($3::text[]) THEN 1.0 ELSE 0.0 END
           )::numeric,
           4
         )::float8 AS similarity,
         CASE WHEN upper(p.sku) = ANY($3::text[]) THEN 'exact_code' ELSE 'semantic' END AS match_type
  FROM products p
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = $1
    AND p.description_embedding IS NOT NULL
  ORDER BY similarity DESC, p.sku ASC
  LIMIT $4
`;

export const UPSERT_POLICY_DOCUMENT_SQL = `
  INSERT INTO policy_documents (org_id, document_id, title, source_name, embed_model, updated_at)
  VALUES ($1, $2, $3, $4, $5, now())
  ON CONFLICT (org_id, document_id) DO UPDATE SET
    title = excluded.title,
    source_name = excluded.source_name,
    embed_model = excluded.embed_model,
    updated_at = now()
`;

export const DELETE_POLICY_PASSAGES_SQL =
  "DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2";

export const INSERT_POLICY_PASSAGE_SQL = `
  INSERT INTO policy_passages (org_id, document_id, line_number, passage_id, content, embedding)
  VALUES ($1, $2, $3, $4, $5, $6::vector)
`;

export const LIST_FORM_CUSTOMERS_SQL =
  "SELECT customer_id, name, city FROM customers WHERE org_id = $1 ORDER BY name ASC";

export const LIST_FORM_PRODUCTS_SQL =
  "SELECT product_id, sku, name, catalog_price::float8 AS catalog_price FROM products WHERE org_id = $1 ORDER BY name ASC";

export const GET_COMPANY_PLAYBOOK_SQL = `
  SELECT org_id,
         sales_target,
         product_terms,
         sign_off_steps,
         updated_at::text AS updated_at
  FROM company_playbooks
  WHERE org_id = $1
`;

export const UPSERT_COMPANY_PLAYBOOK_SQL = `
  INSERT INTO company_playbooks (org_id, sales_target, product_terms, sign_off_steps, updated_at)
  VALUES ($1, $2, $3, $4, now())
  ON CONFLICT (org_id) DO UPDATE SET
    sales_target = excluded.sales_target,
    product_terms = excluded.product_terms,
    sign_off_steps = excluded.sign_off_steps,
    updated_at = now()
  RETURNING org_id,
            sales_target,
            product_terms,
            sign_off_steps,
            updated_at::text AS updated_at
`;

export const INSERT_IMPORT_SQL = `
  INSERT INTO imports (org_id, import_id, created_by_user_id, status, total_rows)
  VALUES ($1, $2, $3, 'queued', $4)
  RETURNING import_id, status, total_rows, created_at::text AS created_at
`;

export const GET_IMPORT_RECORD_SQL = `
  SELECT org_id, import_id, created_by_user_id, status, total_rows, rows_done, rows_failed, refusal_reason
  FROM imports
  WHERE org_id = $1 AND import_id = $2
`;

export const MARK_IMPORT_REFUSED_SQL = `
  UPDATE imports
  SET status = 'refused',
      refusal_reason = $3,
      updated_at = now(),
      completed_at = COALESCE(completed_at, now())
  WHERE org_id = $1 AND import_id = $2
`;

export const CHECK_IMPORT_CUSTOMERS_SQL =
  "SELECT customer_id FROM customers WHERE org_id = $1 AND customer_id = ANY($2)";

export const CHECK_IMPORT_PRODUCTS_BY_SKU_SQL =
  "SELECT product_id, sku, catalog_price::float8 AS catalog_price FROM products WHERE org_id = $1 AND sku = ANY($2)";

export const INSERT_IMPORT_ORDER_IDEMPOTENT_SQL = `
  INSERT INTO orders (org_id, order_id, customer_id, order_date, status, import_id, import_row_number)
  VALUES ($1, $2, $3, $4::date, $5, $6, $7)
  ON CONFLICT (org_id, import_id, import_row_number) WHERE import_id IS NOT NULL
  DO NOTHING
  RETURNING order_id
`;

export const CHECK_IMPORT_EXISTING_ORDER_ROW_SQL = `
  SELECT 1 AS exists_flag
  FROM orders
  WHERE org_id = $1 AND import_id = $2 AND import_row_number = $3
  LIMIT 1
`;

export const UPSERT_IMPORT_ROW_ERROR_SQL = `
  INSERT INTO import_row_errors (org_id, import_id, row_number, raw_summary, reason)
  VALUES ($1, $2, $3, $4, $5)
  ON CONFLICT (org_id, import_id, row_number) DO UPDATE SET
    raw_summary = excluded.raw_summary,
    reason = excluded.reason
`;

export const SYNC_IMPORT_PROGRESS_SQL = `
  UPDATE imports i
  SET rows_done = (
        SELECT COUNT(*)::int FROM orders o
        WHERE o.org_id = i.org_id AND o.import_id = i.import_id
      ),
      rows_failed = (
        SELECT COUNT(*)::int FROM import_row_errors e
        WHERE e.org_id = i.org_id AND e.import_id = i.import_id
      ),
      status = CASE
        WHEN i.status = 'refused' THEN 'refused'
        WHEN (
          (SELECT COUNT(*) FROM orders o WHERE o.org_id = i.org_id AND o.import_id = i.import_id) +
          (SELECT COUNT(*) FROM import_row_errors e WHERE e.org_id = i.org_id AND e.import_id = i.import_id)
        ) >= i.total_rows THEN
          CASE
            WHEN (SELECT COUNT(*) FROM import_row_errors e WHERE e.org_id = i.org_id AND e.import_id = i.import_id) > 0
              THEN 'completed_with_errors'
            ELSE 'completed'
          END
        ELSE 'processing'
      END,
      completed_at = CASE
        WHEN i.status = 'refused' THEN COALESCE(i.completed_at, now())
        WHEN (
          (SELECT COUNT(*) FROM orders o WHERE o.org_id = i.org_id AND o.import_id = i.import_id) +
          (SELECT COUNT(*) FROM import_row_errors e WHERE e.org_id = i.org_id AND e.import_id = i.import_id)
        ) >= i.total_rows THEN COALESCE(i.completed_at, now())
        ELSE NULL
      END,
      updated_at = now()
  WHERE i.org_id = $1 AND i.import_id = $2
`;

export const GET_USER_IMPORT_STATUS_SQL = `
  SELECT org_id,
         import_id,
         created_by_user_id,
         status,
         total_rows,
         rows_done,
         rows_failed,
         refusal_reason,
         created_at::text AS created_at,
         updated_at::text AS updated_at,
         completed_at::text AS completed_at
  FROM imports
  WHERE org_id = $1 AND created_by_user_id = $2 AND import_id = $3
`;

export const LIST_IMPORT_ROW_ERRORS_SQL = `
  SELECT row_number, raw_summary, reason
  FROM import_row_errors
  WHERE org_id = $1 AND import_id = $2
  ORDER BY row_number ASC
  LIMIT $3
`;

export const INIT_SALES_REPORT_SQL = `
  INSERT INTO sales_reports (
    org_id, run_id, created_by_user_id, report_year,
    start_date, end_date, status, current_step, progress_pct, status_message
  )
  VALUES ($1, $2, $3, $4, $5, $6, 'running', 'reading_sales_pages', $7, $8)
  ON CONFLICT (org_id, run_id) DO NOTHING
`;

export const UPDATE_SALES_REPORT_STEP_SQL = `
  UPDATE sales_reports
  SET status = $3,
      current_step = $4,
      progress_pct = $5,
      status_message = $6,
      updated_at = now()
  WHERE org_id = $1 AND run_id = $2
    AND status NOT IN ('published', 'cancelled', 'refused', 'failed')
`;

export const READ_REPORT_ORDERS_PAGE_SQL = `
  WITH page_orders AS (
    SELECT o.org_id, o.order_id, o.order_date, o.status, o.customer_id
    FROM orders o
    WHERE o.org_id = $1
      AND o.status = 'fulfilled'
      AND o.order_date >= $2::date
      AND o.order_date <= $3::date
      AND (
        $4::date IS NULL
        OR o.order_date > $4::date
        OR (o.order_date = $4::date AND o.order_id > $5::text)
      )
    ORDER BY o.order_date ASC, o.order_id ASC
    LIMIT $6
  )
  SELECT po.order_id,
         po.order_date::text AS order_date,
         cu.customer_id,
         cu.name AS customer_name,
         p.sku,
         p.name AS product_name,
         oi.quantity,
         oi.unit_price::float8 AS unit_price
  FROM page_orders po
  JOIN customers cu ON cu.org_id = po.org_id AND cu.customer_id = po.customer_id
  JOIN order_items oi ON oi.org_id = po.org_id AND oi.order_id = po.order_id
  JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
  ORDER BY po.order_date ASC, po.order_id ASC, p.sku ASC
`;

export const SAVE_DRAFT_SALES_REPORT_SQL = `
  INSERT INTO sales_reports (
    org_id, run_id, created_by_user_id, report_year, status, current_step, progress_pct, status_message,
    pages_processed, total_orders, total_units, total_revenue, summary_json, updated_at
  )
  VALUES (
    $1, $2, $3, $4, 'awaiting_approval', 'awaiting_approval', 85,
    'Aggregated sales data (85%). Waiting for company admin approval via approve_report.',
    $5, $6, $7, $8, $9::jsonb, now()
  )
  ON CONFLICT (org_id, run_id) DO UPDATE SET
    status = CASE WHEN sales_reports.status = 'published' THEN 'published' ELSE 'awaiting_approval' END,
    current_step = CASE WHEN sales_reports.status = 'published' THEN 'completed' ELSE 'awaiting_approval' END,
    progress_pct = CASE WHEN sales_reports.status = 'published' THEN 100 ELSE 85 END,
    status_message = CASE
      WHEN sales_reports.status = 'published' THEN 'Sales report published (100%).'
      ELSE 'Aggregated sales data (85%). Waiting for company admin approval via approve_report.'
    END,
    pages_processed = excluded.pages_processed,
    total_orders = excluded.total_orders,
    total_units = excluded.total_units,
    total_revenue = excluded.total_revenue,
    summary_json = excluded.summary_json,
    updated_at = now()
`;

export const PUBLISH_SALES_REPORT_SQL = `
  UPDATE sales_reports
  SET status = 'published',
      current_step = 'completed',
      progress_pct = 100,
      status_message = 'Sales report published (100%).',
      approved_by_user_id = $3,
      published_at = COALESCE(published_at, now()),
      updated_at = now()
  WHERE org_id = $1 AND run_id = $2
  RETURNING org_id, run_id, status, current_step, progress_pct, approved_by_user_id, published_at::text AS published_at
`;

export const MARK_SALES_REPORT_TERMINAL_SQL = `
  UPDATE sales_reports
  SET status = $3,
      current_step = $3,
      failure_reason = $4,
      status_message = $4,
      updated_at = now()
  WHERE org_id = $1 AND run_id = $2
`;

export const GET_SALES_REPORT_STATUS_SQL = `
  SELECT org_id,
         run_id,
         created_by_user_id,
         report_year,
         start_date,
         end_date,
         status,
         current_step,
         progress_pct,
         status_message,
         pages_processed,
         total_orders,
         total_units,
         total_revenue::float8 AS total_revenue,
         summary_json,
         approved_by_user_id,
         failure_reason,
         created_at::text AS created_at,
         updated_at::text AS updated_at,
         published_at::text AS published_at
  FROM sales_reports
  WHERE org_id = $1 AND run_id = $2
`;

export const LIST_SALES_REPORT_TASKS_SQL = `
  SELECT org_id,
         run_id,
         created_by_user_id,
         report_year,
         start_date,
         end_date,
         status,
         current_step,
         progress_pct,
         status_message,
         pages_processed,
         total_orders,
         total_units,
         total_revenue::float8 AS total_revenue,
         summary_json,
         approved_by_user_id,
         failure_reason,
         created_at::text AS created_at,
         updated_at::text AS updated_at,
         published_at::text AS published_at
  FROM sales_reports
  WHERE org_id = $1
  ORDER BY created_at DESC, run_id DESC
  LIMIT $2
`;

export const INSERT_EVENT_OUTBOX_SQL = `
  INSERT INTO event_outbox (org_id, event_id, event_type, payload_json)
  VALUES ($1, $2, $3, $4::jsonb)
  ON CONFLICT (org_id, event_id) DO NOTHING
  RETURNING event_id
`;

export const MARK_EVENT_OUTBOX_PUBLISHED_SQL = `
  UPDATE event_outbox
  SET published_at = COALESCE(published_at, now()),
      delivery_attempts = delivery_attempts + 1,
      last_error = NULL
  WHERE org_id = $1 AND event_id = $2
`;

export const MARK_EVENT_OUTBOX_ERROR_SQL = `
  UPDATE event_outbox
  SET delivery_attempts = delivery_attempts + 1,
      last_error = $3
  WHERE org_id = $1 AND event_id = $2
`;

export const LIST_RECENT_EVENTS_SQL = `
  SELECT org_id,
         event_id,
         event_type,
         payload_json,
         created_at::text AS created_at,
         published_at::text AS published_at,
         delivery_attempts,
         last_error
  FROM event_outbox
  WHERE org_id = $1
    AND ($2::text IS NULL OR event_type = $2)
  ORDER BY created_at DESC, event_id DESC
  LIMIT $3
`;

export const GET_EVENT_OUTBOX_BY_ID_SQL = `
  SELECT org_id,
         event_id,
         event_type,
         payload_json,
         created_at::text AS created_at,
         published_at::text AS published_at,
         delivery_attempts,
         last_error
  FROM event_outbox
  WHERE org_id = $1 AND event_id = $2
`;

export const GET_MONTHLY_SALES_TOTAL_FOR_THRESHOLD_SQL = `
  SELECT ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::float8 AS monthly_total
  FROM orders o
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND to_char(o.order_date, 'YYYY-MM') = $2
`;

export const GET_COMPANY_THRESHOLD_SQL = `
  SELECT high_value_order_threshold::float8 AS threshold
  FROM company_settings
  WHERE org_id = $1
`;

export const TOOL_BUSINESS_QUERIES: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(BUSINESS_SQL).map(([k, v]) => [`question:${k}`, v.sql])
  ),
  ...Object.fromEntries(
    Object.entries(COMPARE_SQL).map(([k, v]) => [`compare:${k}`, v])
  ),
  list_orders: LIST_ORDERS_SQL,
  get_order: GET_ORDER_SQL,
  get_order_items: GET_ORDER_ITEMS_SQL,
  summary_totals: SUMMARY_TOTALS_SQL,
  summary_month: SUMMARY_BY_GROUP_SQL.month,
  summary_product: SUMMARY_BY_GROUP_SQL.product,
  summary_customer: SUMMARY_BY_GROUP_SQL.customer,
  create_order_check_customer: CREATE_ORDER_CHECK_CUSTOMER_SQL,
  create_order_check_products: CREATE_ORDER_CHECK_PRODUCTS_SQL,
  create_order_check_draft: CREATE_ORDER_CHECK_DRAFT_SQL,
  create_order_insert_order: CREATE_ORDER_INSERT_ORDER_SQL,
  create_order_insert_item: CREATE_ORDER_INSERT_ITEM_SQL,
  get_company_settings: GET_COMPANY_SETTINGS_SQL,
  upsert_company_settings: UPSERT_COMPANY_SETTINGS_SQL,
  search_sales_policy: SEARCH_SALES_POLICY_SQL,
  find_products: FIND_PRODUCTS_HYBRID_SQL,
  upsert_policy_document: UPSERT_POLICY_DOCUMENT_SQL,
  delete_policy_passages: DELETE_POLICY_PASSAGES_SQL,
  insert_policy_passage: INSERT_POLICY_PASSAGE_SQL,
  list_form_customers: LIST_FORM_CUSTOMERS_SQL,
  list_form_products: LIST_FORM_PRODUCTS_SQL,
  get_company_playbook: GET_COMPANY_PLAYBOOK_SQL,
  upsert_company_playbook: UPSERT_COMPANY_PLAYBOOK_SQL,
  insert_import: INSERT_IMPORT_SQL,
  get_import_record: GET_IMPORT_RECORD_SQL,
  mark_import_refused: MARK_IMPORT_REFUSED_SQL,
  check_import_customers: CHECK_IMPORT_CUSTOMERS_SQL,
  check_import_products_by_sku: CHECK_IMPORT_PRODUCTS_BY_SKU_SQL,
  insert_import_order_idempotent: INSERT_IMPORT_ORDER_IDEMPOTENT_SQL,
  check_import_existing_order_row: CHECK_IMPORT_EXISTING_ORDER_ROW_SQL,
  upsert_import_row_error: UPSERT_IMPORT_ROW_ERROR_SQL,
  sync_import_progress: SYNC_IMPORT_PROGRESS_SQL,
  get_user_import_status: GET_USER_IMPORT_STATUS_SQL,
  list_import_row_errors: LIST_IMPORT_ROW_ERRORS_SQL,
  init_sales_report: INIT_SALES_REPORT_SQL,
  update_sales_report_step: UPDATE_SALES_REPORT_STEP_SQL,
  read_report_orders_page: READ_REPORT_ORDERS_PAGE_SQL,
  save_draft_sales_report: SAVE_DRAFT_SALES_REPORT_SQL,
  publish_sales_report: PUBLISH_SALES_REPORT_SQL,
  mark_sales_report_terminal: MARK_SALES_REPORT_TERMINAL_SQL,
  get_sales_report_status: GET_SALES_REPORT_STATUS_SQL,
  list_sales_report_tasks: LIST_SALES_REPORT_TASKS_SQL,
  insert_event_outbox: INSERT_EVENT_OUTBOX_SQL,
  mark_event_outbox_published: MARK_EVENT_OUTBOX_PUBLISHED_SQL,
  mark_event_outbox_error: MARK_EVENT_OUTBOX_ERROR_SQL,
  list_recent_events: LIST_RECENT_EVENTS_SQL,
  get_event_outbox_by_id: GET_EVENT_OUTBOX_BY_ID_SQL,
  get_monthly_sales_total_for_threshold: GET_MONTHLY_SALES_TOTAL_FOR_THRESHOLD_SQL,
  get_company_threshold: GET_COMPANY_THRESHOLD_SQL,
};
