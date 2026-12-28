import http from 'node:http';

export function serveHtml(port, html) {
  const server = http.createServer((_request, response) => {
    response.statusCode = 200;
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(html);
  });

  server.listen(port, '127.0.0.1', () => {
    process.stdout.write('  VITE v5.0.0  ready in 11 ms\n');
    process.stdout.write(`  ➜  Local:   http://127.0.0.1:${server.address().port}/\n`);
  });

  const shutdown = () => {
    server.close(() => {
      process.exit(0);
    });
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
