import { CustomEditor, type KeybindingsManager } from "@mariozechner/pi-coding-agent";
import type { EditorTheme, TUI } from "@mariozechner/pi-tui";
import { truncateToWidth } from "@mariozechner/pi-tui";

type ButtonState = "idle" | "recording" | "transcribing";

type MouseEvent = {
	button: number;
	col: number;
	row: number;
	kind: "press" | "release";
};

type SpeechToTextEditorOptions = {
	initialState: ButtonState;
	onToggle: () => Promise<void> | void;
	onDebug?: (message: string) => void;
};

const BUTTON_WIDTH = 7;
const BUTTON_HEIGHT = 3;
const ENABLE_MOUSE = "\x1b[?1000h\x1b[?1006h";
const DISABLE_MOUSE = "\x1b[?1000l\x1b[?1006l";

export class SpeechToTextEditor extends CustomEditor {
	private buttonState: ButtonState;
	private readonly onToggle: () => Promise<void> | void;
	private readonly onDebug?: (message: string) => void;
	private inputCleanup: (() => void) | null = null;
	private lastRenderedWidth = 0;
	private lastRenderedHeight = 0;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, options: SpeechToTextEditorOptions) {
		super(tui, theme, keybindings, { paddingX: 1 });
		this.buttonState = options.initialState;
		this.onToggle = options.onToggle;
		this.onDebug = options.onDebug;
		this.inputCleanup = tui.addInputListener((data: string) => this.handleGlobalInput(data));
		this.tui.terminal.write(ENABLE_MOUSE);
	}

	override render(width: number): string[] {
		const lines = super.render(width);
		this.lastRenderedWidth = width;
		this.lastRenderedHeight = lines.length;
		return this.decorate(lines, width);
	}

	override invalidate(): void {
		super.invalidate();
	}

	setState(state: ButtonState): void {
		this.onDebug?.(`editor.setState(${state})`);
		this.buttonState = state;
		this.invalidate();
		this.tui.requestRender();
	}

	dispose(): void {
		this.inputCleanup?.();
		this.inputCleanup = null;
		this.tui.terminal.write(DISABLE_MOUSE);
	}

	private decorate(lines: string[], width: number): string[] {
		if (width < BUTTON_WIDTH || lines.length < BUTTON_HEIGHT) return lines;
		const buttonLines = this.getButtonLines();

		for (let i = 0; i < BUTTON_HEIGHT; i++) {
			const base = lines[i] ?? "";
			lines[i] = truncateToWidth(base, Math.max(0, width - BUTTON_WIDTH), "") + buttonLines[i]!;
		}

		return lines;
	}

	private getButtonLines(): string[] {
		const state = this.buttonState;
		const label = state === "recording" ? " REC " : state === "transcribing" ? " ... " : " MIC ";
		const color = this.getColor(state);
		return [
			color("┌─────┐"),
			color(`│${label}│`),
			color("└─────┘"),
		];
	}

	private getColor(state: ButtonState): (text: string) => string {
		switch (state) {
			case "recording":
				return (text) => `\x1b[38;5;196m${text}\x1b[0m`;
			case "transcribing":
				return (text) => `\x1b[38;5;178m${text}\x1b[0m`;
			default:
				return (text) => `\x1b[38;5;75m${text}\x1b[0m`;
		}
	}

	private handleGlobalInput(data: string): { consume?: boolean } | undefined {
		const mouse = parseSgrMouse(data);
		if (!mouse) return undefined;
		if (!isPrimaryMouseButton(mouse.button) || mouse.kind !== "press") return undefined;
		if (!this.contains(mouse.col, mouse.row)) return undefined;
		this.onDebug?.(`editor.click(state=${this.buttonState}, col=${mouse.col}, row=${mouse.row})`);
		if (this.buttonState === "transcribing") return { consume: true };
		void this.onToggle();
		return { consume: true };
	}

	private contains(mouseCol: number, mouseRow: number): boolean {
		if (this.lastRenderedWidth <= 0 || this.lastRenderedHeight <= 0) return false;
		const top = Math.max(1, this.tui.terminal.rows - this.lastRenderedHeight + 1);
		const left = Math.max(1, this.lastRenderedWidth - BUTTON_WIDTH + 1);
		const right = left + BUTTON_WIDTH - 1;
		const bottom = Math.min(this.tui.terminal.rows, top + BUTTON_HEIGHT - 1);
		return mouseCol >= left && mouseCol <= right && mouseRow >= top && mouseRow <= bottom;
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
