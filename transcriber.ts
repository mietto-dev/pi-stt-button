import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_OPENAI_MODEL = "whisper-1";
const OPENAI_TRANSCRIPTIONS_URL = "https://api.openai.com/v1/audio/transcriptions";

type OpenAIConfig = {
	apiKey: string;
	model: string;
};

export async function getOpenAIConfig(): Promise<OpenAIConfig> {
	const env = await readDotEnv();
	const apiKey = process.env.OPENAI_API_KEY ?? env.OPENAI_API_KEY;
	if (!apiKey) {
		throw new Error("Missing OPENAI_API_KEY. Set it in the environment or .pi/extensions/speech-to-text/.env");
	}

	return {
		apiKey,
		model: process.env.OPENAI_TRANSCRIPTION_MODEL ?? env.OPENAI_TRANSCRIPTION_MODEL ?? DEFAULT_OPENAI_MODEL,
	};
}

export async function transcribeWithOpenAI(audioFile: string): Promise<string> {
	const { apiKey, model } = await getOpenAIConfig();
	const audio = await readFile(audioFile);
	const form = new FormData();
	form.set("file", new Blob([audio], { type: "audio/wav" }), basename(audioFile));
	form.set("model", model);
	form.set("response_format", "json");

	const response = await fetch(OPENAI_TRANSCRIPTIONS_URL, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${apiKey}`,
		},
		body: form,
	});

	if (!response.ok) {
		const errorText = await response.text().catch(() => "");
		throw new Error(`OpenAI transcription failed (${response.status} ${response.statusText})${errorText ? `: ${errorText}` : ""}`);
	}

	const payload = (await response.json()) as { text?: string };
	return normalizeTranscript(payload.text ?? "");
}

async function readDotEnv(): Promise<Record<string, string>> {
	const values: Record<string, string> = {};
	const envPaths = [join(process.cwd(), ".env"), join(dirname(fileURLToPath(import.meta.url)), ".env")];

	for (const envPath of envPaths) {
		const text = await readFile(envPath, "utf8").catch(() => "");
		for (const rawLine of text.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line || line.startsWith("#")) continue;
			const separator = line.indexOf("=");
			if (separator === -1) continue;
			const key = line.slice(0, separator).trim();
			let value = line.slice(separator + 1).trim();
			if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
				value = value.slice(1, -1);
			}
			values[key] = value;
		}
	}

	return values;
}

function normalizeTranscript(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}
