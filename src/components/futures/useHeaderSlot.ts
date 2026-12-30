import { useEffect, useState } from 'react';

/** One of the site header's slots for page controls (see TopBar), while it is shown (phones). */
export function useHeaderSlot(id: string, active: boolean) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setSlot(active ? document.getElementById(id) : null);
  }, [id, active]);
  return slot;
}
