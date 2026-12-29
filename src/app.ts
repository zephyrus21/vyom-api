import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type RawReplyDefaultExpression,
  type RawRequestDefaultExpression,
  type RawServerDefault,
  type RouteOptions,
} from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  serializerCompiler,
  validatorCompiler,
  type ZodFastifySchemaValidationError,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import rateLimit from '@fastify/rate-limit';
import { accountLimit } from './auth/account-limit.ts';
import { loginIpLimit } from './auth/login.ts';
import { UNSET, guard } from './auth/guard.ts';
import { config } from './config.ts';
import { aiRoutes } from './routes/ai.ts';
import { activityRoutes } from './routes/activity.ts';
import { assetRoutes } from './routes/assets.ts';
import { attendanceRoutes } from './routes/attendance.ts';
import { authRoutes } from './routes/auth.ts';
import { billingRoutes } from './routes/billing.ts';
import { billRoutes } from './routes/bills.ts';
import { branchRoutes } from './routes/branches.ts';
import { cashbookRoutes } from './routes/cashbook.ts';
import { customerRoutes } from './routes/customers.ts';
import { consumableRoutes } from './routes/consumables.ts';
import { dashboardRoutes } from './routes/dashboard.ts';
import { expenseRoutes } from './routes/expenses.ts';
import { listRoutes } from './routes/lists.ts';
import { importRoutes } from './routes/import.ts';
import { meRoutes } from './routes/me.ts';
import { payRoutes } from './routes/pay.ts';
import { peopleRoutes } from './routes/people.ts';
import { productRoutes } from './routes/products.ts';
import { purchaseRoutes } from './routes/purchases.ts';
import { reportRoutes } from './routes/reports.ts';
import { stockRoutes } from './routes/stock.ts';
import { supplierRoutes } from './routes/suppliers.ts';
import { platformRoutes } from './routes/platform.ts';
import { publicRoutes } from './routes/public.ts';
import { returnRoutes } from './routes/returns.ts';
import { settingsRoutes } from './routes/settings.ts';
import { shopRoutes } from './routes/shop.ts';
import { staffRoutes } from './routes/staff.ts';
import { AppError, ERROR_MESSAGES, ERROR_STATUS, type ErrorCode } from './shared/errors.ts';
import { busyReason } from './db/client.ts';
import { plainIssue } from './plain-issue.ts';

export type Access = 'public' | 'shop' | 'platform';

declare module 'fastify' {
  interface FastifyContextConfig {
    access: Access;
    // Set only on routes that stay open during a forced password change: GET /me and the password change.
    allowDuringPasswordChange?: boolean;
    // Set on routes that act on one branch, named in the x-branch-id header. The guard then sets req.branchId.
    branch?: true;
  }
  interface FastifyRequest {
    clientIp: string;
  }
}

export type App = FastifyInstance<
  RawServerDefault,
  RawRequestDefaultExpression,
  RawReplyDefaultExpression,
  FastifyBaseLogger,
  ZodTypeProvider
>;

export { AppError };

// Hashing both sides gives equal lengths, so timingSafeEqual never throws and length does not leak.
const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
const PROXY_SECRET_DIGEST = digest(config.PROXY_SECRET);
const secretOk = (given: unknown): boolean => typeof given === 'string' && timingSafeEqual(digest(given), PROXY_SECRET_DIGEST);

// No header means a caller that did not come through the proxy. A header that does not match means the proxy's
// PROXY_SECRET differs from the API's: a setup mistake, reported separately so the UI can name it.
function proxyProblem(given: unknown): ErrorCode | null {
  if (given === undefined) return 'UNAUTHENTICATED';
  return secretOk(given) ? null : 'BAD_PROXY_SECRET';
}

// The client address the proxy reports is believed only with the right proxy secret. Without it the socket's address
// is used, so a direct caller cannot choose the address that appears in the logs.
function clientAddress(headers: IncomingHttpHeaders, socketAddress: string | undefined): string | undefined {
  if (!secretOk(headers['x-proxy-secret'])) return socketAddress;
  const header = headers['x-client-ip'];
  return typeof header === 'string' && isIP(header) !== 0 ? header : socketAddress;
}

