import { Elysia } from "elysia";
import Redis from "ioredis";

const redis = new Redis();

const app = new Elysia();

app.post("/exam/leave-event", async ({ cookie }) => {

  const token = cookie.MoodleSession?.value;

  if (!token) {
    return new Response("Unauthorized", {
      status: 401
    });
  }

  const key = `exam:${token}`;

  const count = await redis.hincrby(key, "count", 1);

  await redis.hset(key, {
    updated_at: Date.now().toString(),
    status: count >= 3 ? "blocked" : "active"
  });

  return {
    count,
    remaining: Math.max(0, 3 - count),
    blocked: count >= 3
  };

});

// TODO: endpoint login. Check then forward to moodle

app.listen(3001);