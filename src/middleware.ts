import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CODE_COOKIE,
  CODE_MAX_AGE,
  CODE_PARAM,
  HOME_PAGE,
  MAX_HANDOFF_BODY,
  MAX_RETURN,
  RETURN_COOKIE,
  RETURN_MAX_AGE,
  SESSION_COOKIE,
  SESSION_COOKIE_MAX_AGE,
  SIGN_IN_PAGE,
  SIGN_OUT_PAGE,
  TOKEN_PARAM,
  VERIFIER_BYTES,
  VERIFIER_COOKIE,
  VERIFIER_MAX_AGE,
  baseUrl,
  origin,
} from './config.js';
import { StackureError } from './errors.js';
import {
  bearerToken,
  cookie,
  cookieName,
  exchangeCode,
  isHttps,
  isLoopback,
  knockStatus,
  noteEvents,
  noteFailedCheck,
  reqUrl,
  sessionToken,
  signOut,
  validateMcp,
  validateToken,
} from './stackure.js';
import type { DevSignIn, Session, User, VerifyError, VerifyResult } from './stackure.js';
import { isUUID } from './validation.js';

/** Request shape the middleware reads from and attaches the user to. */
export interface StackureRequest extends IncomingMessage {
  user?: User | undefined;
  body?: unknown;
  originalUrl?: string;
}

type Next = (err?: unknown) => void;

/** The user attached by `auth()` or `mcp()`, or undefined if the request was not authenticated. */
export function userFromRequest(req: StackureRequest): User | undefined {
  return req.user;
}

/**
 * Verify a request without throwing. Callers inspect `authenticated` and
 * decide how to respond.
 *
 * @example
 * ```typescript
 * const result = await verify(req);
 * if (!result.authenticated) return res.status(result.error!.code).json(result.error);
 * ```
 */
export async function verify(req: IncomingMessage): Promise<VerifyResult> {
  return (await check(req))[0];
}

async function check(req: IncomingMessage, dev?: DevSignIn): Promise<[VerifyResult, boolean]> {
  let session: Session;
  let renewed: boolean;
  try {
    [session, renewed] = await validate(sessionToken(req), req, dev);
  } catch (e) {
    return [{ authenticated: false, error: verifyFailed(req, e) }, false];
  }

  const user = session.user;
  if (!session.authenticated || !user) {
    return [
      {
        authenticated: false,
        error: {
          code: 401,
          message: 'Valid authentication required',
          sign_in_url: session.sign_in_url,
        },
      },
      false,
    ];
  }

  return [{ authenticated: true, user }, renewed];
}

/**
 * Validate the request's session against Stackure. Throws `StackureError`.
 * A request without a well-formed session token gets the sign-in URL
 * without a Stackure call.
 *
 * Most callers want `verify()` or `auth()` instead.
 */
export async function validateSession(req: IncomingMessage): Promise<Session> {
  return (await validate(sessionToken(req), req))[0];
}

async function validate(token: string, req: IncomingMessage, dev?: DevSignIn): Promise<[Session, boolean]> {
  const { events_waiting, renewed, ...session } = await validateToken(token, req, dev);
  noteEvents(events_waiting);
  return [session, renewed ?? false];
}

function logged(what: string, e: unknown, level: 'error' | 'info'): false {
  console[level](`stackure: ${what}:`, e instanceof Error ? e.message : String(e));
  return false;
}

function logFailedCall(req: IncomingMessage, what: string, e: unknown): false {
  const refused = !(e instanceof StackureError) || e.code === 'validation' || Math.floor((e.statusCode ?? 0) / 100) === 4;
  return logged(what, e, !req.socket?.destroyed && (refused || noteFailedCheck()) ? 'error' : 'info');
}

function verifyFailed(req: IncomingMessage, e: unknown): VerifyError {
  logFailedCall(req, 'verification error', e);
  return { code: 500, message: 'Authentication verification failed' };
}

function wantsHtml(req: IncomingMessage): boolean {
  const accept = String(req.headers['accept'] ?? '');
  return accept.includes('text/html') && !accept.includes('application/json');
}

function isPageVisit(req: IncomingMessage): boolean {
  return req.method === 'GET' && wantsHtml(req) && (req.headers['sec-fetch-dest'] ?? 'document') === 'document';
}

