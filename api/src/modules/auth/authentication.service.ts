import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import type { AuthenticatedActor } from '../../contracts/actor.contract.js';

const PASSWORD_N = 16_384;
const PASSWORD_R = 8;
const PASSWORD_P = 1;
const PASSWORD_BYTES = 32;
const ISSUER = 'stockroom-api';
const AUDIENCE = 'stockroom-client';
const TOKEN_TTL_SECONDS = 15 * 60;
const DUMMY_PASSWORD_SALT = Buffer.alloc(16, 0x53);
const DUMMY_PASSWORD_KEY = Buffer.alloc(PASSWORD_BYTES);
function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => scrypt(password, salt, PASSWORD_BYTES, {
        N: PASSWORD_N,
        r: PASSWORD_R,
        p: PASSWORD_P,
        maxmem: 64 * 1024 * 1024,
    }, (error, key) => error ? reject(error) : resolve(key as Buffer)));
}

export class AuthenticationError extends Error {
    readonly status = 401;
    readonly code = 'UNAUTHENTICATED';
    constructor() {
        super('Email, password, or active company membership is invalid.');
        this.name = 'AuthenticationError';
    }
}

export class AuthenticationConfigurationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AuthenticationConfigurationError';
    }
}

interface AuthRow extends Record<string, unknown> {
    id: number;
    email: string;
    name: string | null;
    passwordHash: string | null;
    userActive: boolean;
    tenantId: number;
    tenantCode: string;
    tenantActive: boolean;
    membershipId: number;
    role: string;
    membershipActive: boolean;
}

interface TokenClaims {
    iss: string;
    aud: string;
    sub: string;
    tenantId: string;
    iat: number;
    exp: number;
}

export interface LoginInput {
    email: string;
    password: string;
    tenantCode: string;
}

export interface LoginResult {
    accessToken: string;
    tokenType: 'Bearer';
    expiresIn: number;
    actor: AuthenticatedActor;
}

