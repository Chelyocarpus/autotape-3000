import { useId } from 'react'
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { Label } from './ui/label'

/**
 * The spacing of the Settings page, in one place. The gap grows with the distance between things:
 * 2px from a name to its help, 16px between settings, 24px on each side of the line between sections.
 * That is what shows which text belongs to which field, so a new setting should not set its own.
 */

/** A titled group of settings. Screen readers announce the title on entering the group. */
export function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  const headingId = useId()
  return (
    <div role="group" aria-labelledby={headingId} className="py-6 first:pt-3 last:pb-2">
      <h3 id={headingId} className="mb-3 text-[0.9375rem] font-semibold leading-6 text-zinc-100 select-none">
        {title}
      </h3>
      <div className="flex flex-col gap-4">{children}</div>
    </div>
  )
}

/** What a row hands to its control, so the control has a name, its help and its error attached. */
export interface FieldProps {
  id: string
  'aria-describedby': string | undefined
  'aria-invalid': true | undefined
}

/**
 * One setting: its name, a line of help, and the control.
 *
 * - The control sits beside the text and drops below it when there is no room (a narrow window).
 * - `wide` puts the control under the text at full width. Use it when the value is long, such as a
 *   path or a device name, so it is not cut off.
 * - `action` is for a row whose control is a button with a name of its own. A label would replace
 *   that name for screen readers, so the row's name becomes plain text that describes the button.
 */
export function SettingRow({
  label,
  help,
  error,
  wide = false,
  action = false,
  children
}: {
  label: string
  help?: ReactNode
  error?: string | null
  wide?: boolean
  action?: boolean
  children: (field: FieldProps) => ReactNode
}) {
  const id = useId()
  const labelId = `${id}-label`
  const helpId = `${id}-help`
  const errorId = `${id}-error`
  const describedBy = [action && labelId, error && errorId, help && helpId].filter(Boolean).join(' ')

  return (
    <div className={cn('flex', wide ? 'flex-col gap-2' : 'flex-wrap items-center gap-x-6 gap-y-2')}>
      <div className={cn('min-w-0', !wide && 'flex-1 basis-40')}>
        {action ? (
          <p id={labelId} className="text-[0.8125rem] font-semibold leading-snug text-zinc-100">
            {label}
          </p>
        ) : (
          <Label htmlFor={id}>{label}</Label>
        )}
        {help && (
          <div id={helpId} className="mt-0.5 text-xs leading-4 text-zinc-500">
            {help}
          </div>
        )}
      </div>
      <div className={cn('max-w-full', wide ? 'w-full' : 'w-56 shrink-0')}>
        {children({ id, 'aria-describedby': describedBy || undefined, 'aria-invalid': error ? true : undefined })}
      </div>
      {/* After the control, so it is next to what has to be corrected. */}
      {error && (
        <p id={errorId} role="alert" className="w-full text-xs text-[var(--rec-500)]">
          {error}
        </p>
      )}
    </div>
  )
}