function failurePage(message: 'appUnavailable' | 'localhostFailed'): string {
  return `${baseUrl()}${SIGN_IN_PAGE}?state=error&message=${message}`;
}

function headerLines(req: IncomingMessage, name: string): number {
  return req.rawHeaders.filter((h, i) => i % 2 === 0 && h.toLowerCase() === name).length;
}

function sameOriginPost(req: IncomingMessage): boolean {
  if (req.method !== 'POST') return false;
  if (['sec-fetch-site', 'origin', 'host'].some((h) => headerLines(req, h) > 1)) return false;
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined) return site === 'same-origin';
  const m = /^([a-z][a-z\d+.-]*):\/\/([^/]+)$/i.exec(req.headers.origin ?? '');
  if (!m || (isHttps(req) && m[1]!.toLowerCase() !== 'https')) return false;
  return m[2]!.toLowerCase() === (req.headers.host ?? '').toLowerCase();
}

function peekBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  const atEnd = () =>
    size >= Number(req.headers['content-length']) || (req.complete && req.readableLength === 0);
  if (req.readableEnded || atEnd()) return Promise.resolve('');

  return new Promise((resolve) => {
    const done = () => {
      req.off('readable', more).off('end', done).off('close', done).off('error', done);
      if (!req.readableEnded) for (const c of chunks.toReversed()) req.unshift(c);
      resolve(size > MAX_HANDOFF_BODY ? '' : Buffer.concat(chunks).toString());
    };
    const more = () => {
      while (size <= MAX_HANDOFF_BODY && !atEnd()) {
        const c: Buffer | null = req.read();
        if (c === null) break;
        chunks.push(c);
        size += c.length;
      }
      if (size > MAX_HANDOFF_BODY || atEnd()) done();
    };
    req.on('readable', more).on('end', done).on('close', done).on('error', done);
  });
}

