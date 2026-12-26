import { useCallback, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useFocusTrap } from './focusTrap'

function Dialog({ name, onClose }: { name: string; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useFocusTrap(ref, { onEscape: onClose })
  return <div ref={ref} role="dialog" aria-label={name} tabIndex={-1} />
}

function Two() {
  const [open, setOpen] = useState(['below', 'above'])
  const [round, again] = useState(0)
  // Closed at once, as a browser does between two listeners of the same key press.
  const close = useCallback((name: string) => flushSync(() => setOpen((o) => o.filter((n) => n !== name))), [])
  const closeAbove = useCallback(() => close('above'), [close])
  // Changes with the button only, so closing the top dialog leaves this one's listener in place.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const closeBelow = useCallback(() => close('below'), [close, round])
  return (
    <>
      <button onClick={() => again((n) => n + 1)}>render again</button>
      {open.map((name) => <Dialog key={name} name={name} onClose={name === 'above' ? closeAbove : closeBelow} />)}
    </>
  )
}

describe('useFocusTrap', () => {
  it('does not pass one Escape on to the dialog that closing the top one uncovers', () => {
    render(<Two />)
    fireEvent.click(screen.getByText('render again')) // the lower dialog listens again, so now after the top one
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getAllByRole('dialog').map((d) => d.getAttribute('aria-label'))).toEqual(['below'])
  })

  it('closes one dialog per Escape, the one on top first', () => {
    render(<Two />)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getAllByRole('dialog').map((d) => d.getAttribute('aria-label'))).toEqual(['below'])
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  // A group of radio buttons is one stop for Tab: the chosen one.
  it.each([
    ['the second is chosen', 'b', 'b'],
    ['none is chosen', '', 'a']
  ])('keeps Shift+Tab inside a dialog that begins with radio buttons when %s', (_what, chosen, first) => {
    function Radios() {
      const ref = useRef<HTMLDivElement>(null)
      useFocusTrap(ref)
      return (
        <div ref={ref} role="dialog" tabIndex={-1}>
          <input type="radio" name="g" aria-label="a" defaultChecked={chosen === 'a'} />
          <input type="radio" name="g" aria-label="b" defaultChecked={chosen === 'b'} />
          <button>last</button>
        </div>
      )
    }
    render(<Radios />)
    expect(document.activeElement).toBe(screen.getByLabelText(first))
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(screen.getByText('last'))
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByLabelText(first))
  })
})
