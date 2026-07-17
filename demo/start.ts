import { buildServer } from './server.js';

const port = Number(process.env['PORT'] ?? 4010);
const mutation = process.env['DEMO_MUTATION'];

const app = buildServer(mutation !== undefined && mutation !== '' ? { mutation } : {});
app
  .listen({ port, host: '127.0.0.1' })
  .then((addr) => {
    console.log(`demo library api listening on ${addr}${mutation ? ` (mutation: ${mutation})` : ''}`);
  })
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
