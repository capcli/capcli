export function startDispatchIntervalAdapter<T>(tick: () => Promise<T>, intervalMs: number): () => void {
  const timer = setInterval(() => {
    void tick().then(
      () => undefined,
      () => undefined,
    );
  }, intervalMs);
  return () => clearInterval(timer);
}
