// Platform tests' App (scripts/platform-tests.ts): azine detects it and Railpack plans it; nothing runs it.
require("node:http").createServer((_request, response) => response.end("ok")).listen(process.env.PORT ?? 3000);
