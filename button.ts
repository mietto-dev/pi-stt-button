import { visibleWidth, type Component, type TUI } from "@mariozechner/pi-tui";

type ButtonState = "idle" | "recording" | "transcribing";

type ButtonCallbacks = {
  onPressStart: () => Promise<void> | void;
  onPressStop: () => Promise<void> | void;
};

type MouseEvent = {
  button: number;
  col: number;
  row: number;
  kind: "press" | "release";
};

const BUTTON_HEIGHT = 3;
const ENABLE_MOUSE = "\x1b[?1000h\x1b[?1006h";
const DISABLE_MOUSE = "\x1b[?1000l\x1b[?1006l";

export class SpeechToTextOverlayButton implements Component {
  private state: ButtonState = "idle";
  private inputCleanup: (() => void) | null = null;
  private pointerActive = false;
  private lastWidth = 6;

  constructor(
    private readonly tui: TUI,
    private readonly callbacks: ButtonCallbacks,
    private readonly margin = { right: 2, bottom: 1 },
  ) {
    this.inputCleanup = this.tui.addInputListener((data: string) => this.handleGlobalInput(data));
    this.tui.terminal.write(ENABLE_MOUSE);
  }

  setState(state: ButtonState): void {
    this.state = state;
    if (state !== "recording") this.pointerActive = false;
    this.tui.requestRender();
  }

  render(width: number): string[] {
    this.lastWidth = width;
    const { bg, fg, emoji } = this.getVisualState();
    const fill = (text = "") => `${bg}${fg}${this.center(text, width)}\x1b[0m`;
    return [fill(), fill(emoji), fill()];
  }

  invalidate(): void {}

  dispose(): void {
    this.pointerActive = false;
    this.inputCleanup?.();
    this.inputCleanup = null;
    this.tui.terminal.write(DISABLE_MOUSE);
  }

  private handleGlobalInput(data: string): { consume?: boolean } | undefined {
    const mouse = parseSgrMouse(data);
    if (!mouse) return undefined;

    if (
      mouse.kind === "press" &&
      isPrimaryMouseButton(mouse.button) &&
      this.contains(mouse.col, mouse.row)
    ) {
      if (this.state === "idle") {
        this.pointerActive = true;
        void this.callbacks.onPressStart();
      }
      return { consume: true };
    }

    if (mouse.kind === "release" && this.pointerActive) {
      this.pointerActive = false;
      if (this.state === "recording") {
        void this.callbacks.onPressStop();
      }
      return { consume: true };
    }

    return undefined;
  }

  private contains(mouseCol: number, mouseRow: number): boolean {
    const width = this.lastWidth;
    const height = BUTTON_HEIGHT;
    const col = Math.max(0, this.tui.terminal.columns - this.margin.right - width);
    const row = Math.max(0, this.tui.terminal.rows - this.margin.bottom - height);
    return (
      mouseCol >= col + 1 &&
      mouseCol <= col + width &&
      mouseRow >= row + 1 &&
      mouseRow <= row + height
    );
  }

  private center(text: string, width: number): string {
    const textWidth = visibleWidth(text);
    const pad = Math.max(0, width - textWidth);
    const left = Math.floor(pad / 2);
    const right = pad - left;
    return " ".repeat(left) + text + " ".repeat(right);
  }

  private getVisualState(): { bg: string; fg: string; emoji: string } {
    switch (this.state) {
      case "recording":
        return { bg: "\x1b[48;5;160m", fg: "\x1b[38;5;255m", emoji: "🔴" };
      case "transcribing":
        return { bg: "\x1b[48;5;178m", fg: "\x1b[38;5;16m", emoji: "⏳" };
      default:
        return { bg: "\x1b[48;5;34m", fg: "\x1b[38;5;16m", emoji: "🎙️" };
    }
  }
}

function parseSgrMouse(data: string): MouseEvent | null {
  const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data);
  if (!match) return null;

  return {
    button: Number(match[1]),
    col: Number(match[2]),
    row: Number(match[3]),
    kind: match[4] === "m" ? "release" : "press",
  };
}

function isPrimaryMouseButton(button: number): boolean {
  if (button >= 64) return false;
  return (button & 0b11) === 0;
}
