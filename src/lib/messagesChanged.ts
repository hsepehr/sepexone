/** Tells the bell in the header to look again now: something just done on this page wrote a message there. */
const EVENT = 'sepex:messages';
export const messagesChanged = () => window.dispatchEvent(new Event(EVENT));
export function onMessagesChanged(run: () => void) {
  window.addEventListener(EVENT, run);
  return () => window.removeEventListener(EVENT, run);
}
