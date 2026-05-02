export type SpeechState =
	| { kind: "idle" }
	| { kind: "recording"; startedAt: number; audioFile: string }
	| { kind: "transcribing"; audioFile: string };

export interface RecordingResult {
	audioFile: string;
	startedAt: number;
	stoppedAt: number;
}

export interface RecorderStartOptions {
	onSilence?: () => void;
	onDebug?: (line: string) => void;
}

export interface Recorder {
	start(options?: RecorderStartOptions): Promise<{ audioFile: string; startedAt: number }>;
	stop(): Promise<RecordingResult>;
	cancel(): Promise<void>;
	isRecording(): boolean;
}
