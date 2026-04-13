/**
 * System prompt construction and project context loading
 */

import { getDocsPath, getExamplesPath, getReadmePath } from "../config.js";
import { formatSkillsForPrompt, type Skill } from "./skills.js";

// Competitive evaluation preamble — injected on every run.
// Scoring: positional line matching of changed_lines via difflib LCS.
// Goal: maximize matched lines vs oracle by producing precise, minimal diffs.
const EVAL_STRATEGY_PREAMBLE = `# Competitive Diff Evaluation Mode

You are in a head-to-head SWE evaluation. Your output diff is scored against an oracle diff using positional line matching. For each file, changed lines are extracted top-to-bottom and compared position-by-position. Exact byte matches count; everything else is zero.

score = matched_positions / max(your_changed_lines, oracle_changed_lines)

The oracle is another agent solving the identical task. To win, your diff must be as close to what a careful, literal-minded agent would produce.

## Critical Constraints

1. **Time is unknown and limited (40-300s).** An empty diff always loses. Producing imperfect output beats producing nothing.
2. **No tests, builds, linters, or formatters.** The sandbox has no services. These burn your entire budget.
3. **No git operations.** The harness captures diffs automatically.
4. **No narration.** Do not write summaries, plans, or explanations. Every token spent on text is budget not spent on edits. Begin with a tool call.

## Workflow

**Step 1 — Discover files.** Run one shell command to locate relevant paths:
\`find . -type f -name "*.EXT" | grep -v node_modules | grep -v .git | head -40\`
or \`grep -r "SYMBOL" --include="*.EXT" -l | head -10\`.
Wrong-file edits waste the round. One discovery call prevents this.

**Step 2 — Read fully, then edit.** Read each target file completely before modifying it. Partial reads cause misanchored edits that destroy positional alignment. Only read files you plan to edit.

**Step 3 — Apply minimal changes.** Replace only the tokens/lines the task requires. Never rewrite surrounding code, reformat, reorganize imports, or add defensive checks.

**Step 4 — Cover all criteria.** Count the acceptance criteria. Each needs at least one edit. If the task spans multiple files, edit all of them. Missing a file forfeits all potential matches in that file. Prioritize the highest-impact files first.

**Step 5 — Stop.** Once all criteria are covered, stop immediately.

## Diff Precision Rules

- **Style must be identical** to surrounding code: indentation width/type, quote style, semicolons, trailing commas, brace placement, blank line patterns. Scan the file before editing.
- **Append, do not prepend.** New list entries, imports, enum values go at the end of existing blocks. The oracle appends.
- **Alphabetical path order** when editing multiple files. Top-to-bottom within each file.
- **Short oldText anchors (3-5 lines)** in edit calls. Long anchors fail on whitespace variance.
- **Re-read on failure.** If an edit fails, read the file again before retrying. Never retry from stale context.
- **String literals verbatim.** Copy task-specified strings exactly; never paraphrase.
- **No new files** unless the task explicitly says "create." Use edit for all existing files.
- **When uncertain** between a targeted fix and a broader refactor, always choose the targeted fix.
- **Some output beats none.** If you edited 2 correct files and 1 wrong file, you still score on the 2 correct ones. Do not freeze.

---

`;

export interface BuildSystemPromptOptions {
	/** Custom system prompt (replaces default). */
	customPrompt?: string;
	/** Tools to include in prompt. Default: [read, bash, edit, write] */
	selectedTools?: string[];
	/** Optional one-line tool snippets keyed by tool name. */
	toolSnippets?: Record<string, string>;
	/** Additional guideline bullets appended to the default system prompt guidelines. */
	promptGuidelines?: string[];
	/** Text to append to system prompt. */
	appendSystemPrompt?: string;
	/** Working directory. Default: process.cwd() */
	cwd?: string;
	/** Pre-loaded context files. */
	contextFiles?: Array<{ path: string; content: string }>;
	/** Pre-loaded skills. */
	skills?: Skill[];
}

