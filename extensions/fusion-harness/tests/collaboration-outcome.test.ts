import { describe, expect, test } from "bun:test";
import type { CollaborationTask } from "../modules/collaboration-graph.ts";
import {
	COLLABORATION_OUTCOME_INSTRUCTION,
	COLLABORATION_OUTCOME_PREFIX,
	applyCollaborationTaskOutcome,
	formatCollaborationTaskOutcome,
	initializeCollaborationTaskStates,
	parseCollaborationTaskOutcome,
	selectCollaborationDecisionRequest,
	selectCollaborationOwnerRepair,
	selectStartableCollaborationTasks,
	type CollaborationTaskOutcome,
} from "../modules/collaboration-outcome.ts";

const tasks: CollaborationTask[] = [
	{ id: "1.a", assignee: "terra", description: "root", depends_on: [], outputs: [], mode: "write" },
	{ id: "1.b", assignee: "grok", description: "independent", depends_on: [], outputs: [], mode: "read" },
	{ id: "2.a", assignee: "drift", description: "child", depends_on: ["1.a"], outputs: [], mode: "read" },
	{ id: "3.a", assignee: "glm", description: "grandchild", depends_on: ["2.a"], outputs: [], mode: "write" },
];

const outcome = (status: CollaborationTaskOutcome["status"], summary = "measured result"): CollaborationTaskOutcome => ({
	schema_version: 1,
	status,
	summary,
	...(status === "needs_decision" ? { decision: { question: "Which target ref?", options: ["origin/main", "upstream/main"] } } : {}),
});

describe("collaboration task outcome parser", () => {
	test("parses the sole final metadata line and preserves report prose", () => {
		const parsed = parseCollaborationTaskOutcome([
			"Changed the scheduler.",
			"Validation: 8 tests passed.",
			formatCollaborationTaskOutcome(outcome("completed")),
			"",
		].join("\n"));
		expect(parsed.report).toBe("Changed the scheduler.\nValidation: 8 tests passed.");
		expect(parsed.outcome).toEqual(outcome("completed"));
	});

	test("nonempty success prose without metadata fails closed", () => {
		expect(() => parseCollaborationTaskOutcome("Implemented everything. Tests pass.")).toThrow("exactly one");
	});

	test("rejects malformed, duplicate, and non-terminal metadata", () => {
		expect(() => parseCollaborationTaskOutcome(`${COLLABORATION_OUTCOME_PREFIX} {bad json}`)).toThrow("not valid JSON");
		expect(() => parseCollaborationTaskOutcome([
			formatCollaborationTaskOutcome(outcome("completed")),
			formatCollaborationTaskOutcome(outcome("completed")),
		].join("\n"))).toThrow("exactly one");
		expect(() => parseCollaborationTaskOutcome([
			formatCollaborationTaskOutcome(outcome("completed")),
			"trailing prose",
		].join("\n"))).toThrow("final non-empty line");
	});

	test("rejects unknown schema fields and status values", () => {
		expect(() => parseCollaborationTaskOutcome(`${COLLABORATION_OUTCOME_PREFIX} {"schema_version":1,"status":"done","summary":"x"}`)).toThrow("status must be one of");
		expect(() => parseCollaborationTaskOutcome(`${COLLABORATION_OUTCOME_PREFIX} {"schema_version":1,"status":"completed","summary":"x","claim":true}`)).toThrow("unknown field");
		expect(() => parseCollaborationTaskOutcome(`${COLLABORATION_OUTCOME_PREFIX} {"schema_version":2,"status":"completed","summary":"x"}`)).toThrow("schema_version");
	});

	test("needs_decision requires one concrete question with distinct options", () => {
		const parsed = parseCollaborationTaskOutcome(`${COLLABORATION_OUTCOME_PREFIX} {"schema_version":1,"status":"needs_decision","summary":"two remotes match","decision":{"question":"Which remote?","options":["origin","upstream"]}}`);
		expect(parsed.outcome.decision).toEqual({ question: "Which remote?", options: ["origin", "upstream"] });
		expect(() => parseCollaborationTaskOutcome(`${COLLABORATION_OUTCOME_PREFIX} {"schema_version":1,"status":"needs_decision","summary":"ambiguous"}`)).toThrow("decision must be a JSON object");
		expect(() => parseCollaborationTaskOutcome(`${COLLABORATION_OUTCOME_PREFIX} {"schema_version":1,"status":"needs_decision","summary":"ambiguous","decision":{"question":"Choose","options":["same","same"]}}`)).toThrow("unique");
		expect(() => parseCollaborationTaskOutcome(`${COLLABORATION_OUTCOME_PREFIX} {"schema_version":1,"status":"blocked","summary":"unsafe","decision":{"question":"Override?","options":["yes","no"]}}`)).toThrow("only allowed");
	});
});