const CLIENT_ERROR = 'We could not read that request. Please try again.';
const clientErrorMessage = (status: number): string => (status === 413 ? 'That is too large to upload.' : CLIENT_ERROR);

const errorBody = (code: ErrorCode, requestId: string, message: string = ERROR_MESSAGES[code], details?: Record<string, unknown>) => ({
  error: { code, message, ...(details && { details }) },
  requestId,
});

// Zod's defaults are written for developers. Shop staff get plain text for the same issues.
function plainIssueMessage(issue: ZodFastifySchemaValidationError): string {
  return plainIssue(issue.keyword, issue.message);
}

// Zod's issue path becomes a dotted field name. Our own schema messages pass through unchanged.
function validationMessage(issues: ZodFastifySchemaValidationError[]): string {
  return issues
    .map((issue) => {
      const field = issue.instancePath.slice(1).replaceAll('/', '.');
      const message = plainIssueMessage(issue);
      return field ? `${field}: ${message}` : message;
    })
    .join(' ');
}

// Fastify's own client errors carry a FST_ code. Anything else with a status, such as a Better Auth error, is ours to log.
function fastifyClientStatus(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const { code, statusCode } = error as { code?: unknown; statusCode?: unknown };
  const isClient = typeof code === 'string' && code.startsWith('FST_') && typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500;
  return isClient ? (statusCode as number) : undefined;
}

// Keeps the class, code, constraint, table and stack frames. The message is dropped first, because its
// text can hold query parameters, and a line inside it can look like a stack frame.
function summariseError(error: unknown, depth = 0): unknown {
  if (!(error instanceof Error)) return { type: typeof error };
  const stack = error.stack ?? '';
  const header = String(error);
  const body = stack.startsWith(header) ? stack.slice(header.length) : '';
  const frames = body.split('\n').filter((line) => /^\s+at /.test(line));
  const { code, constraint, table } = error as { code?: unknown; constraint?: unknown; table?: unknown };
  const cause = depth < 3 && error.cause !== undefined ? summariseError(error.cause, depth + 1) : undefined;
  return { name: error.name, code, constraint, table, frames, cause };
}

const NUL_MESSAGE = "Some text contains a character that can't be used. Remove it and try again.";

// PostgreSQL rejects a NUL byte in any text value with 22021. Drizzle keeps that error on .cause, so walk the chain.
function isNulByteError(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    if ((e as { code?: unknown }).code === '22021') return true;
  }
  return false;
}

