import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { MUTATION_IDS } from './mutations.js';

// A mutation target module exports buildServer + MUTATIONS (+ TEST_ENV).
export { MUTATIONS } from './mutations.js';

/**
 * The demo target: a tiny in-memory library API matching demo/openapi.yaml.
 * Validation is hand-rolled (not ajv) so mutations can disable individual
 * checks surgically — that is the whole point of this server.
 */

export const BEARER_TOKEN = 'demo-bearer-token';
export const API_KEY = 'demo-api-key';
/** Matches the generator's uuid exemplar, so id-based happy paths find data. */
export const SEED_UUID = '2f6f4e4a-7c39-4c2b-9d1e-8a5b3c6d0e1f';

/** Env the generated tests need to authenticate against this server. */
export const TEST_ENV: Record<string, string> = {
  STS_AUTH_BEARERAUTH: BEARER_TOKEN,
  STS_AUTH_APIKEYAUTH: API_KEY,
};

export interface DemoServerOptions {
  /** Active mutation id from demo/mutations.ts, or none for the correct server. */
  mutation?: string;
}

interface Book {
  id: string;
  title: string;
  pages: number;
  genre: string;
  createdAt: string;
}
interface Member {
  id: string;
  email: string;
  name: string;
  joinedAt: string;
}
interface Loan {
  id: string;
  bookId: string;
  memberId: string;
  loanedAt: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const GENRES = ['fiction', 'nonfiction', 'poetry', 'technical'];

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function buildServer(opts: DemoServerOptions = {}): FastifyInstance {
  if (opts.mutation !== undefined && !MUTATION_IDS.has(opts.mutation)) {
    throw new Error(`unknown mutation id: ${opts.mutation}`);
  }
  const mut = (id: string): boolean => opts.mutation === id;
  const app = Fastify({ logger: false });

  const books = new Map<string, Book>();
  const members = new Map<string, Member>();
  const loans: Loan[] = [];
  books.set(SEED_UUID, {
    id: SEED_UUID,
    title: 'The Left Hand of Darkness',
    pages: 304,
    genre: 'fiction',
    createdAt: '2026-01-01T09:00:00.000Z',
  });
  members.set(SEED_UUID, {
    id: SEED_UUID,
    email: 'seed.member@example.com',
    name: 'Seed Member',
    joinedAt: '2026-01-01T09:00:00.000Z',
  });
  loans.push({ id: randomUUID(), bookId: SEED_UUID, memberId: SEED_UUID, loanedAt: '2026-01-02T09:00:00.000Z' });

  const bearerOk = (req: FastifyRequest): boolean =>
    req.headers.authorization === `Bearer ${BEARER_TOKEN}`;
  const apiKeyOk = (req: FastifyRequest): boolean => req.headers['x-api-key'] === API_KEY;
  const unauthorized = (reply: FastifyReply): false => {
    void reply.code(401).send({ error: 'unauthorized' });
    return false;
  };
  const badRequest = (reply: FastifyReply, details: string[]): void => {
    void reply.code(400).send({ error: 'validation failed', details });
  };
  const notFound = (reply: FastifyReply): void => {
    void reply.code(404).send({ error: 'not found' });
  };

  const checkUuid = (value: string, reply: FastifyReply): boolean => {
    if (UUID_RE.test(value)) return true;
    if (mut('uuid-format-unchecked')) notFound(reply);
    else badRequest(reply, ['id must be a uuid']);
    return false;
  };

  // ── /health ────────────────────────────────────────────────────────────
  app.get('/health', async () => ({ status: 'ok' }));

  // ── /books ─────────────────────────────────────────────────────────────
  app.get('/books', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const errors: string[] = [];
    let limit: number | undefined;
    if (q['limit'] !== undefined) {
      const n = Number(q['limit']);
      if (!Number.isInteger(n)) errors.push('limit must be an integer');
      else {
        if (n < 1) errors.push('limit must be >= 1');
        if (n > 100 && !mut('limit-maximum-unchecked')) errors.push('limit must be <= 100');
        limit = n;
      }
    }
    const needle = q['q'];
    if (needle !== undefined && needle.length < 2) errors.push('q must be at least 2 characters');
    if (errors.length > 0) return badRequest(reply, errors);
    let list = [...books.values()];
    if (needle !== undefined) list = list.filter((b) => b.title.toLowerCase().includes(needle.toLowerCase()));
    return list.slice(0, limit ?? list.length);
  });

