import { argon2, randomBytes, timingSafeEqual } from "node:crypto";

const parameters = { memory: 19456, passes: 2, parallelism: 1, tagLength: 32 };

// D1: each derivation holds 19 MiB and one libuv thread-pool slot (default 4). Unbounded
// concurrency lets a registration/login flood occupy the whole pool and starve every other
// pool user (fs, crypto, DNS), so derivations wait in a FIFO queue for a few slots.
export class Semaphore {
  private inFlight = 0;
  private readonly queue: (() => void)[] = [];

  constructor(private readonly limit: number) {}

  get active(): number {
    return this.inFlight;
  }

  get waiting(): number {
    return this.queue.length;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.inFlight >= this.limit)
      await new Promise<void>((resolve) => this.queue.push(resolve));
    else this.inFlight += 1;
    try {
      return await task();
    } finally {
      // Hand the slot straight to the next waiter so `inFlight` never dips below the real load.
      const next = this.queue.shift();
      if (next) next();
      else this.inFlight -= 1;
    }
  }
}

export const argonGate = new Semaphore(2);

const derive = (password: string, salt: Buffer): Promise<Buffer> =>
  argonGate.run(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        argon2(
          "argon2id",
          { ...parameters, message: Buffer.from(password), nonce: salt },
          (error, result) => {
            if (error) reject(error);
            else resolve(result);
          },
        );
      }),
  );

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await derive(password, salt);
  return `argon2id$m=${parameters.memory},t=${parameters.passes},p=${parameters.parallelism}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export async function verifyPassword(
  password: string,
  encoded: string,
): Promise<boolean> {
  const parts = encoded.split("$");
  if (
    parts.length !== 4 ||
    parts[0] !== "argon2id" ||
    parts[1] !== "m=19456,t=2,p=1"
  )
    return false;
  try {
    const salt = Buffer.from(parts[2]!, "base64url");
    const expected = Buffer.from(parts[3]!, "base64url");
    if (salt.length !== 16 || expected.length !== 32) return false;
    const actual = await derive(password, salt);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// D2: login for an unknown username must cost the same as login for a known one. This is a
// well-formed hash (accepted parameters, 16-byte salt, 32-byte tag) of a password nobody knows.
// Verifying against it runs a full derivation through the same FIFO gate as a real check, so
// the cost does not depend on whether the account exists. It is a fixed value, not generated
// per process, so the work stays identical across restarts.
export const dummyPasswordHash =
  "argon2id$m=19456,t=2,p=1$S9gsbOrQOVdcHieNdY5xhQ$K9hfc5-YybsGFSVbJ0h0QVrtu_Jerf0W-x7Sg-m0rcQ";
