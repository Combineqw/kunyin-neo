let pending: Promise<void> | undefined

/** Preserve request order while a worker holds the SQLite writer lock. */
export function runLibraryWrite<T>(write: () => T | Promise<T>): T | Promise<T> {
  const result = pending ? pending.then(write) : write()
  if (!(result instanceof Promise)) return result
  const tail = result.then(
    () => finish(),
    () => finish()
  )
  pending = tail
  return result

  function finish(): void {
    if (pending === tail) pending = undefined
  }
}
