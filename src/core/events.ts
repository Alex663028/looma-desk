import type { DomainEvent, EventSink } from '../contracts/events.ts';

/**
 * How many events a collecting sink keeps by default.
 *
 * The sink is a diagnostic collector, not durable history. Without a cap a
 * long-lived process kept every event it ever emitted (one per message, memory
 * edit, remote decision, ...) for the whole run.
 */
export const MAX_COLLECTED_EVENTS = 1_000;

export class CollectingEventSink implements EventSink {
  events: DomainEvent[] = [];
  readonly capacity: number;

  constructor(capacity: number = MAX_COLLECTED_EVENTS) {
    this.capacity = Number.isFinite(capacity) && capacity > 0 ? Math.floor(capacity) : MAX_COLLECTED_EVENTS;
  }

  emit(event: DomainEvent): void {
    this.events.push(event);
    if (this.events.length > this.capacity) {
      this.events.splice(0, this.events.length - this.capacity);
    }
  }

  ofType<T extends DomainEvent['type']>(type: T): Extract<DomainEvent, { type: T }>[] {
    return this.events.filter((e): e is Extract<DomainEvent, { type: T }> => e.type === type);
  }

  clear(): void {
    this.events = [];
  }
}
