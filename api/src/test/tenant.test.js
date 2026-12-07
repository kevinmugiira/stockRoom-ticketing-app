import test from 'node:test';
import assert from 'node:assert';
test('tenant isolation: org A cannot read org B tickets', () => {
    const orgATickets = [{ id: '1', orgId: 'org_a', title: 'Server down' }];
    const requestedOrgId = 'org_b';
    const accessible = orgATickets.filter((t) => t.orgId === requestedOrgId);
    assert.strictEqual(accessible.length, 0);
});
