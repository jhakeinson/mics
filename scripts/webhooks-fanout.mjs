/**
 * One relay inbox, every worktree (`pnpm webhooks:fanout`).
 *
 * Clerk's relay inbox has a single consumer: two `clerk webhooks listen`
 * processes on one token split the deliveries between them with nothing
 * reporting an error (docs/runbooks/parallel-worktrees.md). The obvious fix —
 * a Svix endpoint per worktree — cannot be scripted: Clerk's Backend API
 * exposes only `POST`/`DELETE /webhooks/svix` and `POST /webhooks/svix_url`,
 * and the portal URL it returns carries a one-time login payload rather than a
 * bearer token, so creating an endpoint is a human clicking in a dashboard.
 *
 * So the fan-out happens here instead, after the one consumer: this runs the
 * single relay, and re-POSTs each delivery to every live worktree's own dev
 * server. One inbox, one endpoint, one signing secret, N worktrees, and no
 * dashboard.
 *
 * **The body is forwarded as the exact bytes that arrived**, with `svix-id`,
 * `svix-timestamp` and `svix-signature` untouched. Svix signs
 * `{id}.{timestamp}.{raw body}`, so a proxy that parsed the JSON and
 * re-serialized it would invalidate every signature it passed on — which is
 * why nothing here calls `JSON.parse` on a payload.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { connect } from "node:net";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const PORT = Number(process.env.FANOUT_PORT ?? 9200);
const DEFAULT_TARGET = "http://localhost:3000/api/webhooks/clerk";

/** One `KEY=value` out of an env file, without pulling in a parser. */
function envValue(file, key) {
  if (!existsSync(file)) return null;

  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = line.match(new RegExp(`^${key}=(.*)$`));

    if (match) return match[1].trim().replace(/^["']|["']$/g, "") || null;
  }

  return null;
}

function git(args, cwd = process.cwd()) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const MAIN = join(git(["rev-parse", "--path-format=absolute", "--git-common-dir"]), "..");

/**
 * Every live worktree's dev server, read from the variable
 * `scripts/setup-worktree.sh` writes. A worktree with no `.env` has not been
 * set up and is skipped rather than guessed at; the main checkout has no
 * `WEBHOOK_FORWARD_TO` of its own and keeps the historical default.
 *
 * Re-read rather than captured once, because worktrees are created and removed
 * while this is running — but cached briefly, so a burst of deliveries does not
 * mean a `git` process per event.
 */
let cache = { at: 0, targets: [] };

function targets() {
  if (Date.now() - cache.at < 5_000) return cache.targets;

  const found = new Map();

  for (const line of git(["worktree", "list", "--porcelain"]).split("\n")) {
    if (!line.startsWith("worktree ")) continue;

    const dir = line.slice("worktree ".length);
    const env = join(dir, ".env");

    if (!existsSync(env)) continue;

    const url = envValue(env, "WEBHOOK_FORWARD_TO") ?? (dir === MAIN ? DEFAULT_TARGET : null);

    // Keyed by URL so two worktrees that somehow share a port are delivered to
    // once, not twice.
    if (url) found.set(url, dir.split("/").pop());
  }

  cache = { at: Date.now(), targets: [...found.entries()] };

  return cache.targets;
}

/**
 * Whether anything is actually listening there.
 *
 * A worktree whose dev server is not running is **not a failed delivery** —
 * it is not a destination at all. The difference matters more than it looks:
 * this proxy answers non-2xx when a delivery does not land, Svix retries a
 * non-2xx, and Svix disables an endpoint that fails often enough. Counting a
 * stopped worktree as a failure would therefore let one idle checkout burn
 * down the one endpoint every other worktree shares — the disabled-endpoint
 * trap in docs/runbooks/local-webhooks.md, reached by accident.
 *
 * Found by testing: a real `organizationMembership.created` fanned out to a
 * worktree with no server, the proxy answered 502, and Svix immediately
 * redelivered.
 */
function reachable(url) {
  const { hostname, port } = new URL(url);

  return new Promise((resolve) => {
    const socket = connect({ host: hostname, port: Number(port || 80) });
    const settle = (answer) => {
      socket.destroy();
      resolve(answer);
    };

    socket.setTimeout(250);
    socket.once("connect", () => settle(true));
    socket.once("timeout", () => settle(false));
    socket.once("error", () => settle(false));
  });
}

/** The headers a delivery is signed over travel; hop-by-hop ones do not. */
function forwardedHeaders(incoming) {
  const headers = {};

  for (const [name, value] of Object.entries(incoming)) {
    if (["host", "connection", "content-length"].includes(name.toLowerCase())) continue;
    headers[name] = value;
  }

  return headers;
}

const server = createServer((request, response) => {
  const chunks = [];

  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", async () => {
    const body = Buffer.concat(chunks);
    const headers = forwardedHeaders(request.headers);
    const id = request.headers["svix-id"] ?? "(unsigned)";
    const configured = targets();
    const live = [];

    for (const [url, name] of configured) {
      if (await reachable(url)) live.push([url, name]);
      else console.log(`skip  ${id}  ${name} -> not running`);
    }

    if (live.length === 0) {
      console.error(`!!! ${id}: no worktree is running — nothing to deliver to`);
      // 200, not 502: there is nothing wrong with the delivery, and a retry
      // would find the same empty machine. The event is reported here and
      // dropped deliberately rather than held against the endpoint.
      response.writeHead(200, { "content-type": "application/json" }).end('{"delivered":0}');
      return;
    }

    const results = await Promise.all(
      live.map(async ([url, name]) => {
        try {
          const forwarded = await fetch(url, { method: request.method, headers, body });

          /*
            A 4xx counts as delivered. The app received the event, verified its
            signature and *decided* — `UNCLAIMED_ORGANIZATION` is the answer a
            worktree whose database does not claim that Clerk organization is
            supposed to give (§16.3). Retrying cannot change it, and asking
            Svix to retry it forever is how an endpoint gets disabled.

            Only a 5xx or a transport error is worth another attempt: those are
            the app failing to answer rather than answering.
          */
          return {
            name,
            url,
            status: forwarded.status,
            ok: forwarded.status < 500,
            refused: forwarded.status >= 400 && forwarded.status < 500,
          };
        } catch (error) {
          return { name, url, status: 0, ok: false, error: error.cause?.code ?? error.message };
        }
      }),
    );

    for (const result of results) {
      const detail = result.error ? ` (${result.error})` : "";
      const mark = result.refused ? "note" : result.ok ? "  ok" : "FAIL";

      console.log(`${mark}  ${id}  ${result.name} -> ${result.status}${detail}`);
    }

    /*
      Non-2xx unless every target took it, so Svix retries rather than the
      event being lost for one worktree while the others move on — the silent
      half-mirror this whole arrangement exists to avoid.

      Safe to retry because the handler claims each delivery by its Svix
      message id before acting on it (`claimWebhookEvent`, §16.3), and the
      claim is per database: a redelivery is a no-op in the worktrees that
      already have it and the first delivery in the one that does not.
    */
    const failed = results.filter((result) => !result.ok);

    response
      .writeHead(failed.length === 0 ? 200 : 502, { "content-type": "application/json" })
      .end(JSON.stringify({ delivered: results.length - failed.length, failed: failed.length }));
  });
});

