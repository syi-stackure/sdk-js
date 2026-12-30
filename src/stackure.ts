import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import https from 'node:https';
import { text } from 'node:stream/consumers';
import type { TLSSocket } from 'node:tls';
import {
  DIRECTORY_TEAMS_PATH,
  DIRECTORY_USERS_PATH,
  EVENTS_PATH,
  EXCHANGE_PATH,
  MAGIC_LINK_PATH,
  DELETE_WAIT_MS,
  MAX_CHECK_OUTAGE_MS,
  MAX_EVENTS,
  MAX_KNOCK_AGE,
  MAX_OUTAGE_GAP_MS,
  MAX_RETRIES,
  PLATFORM_COOKIE,
  REQUEST_TIMEOUT_MS,
  RETRY_DELAY_MS,
  SESSION_COOKIE,
  SIGN_IN_PAGE,
  SIGN_OUT_PATH,
  VALIDATE_PATH,
  appId,
  appSecret,
  configuredAppSecret,
  env,
  requiredBaseUrl,
} from './config.js';
import { StackureError } from './errors.js';
import { isLoopbackHost, isUUID, validateEmail } from './validation.js';

/** An authenticated Stackure user. */
export interface User {
  user_id: string;
  account_id: string;
  user_email: string;
  user_first_name: string;
  user_last_name: string;
  /** Whether the user is an app admin or owner in their Stackure org, in charge of its apps */
  user_is_app_admin: boolean;
  /** The Stackure teams the user belongs to in their org, empty when none */
  user_teams: Team[];
}

/** A Stackure team. */
export interface Team {
  team_id: string;
  team_name: string;
}

/** A user listed by `directoryUsers()`. */
export interface DirectoryUser {
  user_id: string;
  user_email: string;
  user_first_name: string;
  user_last_name: string;
}

/** Options for `directoryUsers()` and `directoryTeams()`. */
export interface DirectoryOptions {
  /** Search text, matching a user's name, email and job title, or a team's name */
  query?: string;
  /** `nextCursor` from the previous page */
  cursor?: string;
  /** Page size: 100 by default, 200 at most */
  limit?: number;
  /** Only these IDs that can open the app, up to 200, to check or name people and teams you already store */
  ids?: string[];
}

/** One page from `directoryUsers()` or `directoryTeams()`, sorted by name. */
export interface DirectoryPage<T> {
  items: T[];
  /** Pass as `cursor` to get the next page; absent on the last one */
  nextCursor?: string;
  /** Total matches, on the first page when there are 10,000 or fewer */
  total?: number;
}

/** Successful `sendMagicLink()` response. */
export interface MagicLinkResponse {
  message: string;
}

/** Why a `verify()` call did not authenticate. */
export interface VerifyError {
  /** HTTP status code: 401 or 500 */
  code: number;
  message: string;
  /** Where to send an unauthenticated browser to sign in */
  sign_in_url?: string | undefined;
}

/** Outcome of a `verify()` call. */
export interface VerifyResult {
  authenticated: boolean;
  user?: User;
  error?: VerifyError;
}

/** Raw `validateSession()` response. */
export interface Session {
  authenticated: boolean;
  user?: User;
  sign_in_url?: string;
}

export interface DevSignIn {
  url: string;
  challenge: string;
}

interface CallOpts {
  body?: unknown;
  query?: Record<string, string> | string[][];
  token?: string;
  bearer?: string;
  credential?: string;
  ignoreBody?: boolean;
  ua?: string;
  ip?: string;
  seen?: (h: IncomingHttpHeaders) => void;
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

let ownAgent: http.Agent | undefined;

function protocolOf(url: string): typeof https {
  return url.toLowerCase().startsWith('https:') ? https : (http as unknown as typeof https);
}

function sharedAgent(url: string): http.Agent {
  return ownAgent ?? protocolOf(url).globalAgent;
}

function renewAgent(url: string, old: http.Agent): http.Agent {
  if (old !== sharedAgent(url)) return sharedAgent(url);
  const { Agent, globalAgent } = protocolOf(url);
  if (globalAgent.constructor !== Agent) return new Agent({ ...globalAgent.options, keepAlive: false });
  return (ownAgent = new Agent({ ...globalAgent.options }));
}

function send(url: string, options: http.RequestOptions, body: string | undefined): Promise<Reply> {
  return new Promise((resolve, reject) => {
    protocolOf(url)
      .request(url, options, (res) => {
        text(res).then((t) => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: t }), reject);
      })
      .on('error', reject)
      .end(body);
  });
}

