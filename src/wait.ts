// Orca applies a workspace change a moment after it answers the focus.
export async function until(done: () => boolean | Promise<boolean>, wait: (ms: number) => Promise<unknown>): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    if (await done()) return true
    if (attempt === 50) return false
    await wait(100)
  }
}
