import 'dotenv/config';
import { pool } from '../prisma/db.js';
import { hashPassword } from '../modules/auth/authentication.service.js';

const allowedRoles = new Set(['ADMINISTRATOR', 'GODOWN_IN_CHARGE', 'MERCHANDISER', 'STORE_MANAGER', 'STORE_STAFF', 'VIEWER']);

async function main(): Promise<void> {
    const tenantCode = process.env.BOOTSTRAP_TENANT_CODE?.trim();
    const email = process.env.BOOTSTRAP_EMAIL?.trim().toLowerCase();
    const name = process.env.BOOTSTRAP_NAME?.trim() || null;
    const role = process.env.BOOTSTRAP_ROLE?.trim();
    const rawSites = process.env.BOOTSTRAP_SITE_IDS ?? '';
    const password = process.env.BOOTSTRAP_PASSWORD;
    if (process.env.BOOTSTRAP_CONFIRM !== 'CREATE_USER' || !tenantCode || !email || !role || !password)
        throw new Error('Set BOOTSTRAP_CONFIRM=CREATE_USER, BOOTSTRAP_TENANT_CODE, BOOTSTRAP_EMAIL, BOOTSTRAP_ROLE and BOOTSTRAP_PASSWORD explicitly.');

    if (!allowedRoles.has(role)) throw new Error('BOOTSTRAP_ROLE is not a supported staff role.');

    const siteIds = [...new Set(rawSites.split(',')
        .map((value) => Number(value.trim()))
        .filter((value) => Number.isSafeInteger(value) && value > 0)
    )];

    if (siteIds.length === 0 || siteIds.length !== rawSites.split(',').filter((value) => value.trim()).length)
        throw new Error('BOOTSTRAP_SITE_IDS must contain one or more comma-separated positive site IDs.');

    const passwordHash = await hashPassword(password);
    delete process.env.BOOTSTRAP_PASSWORD;

    const client = await pool.connect();
    let started = false;
    try {
        await client.query('BEGIN');
        started = true;
        const tenant = await client.query<{ id: number; isActive: boolean }>(
            'SELECT "id", "isActive" FROM "Tenant" WHERE "code" = $1 FOR SHARE', [tenantCode],
        );

        if (!tenant.rows[0]?.isActive) throw new Error('The requested active tenant does not exist.');
        const sites = await client.query<{ id: number }>(
            'SELECT "id" FROM "Site" WHERE "tenantId" = $1 AND "isActive" = TRUE AND "id" = ANY($2::int[]) ORDER BY "id"',
            [tenant.rows[0].id, siteIds],
        );

        if (sites.rows.length !== siteIds.length) throw new Error('Every bootstrap site must be active and belong to the selected tenant.');

        const priorUser = await client.query('SELECT 1 FROM "User" WHERE lower("email") = $1', [email]);

        if (priorUser.rows.length) throw new Error('That login already exists; this bootstrap command only creates new users.');

        const user = await client.query<{ id: number }>(`
            INSERT INTO "User" ("email", "name", "passwordHash", "isActive", "createdAt", "updatedAt")
            VALUES ($1, $2, $3, TRUE, NOW(), NOW()) RETURNING "id"
        `, [email, name, passwordHash]);

        const membership = await client.query<{ id: number }>(`
            INSERT INTO "StaffMembership" ("tenantId", "userId", "role", "isActive", "createdAt", "updatedAt")
            VALUES ($1, $2, $3, TRUE, NOW(), NOW()) RETURNING "id"
        `, [tenant.rows[0].id, user.rows[0]!.id, role]);

        for (const siteId of siteIds) {
            await client.query('INSERT INTO "StaffSite" ("tenantId", "membershipId", "siteId") VALUES ($1, $2, $3)',
                [tenant.rows[0].id, membership.rows[0]!.id, siteId]);
        }
        await client.query('COMMIT');
        started = false;
        process.stdout.write(`Created user ${user.rows[0]!.id} with ${role} membership in tenant ${tenantCode}; password and hash were not displayed.\n`);
    } catch (error) {
        if (started) {
            try { await client.query('ROLLBACK'); } catch { /* preserve the bootstrap error */ }
        }
        throw error;
    } finally {
        client.release();
        await pool.end();
    }
}

main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'User bootstrap failed.'}\n`);
    process.exitCode = 1;
});
