/**
 * Behavioral mutations the demo server can be built with — each one a
 * plausible regression. `spec-to-suite mutate` samples these, rebuilds the
 * server with one active at a time, and reports which PROMOTED tests notice.
 */
export interface Mutation {
  id: string;
  description: string;
}

export const MUTATIONS: Mutation[] = [
  { id: 'auth-bypass-delete-book', description: 'DELETE /books/{bookId} no longer checks the bearer token' },
  { id: 'loans-auth-bypass', description: 'GET /members/{memberId}/loans no longer checks the API key' },
  { id: 'title-maxlength-unchecked', description: 'POST /books accepts titles longer than 120 characters' },
  { id: 'pages-bound-off-by-one', description: 'POST /books off-by-one: pages=0 is accepted' },
  { id: 'genre-enum-unchecked', description: 'POST /books accepts genres outside the declared enum' },
  { id: 'created-status-200', description: 'POST /books returns 200 instead of the declared 201' },
  { id: 'book-response-drops-title', description: 'GET /books/{bookId} response omits the required field `title`' },
  { id: 'pages-as-string', description: 'GET /books/{bookId} returns `pages` as a string instead of an integer' },
  { id: 'limit-maximum-unchecked', description: 'GET /books accepts limit greater than 100' },
  { id: 'uuid-format-unchecked', description: 'GET /books/{bookId} answers 404 instead of 400 for malformed ids' },
  { id: 'delete-status-200', description: 'DELETE /books/{bookId} returns 200 instead of the declared 204' },
];

export const MUTATION_IDS = new Set(MUTATIONS.map((m) => m.id));