  app.post('/books', async (req, reply) => {
    if (!bearerOk(req)) return unauthorized(reply);
    const errors: string[] = [];
    const body = req.body;
    if (!isObj(body)) {
      return badRequest(reply, ['body must be an object']);
    }
    for (const key of Object.keys(body)) {
      if (!['title', 'pages', 'genre'].includes(key)) errors.push(`unknown property: ${key}`);
    }
    const title = body['title'];
    if (typeof title !== 'string' || title.length < 1) errors.push('title is required (1..120 chars)');
    else if (title.length > 120 && !mut('title-maxlength-unchecked')) errors.push('title must be at most 120 chars');
    const pages = body['pages'];
    const minPages = mut('pages-bound-off-by-one') ? 0 : 1;
    if (typeof pages !== 'number' || !Number.isInteger(pages)) errors.push('pages must be an integer');
    else if (pages < minPages || pages > 5000) errors.push('pages must be within 1..5000');
    const genre = body['genre'];
    if (genre !== undefined) {
      if (typeof genre !== 'string' || (!GENRES.includes(genre) && !mut('genre-enum-unchecked'))) {
        errors.push(`genre must be one of: ${GENRES.join(', ')}`);
      }
    }
    if (errors.length > 0) return badRequest(reply, errors);
    const book: Book = {
      id: randomUUID(),
      title: title as string,
      pages: pages as number,
      genre: (genre as string | undefined) ?? 'fiction',
      createdAt: new Date().toISOString(),
    };
    books.set(book.id, book);
    return reply.code(mut('created-status-200') ? 200 : 201).send(book);
  });

  app.get('/books/:bookId', async (req, reply) => {
    const { bookId } = req.params as { bookId: string };
    if (!checkUuid(bookId, reply)) return;
    const book = books.get(bookId);
    if (book === undefined) return notFound(reply);
    const out: Record<string, unknown> = { ...book };
    if (mut('book-response-drops-title')) delete out['title'];
    if (mut('pages-as-string')) out['pages'] = String(book.pages);
    return out;
  });

  app.delete('/books/:bookId', async (req, reply) => {
    if (!mut('auth-bypass-delete-book') && !bearerOk(req)) return unauthorized(reply);
    const { bookId } = req.params as { bookId: string };
    if (!checkUuid(bookId, reply)) return;
    if (!books.delete(bookId)) return notFound(reply);
    return reply.code(mut('delete-status-200') ? 200 : 204).send();
  });

  // ── /members ───────────────────────────────────────────────────────────
  app.post('/members', async (req, reply) => {
    if (!apiKeyOk(req)) return unauthorized(reply);
    const body = req.body;
    if (!isObj(body)) return badRequest(reply, ['body must be an object']);
    const errors: string[] = [];
    for (const key of Object.keys(body)) {
      if (!['email', 'name'].includes(key)) errors.push(`unknown property: ${key}`);
    }
    const email = body['email'];
    if (typeof email !== 'string' || !EMAIL_RE.test(email)) errors.push('email must be a valid email address');
    const name = body['name'];
    if (typeof name !== 'string' || name.length < 1 || name.length > 60) errors.push('name is required (1..60 chars)');
    if (errors.length > 0) return badRequest(reply, errors);
    const member: Member = {
      id: randomUUID(),
      email: email as string,
      name: name as string,
      joinedAt: new Date().toISOString(),
    };
    members.set(member.id, member);
    return reply.code(201).send(member);
  });

  app.get('/members/:memberId/loans', async (req, reply) => {
    if (!mut('loans-auth-bypass') && !apiKeyOk(req)) return unauthorized(reply);
    const { memberId } = req.params as { memberId: string };
    if (!checkUuid(memberId, reply)) return;
    if (!members.has(memberId)) return notFound(reply);
    return loans.filter((l) => l.memberId === memberId);
  });

  // ── /loans ─────────────────────────────────────────────────────────────
  app.post('/loans', async (req, reply) => {
    if (!bearerOk(req) && !apiKeyOk(req)) return unauthorized(reply);
    const body = req.body;
    if (!isObj(body)) return badRequest(reply, ['body must be an object']);
    const errors: string[] = [];
    for (const key of Object.keys(body)) {
      if (!['bookId', 'memberId'].includes(key)) errors.push(`unknown property: ${key}`);
    }
    const bookId = body['bookId'];
    const memberId = body['memberId'];
    if (typeof bookId !== 'string' || !UUID_RE.test(bookId)) errors.push('bookId must be a uuid');
    if (typeof memberId !== 'string' || !UUID_RE.test(memberId)) errors.push('memberId must be a uuid');
    if (errors.length > 0) return badRequest(reply, errors);
    if (!books.has(bookId as string) || !members.has(memberId as string)) return notFound(reply);
    const loan: Loan = {
      id: randomUUID(),
      bookId: bookId as string,
      memberId: memberId as string,
      loanedAt: new Date().toISOString(),
    };
    loans.push(loan);
    return reply.code(201).send(loan);
  });

  return app;
}
