import { useCallback, useRef, useState } from 'react'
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
  const [, again] = useState(0)
  const close = useCallback((name: string) => setOpen((o) => o.filter((n) => n !== name)), [])
  return (
    <>
      <button onClick={() => again((n) => n + 1)}>render again</button>
      {open.map((name) => <Dialog key={name} name={name} onClose={() => close(name)} />)}
    </>
  )
}

describe('useFocusTrap', () => {
  it('closes one dialog per Escape, the one on top first', () => {
    render(<Two />)
    fireEvent.click(screen.getByText('render again')) // new callbacks: the listeners are added again
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getAllByRole('dialog').map((d) => d.getAttribute('aria-label'))).toEqual(['below'])
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
