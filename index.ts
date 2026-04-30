import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import type { OverlayHandle } from "@mariozechner/pi-tui";
import { SpeechToTextOverlayButton } from "./button.js";
import { FfmpegRecorder } from "./recorder.js";
import { getOpenAIConfig, transcribeWithOpenAI } from "./transcriber.js";
import type { SpeechState } from "./types.js";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { spawn } from "node:child_process";

const SHORTCUT = "ctrl+shift+r";
const STATUS_KEY = "speech-to-text";
const FFMPEG_PATH = "ffmpeg";
const BUTTON_WIDTH = 6;

export default function (pi: ExtensionAPI) {
	const recorder = new FfmpegRecorder(FFMPEG_PATH);
	let state: SpeechState = { kind: "idle" };
	let button: SpeechToTextOverlayButton | undefined;
	let buttonHandle: OverlayHandle | undefined;

	const clearStatus = (ctx: ExtensionContext) => {
		ctx.ui.setStatus(STATUS_KEY, undefined);
	};

	const forceClearStatus = (ctx: ExtensionContext) => {
		clearStatus(ctx);
		queueMicrotask(() => clearStatus(ctx));
		setTimeout(() => clearStatus(ctx), 0);
		setTimeout(() => clearStatus(ctx), 50);
	};

	const renderStatus = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		forceClearStatus(ctx);
		button?.setState(state.kind);
	};

	const ensureButton = (ctx: ExtensionContext) => {
		if (!ctx.hasUI || button) return;
		void ctx.ui
			.custom<void>((tui, _theme, _keybindings, _done) => {
				button = new SpeechToTextOverlayButton(tui, {
					onPressStart: () => toggleRecording(ctx),
					onPressStop: () => toggleRecording(ctx),
				});
				button.setState(state.kind);
				return button;
			}, {
				overlay: true,
				overlayOptions: {
					anchor: "bottom-right",
					width: BUTTON_WIDTH,
					margin: { right: 2, bottom: 1 },
					nonCapturing: true,
					visible: (termWidth, termHeight) => termWidth >= 12 && termHeight >= 6,
				},
				onHandle: (handle) => {
					buttonHandle = handle;
				},
			})
			.catch(() => undefined);
	};

	const ensureCommand = async (command: string) => {
		await new Promise<void>((resolve, reject) => {
			const child = spawn(command, ["--help"], { stdio: ["ignore", "ignore", "ignore"] });
			child.once("error", () => reject(new Error(`Required command not found: ${command}`)));
			child.once("spawn", () => {
				child.kill("SIGTERM");
				resolve();
			});
		});
	};

	const ensureDependencies = async () => {
		await ensureCommand(FFMPEG_PATH);
		await getOpenAIConfig();
	};

	const cleanupAudioFile = async (audioFile: string) => {
		await rm(audioFile, { force: true }).catch(() => undefined);
		await rm(dirname(audioFile), { recursive: true, force: true }).catch(() => undefined);
	};

	const cancelRecording = async (ctx: ExtensionContext) => {
		if (state.kind !== "recording") {
			ctx.ui.notify("Speech-to-text is not recording", "info");
			return;
		}

		const audioFile = state.audioFile;
		await recorder.cancel();
		await cleanupAudioFile(audioFile);
		state = { kind: "idle" };
		renderStatus(ctx);
		ctx.ui.notify("Speech-to-text recording cancelled", "info");
	};

	const toggleRecording = async (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;

		if (state.kind === "transcribing") {
			ctx.ui.notify("Speech-to-text is already transcribing", "info");
			return;
		}

		if (state.kind === "idle") {
			try {
				await ensureDependencies();
				const result = await recorder.start();
				state = { kind: "recording", startedAt: result.startedAt, audioFile: result.audioFile };
				renderStatus(ctx);
				ctx.ui.notify("Speech-to-text recording started", "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : "Failed to start recording", "error");
			}
			return;
		}

		try {
			const result = await recorder.stop();
			state = { kind: "transcribing", audioFile: result.audioFile };
			renderStatus(ctx);
			const transcript = await transcribeWithOpenAI(result.audioFile);
			await cleanupAudioFile(result.audioFile);
			state = { kind: "idle" };
			renderStatus(ctx);
			if (!transcript) {
				ctx.ui.notify("No speech detected", "warning");
			} else {
				ctx.ui.pasteToEditor(transcript + " ");
				ctx.ui.notify("Transcript inserted", "info");
			}
		} catch (error) {
			const audioFile = state.kind === "transcribing" ? state.audioFile : state.kind === "recording" ? state.audioFile : undefined;
			if (audioFile) await cleanupAudioFile(audioFile);
			state = { kind: "idle" };
			renderStatus(ctx);
			ctx.ui.notify(error instanceof Error ? error.message : "Speech-to-text failed", "error");
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		ensureButton(ctx);
		renderStatus(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (state.kind === "recording") {
			await recorder.cancel().catch(() => undefined);
			await cleanupAudioFile(state.audioFile).catch(() => undefined);
		}
		if (state.kind === "transcribing") {
			await cleanupAudioFile(state.audioFile).catch(() => undefined);
		}
		state = { kind: "idle" };
		button?.dispose?.();
		button = undefined;
		buttonHandle?.hide();
		buttonHandle = undefined;
		forceClearStatus(ctx);
	});

	pi.registerShortcut(SHORTCUT, {
		description: "Toggle speech-to-text recording",
		handler: async (ctx) => {
			await toggleRecording(ctx);
		},
	});

	pi.registerCommand("stt", {
		description: "Toggle speech-to-text recording, or use /stt cancel",
		handler: async (args, ctx) => {
			if (args.trim() === "cancel") {
				await cancelRecording(ctx);
				return;
			}
			await toggleRecording(ctx);
		},
	});
}
