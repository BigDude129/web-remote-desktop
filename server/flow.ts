const MAX_IN_FLIGHT = 30;

// Relays frames to a viewer that acknowledges each one it has handled. Frames still under way are
// lag, and a proxy can buffer seconds of them where WebSocket.bufferedAmount cannot see it. The
// number under way therefore grows while acknowledgements stay close to the delay of a frame that
// travels alone and shrinks as soon as they fall behind it.
export class FrameFlow {
  private readonly sent: { at: number; alone: boolean }[] = [];
  private fastest = Infinity;
  private window = 1;
  private cutAt = 0;
  private held: Buffer | undefined;

  constructor(private readonly send: (frame: Buffer) => void) {}

  push(frame: Buffer, now = performance.now()) {
    if (this.sent.length >= Math.floor(this.window)) {
      // Only the newest picture is still worth showing once the viewer has caught up.
      this.held = frame;
      return;
    }
    this.held = undefined;
    this.sent.push({ at: now, alone: this.sent.length === 0 });
    this.send(frame);
  }

  // Returns false when no frame is waiting for an acknowledgement.
  acknowledge(now = performance.now()): boolean {
    const frame = this.sent.shift();
    if (!frame) return false;
    const delay = now - frame.at;
    // Nothing queued ahead of a frame that travelled alone, so its delay is what the route and the
    // size of the pictures take now, even if that has become slower than before.
    this.fastest = frame.alone ? delay : Math.min(this.fastest, delay);
    // Frames sent before the last cut say nothing about its effect.
    if (frame.at >= this.cutAt) this.adapt(delay, now);
    if (this.held) this.push(this.held, now);
    return true;
  }

  private adapt(delay: number, now: number) {
    if (delay > this.fastest * 2 + 60) {
      // The link has become much slower, or it was interrupted for a moment.
      this.window = Math.max(1, (this.window * this.fastest) / delay);
      this.cutAt = now;
    } else if (delay > this.fastest + 60) this.window = Math.max(1, this.window - 2 / this.window);
    else if (this.sent.length + 1 >= Math.floor(this.window))
      this.window = Math.min(
        MAX_IN_FLIGHT,
        this.window + (delay < this.fastest + 25 ? 1 : 1 / this.window),
      );
  }
}
