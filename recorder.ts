import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Recorder, RecorderStartOptions, RecordingResult } from "./types.js";

const SAMPLE_RATE = "16000";
const CHANNELS = "1";
const SILENCE_DURATION_SECONDS = "1.2";
const SILENCE_NOISE_LEVEL = "-45dB";

export class FfmpegRecorder implements Recorder {
	private process?: ChildProcessWithoutNullStreams;
	private audioFile?: string;
	private workDir?: string;
	private startedAt?: number;
	private stopping = false;
	private stderrBuffer = "";
	private sawSpeech = false;
	private silenceTriggered = false;
	private onSilence?: () => void;
	private onDebug?: (line: string) => void;

	constructor(private readonly ffmpegPath = "ffmpeg") {}

	isRecording(): boolean {
		return Boolean(this.process && !this.process.killed);
	}

	async start(options?: RecorderStartOptions): Promise<{ audioFile: string; startedAt: number }> {
		if (this.process) throw new Error("Recording already in progress");

		const workDir = await mkdtemp(join(tmpdir(), "pi-stt-"));
		const audioFile = join(workDir, "recording.wav");
		const startedAt = Date.now();
		const args = this.buildArgs(audioFile);
		const child = spawn(this.ffmpegPath, args, {
			stdio: ["ignore", "ignore", "pipe"],
		});

		this.stderrBuffer = "";
		this.sawSpeech = false;
		this.silenceTriggered = false;
		this.onSilence = options?.onSilence;
		this.onDebug = options?.onDebug;

		let stderr = "";
		child.stderr.on("data", (chunk) => {
			const text = chunk.toString();
			stderr += text;
			this.handleStderr(text);
		});

		await new Promise<void>((resolve, reject) => {
			let settled = false;

			const fail = (error: Error) => {
				if (settled) return;
				settled = true;
				void this.cleanupFiles(workDir);
				reject(error);
			};

			child.once("error", (error) => {
				fail(new Error(`Failed to start ffmpeg: ${error.message}`));
			});

			child.stderr.on("data", () => {
				if (settled) return;
				settled = true;
				this.process = child;
				this.audioFile = audioFile;
				this.workDir = workDir;
				this.startedAt = startedAt;
				resolve();
			});

			child.once("exit", (code, signal) => {
				if (!settled) {
					fail(new Error(`ffmpeg exited before recording started (code=${code}, signal=${signal}). ${stderr.trim()}`.trim()));
				}
			});

			setTimeout(() => {
				if (!settled) {
					settled = true;
					this.process = child;
					this.audioFile = audioFile;
					this.workDir = workDir;
					this.startedAt = startedAt;
					resolve();
				}
			}, 400);
		});

		return { audioFile, startedAt };
	}

	async stop(): Promise<RecordingResult> {
		if (!this.process || !this.audioFile || !this.startedAt) throw new Error("No active recording");
		if (this.stopping) throw new Error("Recording is already stopping");
		this.stopping = true;

		const child = this.process;
		const audioFile = this.audioFile;
		const startedAt = this.startedAt;

		await new Promise<void>((resolve, reject) => {
			const onError = (error: Error) => reject(error);
			child.once("error", onError);
			child.once("exit", () => resolve());
			child.kill("SIGINT");
		});

		this.resetProcessState();
		return { audioFile, startedAt, stoppedAt: Date.now() };
	}

	async cancel(): Promise<void> {
		const child = this.process;
		const workDir = this.workDir;
		this.resetProcessState();

		if (child && !child.killed) {
			child.kill("SIGTERM");
			await new Promise<void>((resolve) => child.once("exit", () => resolve()));
		}

		if (workDir) await this.cleanupFiles(workDir);
	}

	private resetProcessState(): void {
		this.process = undefined;
		this.startedAt = undefined;
		this.audioFile = undefined;
		this.workDir = undefined;
		this.stopping = false;
		this.stderrBuffer = "";
		this.sawSpeech = false;
		this.silenceTriggered = false;
		this.onSilence = undefined;
		this.onDebug = undefined;
	}

	private async cleanupFiles(workDir: string): Promise<void> {
		await rm(workDir, { recursive: true, force: true });
	}

	private handleStderr(chunk: string): void {
		this.stderrBuffer += chunk;
		const lines = this.stderrBuffer.split(/\r?\n/);
		this.stderrBuffer = lines.pop() ?? "";

		for (const line of lines) {
			this.handleLogLine(line.trim());
		}
	}

	private handleLogLine(line: string): void {
		if (!line) return;
		if (line.includes("silence_")) {
			queueMicrotask(() => this.onDebug?.(`[ffmpeg] ${line}`));
		}
		if (line.includes("silence_end:")) {
			this.sawSpeech = true;
			return;
		}
		if (line.includes("silence_start:") && this.sawSpeech && !this.silenceTriggered) {
			this.silenceTriggered = true;
			queueMicrotask(() => this.onSilence?.());
		}
	}

	private buildArgs(audioFile: string): string[] {
		if (process.platform === "darwin") {
			return [
				"-hide_banner",
				"-nostats",
				"-loglevel",
				"info",
				"-f",
				"avfoundation",
				"-i",
				":0",
				"-ac",
				CHANNELS,
				"-ar",
				SAMPLE_RATE,
				"-af",
				`silencedetect=noise=${SILENCE_NOISE_LEVEL}:d=${SILENCE_DURATION_SECONDS}`,
				"-y",
				audioFile,
			];
		}

		if (process.platform === "win32") {
			throw new Error("Speech-to-text recorder is not configured for Windows yet");
		}

		return [
			"-hide_banner",
			"-nostats",
			"-loglevel",
			"info",
			"-f",
			"pulse",
			"-i",
			"default",
			"-ac",
			CHANNELS,
			"-ar",
			SAMPLE_RATE,
			"-af",
			`silencedetect=noise=${SILENCE_NOISE_LEVEL}:d=${SILENCE_DURATION_SECONDS}`,
			"-y",
			audioFile,
		];
	}
}