server.listen(PORT, "127.0.0.1", () => {
  const here = git(["rev-parse", "--show-toplevel"]);
  // This worktree's token if it has one, otherwise the main checkout's: the
  // shared inbox belongs to main, and fanning it out is the whole point.
  const token = envValue(join(here, ".env"), "CLERK_WEBHOOK_RELAY_TOKEN")
    ?? envValue(join(MAIN, ".env"), "CLERK_WEBHOOK_RELAY_TOKEN");

  console.log(`==> fan-out listening on http://127.0.0.1:${PORT}/`);
  for (const [url, name] of targets()) console.log(`      -> ${name}  ${url}`);

  /*
    Every worktree's deliveries come through this one process, so where it runs
    decides what takes them down with it. A worker worktree is archived when its
    ticket is done — and `scripts/teardown-worktree.sh` stops the fan-out it
    finds running there, which is correct for that worktree and wrong for every
    other one still working. The main checkout is the one nobody archives, and
    it is where the relay token lives.
  */
  if (here !== MAIN) {
    console.warn("\n!!! running from a worktree rather than the main checkout");
    console.warn("    archiving this worktree stops webhooks for every other one.");
    console.warn(`    prefer: cd ${MAIN} && pnpm webhooks:fanout\n`);
  }

  if (!token) {
    console.error("\n!!! no CLERK_WEBHOOK_RELAY_TOKEN in this worktree or in the main checkout");
    console.error("    docs/runbooks/local-webhooks.md mints one; the proxy above still works");
    console.error("    for anything you POST to it by hand.\n");
    return;
  }

  /*
    `detached` so the relay leads its own process group, because killing it is
    not one signal to one process: `clerk` on this machine is a node wrapper
    that runs the platform binary as a *grandchild*, and a SIGTERM to the
    wrapper leaves that grandchild holding the inbox. An orphaned relay is the
    worst shape this can fail in — it keeps consuming the single-consumer
    stream, forwards to a fan-out that is gone, and the next `pnpm webhooks` on
    that token silently splits its deliveries with a ghost.

    Found by testing: SIGTERM here left one `clerk webhooks listen` running.
  */
  const relay = spawn(
    "clerk",
    ["webhooks", "listen", "--token", token, "--forward-to", `http://127.0.0.1:${PORT}/`],
    { stdio: "inherit", detached: true },
  );

  /**
   * The whole group, so the grandchild goes too. The negative pid is what makes
   * it the group rather than the leader; `kill` alone is per-process and would
   * reproduce the leak above.
   *
   * Guarded because the group is already gone when this runs from the `exit`
   * handler below, and `ESRCH` there is the ordinary case rather than a fault.
   */
  const stopRelay = () => {
    if (relay.pid === undefined) return;

    try {
      process.kill(-relay.pid, "SIGTERM");
    } catch {
      relay.kill();
    }
  };

  const stop = () => {
    stopRelay();
    server.close();
    process.exit(0);
  };

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  relay.on("exit", (code) => {
    console.error(`!!! the relay exited (${code}) — deliveries have stopped`);
    stop();
  });
});
