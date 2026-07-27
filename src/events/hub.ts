import { EventEmitter } from "node:events";
import type { ApiEvent } from "../domain/types.js";

export class EventHub {
  private readonly emitter = new EventEmitter();

  publish(event: ApiEvent): void {
    this.emitter.emit("event", event);
  }

  subscribe(listener: (event: ApiEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => this.emitter.off("event", listener);
  }
}