async function formField(req: StackureRequest, field: string, origins: string[]): Promise<string> {
  if (req.method !== 'POST') return '';
  if (!origins.includes(String(req.headers['origin'] ?? ''))) return '';
  if (!String(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) {
    return '';
  }

  const b = req.body;
  if (b && typeof b === 'object') return String((b as Record<string, unknown>)[field] ?? '');
  const raw = typeof b === 'string' ? b : await peekBody(req);
  return raw.length > MAX_HANDOFF_BODY ? '' : (new URLSearchParams(raw).get(field) ?? '');
}

function setCookie(req: IncomingMessage, res: ServerResponse, name: string, value: string, maxAge: number) {
  const parts = [`${cookieName(req, name)}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (isHttps(req)) parts.push('Secure');
  parts.push(`Max-Age=${maxAge}`);

  const prev = res.getHeader('Set-Cookie');
  const list = prev === undefined ? [] : Array.isArray(prev) ? prev.map(String) : [String(prev)];
  res.setHeader('Set-Cookie', [...list, parts.join('; ')]);
}

function redirect(res: ServerResponse, status: number, url: string) {
  res.setHeader('Location', url);
  res.writeHead(status);
  res.end();
}

function here(req: IncomingMessage): string {
  const u = reqUrl(req);
  return /^\/(?![\/\\])/.test(u) ? u : '/';
}

function returnPath(url: string): string {
  const [path, ...query] = url.split('?');
  const kept = query.join('?').split('&').filter((p) => !p.startsWith(`${TOKEN_PARAM}=`)).join('&');
  const to = kept ? `${path}?${kept}` : path!;
  return /^\/(?![\/\\])[\x21-\x7e]*$/.test(to) && encodeURIComponent(to).length <= MAX_RETURN ? to : '';
}

function keepReturn(req: IncomingMessage, res: ServerResponse) {
  const to = returnPath(reqUrl(req));
  setCookie(req, res, RETURN_COOKIE, encodeURIComponent(to), to ? RETURN_MAX_AGE : 0);
}

function takeReturn(req: IncomingMessage, res: ServerResponse): string {
  const kept = isPageVisit(req) && cookie(req, RETURN_COOKIE);
  if (!kept) return '';
  setCookie(req, res, RETURN_COOKIE, '', 0);
  const to = returnPath(new URLSearchParams(`to=${kept}`).get('to')!);
  return to === returnPath(reqUrl(req)) ? '' : to;
}

async function adoptToken(req: StackureRequest, res: ServerResponse): Promise<boolean> {
  const token = await formField(req, TOKEN_PARAM, [origin()]);
  if (!token) return false;
  let session: Session;
  try {
    [session] = await validate(token, req);
  } catch (e) {
    refuse(req, res, verifyFailed(req, e));
    return true;
  }
  if (!session.authenticated) return false;

  setCookie(req, res, SESSION_COOKIE, token, SESSION_COOKIE_MAX_AGE);
  redirect(res, 303, here(req));
  return true;
}

function devSignIn(req: IncomingMessage, verifier: string): DevSignIn {
  return {
    url: `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}${here(req)}`,
    challenge: createHash('sha256').update(verifier).digest('base64url'),
  };
}

async function stashCode(req: StackureRequest, res: ServerResponse): Promise<boolean> {
  const code = await formField(req, CODE_PARAM, ['null', origin()]);
  if (!/^[0-9a-f]{64}$/.test(code)) return false;

  setCookie(req, res, CODE_COOKIE, code, CODE_MAX_AGE);
  redirect(res, 303, here(req));
  return true;
}

async function answerKnock(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const signature = req.headers['stackure-signature'];
  if (req.method !== 'POST' || !signature) return false;
  const gone = new AbortController();
  res.once('close', () => gone.abort());
  const status = await knockStatus(String(signature), gone.signal);
  if (status === 204) res.writeHead(status).end();
  else deny(res, status, status === 401 ? 'invalid signature' : 'closed organizations not deleted yet');
  return true;
}

async function redeemCode(req: StackureRequest, res: ServerResponse): Promise<boolean> {
  const code = cookie(req, CODE_COOKIE);
  if (!code) return false;
  setCookie(req, res, CODE_COOKIE, '', 0);
  setCookie(req, res, VERIFIER_COOKIE, '', 0);

  const token = await exchangeCode(code, cookie(req, VERIFIER_COOKIE), req).catch((e: unknown) => {
    logged('localhost sign-in failed', e, 'info');
    return '';
  });
  if (!token) {
    if (wantsHtml(req)) redirect(res, 303, failurePage('localhostFailed'));
    else deny(res, 401, 'localhost sign-in failed, reload to try again');
    return true;
  }

  setCookie(req, res, SESSION_COOKIE, token, SESSION_COOKIE_MAX_AGE);
  redirect(res, 303, here(req));
  return true;
}

/**
 * Middleware that enforces authentication, and completes Stackure's sign-in
 * handoff by validating the POSTed `session_token` (an app-scoped session
 * token valid only for this app) and storing it as a `stackure_session`
 * cookie on your domain, `__Host-stackure_session` over https.
 *
 * On success the user is attached to `req.user` (see `userFromRequest`).
 * Browser requests (Accept: text/html) redirect to sign-in on 401, and to a
 * Stackure page that says sign-in couldn't be confirmed when the check fails;
 * API requests get JSON.
 *
 * On localhost or 127.0.0.1 with the app's development secret, sign-in
 * returns to the page that asked for it: Stackure posts a one-time code
 * there, and the middleware swaps it for a session using the secret and a
 * check value it keeps in a cookie. Only app admins of the organization that
 * added the app can sign in this way.
 *
 * @example
 * ```typescript
 * app.get('/admin', auth(), (req, res) => {
 *   res.json({ user: userFromRequest(req) });
 * });
 * ```
 */
export function auth() {
  return async (req: StackureRequest, res: ServerResponse, next: Next): Promise<void> => {
    if ((await answerKnock(req, res)) || (await adoptToken(req, res))) return;

    const local = isLoopback(req);
    if (local && ((await stashCode(req, res)) || (await redeemCode(req, res)))) return;

    const verifier = local ? randomBytes(VERIFIER_BYTES).toString('base64url') : '';
    const [result, renewed] = await check(req, local ? devSignIn(req, verifier) : undefined);
    const err = result.error;

    if (!result.authenticated && err) {
      if (err.code === 401 && wantsHtml(req) && err.sign_in_url) {
        if (local) setCookie(req, res, VERIFIER_COOKIE, verifier, VERIFIER_MAX_AGE);
        else if (isPageVisit(req)) keepReturn(req, res);
        redirect(res, 302, err.sign_in_url);
        return;
      }

      refuse(req, res, err);
      return;
    }

    if (renewed) setCookie(req, res, SESSION_COOKIE, sessionToken(req), SESSION_COOKIE_MAX_AGE);
    const to = takeReturn(req, res);
    if (to) return redirect(res, 303, to);
    req.user = result.user;
    next();
  };
}

function refuse(req: IncomingMessage, res: ServerResponse, err: VerifyError) {
  if (err.code === 500 && wantsHtml(req)) return redirect(res, 303, failurePage('appUnavailable'));

  const label = err.code === 401 ? 'Unauthorized' : 'Error';
  res.setHeader('Content-Type', 'application/json');
  res.writeHead(err.code);
  res.end(
    JSON.stringify({
      error: label,
      message: err.message,
      sign_in_url: err.sign_in_url ?? '',
    }),
  );
}

function deny(res: ServerResponse, status: number, error: string) {
  res.setHeader('Content-Type', 'application/json');
  res.writeHead(status);
  res.end(JSON.stringify({ error }));
}

/**
 * Middleware that protects an MCP endpoint. AI clients (Claude, Claude Code,
 * VS Code, Cursor) sign users in through Stackure and send the credential as
 * `Authorization: Bearer`. Every MCP request is checked against Stackure in
 * real time with the same app secret; cookies are ignored.
 *
 * On success the user is attached to `req.user` (see `userFromRequest`).
 * A request that is not signed in gets a 401 whose `WWW-Authenticate` header
 * tells the AI client where to sign in and a failed check gets a 503, both
 * as JSON.
 *
 * The MCP endpoint must be served from the same site as the app's registered
 * URL unless an MCP URL is set for the app in Stackure.
 *
 * @example
 * ```typescript
 * app.all('/mcp', mcp(), (req, res) => {
 *   const user = userFromRequest(req);
 * });
 * ```
 */
export function mcp() {
  return async (req: StackureRequest, res: ServerResponse, next: Next): Promise<void> => {
    if (await answerKnock(req, res)) return;
    const path = reqUrl(req).split(/[?#]/)[0];
    const url = `${isHttps(req) ? 'https' : 'http'}://${req.headers.host ?? ''}${path}`;
    const session = await validateMcp(bearerToken(req), url, req).catch((e: unknown) => logFailedCall(req, 'verification error', e));
    if (!session) return deny(res, 503, 'unavailable');
    noteEvents(session.events_waiting);

    const user = session.user;
    if (!session.authenticated || !user) {
      res.setHeader('WWW-Authenticate', session.www_authenticate || 'Bearer');
      return deny(res, 401, 'unauthorized');
    }

    req.user = user;
    next();
  };
}

/**
 * Sign the user out everywhere. Returns a promise (`Promise<void>`) that
 * resolves once the response is handled.
 *
 * Mount it for every method on the sign-out path. Trigger it with a form or
 * button that POSTs from the app's own page; a link or any other request is
 * sent to Stackure's sign-out page, where the user confirms.
 *
 * A same-origin POST signs the user out through Stackure's API, clears the
 * app's session cookie and redirects to Stackure. If the API call fails, the
 * redirect goes to Stackure's sign-out page, where the user can finish
 * signing out.
 *
 * @example
 * ```typescript
 * app.all('/logout', (req, res) => logout(req, res));
 * ```
 */
export async function logout(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (res.headersSent) return;
  if (!sameOriginPost(req)) {
    redirect(res, 303, baseUrl() + SIGN_OUT_PAGE);
    return;
  }

  const token = sessionToken(req);
  const ok = !isUUID(token) || (await signOut(token, req).then(() => true, (e: unknown) => logFailedCall(req, 'sign-out error', e)));
  if (res.headersSent) return;

  setCookie(req, res, SESSION_COOKIE, '', 0);
  redirect(res, 303, baseUrl() + (ok ? HOME_PAGE : SIGN_OUT_PAGE));
}
