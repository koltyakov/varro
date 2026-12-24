import type { ServerEvent } from '../shared/protocol';
import { asRecord, isString } from '../shared/type-utils';

type MissedPart = { messageID: string; event: ServerEvent; text: string };

/**
 * Live text that was not sent to a hidden view. Showing the view replays it as one delta per part,
 * so the view continues exactly where its copy stopped. Reading the transcript again cannot do
 * that while a reply streams, because newer text always arrives before the read completes.
 */
export class MissedStreamText {
  private readonly parts = new Map<string, MissedPart>();

  observe(event: ServerEvent) {
    const props = asRecord(event.properties);
    // A sequence-only marker repeats a change that another event already carried.
    if (!props || event.sequenceOnly) return;
    const part = asRecord(props.part);
    const messageID = String(
      props.messageID ?? props.assistantMessageID ?? part?.messageID ?? asRecord(props.info)?.id
    );
    const partID = String(props.partID ?? props.textID ?? props.reasoningID ?? part?.id);
    const key = `${messageID}\u0000${partID}`;

    switch (event.type) {
      case 'message.part.delta':
      case 'session.next.text.delta':
      case 'session.next.reasoning.delta': {
        // Sequenced events are never held back.
        if (event.seq !== undefined) return;
        if (event.type === 'message.part.delta' && props.field !== 'text') return;
        const delta = props.delta || props.text;
        if (!isString(delta)) return;
        const missed = this.parts.get(key);
        if (missed) missed.text += delta;
        else this.parts.set(key, { messageID, event, text: delta });
        return;
      }
      // These carry the full text, and hidden views receive them. V1 also announces a part before
      // its first delta, with no text yet.
      case 'message.part.updated':
        if (part?.text) this.parts.delete(key);
        return;
      case 'session.next.text.ended':
      case 'session.next.reasoning.ended':
      case 'message.part.removed':
        this.parts.delete(key);
        return;
      case 'message.removed':
        for (const [id, missed] of this.parts)
          if (missed.messageID === messageID) this.parts.delete(id);
        return;
    }
  }

  events(): ServerEvent[] {
    return [...this.parts.values()].map(
      ({ event, text }) =>
        // SAFETY: Only the fragment changes, and it was a string in the original event.
        ({ ...event, properties: { ...event.properties, delta: text } }) as ServerEvent
    );
  }
}
