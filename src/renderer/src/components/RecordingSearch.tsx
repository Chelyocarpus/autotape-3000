import { useMemo } from 'react'
import { Search, X } from 'lucide-react'
import { Input } from './ui/input'
import { cn } from '@/lib/utils'
import { searchEntries } from '@/lib/entrySearch'
import type { RecordingEntry } from '../types'

/** The search field of the recordings list. While there is text it also says how many songs match. */
export function RecordingSearch({
  entries,
  query,
  onQueryChange
}: {
  entries: RecordingEntry[]
  query: string
  onQueryChange: (query: string) => void
}) {
  const matches = useMemo(() => searchEntries(entries, query).length, [entries, query])
  return (
    <div className="relative w-56 min-w-0">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-500" />
      <Input
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        placeholder="Search recordings…"
        aria-label="Search recordings"
        className={cn('h-7 pl-8 text-xs', query ? 'pr-20' : 'pr-2')}
      />
      {query && (
        <div className="absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-1.5">
          <span className="text-[11px] tabular-nums text-zinc-500">
            {matches} / {entries.length}
          </span>
          <button
            onClick={() => onQueryChange('')}
            aria-label="Clear search"
            className="rounded-sm text-zinc-500 transition-colors hover:text-zinc-300 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-400"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  )
}
