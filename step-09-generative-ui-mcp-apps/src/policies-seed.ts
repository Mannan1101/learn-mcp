import type { Client } from "pg";
import {
  EMBEDDING_MODEL,
  TEST_EMBED_MODEL,
  embedTexts,
  formatPgVector,
} from "./embeddings.ts";

export type PolicyProfile = "standard" | "enterprise";

export interface PolicyDocSeed {
  documentId: string;
  title: string;
  sourceName: string;
  lines: string[];
}

export const COMPANY_POLICY_PACKS: Record<PolicyProfile, PolicyDocSeed[]> = {
  standard: [
    {
      documentId: "discounts",
      title: "Standard Distributor Discount Rules",
      sourceName: "discounts.md",
      lines: [
        "1. New or first-time customers may receive up to a maximum 10 percent introductory discount only with sales manager approval.",
        "2. Bulk wholesale orders of 100 or more units qualify for a 12 percent volume discount across grain and cooking oil lines.",
        "3. Clearance and promotional SKUs cannot be combined with any extra percentage discount or coupon code.",
      ],
    },
    {
      documentId: "returns",
      title: "Standard Goods Return Policy",
      sourceName: "returns.md",
      lines: [
        "1. Unopened sealed goods may be returned within 14 days of delivery for a full refund or invoice credit.",
        "2. Opened food, cooking oil, sugar, or tea packages cannot be returned unless the factory seal failed on arrival.",
        "3. Goods damaged in transit require clear photographs and a written claim submitted within 48 hours of delivery.",
      ],
    },
    {
      documentId: "credit-terms",
      title: "Standard Credit & Overdue Terms",
      sourceName: "credit-terms.md",
      lines: [
        "1. Approved distributor accounts receive Net 15 payment terms up to a PKR 500,000 credit limit.",
        "2. Overdue invoices past 30 days incur a 1.5 percent monthly late fee and pause new dispatches.",
      ],
    },
  ],
  enterprise: [
    {
      documentId: "discounts",
      title: "Enterprise Retail Discount Rules",
      sourceName: "discounts.md",
      lines: [
        "1. New or first-time customers on enterprise contracts are capped at a strict 5 percent maximum introductory discount with VP approval.",
        "2. Annual contract partners exceeding PKR 10,000,000 volume earn an 18 percent quarterly rebate settled at quarter close.",
        "3. Promotional codes never stack with enterprise contract tier pricing or volume rebates.",
      ],
    },
    {
      documentId: "returns",
      title: "Enterprise Returns & Cold Chain Rules",
      sourceName: "returns.md",
      lines: [
        "1. Cold-chain thermal carriers and vaccine shipping crates are final sale once dispatched unless the temperature data logger exceeded 8C.",
        "2. Dry pantry items are accepted for return within 30 days only if cartons remain sealed and shelf life exceeds six months.",
        "3. Any return filed between 15 and 30 days carries a 5 percent warehouse restocking fee.",
      ],
    },
    {
      documentId: "credit-terms",
      title: "Enterprise Credit & Settlement Policy",
      sourceName: "credit-terms.md",
      lines: [
        "1. Enterprise retail accounts receive Net 45 credit terms up to a PKR 5,000,000 credit ceiling.",
        "2. Wire transfer or bank draft settlement is required for the first two enterprise orders before Net credit unlocks.",
      ],
    },
  ],
};

/**
 * Split a multi-line policy document into individual rule passages with 1-based line numbers.
 */
export function splitPolicyIntoPassages(
  rawContent: string
): Array<{ lineNumber: number; content: string }> {
  const normalized = rawContent.trim();
  if (!normalized) return [];

  return normalized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line, index) => ({
      lineNumber: index + 1,
      content: line,
    }));
}

/**
 * Resolve which embed model label matches the active environment.
 */
export function resolveExpectedEmbedModel(mode?: string): string {
  return mode === "test" ? TEST_EMBED_MODEL : EMBEDDING_MODEL;
}

/**
 * Embed and store a company's policy documents + any unembedded products inside
 * an already tenant-scoped database transaction (`forTenant`).
 */
export async function embedAndStoreCompanyKnowledge(
  client: Client,
  orgId: string,
  profile: PolicyProfile,
  embedFn: (texts: string[]) => Promise<{ vectors: number[][]; model: string }>
): Promise<{ passagesWritten: number; productsEmbedded: number; embedModel: string }> {
  const docs = COMPANY_POLICY_PACKS[profile];
  const allPassages: Array<{
    doc: PolicyDocSeed;
    lineNumber: number;
    content: string;
  }> = [];

  for (const doc of docs) {
    doc.lines.forEach((line, idx) => {
      allPassages.push({ doc, lineNumber: idx + 1, content: line });
    });
  }

  const { vectors: policyVectors, model: embedModel } = await embedFn(
    allPassages.map((p) => p.content)
  );

  for (const doc of docs) {
    await client.query(
      `INSERT INTO policy_documents (org_id, document_id, title, source_name, embed_model, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (org_id, document_id) DO UPDATE SET
         title = excluded.title,
         source_name = excluded.source_name,
         embed_model = excluded.embed_model,
         updated_at = now()`,
      [orgId, doc.documentId, doc.title, doc.sourceName, embedModel]
    );
    await client.query(
      "DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2",
      [orgId, doc.documentId]
    );
  }

  for (let i = 0; i < allPassages.length; i++) {
    const item = allPassages[i]!;
    const vecStr = formatPgVector(policyVectors[i]!);
    await client.query(
      `INSERT INTO policy_passages (org_id, document_id, line_number, passage_id, content, embedding)
       VALUES ($1, $2, $3, $4, $5, $6::vector)`,
      [
        orgId,
        item.doc.documentId,
        item.lineNumber,
        `${item.doc.documentId}:L${item.lineNumber}`,
        item.content,
        vecStr,
      ]
    );
  }

  const prodsRes = await client.query<{
    product_id: string;
    name: string;
    description: string;
    description_embed_model: string;
  }>(
    `SELECT product_id, name, description, description_embed_model
     FROM products
     WHERE org_id = $1 AND description <> ''`,
    [orgId]
  );

  const staleProducts = prodsRes.rows.filter(
    (p) => p.description_embed_model !== embedModel
  );
  let productsEmbedded = 0;
  if (staleProducts.length > 0) {
    const prodTexts = staleProducts.map((p) => `${p.name}: ${p.description}`);
    const { vectors: prodVectors } = await embedFn(prodTexts);
    for (let i = 0; i < staleProducts.length; i++) {
      const prod = staleProducts[i]!;
      await client.query(
        `UPDATE products
         SET description_embedding = $3::vector,
             description_embed_model = $4
         WHERE org_id = $1 AND product_id = $2`,
        [orgId, prod.product_id, formatPgVector(prodVectors[i]!), embedModel]
      );
      productsEmbedded++;
    }
  }

  return {
    passagesWritten: allPassages.length,
    productsEmbedded,
    embedModel,
  };
}
