import http from "node:http";
import { once } from "node:events";
import next from "next";

const app = next({ dev: false, hostname: "127.0.0.1" });
await app.prepare();
const server = http.createServer(app.getRequestHandler());
server.listen(0, "127.0.0.1");
await once(server, "listening");
process.send(server.address().port);
