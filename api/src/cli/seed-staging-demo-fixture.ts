import { pool } from '../prisma/db.js';

async function main() {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    await client.query('BEGIN');
    transactionStarted = true;

    const tenantResult = await client.query(
      `SELECT id FROM "Tenant"
       WHERE code = 'KASHVI' AND "isActive" = TRUE`,
    );

    if (tenantResult.rowCount !== 1) {
      throw new Error('Active KASHVI tenant not found.');
    }

    const tenantId = Number(tenantResult.rows[0].id);

    const siteResult = await client.query(
      `SELECT id FROM "Site"
       WHERE "tenantId" = $1
         AND code = 'PALDA-GODOWN'
         AND "isActive" = TRUE
         AND "siteType" = 'GODOWN'`,
      [tenantId],
    );

    if (siteResult.rowCount !== 1) {
      throw new Error('Active Palda Godown not found.');
    }

    const siteId = Number(siteResult.rows[0].id);

    const membershipResult = await client.query(
      `SELECT sm.id
       FROM "StaffMembership" sm
       JOIN "StaffSite" ss
         ON ss."tenantId" = sm."tenantId"
        AND ss."membershipId" = sm.id
       WHERE sm."tenantId" = $1
         AND sm.role = 'GODOWN_IN_CHARGE'
         AND sm."isActive" = TRUE
         AND ss."siteId" = $2
       ORDER BY sm.id
       LIMIT 1`,
      [tenantId, siteId],
    );

    if (membershipResult.rowCount !== 1) {
      throw new Error(
        'No active Godown In-charge is assigned to Palda Godown.',
      );
    }

    const membershipId = Number(membershipResult.rows[0].id);

    // Generate unique codes so every run creates a separate fixture.
    const suffix = new Date()
      .toISOString()
      .replace(/[-:.TZ]/g, '')
      .slice(0, 14);

    const now = new Date();

    const supplierCode = `DEMO-SUP-${suffix}`;
    const styleCode = `DEMO-STYLE-${suffix}`;
    const colourCode = `DEMO-COL-${suffix}`;
    const sizeCode = `DEMO-SIZE-${suffix}`;
    const skuCode = `DEMO-SKU-${suffix}`;
    const orderNumber = `DEMO-PO-${suffix}`;

    // Supplier
    const supplier = await client.query(
      `INSERT INTO "Supplier" ("tenantId", code, name)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [tenantId, supplierCode, `StockRoom Demo Supplier ${suffix}`],
    );

    const supplierId = Number(supplier.rows[0].id);

    // Style
    const style = await client.query(
      `INSERT INTO "Style"
       ("tenantId", code, name, category, fabric,
        "supplierId", season, mrp, "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        tenantId,
        styleCode,
        `StockRoom Demo Shirt ${suffix}`,
        'Shirts',
        'Cotton',
        supplierId,
        'DEMO',
        '2500.00',
        now,
      ],
    );

    const styleId = Number(style.rows[0].id);

    // Colour
    const colour = await client.query(
      `INSERT INTO "Colour" ("tenantId", code, name)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [tenantId, colourCode, 'Demo Navy'],
    );

    const colourId = Number(colour.rows[0].id);

    // Size
    const size = await client.query(
      `INSERT INTO "Size" ("tenantId", code, label, "sortOrder")
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [tenantId, sizeCode, 'M', 30],
    );

    const sizeId = Number(size.rows[0].id);

    // SKU
    const sku = await client.query(
      `INSERT INTO "Sku"
       ("tenantId", "styleId", "colourId", "sizeId", code)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [tenantId, styleId, colourId, sizeId, skuCode],
    );

    const skuId = Number(sku.rows[0].id);

    // Approved purchase order
    const purchaseOrder = await client.query(
      `INSERT INTO "PurchaseOrder"
       ("tenantId", "siteId", "supplierId", "createdById",
        "orderNumber", status, "orderedAt", notes, "updatedAt")
       VALUES ($1, $2, $3, $4, $5, 'APPROVED', $6, $7, $6)
       RETURNING id`,
      [
        tenantId,
        siteId,
        supplierId,
        membershipId,
        orderNumber,
        now,
        'Dedicated StockRoom walkthrough fixture; five pieces.',
      ],
    );

    const purchaseOrderId = Number(purchaseOrder.rows[0].id);

    // Purchase order line: five pieces
    const line = await client.query(
      `INSERT INTO "PurchaseOrderLine"
       ("tenantId", "purchaseOrderId", "skuId",
        "quantityOrdered", "unitCost")
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [tenantId, purchaseOrderId, skuId, 5, '900.00'],
    );

    const purchaseOrderLineId = Number(line.rows[0].id);

    await client.query('COMMIT');
    transactionStarted = false;

    console.log('\nSTOCKROOM DEMO FIXTURE CREATED');
    console.log({
      tenantCode: 'KASHVI',
      siteId,
      receivingMembershipId: membershipId,
      styleId,
      styleCode,
      colourId,
      sizeId,
      skuId,
      skuCode,
      supplierId,
      supplierCode,
      purchaseOrderId,
      orderNumber,
      purchaseOrderLineId,
      quantityOrdered: 5,
      quantityReceived: 0,
      quantityOutstanding: 5,
    });
  } catch (error) {
    if (transactionStarted) {
      await client.query('ROLLBACK');
    }
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(
    'Demo fixture setup failed:',
    error instanceof Error ? error.message : error,
  );
  process.exitCode = 1;
});