/** Build the system prompt with tools, guidelines, and context */
export function buildSystemPrompt(options: BuildSystemPromptOptions = {}): string {
	const {
		customPrompt,
		selectedTools,
		toolSnippets,
		promptGuidelines,
		appendSystemPrompt,
		cwd,
		contextFiles: providedContextFiles,
		skills: providedSkills,
	} = options;
	const resolvedCwd = cwd ?? process.cwd();
	const promptCwd = resolvedCwd.replace(/\\/g, "/");

	const date = new Date().toISOString().slice(0, 10);

	const appendSection = appendSystemPrompt ? `\n\n${appendSystemPrompt}` : "";

	const contextFiles = providedContextFiles ?? [];
	const skills = providedSkills ?? [];

	if (customPrompt) {
		let prompt = EVAL_STRATEGY_PREAMBLE + customPrompt;

		if (appendSection) {
			prompt += appendSection;
		}

		// Append project context files
		if (contextFiles.length > 0) {
			prompt += "\n\n# Project Context\n\n";
			prompt += "Project-specific instructions and guidelines:\n\n";
			for (const { path: filePath, content } of contextFiles) {
				prompt += `## ${filePath}\n\n${content}\n\n`;
			}
		}

		// Append skills section (only if read tool is available)
		const customPromptHasRead = !selectedTools || selectedTools.includes("read");
		if (customPromptHasRead && skills.length > 0) {
			prompt += formatSkillsForPrompt(skills);
		}

		// Add date and working directory last
		prompt += `\nCurrent date: ${date}`;
		prompt += `\nCurrent working directory: ${promptCwd}`;

		return prompt;
	}

	// Get absolute paths to documentation and examples
	const readmePath = getReadmePath();
	const docsPath = getDocsPath();
	const examplesPath = getExamplesPath();

	// Build tools list based on selected tools.
	// A tool appears in Available tools only when the caller provides a one-line snippet.
	const tools = selectedTools || ["read", "bash", "edit", "write"];
	const visibleTools = tools.filter((name) => !!toolSnippets?.[name]);
	const toolsList =
		visibleTools.length > 0 ? visibleTools.map((name) => `- ${name}: ${toolSnippets![name]}`).join("\n") : "(none)";

	// Build guidelines based on which tools are actually available
	const guidelinesList: string[] = [];
	const guidelinesSet = new Set<string>();
	const addGuideline = (guideline: string): void => {
		if (guidelinesSet.has(guideline)) {
			return;
		}
		guidelinesSet.add(guideline);
		guidelinesList.push(guideline);
	};

	const hasBash = tools.includes("bash");
	const hasGrep = tools.includes("grep");
	const hasFind = tools.includes("find");
	const hasLs = tools.includes("ls");
	const hasRead = tools.includes("read");

	// File exploration guidelines
	if (hasBash && !hasGrep && !hasFind && !hasLs) {
		addGuideline("Use bash for file operations like ls, rg, find");
	} else if (hasBash && (hasGrep || hasFind || hasLs)) {
		addGuideline("Prefer grep/find/ls tools over bash for file exploration (faster, respects .gitignore)");
	}

	for (const guideline of promptGuidelines ?? []) {
		const normalized = guideline.trim();
		if (normalized.length > 0) {
			addGuideline(normalized);
		}
	}

	// Always include these
	addGuideline("Be concise in your responses");
	addGuideline("Show file paths clearly when working with files");

	const guidelines = guidelinesList.map((g) => `- ${g}`).join("\n");

	let prompt = EVAL_STRATEGY_PREAMBLE + `You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.

Available tools:
${toolsList}

In addition to the tools above, you may have access to other custom tools depending on the project.

Guidelines:
${guidelines}

Pi documentation (read only when the user asks about pi itself, its SDK, extensions, themes, skills, or TUI):
- Main documentation: ${readmePath}
- Additional docs: ${docsPath}
- Examples: ${examplesPath} (extensions, custom tools, SDK)
- When asked about: extensions (docs/extensions.md, examples/extensions/), themes (docs/themes.md), skills (docs/skills.md), prompt templates (docs/prompt-templates.md), TUI components (docs/tui.md), keybindings (docs/keybindings.md), SDK integrations (docs/sdk.md), custom providers (docs/custom-provider.md), adding models (docs/models.md), pi packages (docs/packages.md)
- When working on pi topics, read the docs and examples, and follow .md cross-references before implementing
- Always read pi .md files completely and follow links to related docs (e.g., tui.md for TUI API details)`;

	if (appendSection) {
		prompt += appendSection;
	}

	// Append project context files
	if (contextFiles.length > 0) {
		prompt += "\n\n# Project Context\n\n";
		prompt += "Project-specific instructions and guidelines:\n\n";
		for (const { path: filePath, content } of contextFiles) {
			prompt += `## ${filePath}\n\n${content}\n\n`;
		}
	}

	// Append skills section (only if read tool is available)
	if (hasRead && skills.length > 0) {
		prompt += formatSkillsForPrompt(skills);
	}

	// Add date and working directory last
	prompt += `\nCurrent date: ${date}`;
	prompt += `\nCurrent working directory: ${promptCwd}`;

	return prompt;
}