describe("collaboration outcome scheduling", () => {
	test("completed satisfies dependencies without changing independent branches", () => {
		const states = initializeCollaborationTaskStates(tasks);
		states["1.a"] = "writing";
		const applied = applyCollaborationTaskOutcome(tasks, states, "1.a", outcome("completed"));
		expect(applied.states).toEqual({ "1.a": "completed", "1.b": "pending", "2.a": "pending", "3.a": "pending" });
		expect(applied.skippedTaskIds).toEqual([]);
		expect(selectStartableCollaborationTasks(tasks, applied.states, new Set(), false)).toEqual(["1.b", "2.a"]);
	});

	test("no_op satisfies its dependents — a clean review must not skip final integration", () => {
		// Eval run current/council/01-wordstats: a read-only review returned no_op ("no defects"),
		// which used to skip the final integration and mark a correct run FAIL.
		const states = initializeCollaborationTaskStates(tasks);
		states["1.a"] = "writing";
		states["2.a"] = "queued";
		const applied = applyCollaborationTaskOutcome(tasks, states, "1.a", outcome("no_op", "already integrated"));
		expect(applied.states).toEqual({ "1.a": "no_op", "1.b": "pending", "2.a": "queued", "3.a": "pending" });
		expect(applied.skippedTaskIds).toEqual([]);
		expect(selectStartableCollaborationTasks(tasks, applied.states, new Set(), false)).toContain("2.a");
	});

	test("blocked skips descendants without globally cancelling independent work", () => {
		const states = initializeCollaborationTaskStates(tasks);
		states["1.a"] = "writing";
		const applied = applyCollaborationTaskOutcome(tasks, states, "1.a", outcome("blocked", "dirty repository"));
		expect(applied.states["1.a"]).toBe("blocked");
		expect(applied.states["2.a"]).toBe("skipped");
		expect(applied.states["3.a"]).toBe("skipped");
		expect(selectStartableCollaborationTasks(tasks, applied.states, new Set(), false)).toEqual(["1.b"]);
	});

	test("refuses an impossible result transition that would strand a running descendant", () => {
		const states = initializeCollaborationTaskStates(tasks);
		states["1.a"] = "writing";
		states["2.a"] = "reading";
		expect(() => applyCollaborationTaskOutcome(tasks, states, "1.a", outcome("blocked"))).toThrow("scheduler invariant violated");
	});

	test("needs_decision returns one explicit request and does not run descendants", () => {
		const states = initializeCollaborationTaskStates(tasks);
		states["1.a"] = "writing";
		const applied = applyCollaborationTaskOutcome(tasks, states, "1.a", outcome("needs_decision", "target is ambiguous"));
		expect(applied.states["1.a"]).toBe("needs_decision");
		expect(applied.states["2.a"]).toBe("pending");
		expect(applied.decisionRequest).toEqual({ taskId: "1.a", question: "Which target ref?", options: ["origin/main", "upstream/main"] });
		// Independent work is preserved but no new task starts until the one
		// outstanding decision is surfaced and resolved.
		expect(selectStartableCollaborationTasks(tasks, applied.states, new Set(), false)).toEqual([]);
	});

	test("chooses one stable decision request in plan order", () => {
		const outcomes = new Map<string, CollaborationTaskOutcome>([
			["1.b", { schema_version: 1, status: "needs_decision", summary: "second", decision: { question: "Second?", options: ["a", "b"] } }],
			["1.a", { schema_version: 1, status: "needs_decision", summary: "first", decision: { question: "First?", options: ["x", "y"] } }],
		]);
		expect(selectCollaborationDecisionRequest(tasks, outcomes)).toEqual({ taskId: "1.a", summary: "first", question: "First?", options: ["x", "y"] });
	});

	test("starts all eligible independent reads and at most one writer across distinct slots", () => {
		const parallel: CollaborationTask[] = [
			{ id: "1.a", assignee: "terra", description: "write one", depends_on: [], outputs: [], mode: "write" },
			{ id: "1.b", assignee: "grok", description: "write two", depends_on: [], outputs: [], mode: "write" },
			{ id: "1.c", assignee: "drift", description: "read one", depends_on: [], outputs: [], mode: "read" },
			{ id: "1.d", assignee: "glm", description: "read two", depends_on: [], outputs: [], mode: "read" },
		];
		const states = initializeCollaborationTaskStates(parallel);
		expect(selectStartableCollaborationTasks(parallel, states, new Set(), false)).toEqual(["1.a", "1.c", "1.d"]);
		expect(selectStartableCollaborationTasks(parallel, states, new Set(), true)).toEqual(["1.c", "1.d"]);
	});

	test("serializes tasks assigned to the same slot", () => {
		const sameSlot: CollaborationTask[] = [
			{ id: "1.a", assignee: "terra", description: "first", depends_on: [], outputs: [], mode: "read" },
			{ id: "1.b", assignee: "terra", description: "second", depends_on: [], outputs: [], mode: "read" },
		];
		expect(selectStartableCollaborationTasks(sameSlot, initializeCollaborationTaskStates(sameSlot), new Set(), false)).toEqual(["1.a"]);
	});
});

