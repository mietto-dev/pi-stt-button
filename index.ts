import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import type { TUI } from "@mariozechner/pi-tui";
import { SpeechToTextEditor } from "./editor.js";
import { FfmpegRecorder } from "./recorder.js";
import { getOpenAIConfig, transcribeWithOpenAI } from "./transcriber.js";
import type { SpeechState } from "./types.js";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { spawn } from "node:child_process";

const SHORTCUT = "ctrl+shift+r";
const FFMPEG_PATH = "ffmpeg";

export default function (pi: ExtensionAPI) {
	const recorder = new FfmpegRecorder(FFMPEG_PATH);
	let state: SpeechState = { kind: "idle" };
	let activeTui: TUI | undefined;
	let currentEditor: SpeechToTextEditor | undefined;
	let startupInputCleanup: (() => void) | undefined;
	let didReinstallAfterFirstInput = false;
	const startupTimers = new Set<ReturnType<typeof setTimeout>>();
	let debugNotifyCount = 0;
	let installSeq = 0;

	const debug = (ctx: ExtensionContext, message: string) => {
		if (!ctx.hasUI) return;
		ctx.ui.notify(`[stt] ${message}`, "info");
	};

	const syncEditorState = (ctx?: ExtensionContext) => {
		if (ctx) debug(ctx, `syncEditorState(${state.kind})`);
		currentEditor?.setState(state.kind);
		activeTui?.requestRender();
	};

	const clearStartupTimers = () => {
		for (const timer of startupTimers) clearTimeout(timer);
		startupTimers.clear();
	};

	const clearStartupInputListener = () => {
		startupInputCleanup?.();
		startupInputCleanup = undefined;
		didReinstallAfterFirstInput = false;
	};

	const scheduleInstall = (ctx: ExtensionContext, delay: number) => {
		const timer = setTimeout(() => {
			startupTimers.delete(timer);
			debug(ctx, `install timer fired @${delay}ms`);
			installEditor(ctx);
		}, delay);
		startupTimers.add(timer);
	};

	const installEditor = (ctx: ExtensionContext) => {
		const installId = ++installSeq;
		debug(ctx, `installEditor(${installId})`);
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			activeTui = tui;
			debug(ctx, `factory(${installId})`);
			if (!startupInputCleanup) {
				startupInputCleanup = tui.addInputListener((data: string) => {
					if (!data || didReinstallAfterFirstInput) return undefined;
					didReinstallAfterFirstInput = true;
					debug(ctx, `first input seen: ${JSON.stringify(data)}`);
					scheduleInstall(ctx, 0);
					scheduleInstall(ctx, 75);
					scheduleInstall(ctx, 250);
					return undefined;
				});
			}
			currentEditor?.dispose?.();
			currentEditor = new SpeechToTextEditor(tui, theme, keybindings, {
				initialState: state.kind,
				onToggle: () => toggleRecording(ctx),
				onDebug: (message) => debug(ctx, `${installId}:${message}`),
			});
			return currentEditor;
		});
		syncEditorState(ctx);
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

	const finishRecording = async (ctx: ExtensionContext, source: "manual" | "silence") => {
		if (state.kind !== "recording") {
			if (source === "manual") ctx.ui.notify("Speech-to-text is not recording", "info");
			return;
		}

		try {
			const result = await recorder.stop();
			state = { kind: "transcribing", audioFile: result.audioFile };
			syncEditorState(ctx);
			const transcript = await transcribeWithOpenAI(result.audioFile);
			await cleanupAudioFile(result.audioFile);
			state = { kind: "idle" };
			syncEditorState(ctx);
			if (!transcript) {
				ctx.ui.notify("No speech detected", "warning");
			} else {
				ctx.ui.pasteToEditor(transcript + " ");
				ctx.ui.notify(source === "silence" ? "Transcript inserted after silence" : "Transcript inserted", "info");
			}
		} catch (error) {
			const audioFile = state.kind === "transcribing" ? state.audioFile : state.kind === "recording" ? state.audioFile : undefined;
			if (audioFile) await cleanupAudioFile(audioFile);
			state = { kind: "idle" };
			syncEditorState(ctx);
			ctx.ui.notify(error instanceof Error ? error.message : "Speech-to-text failed", "error");
		}
	};

	const startRecording = async (ctx: ExtensionContext) => {
		debugNotifyCount = 0;
		await ensureDependencies();
		const result = await recorder.start({
			onSilence: () => {
				void finishRecording(ctx, "silence");
			},
			onDebug: (line) => {
				if (debugNotifyCount >= 8) return;
				debugNotifyCount += 1;
				ctx.ui.notify(line, "info");
			},
		});
		state = { kind: "recording", startedAt: result.startedAt, audioFile: result.audioFile };
		syncEditorState(ctx);
		ctx.ui.notify("Speech-to-text recording started", "info");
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
		syncEditorState(ctx);
		ctx.ui.notify("Speech-to-text recording cancelled", "info");
	};

	const toggleRecording = async (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		debug(ctx, `toggleRecording(state=${state.kind})`);
		if (state.kind === "transcribing") {
			ctx.ui.notify("Speech-to-text is already transcribing", "info");
			return;
		}

		if (state.kind === "idle") {
			try {
				await startRecording(ctx);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : "Failed to start recording", "error");
			}
			return;
		}

		await finishRecording(ctx, "manual");
	};

	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		debug(ctx, "session_start");
		clearStartupTimers();
		clearStartupInputListener();
		installEditor(ctx);
		queueMicrotask(() => installEditor(ctx));
		for (const delay of [50, 250, 1000, 2500]) {
			scheduleInstall(ctx, delay);
		}
	});

	pi.on("session_shutdown", async () => {
		clearStartupTimers();
		clearStartupInputListener();
		if (state.kind === "recording") {
			await recorder.cancel().catch(() => undefined);
			await cleanupAudioFile(state.audioFile).catch(() => undefined);
		}
		if (state.kind === "transcribing") {
			await cleanupAudioFile(state.audioFile).catch(() => undefined);
		}
		state = { kind: "idle" };
		currentEditor?.dispose?.();
		currentEditor = undefined;
		activeTui = undefined;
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
