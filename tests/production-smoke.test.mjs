import assert from "node:assert/strict";
import { fork } from "node:child_process";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

test("production aliases page renders its SVG and serves its CSS", { timeout: 30000 }, async (t) => {
  const requests = [];
  const api = http.createServer((request, response) => {
    requests.push(request.url);
    response.setHeader("Content-Type", "application/json");
    const body = request.url?.startsWith("/api/get_aliases_count")
      ? { aliasesAmount: 0, premiumAliasesAmount: 0 }
      : [];
    response.end(JSON.stringify(body));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const app = fork(new URL("./production-smoke-server.mjs", import.meta.url), {
    env: { ...process.env, EXPLORER_API_ORIGIN: `http://127.0.0.1:${api.address().port}` },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let errors = "";
  app.stderr.on("data", chunk => { errors += chunk; });
  t.after(async () => {
    if (app.exitCode === null && app.signalCode === null) {
      const exited = once(app, "exit");
      app.kill("SIGTERM");
      await exited;
    }
    api.closeAllConnections();
    await new Promise(resolve => api.close(resolve));
  });

  const [port] = await Promise.race([
    once(app, "message"),
    once(app, "exit").then(([code, signal]) => {
      throw new Error(`Next server exited (${code ?? signal}): ${errors}`);
    }),
  ]);
  const origin = `http://127.0.0.1:${port}`;
  const response = await fetch(`${origin}/aliases`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<svg[^>]*viewBox="0 0 25 20"/);
  assert.ok(requests.some(path => path?.startsWith("/api/get_aliases_count")));

  const cssPath = html.match(/href="([^"]+\.css(?:\?[^"]*)?)"/)?.[1];
  assert.ok(cssPath, "page includes a CSS asset");
  const css = await fetch(new URL(cssPath, origin));
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type") || "", /text\/css/);
});
