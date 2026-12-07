import { Info } from 'lucide-react'
import { useStore } from '../store'

/** Muted note in a local chat while `local:status` says the LM Studio server is unreachable. */
export function LocalDownCard() {
  const st = useStore((s) => s.localStatus)
  if (!st || st.available) return null
  return (
    <div className="info-note">
      <Info size={14} />
      <span>
        LM Studio isn't reachable at {st.url}. Start its server (<code>lms server start</code>) and try again.
      </span>
    </div>
  )
}
