/**
 * The Codespace's review notice (.devcontainer/review-due.mjs): which lessons
 * are ready for practice, from the saved chats and the graph's provenance.
 * Synthetic records in a private temp dir; the script only reads.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { lessonsDue, notice } from "../.devcontainer/review-due.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-review-due-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const at = (iso: string) => Date.parse(iso);
const NOW = at("2026-12-30T15:00:00Z");
type Message = Record<string, unknown>;

function lesson(id: string, answeredAt: string, extra: Record<string, unknown> = {}) {
	return {
		id, title: `Aula ${id}`, messages: [
			{ role: "assistant", timestamp: at(answeredAt), content: [{ type: "toolCall", id: "c1", name: "quiz", arguments: { type: "check" } }] },
			{ role: "toolResult", toolCallId: "c1", timestamp: at(answeredAt), details: { kind: "quiz", answeredAt } },
		] as Message[], ...extra,
	};
}
function practice(id: string, day: string, target: string[] | undefined, end: "conclude" | "dismiss" = "conclude", tool = "problem") {
	const timestamp = at(day);
	return {
		id, title: id, kind: "practice", messages: [
			{ role: "assistant", timestamp, content: [{ type: "toolCall", id: "p1", name: tool, arguments: { statement: "?", ...(target && { target }) } }] },
			...(end === "dismiss" ? [{ role: "custom", customType: "problem-dismissed", timestamp, content: "" }] : []),
			{ role: "assistant", timestamp, content: [{ type: "toolCall", id: "p2", name: "conclude", arguments: { outcome: end === "dismiss" ? "dismissed" : "solved" } }] },
		] as Message[],
	};
}
let count = 0;
function data(chats: Array<{ id: string }>, files: Record<string, string> = {}): string {
	const dir = path.join(root, String(++count));
	fs.mkdirSync(path.join(dir, "chats"), { recursive: true });
	fs.mkdirSync(path.join(dir, "graph"));
	for (const chat of chats) fs.writeFileSync(path.join(dir, "chats", `${chat.id}.json`), JSON.stringify(chat));
	fs.writeFileSync(path.join(dir, "graph", "nodes.jsonl"), ["a", "b"].map((id) =>
		JSON.stringify({ id: `n_${id}`, name: `Cópia ${id}`, aliases: [`Shallow ${id}`], provenance: [{ chatId: id, messageId: "m" }] })).join("\n") + "\n{estragada\n");
	for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
	return dir;
}
const due = (chats: Array<{ id: string }>, now = NOW) => lessonsDue(data(chats), now).map((l: { title: string; days: number }) => [l.title, l.days]);

describe("review notice", () => {
	it("lists a lesson from the day after its last check, not the same day", () => {
		assert.deepEqual(due([lesson("a", "2026-12-30T12:00:00Z")]), []);
		assert.deepEqual(due([lesson("a", "2026-12-29T12:00:00Z")]), [["Aula a", 1]]);
	});

	it("keeps an evening that crosses midnight UTC on one day", () => {
		const evening = [lesson("a", "2026-12-29T23:30:00Z")]; // 20h30 em Brasília
		assert.deepEqual(due(evening, at("2026-12-30T01:00:00Z")), []); // 22h, mesma noite
		assert.deepEqual(due(evening, at("2026-12-30T11:00:00Z")), [["Aula a", 1]]); // 8h, dia seguinte
	});

	it("widens the gap after each practised day and stops after four", () => {
		const taught = lesson("a", "2026-11-01T12:00:00Z");
		const days = ["2026-11-02", "2026-11-05", "2026-11-15", "2026-12-01"].map((d, i) => practice(`p${i}`, `${d}T12:00:00Z`, ["n_a"]));
		const dueOn = (n: number, d: string) => due([taught, ...days.slice(0, n)], at(`${d}T12:00:00Z`)).length === 1;
		assert.deepEqual([dueOn(1, "2026-11-04"), dueOn(1, "2026-11-05")], [false, true]);
		assert.deepEqual([dueOn(2, "2026-11-14"), dueOn(2, "2026-11-15")], [false, true]);
		assert.deepEqual([dueOn(3, "2026-11-30"), dueOn(3, "2026-12-01")], [false, true]);
		assert.equal(dueOn(4, "2027-06-01"), false);
	});

	it("counts one step per practised day, for plugin problems too", () => {
		const taught = lesson("a", "2026-12-20T12:00:00Z");
		const sameDay = [practice("p1", "2026-12-28T12:00:00Z", ["n_a"]), practice("p2", "2026-12-28T18:00:00Z", ["n_a"], "conclude", "coding_problem")];
		assert.deepEqual(due([taught, ...sameDay]), []); // passo 2: 3 dias, só passaram 2
		assert.deepEqual(due([taught, ...sameDay], at("2026-12-31T12:00:00Z")), [["Aula a", 3]]);
	});

	it("recognises a proposition cited by name or alias, as saved sessions keep it", () => {
		const taught = lesson("a", "2026-12-20T12:00:00Z");
		for (const cited of ["n_a", "Cópia a", " cópia A ", "Shallow a"]) assert.deepEqual(due([taught, practice("p", "2026-12-30T12:00:00Z", [cited])]), [], cited);
	});

	it("ignores dismissed problems, untagged problems and other lessons' propositions", () => {
		const taught = lesson("a", "2026-12-20T12:00:00Z");
		for (const p of [practice("p", "2026-12-30T12:00:00Z", ["n_a"], "dismiss"), practice("p", "2026-12-30T12:00:00Z", undefined), practice("p", "2026-12-30T12:00:00Z", ["n_b"])]) {
			assert.deepEqual(due([taught, p]), [["Aula a", 10]]);
		}
	});

	it("skips lessons never checked and survives unreadable files", () => {
		const dir = data([{ id: "x", title: "Só aberta", messages: [] } as { id: string }, lesson("a", "2026-12-20T12:00:00Z")], { "chats/bad.json": "{", "chats/null.json": "null" });
		assert.deepEqual(lessonsDue(dir, NOW).map((l: { title: string }) => l.title), ["Aula a"]);
		assert.deepEqual(lessonsDue(path.join(root, "nao-existe"), NOW), []);
	});

	it("prints the most overdue first, at most three, and nothing when up to date", () => {
		assert.deepEqual(notice([]), []);
		const chats = [["a", "2026-12-28"], ["b", "2026-12-01"], ["c", "2026-12-10"], ["d", "2026-12-20"]].map(([id, d]) => lesson(id!, `${d}T12:00:00Z`));
		const lines = notice(lessonsDue(data(chats), NOW));
		assert.equal(lines.length, 5);
		assert.equal(lines[0], 'Hora de praticar: "Aula b", última vez há 29 dias.');
		assert.equal(lines[3], "E mais 1.");
		assert.equal(notice([{ title: "x\u001b[2J\ny", days: 1, late: 0 }])[0], 'Hora de praticar: "x [2J y", última vez há 1 dia.');
	});

	it("runs as the script start.sh calls", () => {
		const dir = data([lesson("a", "2020-01-01T12:00:00Z")]);
		const out = execFileSync(process.execPath, [path.resolve(import.meta.dirname, "../.devcontainer/review-due.mjs"), dir], { encoding: "utf8" });
		assert.match(out, /^Hora de praticar: "Aula a", última vez há \d+ dias\.\nNo app: /);
	});
});