// A route that sets its own cache-control keeps it, except on errors: those are never cached.
function setSecurityHeaders(reply: FastifyReply): void {
  reply.header('x-content-type-options', 'nosniff');
  if (reply.statusCode >= 400 || !reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
}

// onRoute sees every route as it is registered. The isolation test uses it to list the shop routes.
export async function buildApp(
  options: { logStream?: NodeJS.WritableStream; onRoute?: (route: RouteOptions) => void } = {},
): Promise<App> {
  const app = Fastify({
    genReqId: () => randomUUID(),
    // Fastify rejects some URLs before routing, so no hook runs for them. Those replies still need the secret check.
    frameworkErrors: (error, request, reply: FastifyReply) => {
      setSecurityHeaders(reply);
      const problem = proxyProblem(request.headers['x-proxy-secret']);
      if (problem) return reply.code(ERROR_STATUS[problem]).send(errorBody(problem, request.id));
      const status = error.statusCode ?? ERROR_STATUS.VALIDATION;
      return reply.code(status).send(errorBody('VALIDATION', request.id, clientErrorMessage(status)));
    },
    logger: {
      // Nothing logs request bodies or credential headers, so no redaction list is needed.
      stream: options.logStream,
      serializers: {
        // The path only: a query string can carry a token.
        req: (req: FastifyRequest) => ({
          method: req.method,
          url: req.url.split('?')[0],
          version: req.headers['accept-version'] as string | undefined,
          host: req.host,
          remoteAddress: req.ip,
          remotePort: req.socket?.remotePort,
        }),
      },
    },
    // Every line about a request carries the client address the proxy reported, so a stolen login can be traced.
    childLoggerFactory: (logger, bindings, loggerOptions, rawRequest) =>
      logger.child(
        { ...bindings, clientIp: clientAddress(rawRequest.headers, rawRequest.socket.remoteAddress) },
        loggerOptions,
      ),
  }).withTypeProvider<ZodTypeProvider>();

  app.decorateRequest('shop', UNSET);
  app.decorateRequest('platform', UNSET);

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Only the guard sets branchId, and only on routes with config.branch. Reading it anywhere else is a programming error.
  app.decorateRequest('branchId', {
    getter() {
      throw new Error('req.branchId is read only on routes with config.branch: true');
    },
  });

  app.decorateRequest('clientIp', {
    getter() {
      return clientAddress(this.headers, this.ip) ?? this.ip;
    },
  });

  app.addHook('onRoute', (route) => {
    if (!route.config?.access) throw new Error(`Route ${route.method} ${route.url} needs a config.access setting`);
    options.onRoute?.(route);
  });

  app.addHook('onRequest', async (request) => {
    if (request.method === 'GET' && request.routeOptions.url === '/health') return;
    const problem = proxyProblem(request.headers['x-proxy-secret']);
    if (problem) throw new AppError(problem);
  });

  // Runs before parsing and validation. The guard reads the route's access setting, so any route added later is covered too.
  app.addHook('onRequest', guard);

  app.addHook('onSend', async (_request, reply, payload) => {
    setSecurityHeaders(reply);
    return payload;
  });

  // The status is a computed number, so the handler uses the untyped reply rather than the zod route type.
  app.setErrorHandler((error: unknown, request, reply: FastifyReply) => {
    if (error instanceof AppError) {
      // Only the per-shop limit raises BUSY as an AppError. Its reason is fixed text, and the request lines carry the rest.
      if (error.code === 'BUSY') request.log.warn({ reason: 'shop share full' }, 'request refused: database busy');
      return reply.code(ERROR_STATUS[error.code]).send(errorBody(error.code, request.id, error.message, error.details));
    }
    if (hasZodFastifySchemaValidationErrors(error)) {
      return reply.code(ERROR_STATUS.VALIDATION).send(errorBody('VALIDATION', request.id, validationMessage(error.validation)));
    }
    const reason = busyReason(error);
    if (reason !== undefined) {
      // Logged without the statement or its parameters. The reason is a code or a message from BUSY_MESSAGES, never other error text.
      request.log.error({ err: summariseError(error), reason }, 'request failed: database busy');
      return reply.code(ERROR_STATUS.BUSY).send(errorBody('BUSY', request.id));
    }
    if (isNulByteError(error)) {
      return reply.code(ERROR_STATUS.VALIDATION).send(errorBody('VALIDATION', request.id, NUL_MESSAGE));
    }
    const status = fastifyClientStatus(error);
    if (status !== undefined) {
      return reply.code(status).send(errorBody('VALIDATION', request.id, clientErrorMessage(status)));
    }
    request.log.error({ err: summariseError(error) }, 'request failed');
    return reply.code(ERROR_STATUS.INTERNAL).send(errorBody('INTERNAL', request.id));
  });

  app.setNotFoundHandler((request, reply) => reply.code(ERROR_STATUS.NOT_FOUND).send(errorBody('NOT_FOUND', request.id)));

  app.get('/health', { config: { access: 'public' } }, async () => ({ status: 'ok' }));

  // global: false, so only routes that set config.rateLimit are limited.
  await app.register(rateLimit, { global: false });
  const limit = accountLimit(app);
  const ipLimit = loginIpLimit(app);
  authRoutes(app, limit, ipLimit);
  meRoutes(app, limit);
  shopRoutes(app);
  branchRoutes(app);
  cashbookRoutes(app);
  dashboardRoutes(app);
  staffRoutes(app);
  peopleRoutes(app);
  payRoutes(app);
  productRoutes(app);
  importRoutes(app);
  listRoutes(app);
  settingsRoutes(app);
  stockRoutes(app);
  consumableRoutes(app);
  customerRoutes(app);
  billingRoutes(app);
  billRoutes(app);
  returnRoutes(app);
  expenseRoutes(app);
  supplierRoutes(app);
  purchaseRoutes(app);
  assetRoutes(app);
  attendanceRoutes(app);
  activityRoutes(app);
  reportRoutes(app);
  aiRoutes(app);
  publicRoutes(app);
  platformRoutes(app, limit, ipLimit);

  return app;
}
