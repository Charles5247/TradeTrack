/**
 * Bounded single-retry helper strictly for transient TCP / connect network drops
 * (e.g. Cloudflare / Supabase edge `UND_ERR_CONNECT_TIMEOUT` or `fetch failed`)
 * on read-only or strictly idempotent server calls.
 *
 * NEVER retries business errors, HTTP 4xx, auth errors, validation errors,
 * or PostgreSQL domain exceptions (e.g. `P0001`).
 */
export function isTransientNetworkError(error: unknown): boolean {
  if (!error) return false;
  const parts: string[] = [];
  let cursor: unknown = error;
  for (let depth = 0; depth < 4 && cursor; depth += 1) {
    if (typeof cursor === 'string') {
      parts.push(cursor);
      break;
    }
    if (typeof cursor === 'object') {
      const rec = cursor as { message?: unknown; code?: unknown; name?: unknown; cause?: unknown };
      if (typeof rec.message === 'string') parts.push(rec.message);
      if (typeof rec.code === 'string') parts.push(rec.code);
      if (typeof rec.name === 'string') parts.push(rec.name);
      cursor = rec.cause;
    } else {
      break;
    }
  }
  const combined = parts.join(' ');
  return /fetch failed|UND_ERR_CONNECT_TIMEOUT|Connect Timeout Error|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(
    combined,
  );
}

export async function withTransientRetry<T>(
  operation: () => Promise<T>,
  options?: { maxRetries?: number; delayMs?: number },
): Promise<T> {
  const maxRetries = options?.maxRetries ?? 1;
  const delayMs = options?.delayMs ?? 350;
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= maxRetries || !isTransientNetworkError(error)) {
        throw error;
      }
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    }
  }
}

export async function retrySupabaseRpc<T extends { error: { code?: string; message?: string } | null }>(
  call: () => Promise<T>,
  options?: { maxRetries?: number; delayMs?: number },
): Promise<T> {
  const maxRetries = options?.maxRetries ?? 1;
  const delayMs = options?.delayMs ?? 350;
  let attempt = 0;
  while (true) {
    try {
      const result = await call();
      if (result.error && attempt < maxRetries && isTransientNetworkError(result.error)) {
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
        continue;
      }
      return result;
    } catch (error) {
      if (attempt >= maxRetries || !isTransientNetworkError(error)) {
        throw error;
      }
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    }
  }
}
