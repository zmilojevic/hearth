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
        The local model server isn't reachable at {st.url}. Start it and try again.
      </span>
    </div>
  )
}

/** Muted note in an Odysseus chat while `odysseus:status` says the server is unreachable or refuses the login. */
export function OdysseusDownCard() {
  const st = useStore((s) => s.odysseusStatus)
  if (!st || st.available) return null
  return (
    <div className="info-note">
      <Info size={14} />
      <span>{st.error ?? `Odysseus isn't reachable at ${st.url}. Start it and try again.`}</span>
    </div>
  )
}
