import type { DomainEvent, EventSink } from '../contracts/events.ts';

export class CollectingEventSink implements EventSink {
  events: DomainEvent[] = [];

  emit(event: DomainEvent): void {
    this.events.push(event);
  }

  ofType<T extends DomainEvent['type']>(type: T): Extract<DomainEvent, { type: T }>[] {
    return this.events.filter((e): e is Extract<DomainEvent, { type: T }> => e.type === type);
  }

  clear(): void {
    this.events = [];
  }
}
