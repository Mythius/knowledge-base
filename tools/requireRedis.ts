/**
 * Fail fast if Redis isn't reachable. Scripts that queue BullMQ jobs call this at the top of
 * their entrypoint so a down Redis is noticed immediately, not after a long scan.
 */
export async function requireRedis(): Promise<void> {
  const host = process.env.REDIS_HOST || "localhost";
  const port = parseInt(process.env.REDIS_PORT || "6379");
  try {
    await new Promise<void>((resolve, reject) => {
      Bun.connect({ hostname: host, port, socket: { data() {}, open(s) { s.end(); resolve(); } } }).catch(reject);
    });
  } catch {
    console.error(`Redis is not reachable at ${host}:${port} — start it first (docker compose up -d redis).`);
    process.exit(1);
  }
}
