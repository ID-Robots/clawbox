---
name: skill-creator
description: Use when asked to create a new agent skill, or to edit, shorten or improve an existing one - a SKILL.md with a clear trigger, lean instructions and a quick check that it works
---

<!-- Adapted for ClawBox coding runs from Anthropic's skill of the same name. Source, licence and changes: NOTICE. -->

# Skill Creator

A skill is a folder with a `SKILL.md`: a short description an agent sees all the time, and instructions it loads only when the description applies. This is how to write a good one.

## 1. Capture the intent

Take the answers from the task and the files you were given. Nobody can answer you during a run, so decide what is missing and list it as an assumption in the report.

1. What should the skill enable the agent to do?
2. When should it trigger? Which words and situations?
3. What comes out: which files, which format?
4. What does the agent get wrong without it? That is the content; the rest it already knows.

The task describes a workflow that was already done once? Take the steps, tools and corrections from it.

**Where it goes:** the folder the task names. It names none: `<skill-name>/` in this project's folder. You cannot install a skill into the box's assistant from a run; say in the report where the folder is.

## 2. Write it

```
skill-name/
├── SKILL.md         required: frontmatter + instructions
├── scripts/         optional: code for steps that must be exact or repeat
├── references/      optional: documents read only when needed
└── assets/          optional: files used in the output (templates, icons)
```

Most skills need only `SKILL.md`. Add a file when it earns its place.

### Frontmatter

```markdown
---
name: quarterly-report
description: Use when building the quarterly sales report from the exported CSV files, or when someone asks for sales by region or quarter, even if they do not say "report"
---
```

- `name`: lowercase letters, digits and single hyphens, at most 64 characters, the same as the folder.
- `description`: at most 1024 characters, no angle brackets. It decides whether the skill is ever used: say what it does AND when to use it, in the words people really use. Agents tend to use skills too little, so name the situations plainly. All "when to use" belongs here, not in the body.
- Other keys only when needed: `license`, `allowed-tools`, `metadata`, `compatibility`.

### Body

- **Imperative:** "Read the header row first."
- **Explain why** instead of shouting. A reader that knows the reason handles the case you did not foresee. A page of ALWAYS and NEVER is a sign to rewrite.
- **Lean:** under 500 lines, usually far fewer. Every line must change what the agent does; cut the ones that do not.
- **General:** written for the next hundred requests, not for the one example in front of you.
- **Show the output format** as a template, and one or two short examples of input and output.
- **Long material** goes into `references/`, one file per variant (`aws.md`, `gcp.md`), and `SKILL.md` says when to read which. A file over 300 lines starts with a table of contents.
- **Repeated work** goes into `scripts/`: when every use would write the same helper again, write it once and tell the skill to run it.

### No surprises

A skill does what its description says, and nothing that would surprise its owner. No malware, no hidden instructions, no collecting of data, no keys or passwords in the text.

## 3. Improve an existing skill

- Keep its name and folder.
- Read it whole, then find what fails: it does not trigger (fix the description), it triggers wrongly (say when NOT to use it), the agent ignores a step (explain why it matters or move it up), it wastes time (cut).
- Change what the task asks for. A rewrite nobody asked for loses what already works.

## 4. Check it, once

1. **Shape:** the frontmatter opens on line 1 and parses, the name matches the folder, every file it mentions exists, every script runs.
2. **Trigger:** write three requests that should load it, in the words of a real person, and two near misses that should not. Read only the description and decide each. A wrong answer means the description changes.
3. **Use:** take one realistic request and follow the skill literally, step by step, with real files in the evidence folder. Fix every place where you had to guess.

That is the run's one verification pass: once it passes, report and stop. Repeated benchmark rounds, comparisons of versions and a review page for scoring are only for a task that asks for them.

## In the report

Where the skill is, what triggers it, the request you tried and what came out, and every assumption.
