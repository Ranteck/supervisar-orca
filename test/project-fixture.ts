import { assert } from 'orca/testing'
import type { mount } from 'orca/testing'

type Ui = Awaited<ReturnType<typeof mount>>

/** The project header: its label with the count, plus the fold button, whose name says what it does. */
export function projectOpen(ui: Ui, name: string, count: number) {
  assert.ok(ui.find({ type: 'Heading', text: `${name} · ${count}` }), `no label ${name} · ${count}`)
  const fold = ui.find({ type: 'IconButton', label: `Plegar ${name}` })
  const unfold = ui.find({ type: 'IconButton', label: `Desplegar ${name}` })
  assert.equal(Number(Boolean(fold)) + Number(Boolean(unfold)), 1, 'one fold button for ' + name)
  return Boolean(fold)
}

export async function toggleProject(ui: Ui, name: string) {
  const fold = { type: 'IconButton', label: `Plegar ${name}` }
  await ui.press(ui.find(fold) ? fold : { type: 'IconButton', label: `Desplegar ${name}` })
}