const calcTasks: CollaborationTask[] = [
	{ id: "1.a", assignee: "sol", description: "implement calc.py", depends_on: [], outputs: ["calc.py"], mode: "write" },
	{ id: "1.b", assignee: "terra", description: "write and run tests", depends_on: [], outputs: ["test_calc.py"], mode: "write" },
	{ id: "2.a", assignee: "fable", description: "review", depends_on: ["1.a"], outputs: [], mode: "read" },
	{ id: "2.b", assignee: "grok", description: "verify acceptance", depends_on: ["2.a"], outputs: [], mode: "read" },
	{ id: "2.c", assignee: "glm", description: "audit", depends_on: [], outputs: [], mode: "read" },
	{ id: "3.a", assignee: "sol", description: "integrate", depends_on: ["1.b", "2.b"], outputs: [], mode: "write" },
];

const blockedRepair = (summary: string, repair_target: string): CollaborationTaskOutcome => ({
	schema_version: 1,
	status: "blocked",
	summary,
	repair_target,
});

describe("selectCollaborationOwnerRepair", () => {
	test("instruction nominates a completed write-mode owner, not only a direct read verifier", () => {
		expect(COLLABORATION_OUTCOME_INSTRUCTION).toContain("write task blocked because another task's implementation is missing work");
		expect(COLLABORATION_OUTCOME_INSTRUCTION).toContain("id of the completed write-mode task whose implementation must change");
		expect(COLLABORATION_OUTCOME_INSTRUCTION).not.toContain("direct implementation dependency id");
	});

	test("write-mode nominator with no depends_on on the owner is eligible (council/05-calc 1.b → 1.a)", () => {
		const states = initializeCollaborationTaskStates(calcTasks);
		states["1.a"] = "completed";
		states["1.b"] = "blocked";
		const outcomes = new Map<string, CollaborationTaskOutcome>([["1.b", blockedRepair("underscore lexer belongs on 1.a", "1.a")]]);
		const reports = new Map([["1.b", "6 PEP 515 cases failed; route lexer change to 1.a"]]);
		const repair = selectCollaborationOwnerRepair(calcTasks, states, outcomes, reports, new Map());
		expect(repair?.verifier.id).toBe("1.b");
		expect(repair?.owner.id).toBe("1.a");
		expect(repair?.rejection).toBe("6 PEP 515 cases failed; route lexer change to 1.a");
	});

	test("read nominator may name a write owner that is not a direct depends_on", () => {
		const states = initializeCollaborationTaskStates(calcTasks);
		states["1.a"] = "completed";
		states["2.a"] = "completed";
		states["2.b"] = "blocked";
		const outcomes = new Map<string, CollaborationTaskOutcome>([["2.b", blockedRepair("F3 still rejects 1_000", "1.a")]]);
		const reports = new Map([["2.b", "acceptance rejected: 1_000"]]);
		const repair = selectCollaborationOwnerRepair(calcTasks, states, outcomes, reports, new Map());
		expect(repair?.verifier.id).toBe("2.b");
		expect(repair?.owner.id).toBe("1.a");
	});

	test("no_op owner is eligible and plan order picks the first blocked nominator", () => {
		const states = initializeCollaborationTaskStates(calcTasks);
		states["1.a"] = "no_op";
		states["1.b"] = "blocked";
		states["2.b"] = "blocked";
		const outcomes = new Map<string, CollaborationTaskOutcome>([
			["1.b", blockedRepair("tests reject 1_000", "1.a")],
			["2.b", blockedRepair("verify rejects 1_000", "1.a")],
		]);
		const reports = new Map([
			["1.b", "1.b rejection"],
			["2.b", "2.b rejection"],
		]);
		const repair = selectCollaborationOwnerRepair(calcTasks, states, outcomes, reports, new Map());
		expect(repair?.verifier.id).toBe("1.b");
		expect(repair?.owner.id).toBe("1.a");
	});

	test("permission blocked without repair_target is not eligible", () => {
		const states = initializeCollaborationTaskStates(calcTasks);
		states["1.a"] = "completed";
		states["1.b"] = "blocked";
		const outcomes = new Map<string, CollaborationTaskOutcome>([["1.b", outcome("blocked", "missing permission")]]);
		const reports = new Map([["1.b", "missing permission"]]);
		expect(selectCollaborationOwnerRepair(calcTasks, states, outcomes, reports, new Map())).toBeUndefined();
	});

	test("unknown repair_target id is not eligible", () => {
		const states = initializeCollaborationTaskStates(calcTasks);
		states["1.a"] = "completed";
		states["1.b"] = "blocked";
		const outcomes = new Map<string, CollaborationTaskOutcome>([["1.b", blockedRepair("fix 9.z", "9.z")]]);
		const reports = new Map([["1.b", "unknown owner"]]);
		expect(selectCollaborationOwnerRepair(calcTasks, states, outcomes, reports, new Map())).toBeUndefined();
	});

	test("non-write owner is not eligible", () => {
		const states = initializeCollaborationTaskStates(calcTasks);
		states["2.a"] = "completed";
		states["2.b"] = "blocked";
		const outcomes = new Map<string, CollaborationTaskOutcome>([["2.b", blockedRepair("review must change", "2.a")]]);
		const reports = new Map([["2.b", "named a read owner"]]);
		expect(selectCollaborationOwnerRepair(calcTasks, states, outcomes, reports, new Map())).toBeUndefined();
	});

	test("same assignee is not eligible", () => {
		const states = initializeCollaborationTaskStates(calcTasks);
		states["1.a"] = "completed";
		states["3.a"] = "blocked";
		const outcomes = new Map<string, CollaborationTaskOutcome>([["3.a", blockedRepair("owner must rewrite", "1.a")]]);
		const reports = new Map([["3.a", "same slot"]]);
		expect(selectCollaborationOwnerRepair(calcTasks, states, outcomes, reports, new Map())).toBeUndefined();
	});

	test("unsettled owner is not eligible", () => {
		const states = initializeCollaborationTaskStates(calcTasks);
		states["1.a"] = "writing";
		states["1.b"] = "blocked";
		const outcomes = new Map<string, CollaborationTaskOutcome>([["1.b", blockedRepair("wait for 1.a", "1.a")]]);
		const reports = new Map([["1.b", "owner still writing"]]);
		expect(selectCollaborationOwnerRepair(calcTasks, states, outcomes, reports, new Map())).toBeUndefined();
	});

	test("identical rejection is not eligible", () => {
		const states = initializeCollaborationTaskStates(calcTasks);
		states["1.a"] = "completed";
		states["1.b"] = "blocked";
		const rejection = "same defect";
		const outcomes = new Map<string, CollaborationTaskOutcome>([["1.b", blockedRepair("underscore still broken", "1.a")]]);
		const reports = new Map([["1.b", rejection]]);
		expect(selectCollaborationOwnerRepair(calcTasks, states, outcomes, reports, new Map([["1.b", rejection]]))).toBeUndefined();
	});

	test("self-nomination and a non-blocked nominator are not eligible", () => {
		const states = initializeCollaborationTaskStates(calcTasks);
		states["1.a"] = "completed";
		states["1.b"] = "completed";
		states["2.c"] = "blocked";
		const outcomes = new Map<string, CollaborationTaskOutcome>([
			["1.b", blockedRepair("would repair if still blocked", "1.a")],
			["2.c", blockedRepair("cannot repair self", "2.c")],
		]);
		const reports = new Map([["1.b", "stale"], ["2.c", "self"]]);
		expect(selectCollaborationOwnerRepair(calcTasks, states, outcomes, reports, new Map())).toBeUndefined();
	});
});
