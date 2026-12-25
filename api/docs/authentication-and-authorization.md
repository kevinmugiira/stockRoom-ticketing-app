# Authentication and authorization

## Current contract

- `POST /api/v1/auth/login` accepts `{ "email", "password", "tenantCode" }` and returns a 15-minute Bearer access token and a resolved actor summary.
- Passwords are stored as salted scrypt hashes (`N=16384`, `r=8`, `p=1`, 32-byte output). No default user or password is created.
- Tokens use HMAC-SHA256 and require `AUTH_TOKEN_SECRET` to contain at least 32 bytes. Configure a random secret in the deployment environment; never commit it. Missing/short configuration makes API startup fail closed.
- Protected requests verify token signature, issuer, audience and expiry, then reload active User, Tenant and StaffMembership state. Membership/site changes therefore take effect on the next request. The actor is never accepted from request data.
- Authorized site IDs are loaded from active `StaffSite` assignments joined to active Site rows. Ledger writes and receipt writes enforce site access on the server. Tenant-wide stock reads are permitted to authenticated tenant members under BRD R2.
- `auth:bootstrap-user` is an explicit create-only CLI. It requires `BOOTSTRAP_CONFIRM=CREATE_USER` and deployment-supplied identity, role, site IDs and password environment values. It does not print the password/hash or update an existing account.
- Receiving is restricted to `GODOWN_IN_CHARGE`; other roles receive 403. This follows the BRD responsibility table. Detailed policy for every future operation still needs approval.

## Endpoints

- `POST /api/v1/auth/login`
- `GET /api/v1/stock?productId=<sku id>` — tenant stock by site and outstanding in-transit quantity.
- `POST /api/v1/receipts` — authenticated Godown In-charge, tenant and assigned-site scoped.
- `GET /api/health` and `GET /api/v1/health` — health aliases; checks PostgreSQL and Redis without returning infrastructure errors.

Legacy `/api/...` stock and purchase-order routes remain for compatibility and use the same actor resolver in the running server.

## Operational limits

There is no token refresh/logout endpoint, server-side token revocation list, or login rate limiter/account lockout. Password changes/deactivation do not invalidate a token immediately, but the active membership/user is reloaded on each request; signed token expiry is 15 minutes. Put TLS and request throttling at the deployment edge until application rate limiting is added. The bootstrap command must run only in a trusted administrative environment.

No external identity provider or frontend login flow was found in the repository. The API implements the smallest local credential flow using the existing User/StaffMembership schema; production deployment must configure `AUTH_TOKEN_SECRET` and create real memberships/sites through the controlled bootstrap/administration process.
