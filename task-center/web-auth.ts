import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Config, WebUser } from './config.ts';
import { ApiError, forbidden } from './model.ts';

declare module 'fastify' {
  interface FastifyContextConfig { enrollmentEndpoint?: boolean; webSessionEndpoint?: boolean }
}

const cookieName = '__Host-beacon_session';
const sessionSeconds = 12 * 60 * 60;
const attemptWindow = 10 * 60 * 1000;
const cookieAttrs = '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=';
const loginRequired = () => new ApiError(401, 'SESSION_REQUIRED', '请登录工作台。');
const throttled = () => new ApiError(429, 'LOGIN_THROTTLED', '登录尝试过于频繁，请稍后再试。');
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

function derive(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (err, key) => err ? reject(err) : resolve(key));
  });
}

// Used when provisioning users. Only the returned salted hash belongs in the service environment.
export async function hashWebPassword(password: string) {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return ['scrypt-v1', salt.toString('hex'), key.toString('hex')].join('$');
}

function sessionKey(req: FastifyRequest) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const value = part.trim();
    if (value.startsWith(cookieName + '=')) {
      const token = value.slice(cookieName.length + 1);
      return /^[A-Za-z0-9_-]{43}$/.test(token) ? digest(token) : undefined;
    }
  }
}

function requireSameOrigin(req: FastifyRequest) {
  const origin = req.headers.origin && URL.parse(req.headers.origin);
  if (!origin || origin.origin !== req.headers.origin || origin.host !== req.headers.host) throw forbidden();
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && loopback)) throw forbidden();
}

export function registerWebAuth(app: FastifyInstance, config: Config, clock: () => Date) {
  const users = new Map(config.webUsers.map(user => [user.username.toLowerCase(), user]));
  const workspaces = new Map(config.clients.map(client => [client.id, { id: client.id, name: client.name }]));
  const sessions = new Map<string, { user: WebUser; expires: number }>();
  const attempts = new Map<string, { count: number; until: number }>();
  const dummySalt = randomBytes(16), dummyKey = randomBytes(32);
  let verifying = 0;

  function userFor(req: FastifyRequest) {
    const key = sessionKey(req);
    const session = key && sessions.get(key);
    if (!key || !session) throw loginRequired();
    if (session.expires <= clock().getTime()) {
      sessions.delete(key);
      throw loginRequired();
    }
    return session.user;
  }
  function publicProfile(user: WebUser) {
    return { user: { id: user.id, username: user.username, role: user.role },
      workspaces: user.client_ids.map(id => workspaces.get(id)!) };
  }
  async function checkPassword(username: string, password: string) {
    const now = clock().getTime();
    const user = users.get(username.trim().toLowerCase());
    // Unknown usernames share a bucket, so untrusted input cannot grow the map.
    const bucketId = user?.id ?? '';
    let bucket = attempts.get(bucketId);
    if (!bucket || bucket.until <= now) {
      bucket = { count: 0, until: now + attemptWindow };
      attempts.set(bucketId, bucket);
    }
    if (verifying >= 4 || bucket.count >= 8) throw throttled();
    bucket.count++;
    verifying++;
    try {
      const hash = user?.password_hash.split('$');
      const salt = hash ? Buffer.from(hash[1]!, 'hex') : dummySalt;
      const expected = hash ? Buffer.from(hash[2]!, 'hex') : dummyKey;
      const valid = timingSafeEqual(await derive(password, salt), expected);
      if (!valid || !user) throw new ApiError(401, 'LOGIN_FAILED', '账号或密码不正确。');
      if (attempts.get(bucketId) === bucket) attempts.delete(bucketId);
      return user;
    } finally { verifying--; }
  }

  app.addHook('onRequest', async (req, reply) => {
    if (req.routeOptions.config.enrollmentEndpoint) return;
    if (req.routeOptions.config.webSessionEndpoint) {
      reply.header('Cache-Control', 'no-store');
      if (req.method !== 'GET' && req.method !== 'HEAD') requireSameOrigin(req);
      return;
    }
    if (req.headers.authorization !== undefined || !req.headers.cookie) {
      req.principal = config.authenticate(req.headers.authorization);
      return;
    }
    reply.header('Cache-Control', 'no-store');
    const user = userFor(req);
    if (req.method !== 'GET' && req.method !== 'HEAD') requireSameOrigin(req);
    const clientId = req.headers['x-beacon-workspace'] ?? user.client_ids[0];
    if (typeof clientId !== 'string' || !user.client_ids.includes(clientId)) throw forbidden();
    req.principal = { role: 'admin', clientId };
  });

  const url = '/api/v1/session';
  const options = { config: { webSessionEndpoint: true } };
  app.get(url, options, async req => publicProfile(userFor(req)));
  app.post<{ Body: { username: string; password: string } }>(url, { ...options, bodyLimit: 8192, schema: { body: {
    type: 'object', additionalProperties: false, required: ['username', 'password'], properties: {
      username: { type: 'string', minLength: 1, maxLength: 128 }, password: { type: 'string', minLength: 1, maxLength: 1024 },
    },
  } } }, async (req, reply) => {
    const user = await checkPassword(req.body.username, req.body.password);
    const now = clock().getTime();
    const previous = sessionKey(req);
    if (previous) sessions.delete(previous);
    for (const [key, session] of sessions) if (session.expires <= now) sessions.delete(key);
    const token = randomBytes(32).toString('base64url');
    sessions.set(digest(token), { user, expires: now + sessionSeconds * 1000 });
    reply.header('Set-Cookie', cookieName + '=' + token + cookieAttrs + sessionSeconds);
    return publicProfile(user);
  });
  app.delete(url, options, async (req, reply) => {
    const key = sessionKey(req);
    if (key) sessions.delete(key);
    return reply.header('Set-Cookie', cookieName + '=' + cookieAttrs + '0').code(204).send();
  });
}
