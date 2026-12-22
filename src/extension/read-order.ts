let lastOrder = 0;

/**
 * Orders session reads against confirmed writes in this extension host. Take the value before
 * sending a read and keep it with the response, including while the response is cached. Session
 * timestamps cannot do this: OpenCode V2 does not advance `updated` for metadata writes.
 */
export function nextReadOrder(): number {
  lastOrder += 1;
  return lastOrder;
}
