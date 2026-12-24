import { createClient, RedisClientOptions } from "redis";

// redis 6 changed its defaults: RESP3 replies, a 5 s timeout on every command,
// a longer keepalive delay and server maintenance notifications. This app was
// written for the redis 5 behavior, so every client keeps it explicitly.
export type RedisOptions = Omit<RedisClientOptions<{}, {}, {}, 2, {}>, "RESP">;
export function createRedisClient(options: RedisOptions = {}) {
  return createClient<{}, {}, {}, 2, {}>({
    maintNotifications: "disabled",
    commandOptions: { timeout: undefined },
    ...options,
    RESP: 2,
    socket: { keepAliveInitialDelay: 5000, ...options.socket } as RedisOptions["socket"],
  });
}
export type RedisClient = ReturnType<typeof createRedisClient>;
