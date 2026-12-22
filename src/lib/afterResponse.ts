/**
 * Work that may finish after the caller has their answer (emails, receipts, reminders).
 *
 * On Vercel the platform keeps the function alive for it (`waitUntil`); anywhere else -- local, tests, or if
 * Vercel's request context is missing -- it is simply awaited, so nothing is ever lost to a frozen function.
 * A failure is logged and never reaches the caller.
 */
type VercelContext = { get?: () => { waitUntil?: (p: Promise<unknown>) => void } | undefined };

export async function afterResponse(label: string, work: () => Promise<unknown>): Promise<void> {
  const running = Promise.resolve()
    .then(work)
    .catch((err) => console.error(`${label} failed:`, err));
  const context = (globalThis as unknown as Record<symbol, VercelContext | undefined>)[Symbol.for("@vercel/request-context")];
  const waitUntil = context?.get?.()?.waitUntil;
  if (waitUntil) {
    waitUntil(running);
    return;
  }
  await running;
}