async function request<T>(method: string, path: string, o: CallOpts = {}): Promise<T> {
  const url = requiredBaseUrl() + path + (o.query ? '?' + new URLSearchParams(o.query) : '');
  const secret = o.bearer ? configuredAppSecret() : appSecret();
  const headers: Record<string, string> = secret ? { 'X-App-Secret': secret } : {};
  if (o.bearer) headers['Authorization'] = `Bearer ${o.bearer}`;
  if (o.credential) headers['Authorization'] = `Bearer ${o.credential}`;
  if (o.body !== undefined) headers['Content-Type'] = 'application/json';
  if (o.ua) headers['User-Agent'] = o.ua;
  if (o.ip) headers['Stackure-Client-IP'] = o.ip;
  if (o.token) headers['Cookie'] = `${PLATFORM_COOKIE}=${o.token}`;
  const body = o.body === undefined ? undefined : JSON.stringify(o.body);

  const start = performance.now();
  const timeout = () => new StackureError('timeout', `request timed out after ${REQUEST_TIMEOUT_MS}ms`);
  const hasRetry = (attempt: number) => method === 'GET' && attempt < MAX_RETRIES;
  const canRetry = (attempt: number) => hasRetry(attempt) && performance.now() - start + RETRY_DELAY_MS < REQUEST_TIMEOUT_MS;

  let last: StackureError | undefined;
  let agent = sharedAgent(url);
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (last) {
      agent = renewAgent(url, agent);
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    }
    const remaining = Math.max(0, start + REQUEST_TIMEOUT_MS - performance.now());
    const signal = AbortSignal.timeout(Math.floor(hasRetry(attempt) ? remaining / (MAX_RETRIES - attempt + 1) : remaining));

    let res: Reply;
    try {
      res = await send(url, { method, headers, signal, agent }, body);
    } catch (e) {
      if (signal.aborted) {
        agent = renewAgent(url, agent);
        if (hasRetry(attempt)) continue;
        throw timeout();
      }
      last = new StackureError(
        'network',
        `network request failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      if (canRetry(attempt)) continue;
      throw last;
    }

    o.seen?.(res.headers);
    if (res.status >= 500 && canRetry(attempt)) {
      last = new StackureError('network', `server error (${res.status})`, res.status);
      continue;
    }
    return handleResponse<T>(res, o.ignoreBody);
  }

  throw last ?? new StackureError('network', 'request failed after retries');
}

function handleResponse<T>(res: Reply, ignoreBody = false): T {
  if (res.status < 200 || res.status > 299) {
    const t = res.text || 'unknown error';
    if (res.status === 401) throw new StackureError('auth', t, 401);
    if (res.status === 403) throw new StackureError('forbidden', t, 403);
    throw new StackureError('network', `api error (${res.status}): ${t}`, res.status);
  }

  if (ignoreBody) return undefined as T;
  try {
    return JSON.parse(res.text) as T;
  } catch {
    throw new StackureError('network', 'invalid JSON response from server', res.status);
  }
}

export function reqUrl(req: IncomingMessage): string {
  return (req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? '/';
}

export function isHttps(req: IncomingMessage): boolean {
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]!.trim().toLowerCase();
  return (req.socket as TLSSocket)?.encrypted === true || proto === 'https' || proto === 'wss';
}

export function cookieName(req: IncomingMessage, name: string): string {
  return isHttps(req) ? `__Host-${name}` : name;
}

const trimBlank = (s: string): string => s.replace(/^[ \t]+|[ \t]+$/g, '');

export function cookie(req: IncomingMessage, name: string): string {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && trimBlank(part.slice(0, i)) === cookieName(req, name)) {
      const v = trimBlank(part.slice(i + 1));
      return v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v;
    }
  }
  return '';
}

export function clientIp(req: IncomingMessage): string {
  const fwd = req.headers['x-forwarded-for'];
  const first = Array.isArray(fwd) ? fwd[0] : fwd;
  if (first) return first.split(',')[0]!.trim();
  return req.socket?.remoteAddress ?? '';
}

export function sessionToken(req: IncomingMessage): string {
  return cookie(req, SESSION_COOKIE);
}

export function isLoopback(req: IncomingMessage): boolean {
  return isLoopbackHost(req.headers.host ?? '');
}

export function bearerToken(req: IncomingMessage): string {
  return /^Bearer +(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
}

/**
 * Send a passwordless sign-in email.
 *
 * @example
 * ```typescript
 * const { message } = await sendMagicLink('user@example.com');
 * ```
 */
export async function sendMagicLink(email: string): Promise<MagicLinkResponse> {
  validateEmail(email);
  return request<MagicLinkResponse>('POST', MAGIC_LINK_PATH, {
    body: { user_email: email, app_id: appId() },
  });
}

let outage: { since: number; lastFailure: number; answered: boolean } | undefined;

export function noteFailedCheck(): boolean {
  const now = performance.now();
  const ended = !outage || (outage.answered && now - outage.lastFailure > MAX_OUTAGE_GAP_MS);
  outage = { since: ended ? now : outage!.since, lastFailure: now, answered: false };
  return now - outage.since > MAX_CHECK_OUTAGE_MS;
}

function answeredCheck<T extends Session>(s: T): T {
  const session = withFacts(s);
  if (outage) outage.answered = true;
  return session;
}

export async function validateToken(token: string, req: IncomingMessage, dev?: DevSignIn): Promise<Session & Validated> {
  const id = appId();

  if (!isUUID(token) && !dev) {
    return { authenticated: false, sign_in_url: `${requiredBaseUrl()}${SIGN_IN_PAGE}?app_id=${id}` };
  }

  const query: Record<string, string> = { app_id: id };
  if (dev) {
    query['return'] = dev.url;
    query['challenge'] = dev.challenge;
  }
  return answeredCheck(
    await getWithSession<Session & Validated>(VALIDATE_PATH, query, isUUID(token) ? token : '', req),
  );
}

export async function exchangeCode(code: string, verifier: string, req: IncomingMessage): Promise<string> {
  const res = await request<{ session_token?: string }>('POST', EXCHANGE_PATH, {
    body: { app_id: appId(), code, verifier },
    ua: req.headers['user-agent'] ?? '',
    ip: clientIp(req),
  });
  if (!isUUID(res.session_token ?? '')) throw new StackureError('network', 'invalid exchange response');
  return res.session_token!;
}

/**
 * List the users in the caller's Stackure org who can open the app, one page
 * at a time, for pickers and sharing. Authenticated by the request's session
 * cookie, so call it from a route behind `auth()`; MCP bearer tokens are not
 * accepted. Throws `StackureError`, with code `auth` when there is no valid
 * session.
 *
 * @example
 * ```typescript
 * const { items, nextCursor, total } = await directoryUsers(req, { query: 'ada' });
 * const next = nextCursor && (await directoryUsers(req, { query: 'ada', cursor: nextCursor }));
 * ```
 */
export function directoryUsers(req: IncomingMessage, opts: DirectoryOptions = {}): Promise<DirectoryPage<DirectoryUser>> {
  return directory(DIRECTORY_USERS_PATH, req, opts);
}

/**
 * List the teams in the caller's Stackure org that have the app, one page at a
 * time: every team when the app is available to everyone, otherwise the teams
 * it's shared with. Authenticated like `directoryUsers()`.
 *
 * @example
 * ```typescript
 * const { items } = await directoryTeams(req, { limit: 50 });
 * ```
 */
export function directoryTeams(req: IncomingMessage, opts: DirectoryOptions = {}): Promise<DirectoryPage<Team>> {
  return directory(DIRECTORY_TEAMS_PATH, req, opts);
}

async function directory<T>(path: string, req: IncomingMessage, o: DirectoryOptions): Promise<DirectoryPage<T>> {
  const query = [['app_id', appId()]];
  const token = sessionToken(req);
  if (!isUUID(token)) throw new StackureError('auth', 'invalid session');
  if (o.query) query.push(['q', o.query]);
  if (o.cursor) query.push(['cursor', o.cursor]);
  if (o.limit) query.push(['limit', String(o.limit)]);
  for (const id of o.ids ?? []) query.push(['id', id]);
  let h: IncomingHttpHeaders = {};
  const page: DirectoryPage<T> = {
    items: await getWithSession<T[]>(path, query, token, req, (r) => (h = r)),
  };
  const next = h['x-next-cursor'];
  const total = h['x-total-count'];
  if (typeof next === 'string' && next) page.nextCursor = next;
  if (typeof total === 'string' && /^\d+$/.test(total)) page.total = Number(total);
  return page;
}

type OrgClosed = (accountId: string) => unknown;

interface AppEvent {
  id: string;
  type: string;
  data: { account_id: string };
}

interface AppEvents {
  events: AppEvent[];
  more: boolean;
}

let orgClosed: OrgClosed | undefined;
let draining: Promise<boolean> | undefined;
let unhandled = false;
const deleting = new Set<string>();
const drains = new EventEmitter().setMaxListeners(0);

/**
 * Register the function that deletes what the app stores for a closed
 * organization. When an organization closes in Stackure, every app it used
 * that another organization added is asked to delete what it stores for it
 * and for the organizations under it.
 *
 * `accountId` is the closed organization's ID, the same value as
 * `User.account_id`. There is no scheduled job, endpoint or setting to add.
 * Stackure tells the app at once with a signed POST to its registered URL, or
 * its MCP URL, that says only that closures wait. `auth()` and `mcp()` check
 * the signature and answer it before your code and before any session check.
 * The SDK also checks once when `onOrgClosed` is called, and Stackure reports
 * waiting closures on the session checks the SDK already makes. The SDK then
 * runs the function once for each closed organization and tells Stackure each
 * one is done when the function returns or its promise resolves. Calling
 * `onOrgClosed` again replaces the function.
 *
 * `auth()` or `mcp()` must run for every method on that URL, such as with
 * `app.use(auth())`, and before any middleware that turns away a POST from
 * another site, such as a CSRF check, as the sign-in handoff needs too. Let a
 * POST with a `Stackure-Signature` header through a firewall or bot filter in
 * front of the app. If one can't get through, Stackure tries again for about
 * 7 days, and the next session check still delivers.
 *
 * The function must be safe to repeat and to overlap: the same organization
 * can arrive again, for example when the app stops between deleting and
 * telling Stackure, and 2 copies of the app can delete it at the same time. It
 * must also succeed when there is nothing left to delete. When it throws or its
 * promise rejects, the SDK logs it, goes on to the next organization, and tries
 * that one again when Stackure next tells it or on a later check, at least 5
 * minutes later. When it still runs after 5 minutes, the SDK logs that, goes on
 * to the next organization, and tells Stackure when it ends. Stackure keeps
 * each one waiting for 1 year.
 *
 * Stackure's POST is answered when the deletes are done. Stackure waits 1
 * minute for the answer, and a delete carries on after that for as long as the
 * process runs. Some hosts, such as serverless ones, stop a process once it has
 * answered or its caller has hung up, or end a request sooner. There, hand a
 * delete that can take longer to the host's own background job, or do it in
 * steps that are safe to repeat and throw until all are done.
 *
 * Until `onOrgClosed` is registered, the SDK logs once that closed
 * organizations are waiting, and the app's page in Stackure shows how many.
 * Only the app secret receives closed organizations; the development secret
 * never does.
 *
 * @example
 * ```typescript
 * onOrgClosed(async (accountId) => {
 *   await db.deleteOrg(accountId);
 * });
 * ```
 */
export function onOrgClosed(fn: (accountId: string) => unknown): void {
  orgClosed = fn;
  drainEvents();
}

export function noteEvents(waiting = 0): void {
  if (waiting > 0 && handled()) drainEvents();
}

function handled(): boolean {
  if (!orgClosed && !unhandled) {
    unhandled = true;
    console.error('stackure: closed organizations are waiting for this app to delete their data. Register stackure.onOrgClosed to delete it.');
  }
  return orgClosed !== undefined;
}

function drainEvents(): void {
  if (!orgClosed || draining) return;
  draining = processEvents(orgClosed)
    .catch(notDeleted)
    .finally(() => {
      draining = undefined;
      drains.emit('end');
    });
}

/**
 * The status that answers a knock, Stackure saying that events wait. A drain
 * already running may have missed them, so it runs another, unless the sender
 * hangs up first. Once started, the drain carries on without the sender.
 */
export async function knockStatus(signature: string, gone: AbortSignal): Promise<204 | 401 | 503> {
  if (!signedNow(signature)) return 401;
  if (!handled()) return 503;
  while (draining && !gone.aborted) await once(drains, 'end', { signal: gone }).catch(() => {});
  if (gone.aborted) return 503;
  drainEvents();
  return (await draining) ? 204 : 503;
}

function signedNow(signature: string): boolean {
  const [sent = '', ...signatures] = signature.split(',');
  const at = /^t=(\d{1,12})$/.exec(sent)?.[1];
  const { appId: id, appSecret: secret } = env();
  if (!at || !id || !secret || Math.abs(Date.now() / 1000 - Number(at)) > MAX_KNOCK_AGE) return false;
  const key = createHash('sha256').update(secret).digest('hex');
  const want = Buffer.from(`v1=${createHmac('sha256', key).update(`${at}.${id}`).digest('hex')}`);
  return signatures.some((s) => {
    const one = Buffer.from(s);
    return one.length === want.length && timingSafeEqual(one, want);
  });
}

/** One organization that fails or never ends keeps no other waiting: the rest are deleted and acknowledged. */
async function processEvents(fn: OrgClosed): Promise<boolean> {
  let ack: string[] = [];
  let done = true;
  for (;;) {
    const res = await takeEvents(ack, MAX_EVENTS);
    ack = [];
    let page = true;
    for (const e of res.events) {
      if (e.type !== 'org.closed') continue;
      const err = await deleteOrg(fn, e);
      if (err) page = notDeleted(err);
      else ack.push(e.id);
    }
    done &&= page;
    if (res.more && (page || ack.length > 0)) continue;
    if (ack.length > 0) await takeEvents(ack, 0);
    return done;
  }
}

function notDeleted(e: unknown): false {
  console.error('stackure: closed organizations not deleted yet:', e instanceof Error ? e.message : String(e));
  return false;
}

/**
 * A delete still running after DELETE_WAIT_MS is left to finish on its own, and
 * to be acknowledged then. Meanwhile it isn't started again.
 */
async function deleteOrg(fn: OrgClosed, e: AppEvent): Promise<Error | undefined> {
  const id = e.data.account_id;
  if (deleting.has(id)) return new Error(`deleting organization ${id} still runs`);
  deleting.add(id);
  const ended = runOrgClosed(fn, id).finally(() => deleting.delete(id));
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), DELETE_WAIT_MS).unref();
  });
  const err = await Promise.race([ended, late]);
  clearTimeout(timer);
  if (err !== true) return err;
  ended
    .then(async (failed) => {
      if (failed) throw failed;
      await takeEvents([e.id], 0);
    })
    .catch(notDeleted);
  return new Error(`deleting organization ${id} still runs after ${DELETE_WAIT_MS / 60_000} minutes`);
}

async function runOrgClosed(fn: OrgClosed, accountId: string): Promise<Error | undefined> {
  try {
    await fn(accountId);
    return undefined;
  } catch (e) {
    return new Error(`deleting organization ${accountId}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function takeEvents(ack: string[], max: number): Promise<AppEvents> {
  return request<AppEvents>('POST', EVENTS_PATH, {
    body: { app_id: appId(), ack, max_events: max },
  });
}

function getWithSession<T>(
  path: string,
  query: Record<string, string> | string[][],
  token: string,
  req: IncomingMessage,
  seen?: (h: IncomingHttpHeaders) => void,
): Promise<T> {
  return request<T>('GET', path, {
    query,
    ua: req.headers['user-agent'] ?? '',
    ip: clientIp(req),
    token,
    ...(seen && { seen }),
  });
}

const USER_FIELDS = ['user_id', 'account_id', 'user_email', 'user_first_name', 'user_last_name'] as const;

function withFacts<T extends Session>(s: T): T {
  if (s.user) {
    const user = s.user;
    if (USER_FIELDS.some((f) => typeof user[f] !== 'string')) throw new StackureError('network', 'unexpected user payload format');
    user.user_is_app_admin ??= false;
    user.user_teams ??= [];
  }
  return s;
}

export interface Validated {
  events_waiting?: number;
  renewed?: boolean;
}

export interface McpSession extends Session {
  www_authenticate?: string;
}

export async function validateMcp(token: string, mcp: string, req: IncomingMessage): Promise<McpSession & Validated> {
  return answeredCheck(
    await request<McpSession & Validated>('GET', VALIDATE_PATH, {
      query: { app_id: appId(), mcp },
      ua: req.headers['user-agent'] ?? '',
      ip: clientIp(req),
      credential: isUUID(token) ? token : '',
    }),
  );
}

export async function signOut(token: string, req: IncomingMessage): Promise<void> {
  return request<void>('POST', SIGN_OUT_PATH, {
    bearer: token,
    ignoreBody: true,
    ua: req.headers['user-agent'] ?? '',
    ip: clientIp(req),
  });
}