export async function hashPassword(password: string): Promise<string> {
    if (typeof password !== 'string' || password.length < 12 || password.length > 1024)
        throw new Error('Password must contain between 12 and 1024 characters.');
    const salt = randomBytes(16);
    const key = await deriveKey(password, salt);
    return `scrypt$${PASSWORD_N}$${PASSWORD_R}$${PASSWORD_P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

async function verifyPassword(password: string, encoded: string | null): Promise<boolean> {
    if (typeof password !== 'string' || password.length > 1024) return false;
    const parts = encoded?.split('$');
    if (!parts ||
        parts.length !== 6 ||
        parts[0] !== 'scrypt' ||
        Number(parts[1]) !== PASSWORD_N ||
        Number(parts[2]) !== PASSWORD_R ||
        Number(parts[3]) !== PASSWORD_P) {
        // Perform one normal-cost derivation for unknown users without making
        // login timing depend on an extra randomly salted dummy hash.
        const dummy = await deriveKey(password, DUMMY_PASSWORD_SALT);
        timingSafeEqual(dummy, DUMMY_PASSWORD_KEY);
        return false;
    }
    try {
        const salt = Buffer.from(parts[4]!, 'base64url');
        const expected = Buffer.from(parts[5]!, 'base64url');
        if (salt.length !== 16 || expected.length !== PASSWORD_BYTES) {
            const dummy = await deriveKey(password, DUMMY_PASSWORD_SALT);
            timingSafeEqual(dummy, DUMMY_PASSWORD_KEY);
            return false;
        }
        const actual = await deriveKey(password, salt);
        return timingSafeEqual(actual, expected);
    } catch { return false; }
}

function encode(value: unknown): string { return Buffer.from(JSON.stringify(value)).toString('base64url'); }

export class AuthenticationService {
    private readonly secret: Buffer;
    constructor(private readonly pool: Pool, secret: string, private readonly nowSeconds: () => number = () => Math.floor(Date.now() / 1000)) {
        if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32)
            throw new AuthenticationConfigurationError('AUTH_TOKEN_SECRET must be configured with at least 32 random bytes.');
        this.secret = Buffer.from(secret, 'utf8');
    }

    async login(input: LoginInput): Promise<LoginResult> {
        const email = typeof input?.email === 'string' ? input.email.trim().toLowerCase() : '';
        const tenantCode = typeof input?.tenantCode === 'string' ? input.tenantCode.trim() : '';
        const password = typeof input?.password === 'string' ? input.password : '';
        if (!email || !tenantCode || !password) {
            await verifyPassword(password, null);
            throw new AuthenticationError();
        }
        const result = await this.pool.query<AuthRow>(`
            SELECT u."id", u."email", u."name", u."passwordHash", u."isActive" AS "userActive",
                   t."id" AS "tenantId", t."code" AS "tenantCode", t."isActive" AS "tenantActive",
                   sm."id" AS "membershipId", sm."role"::text AS "role", sm."isActive" AS "membershipActive"
            FROM "User" u
            JOIN "StaffMembership" sm ON sm."userId" = u."id"
            JOIN "Tenant" t ON t."id" = sm."tenantId"
            WHERE lower(u."email") = $1 AND t."code" = $2
            LIMIT 1
        `, [email, tenantCode]);
        const row = result.rows[0];
        const passwordMatches = await verifyPassword(password, row?.passwordHash ?? null);
        if (!row || !passwordMatches || !row.userActive || !row.tenantActive || !row.membershipActive)
            throw new AuthenticationError();
        return this.issueActorToken(row);
    }

    async authenticateAuthorizationHeader(header: string | undefined): Promise<AuthenticatedActor | null> {
        if (!header) return null;
        const match = /^Bearer ([^\s]+)$/i.exec(header.trim());
        if (!match) return null;
        const claims = this.verifyToken(match[1]!);
        if (!claims) return null;
        const userId = Number(claims.sub);
        const tenantId = Number(claims.tenantId);
        if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isSafeInteger(tenantId) || tenantId <= 0) return null;
        const result = await this.pool.query<AuthRow>(`
            SELECT u."id", u."email", u."name", u."passwordHash", u."isActive" AS "userActive",
                   t."id" AS "tenantId", t."code" AS "tenantCode", t."isActive" AS "tenantActive",
                   sm."id" AS "membershipId", sm."role"::text AS "role", sm."isActive" AS "membershipActive"
            FROM "User" u
            JOIN "StaffMembership" sm ON sm."userId" = u."id"
            JOIN "Tenant" t ON t."id" = sm."tenantId"
            WHERE u."id" = $1 AND t."id" = $2
            LIMIT 1
        `, [userId, tenantId]);
        const row = result.rows[0];
        if (!row || !row.userActive || !row.tenantActive || !row.membershipActive) return null;
        return this.actorForRow(row);
    }

    private async issueActorToken(row: AuthRow): Promise<LoginResult> {
        const actor = await this.actorForRow(row);
        const now = this.nowSeconds();
        const claims: TokenClaims = { iss: ISSUER, aud: AUDIENCE, sub: actor.userId, tenantId: actor.tenantId, iat: now, exp: now + TOKEN_TTL_SECONDS };
        const unsigned = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}`;
        const signature = createHmac('sha256', this.secret).update(unsigned).digest('base64url');
        return { accessToken: `${unsigned}.${signature}`, tokenType: 'Bearer', expiresIn: TOKEN_TTL_SECONDS, actor };
    }

    private verifyToken(token: string): TokenClaims | null {
        const parts = token.split('.');
        if (parts.length !== 3) return null;
        const unsigned = `${parts[0]}.${parts[1]}`;
        const expected = createHmac('sha256', this.secret).update(unsigned).digest();
        let actual: Buffer;
        try { actual = Buffer.from(parts[2]!, 'base64url'); } catch { return null; }
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
        try {
            const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as { alg?: string; typ?: string };
            const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as TokenClaims;
            const now = this.nowSeconds();
            if (header.alg !== 'HS256' || header.typ !== 'JWT' || claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
                !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) || claims.iat > now + 30 || claims.exp <= now || claims.exp - claims.iat > TOKEN_TTL_SECONDS)
                return null;
            return claims;
        } catch { return null; }
    }

    private async actorForRow(row: AuthRow): Promise<AuthenticatedActor> {
        const sites = await this.pool.query<{ siteId: number } & Record<string, unknown>>(`
            SELECT ss."siteId" FROM "StaffSite" ss
            JOIN "Site" s ON s."tenantId" = ss."tenantId" AND s."id" = ss."siteId"
            WHERE ss."tenantId" = $1 AND ss."membershipId" = $2 AND s."isActive" = TRUE
            ORDER BY ss."siteId"
        `, [row.tenantId, row.membershipId]);
        return {
            userId: String(row.id), tenantId: String(row.tenantId), role: row.role,
            siteIds: sites.rows.map((site) => String(site.siteId)),
        };
    }
}
