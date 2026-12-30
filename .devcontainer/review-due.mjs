// Lista as aulas que estão na hora de praticar, para o start.sh mostrar ao
// abrir o Codespace. Só lê: chats/ e graph/nodes.jsonl do repo de dados.
//
// Uma aula entra 1 dia depois da última checagem respondida. Cada dia de
// prática empurra a próxima para mais longe: 1, 3, 10 e 16 dias, ou seja, 1, 4,
// 14 e 30 dias depois da aula para quem pratica em dia. Os intervalos contam da
// última prática, para um atraso não acumular avisos.
//
// Uma prática vale para a aula quando um problema foi concluído e usou
// proposições nascidas ou citadas nela (o campo `target` do problema).
//
// Uso: node .devcontainer/review-due.mjs <pasta de dados>
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DAY = 86_400_000;
export const GAPS = [1, 3, 10, 16];
const MAX_LESSONS = 3;

// O dia vira à meia-noite de Brasília, não à do Codespace (UTC), senão uma aula
// que passa das 21h contaria como dois dias.
const day = (ms) => Math.floor((ms - 3 * 3_600_000) / DAY);

function readJson(file) {
	try { return JSON.parse(fs.readFileSync(file, "utf8")); }
	catch { return null; } // um arquivo ruim não esconde os outros
}

function readChats(dir) {
	let names;
	try { names = fs.readdirSync(path.join(dir, "chats")); }
	catch { return []; }
	return names.filter((name) => name.endsWith(".json"))
		.map((name) => readJson(path.join(dir, "chats", name)))
		.filter((chat) => chat && typeof chat.id === "string" && Array.isArray(chat.messages));
}

const key = (name) => String(name).trim().toLowerCase();

/** Proposição → aulas de onde ela veio. O modelo cita a proposição pelo id ou
 *  pelo nome, e a sessão salva guarda o que ele escreveu, então valem os dois. */
function readSources(dir) {
	const sources = new Map();
	let text;
	try { text = fs.readFileSync(path.join(dir, "graph", "nodes.jsonl"), "utf8"); }
	catch { return sources; }
	for (const line of text.split("\n")) {
		try {
			const node = JSON.parse(line);
			const lessons = (node.provenance ?? []).map((point) => point.chatId);
			// Em nome repetido vale a primeira, como no app.
			for (const name of [node.id, node.name, ...(node.aliases ?? [])]) if (name && !sources.has(key(name))) sources.set(key(name), lessons);
		} catch { /* linha vazia ou estragada */ }
	}
	return sources;
}

const callsOf = (message) => message?.role === "assistant" && Array.isArray(message.content)
	? message.content.filter((block) => block?.type === "toolCall") : [];

/** Quando a última checagem da aula foi respondida, ou null se nenhuma foi. */
function lastTaught(chat) {
	const checks = new Set();
	let last = null;
	for (const message of chat.messages) {
		for (const call of callsOf(message)) if (call.arguments?.type === "check") checks.add(call.id);
		if (message?.role !== "toolResult" || !checks.has(message.toolCallId)) continue;
		const at = Date.parse(message.details?.answeredAt ?? "");
		if (!message.details?.dismissed && Number.isFinite(at)) last = Math.max(last ?? 0, at);
	}
	return last;
}

/** Problemas concluídos: quando, e com quais proposições. */
function solvedProblems(chat) {
	const solved = [];
	let targets = null;
	for (const message of chat.messages) {
		if (message?.role === "custom" && message.customType === "problem-dismissed") targets = null;
		for (const call of callsOf(message)) {
			if (call.name === "conclude") {
				if (targets && call.arguments?.outcome !== "dismissed") solved.push({ at: message.timestamp, targets });
				targets = null;
			} else if (typeof call.arguments?.statement === "string") {
				targets = Array.isArray(call.arguments.target) ? call.arguments.target : [];
			}
		}
	}
	return solved.filter((problem) => Number.isFinite(problem.at));
}

export function lessonsDue(dir, now = Date.now()) {
	const chats = readChats(dir);
	const sources = readSources(dir);
	const practiced = new Map(); // aula → dias de prática
	for (const chat of chats.filter((chat) => chat.kind === "practice")) {
		for (const { at, targets } of solvedProblems(chat)) {
			for (const lesson of new Set(targets.flatMap((target) => sources.get(key(target)) ?? []))) {
				practiced.set(lesson, [...(practiced.get(lesson) ?? []), at]);
			}
		}
	}
	const due = [];
	for (const chat of chats) {
		if (chat.kind !== undefined && chat.kind !== "teach") continue;
		const taught = lastTaught(chat);
		if (taught === null) continue;
		const after = (practiced.get(chat.id) ?? []).filter((at) => day(at) > day(taught));
		const gap = GAPS[new Set(after.map(day)).size];
		if (gap === undefined) continue; // já passou pelas quatro
		const days = day(now) - day(Math.max(taught, ...after));
		if (days >= gap) due.push({ title: chat.title, days, late: days - gap });
	}
	return due.sort((a, b) => b.late - a.late);
}

export function notice(due) {
	if (due.length === 0) return [];
	// Títulos vêm dos dados e vão para o terminal: sem caracteres de controle.
	const clean = (title) => String(title ?? "Aula sem título").replace(/\p{C}+/gu, " ").trim().slice(0, 80);
	const lines = due.slice(0, MAX_LESSONS).map(({ title, days }) =>
		`Hora de praticar: "${clean(title)}", última vez há ${days} ${days === 1 ? "dia" : "dias"}.`);
	if (due.length > MAX_LESSONS) lines.push(`E mais ${due.length - MAX_LESSONS}.`);
	return [...lines, "No app: nova sessão de prática e escolha a aula no grafo."];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	for (const line of notice(lessonsDue(process.argv[2] ?? "."))) console.log(line);
}
