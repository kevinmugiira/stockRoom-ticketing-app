// @ts-ignore Node.js test runner types may not be configured in this project.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import { AuthenticationConfigurationError, AuthenticationError, AuthenticationService, hashPassword } from '../modules/auth/authentication.service.js';

function authHarness(options: { userActive?: boolean; tenantActive?: boolean; membershipActive?: boolean } = {}) {
    const password = 'correct horse battery staple';
    let now = 1_800_000_000;
    const calls: string[] = [];
    const row = {
        id: 17, email: 'staff@example.test', name: 'Staff', passwordHash: '', userActive: options.userActive ?? true,
        tenantId: 23, tenantCode: 'KASHVI', tenantActive: options.tenantActive ?? true,
        membershipId: 31, role: 'GODOWN_IN_CHARGE', membershipActive: options.membershipActive ?? true,
    };
    const pool = {
        query: async (sql: string) => {
            calls.push(sql);
            if (sql.includes('FROM "User" u')) return { rows: [{ ...row }] };
            if (sql.includes('FROM "StaffSite" ss')) return { rows: [{ siteId: 41 }, { siteId: 42 }] };
            return { rows: [] };
        },
    } as unknown as Pool;
    const service = new AuthenticationService(pool, 'a-secure-test-signing-secret-with-32-bytes', () => now);
    return { service, row, password, calls, setNow: (value: number) => { now = value; } };
}

test('authentication config rejects missing or short signing secrets', () => {
    assert.throws(() => new AuthenticationService({} as Pool, 'short'), AuthenticationConfigurationError);
});

test('passwords use scrypt hashes and login resolves actor from active database membership', async () => {
    const harness = authHarness();
    harness.row.passwordHash = await hashPassword(harness.password);
    const login = await harness.service.login({ email: ' Staff@Example.Test ', password: harness.password, tenantCode: 'KASHVI' });
    assert.equal(login.tokenType, 'Bearer');
    assert.equal(login.expiresIn, 900);
    assert.deepEqual(login.actor, { userId: '17', tenantId: '23', role: 'GODOWN_IN_CHARGE', siteIds: ['41', '42'] });
    const actor = await harness.service.authenticateAuthorizationHeader(`Bearer ${login.accessToken}`);
    assert.deepEqual(actor, login.actor);
    assert.ok(harness.calls.some((sql) => sql.includes('StaffMembership')));
    assert.ok(harness.calls.some((sql) => sql.includes('StaffSite')));
});

test('invalid credentials and inactive user, tenant, or membership are rejected', async () => {
    const badPassword = authHarness();
    badPassword.row.passwordHash = await hashPassword(badPassword.password);
    await assert.rejects(badPassword.service.login({ email: 'staff@example.test', password: 'incorrect', tenantCode: 'KASHVI' }), AuthenticationError);
    for (const option of [{ userActive: false }, { tenantActive: false }, { membershipActive: false }]) {
        const harness = authHarness(option);
        harness.row.passwordHash = await hashPassword(harness.password);
        await assert.rejects(harness.service.login({ email: 'staff@example.test', password: harness.password, tenantCode: 'KASHVI' }), AuthenticationError);
    }
});

test('expired, malformed and tampered bearer tokens do not authenticate', async () => {
    const harness = authHarness();
    harness.row.passwordHash = await hashPassword(harness.password);
    const { accessToken } = await harness.service.login({ email: 'staff@example.test', password: harness.password, tenantCode: 'KASHVI' });
    assert.equal(await harness.service.authenticateAuthorizationHeader(`Basic ${accessToken}`), null);
    assert.equal(await harness.service.authenticateAuthorizationHeader(`Bearer ${accessToken}tampered`), null);
    harness.setNow(1_800_000_901);
    assert.equal(await harness.service.authenticateAuthorizationHeader(`Bearer ${accessToken}`), null);
});
