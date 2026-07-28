import { SerialTaskQueue } from "../src/lib/serial-queue.js";

describe("SerialTaskQueue", () => {
  it("runs tasks in enqueue order and continues after a failure", async () => {
    const queue = new SerialTaskQueue();
    const order: string[] = [];
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = queue.enqueue(async () => {
      order.push("first-start");
      await firstGate;
      order.push("first-end");
    });
    const failed = queue.enqueue(async () => {
      order.push("failed");
      throw new Error("expected");
    });
    const last = queue.enqueue(async () => {
      order.push("last");
    });

    await Promise.resolve();
    expect(order).toEqual(["first-start"]);
    releaseFirst();
    await expect(failed).rejects.toThrow("expected");
    await Promise.all([first, last, queue.idle()]);
    expect(order).toEqual(["first-start", "first-end", "failed", "last"]);
  });
});
